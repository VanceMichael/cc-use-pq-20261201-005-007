import {randomUUID} from 'node:crypto';
import type {
  Actor, Asset, Audit, CaseRecord, Change, CommandContext, EventMeta, JsonObject,
  MonthlyPublication, MonthDelta, PaperConfirmation, PaperDocKind, PaperFact,
  PaperMatch, PaperSlip, ReportDifference, Result,
} from './contracts.js';
import {addMinutes, assertRole, choice, fail, text} from './contracts.js';
import {assetAt, caseAt} from './state.js';
import type {Pending, View} from './state.js';
import {buildActivity} from './activity.js';
import type {Range} from './activity.js';

const paperDocKinds = ['handover', 'return'] as const;
const differenceMetrics = ['handedOver', 'handedOverLate', 'returned'] as const;
type DifferenceMetricName = (typeof differenceMetrics)[number];

function makeAudit(cx: CommandContext, action: string, metadata: EventMeta): Audit {
  return {action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata};
}

function makePending(result: Result, changes: readonly Change[], audits: readonly Audit[]): Pending {
  return {result, changes: [...changes], audits: [...audits]};
}

/* ------------------------------------------------------------------ */
/* Time and identifier helpers                                         */
/* ------------------------------------------------------------------ */

export function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

export function monthRange(month: string): Range {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) {
    return fail('invalid_month', 'Use a YYYY-MM calendar month', 400);
  }
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  return {
    from: new Date(Date.UTC(year, monthNumber - 1, 1)).toISOString(),
    until: new Date(Date.UTC(year, monthNumber, 1)).toISOString(),
  };
}

function addDays(iso: string, days: number): string {
  return addMinutes(iso, days * 24 * 60);
}

function firstField(row: JsonObject, fields: readonly string[]): unknown {
  for (const field of fields) {
    if (row[field] !== undefined) {
      return row[field];
    }
  }
  return undefined;
}

function aliasText(row: JsonObject, fields: readonly string[], label: string, max = 200): string {
  const value = firstField(row, fields);
  if (typeof value !== 'string' || value.trim() !== value || !value || value.length > max || /\p{Cc}/u.test(value)) {
    return fail('invalid_field', 'Invalid text in ' + label, 400);
  }
  return value;
}

function aliasKey(row: JsonObject, fields: readonly string[], label: string): string {
  const value = aliasText(row, fields, label, 72);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    return fail('invalid_field', 'Invalid identifier in ' + label, 400);
  }
  return value;
}

function readInstant(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Use a UTC ISO timestamp in ' + label, 400);
  }
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== value) {
    return fail('invalid_field', 'Use a UTC ISO timestamp in ' + label, 400);
  }
  return value;
}

function optionalInstant(row: JsonObject, fields: readonly string[], label: string): string | undefined {
  const value = firstField(row, fields);
  return value === undefined ? undefined : readInstant(value, label);
}

function optionalText(row: JsonObject, fields: readonly string[], label: string, max = 500): string | undefined {
  return firstField(row, fields) === undefined ? undefined : aliasText(row, fields, label, max);
}

/* ------------------------------------------------------------------ */
/* Lookups and custody timeline                                        */
/* ------------------------------------------------------------------ */

function paperAt(view: View, id: string, actor: Actor): PaperSlip {
  const slip = view.papers.get(id);
  if (!slip || slip.station !== actor.station) {
    return fail('not_found', 'Paper slip was not found at this station', 404);
  }
  return slip;
}

function paperByReceipt(view: View, station: string, receipt: string): PaperSlip | undefined {
  // A rejected slip may be followed by a fresh submission with the same paper
  // number; map iteration is insertion order, so the last match is the newest.
  let match: PaperSlip | undefined;
  for (const slip of view.papers.values()) {
    if (slip.station === station && slip.paperReceipt === receipt) {
      match = slip;
    }
  }
  return match;
}

interface CustodyReceiptMatch {
  readonly case: CaseRecord;
  readonly event: 'handover' | 'returnReceipt';
  readonly receipt: string;
  readonly at: string;
}

function locateCustodyReceipt(view: View, station: string, receipt: string): CustodyReceiptMatch | undefined {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    if (item.handover?.receipt === receipt) {
      return {case: item, event: 'handover', receipt, at: item.handover.at};
    }
    if (item.returnReceipt?.receipt === receipt) {
      return {case: item, event: 'returnReceipt', receipt, at: item.returnReceipt.at};
    }
  }
  return undefined;
}

function resolveAsset(view: View, actor: Actor, row: JsonObject): Asset {
  const idRaw = firstField(row, ['assetId', 'asset']);
  const serialRaw = firstField(row, ['serial', 'serialNumber', 'assetSerial', 'deviceSerial']);
  let asset: Asset | undefined;
  if (typeof idRaw === 'string') {
    asset = assetAt(view, aliasKey({id: idRaw}, ['id'], 'assetId'), actor);
  }
  if (serialRaw !== undefined) {
    const serial = typeof serialRaw === 'string'
      ? text({serial: serialRaw}, 'serial')
      : fail('invalid_field', 'Invalid serial', 400);
    const bySerial = [...view.assets.values()].find(
      candidate => candidate.station === actor.station && candidate.serial === serial,
    );
    if (!bySerial) {
      return fail('asset_not_found', 'No registered asset with that serial at this station', 404);
    }
    if (asset && asset.id !== bySerial.id) {
      return fail('paper_asset_mismatch', 'assetId and serial do not identify the same equipment', 422);
    }
    asset = bySerial;
  }
  if (!asset) {
    return fail('invalid_field', 'Provide assetId or serial for the paper slip', 400);
  }
  return asset;
}

function awaitingCases(view: View, station: string, assetId: string): CaseRecord[] {
  return [...view.cases.values()].filter(item =>
    item.station === station && item.hold?.assetId === assetId &&
    item.status === 'fitting' && item.fitting?.satisfactory === true && !item.handover,
  );
}

function buildMatches(
  view: View,
  station: string,
  asset: Asset,
  providedCaseId?: string,
): PaperMatch[] {
  const matches: PaperMatch[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== station || item.hold?.assetId !== asset.id) {
      continue;
    }
    let relation: PaperMatch['relation'] = 'asset-history';
    if (providedCaseId && item.id === providedCaseId) {
      relation = 'provided';
    } else if (item.status === 'fitting' && item.fitting?.satisfactory && !item.handover) {
      relation = 'awaiting-handover';
    } else if (item.handover?.receipt) {
      relation = 'event-receipt';
    }
    matches.push({
      caseId: item.id,
      status: item.status,
      relation,
      fittingAt: item.fitting?.at,
      fittingSatisfactory: item.fitting?.satisfactory,
      handoverReceipt: item.handover?.receipt,
      handoverAt: item.handover?.at,
      returnReceipt: item.returnReceipt?.receipt,
      returnedAt: item.returnReceipt?.at,
    });
  }
  return matches.sort((left, right) =>
    (right.handoverAt ?? right.fittingAt ?? '').localeCompare(left.handoverAt ?? left.fittingAt ?? '') ||
    left.caseId.localeCompare(right.caseId));
}

interface Segment {
  readonly caseId: string;
  readonly receipt: string;
  readonly start: string;
  readonly end: string | null;
}

function caseSegments(view: View, station: string, assetId: string): Segment[] {
  const segments: Segment[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== station || item.hold?.assetId !== assetId || !item.handover) {
      continue;
    }
    segments.push({
      caseId: item.id,
      receipt: item.handover.receipt,
      start: item.handover.at,
      end: item.returnReceipt?.at ?? null,
    });
  }
  return segments;
}

function coversPoint(segment: Segment, at: string): boolean {
  const stamp = Date.parse(at);
  const start = Date.parse(segment.start);
  const end = segment.end === null ? Number.POSITIVE_INFINITY : Date.parse(segment.end);
  return start <= stamp && stamp < end;
}

function overlappingSegment(
  segments: readonly Segment[],
  at: string,
  excludeCaseId?: string,
): Segment | undefined {
  return segments.find(segment => segment.caseId !== excludeCaseId && coversPoint(segment, at));
}

function segmentsOverlap(left: Segment, right: Segment): boolean {
  const leftEnd = left.end === null ? Number.POSITIVE_INFINITY : Date.parse(left.end);
  const rightEnd = right.end === null ? Number.POSITIVE_INFINITY : Date.parse(right.end);
  return Date.parse(left.start) < rightEnd && Date.parse(right.start) < leftEnd;
}

function correctionOverlap(
  view: View,
  station: string,
  assetId: string,
  target: CustodyReceiptMatch,
  newAt: string,
): Segment | undefined {
  const segments = caseSegments(view, station, assetId);
  // A case owns at most one custody segment; a return-receipt correction still
  // moves the end of that same segment.
  const targetSegment = segments.find(segment => segment.caseId === target.case.id);
  if (!targetSegment) {
    return undefined;
  }
  const adjusted: Segment = target.event === 'handover'
    ? {...targetSegment, start: newAt}
    : {...targetSegment, end: newAt};
  return segments.find(segment =>
    segment.caseId !== target.case.id && segmentsOverlap(adjusted, segment));
}

interface IssueInput {
  readonly actor: Actor;
  readonly asset: Asset;
  readonly docKind: PaperDocKind;
  readonly occurredAt: string;
  readonly caseItem?: CaseRecord;
  readonly target?: CustodyReceiptMatch;
}

function detectIssues(view: View, input: IssueInput): string[] {
  const issues = new Set<string>();
  const {actor, asset, docKind, occurredAt, caseItem, target} = input;
  if (docKind === 'handover' && caseItem?.fitting && occurredAt < caseItem.fitting.at) {
    issues.add('before_fitting');
  }
  if (docKind === 'return' && caseItem?.handover && occurredAt < caseItem.handover.at) {
    issues.add('return_before_handover');
  }
  if (target?.event === 'handover' && target.case.returnReceipt && occurredAt > target.case.returnReceipt.at) {
    issues.add('handover_after_return');
  }
  const overlap = overlappingSegment(
    caseSegments(view, actor.station, asset.id),
    occurredAt,
    target?.case.id,
  );
  if (overlap) {
    issues.add('custody_overlap');
  }
  return [...issues].sort();
}

/* ------------------------------------------------------------------ */
/* Month deltas shared by confirmations and difference records         */
/* ------------------------------------------------------------------ */

class DeltaBook {
  private readonly rows = new Map<string, MonthDelta>();

  add(month: string, metric: DifferenceMetricName, delta: number): void {
    if (delta === 0) {
      return;
    }
    const range = monthRange(month);
    const key = month + '|' + metric;
    const existing = this.rows.get(key);
    if (existing) {
      const merged = existing.delta + delta;
      if (merged === 0) {
        this.rows.delete(key);
      } else {
        this.rows.set(key, {...existing, delta: merged});
      }
    } else {
      this.rows.set(key, {month, from: range.from, until: range.until, metric, delta});
    }
  }

  values(): MonthDelta[] {
    return [...this.rows.values()].sort((left, right) =>
      left.month.localeCompare(right.month) || left.metric.localeCompare(right.metric));
  }
}

function handoverAddDeltas(at: string, late: boolean, sign: 1 | -1): MonthDelta[] {
  const book = new DeltaBook();
  book.add(monthKey(at), 'handedOver', sign);
  if (late) {
    book.add(monthKey(at), 'handedOverLate', sign);
  }
  return book.values();
}

function returnAddDeltas(at: string, sign: 1 | -1): MonthDelta[] {
  const book = new DeltaBook();
  book.add(monthKey(at), 'returned', sign);
  return book.values();
}

function moveDeltas(
  metric: 'handedOver' | 'returned',
  oldAt: string,
  newAt: string,
  oldLate: boolean,
  newLate: boolean,
): MonthDelta[] {
  const book = new DeltaBook();
  if (metric === 'handedOver') {
    book.add(monthKey(oldAt), 'handedOver', -1);
    book.add(monthKey(newAt), 'handedOver', 1);
    if (oldLate) {
      book.add(monthKey(oldAt), 'handedOverLate', -1);
    }
    if (newLate) {
      book.add(monthKey(newAt), 'handedOverLate', 1);
    }
  } else {
    book.add(monthKey(oldAt), 'returned', -1);
    book.add(monthKey(newAt), 'returned', 1);
  }
  return book.values();
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

export interface PaperCommandResult extends Result {
  readonly paperId: string;
  readonly issues?: readonly string[];
  readonly flagged?: boolean;
  readonly detected?: PaperSlip['detected'];
  readonly confirmationId?: string;
  readonly effect?: PaperSlip['effect'];
  readonly monthDeltas?: readonly MonthDelta[];
  readonly differenceIds?: readonly string[];
  readonly publicationId?: string;
  readonly month?: string;
}

export function submitPaperSlip(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch', 'supervisor');
  const id = firstField(row, ['id']) === undefined
    ? 'paper-' + randomUUID().replaceAll('-', '').slice(0, 24)
    : aliasKey(row, ['id'], 'id');
  if (view.papers.has(id)) {
    return fail('duplicate_id', 'Paper slip identifier already exists');
  }
  const paperReceipt = aliasKey(
    row,
    ['paperReceipt', 'receipt', 'paperNo', 'paperNumber', 'slipNo', 'slipNumber', 'paperSlip'],
    'paperReceipt',
  );
  const prior = paperByReceipt(view, cx.actor.station, paperReceipt);
  if (prior && prior.status !== 'rejected') {
    return fail('paper_receipt_exists',
      'Paper receipt ' + paperReceipt + ' is already registered as ' + prior.status + ' slip ' + prior.id);
  }
  const docKindInput = firstField(row, ['docKind', 'documentKind', 'type']);
  const docKind: PaperDocKind = docKindInput === undefined
    ? 'handover'
    : choice({value: docKindInput}, 'value', paperDocKinds);
  const occurredAt = readInstant(
    firstField(row, ['occurredAt', 'at', 'actualAt', 'actualTime', 'handedOverAt', 'handoverAt', 'eventAt']),
    'occurredAt',
  );
  const dueAt = optionalInstant(row, ['dueAt', 'dueDate', 'returnDueAt'], 'dueAt');
  if (dueAt && dueAt <= occurredAt) {
    return fail('invalid_time', 'Due date must be after the actual occurrence time', 422);
  }
  const note = optionalText(row, ['note', 'remarks'], 'note', 500);
  const evidence = optionalText(row, ['evidence', 'proof'], 'evidence', 500);
  const asset = resolveAsset(view, cx.actor, row);
  const providedCaseId = optionalText(row, ['caseId', 'applicationId'], 'caseId', 72) === undefined
    ? undefined
    : aliasKey(row, ['caseId', 'applicationId'], 'caseId');
  if (providedCaseId) {
    const linked = view.cases.get(providedCaseId);
    if (!linked || linked.station !== cx.actor.station) {
      return fail('not_found', 'Case was not found at this station', 404);
    }
    if (linked.hold?.assetId && linked.hold.assetId !== asset.id) {
      return fail('paper_case_asset_mismatch', 'The application is linked to different equipment', 422);
    }
  }
  const custodyMatch = locateCustodyReceipt(view, cx.actor.station, paperReceipt);
  const detected: PaperSlip['detected'] = custodyMatch ? 'correction' : 'backfill';
  const target = custodyMatch ? {
    caseId: custodyMatch.case.id,
    event: custodyMatch.event,
    receipt: custodyMatch.receipt,
    previousAt: custodyMatch.at,
  } : undefined;
  const caseForChecks = providedCaseId
    ? view.cases.get(providedCaseId)
    : custodyMatch?.case;
  const issues = detectIssues(view, {
    actor: cx.actor, asset, docKind, occurredAt, caseItem: caseForChecks, target: custodyMatch,
  });
  const matches = buildMatches(view, cx.actor.station, asset, providedCaseId ?? custodyMatch?.case.id);
  const autoCase = awaitingCases(view, cx.actor.station, asset.id);
  const caseId = providedCaseId
    ?? custodyMatch?.case.id
    ?? (autoCase.length === 1 ? autoCase[0]?.id : undefined);
  const slip: PaperSlip = {
    id,
    station: cx.actor.station,
    paperReceipt,
    docKind,
    status: 'pending',
    version: 1,
    submittedBy: cx.actor.id,
    submittedAt: cx.now,
    claimedOccurredAt: occurredAt,
    occurredAt,
    serial: asset.serial,
    assetId: asset.id,
    caseId,
    dueAt,
    note,
    evidence,
    issues,
    flagged: issues.length > 0,
    matches,
    detected,
    target,
  };
  const result: PaperCommandResult = {
    id, version: 1, status: 'pending', paperId: id, issues, flagged: issues.length > 0, detected,
  };
  return makePending(result, [{kind: 'paper', value: slip}], [
    makeAudit(cx, 'paper-slip-submitted', {
      paperId: id, assetId: asset.id, caseId, paperReceipt, docKind, reason: note,
    }),
  ]);
}

function locateSlip(view: View, actor: Actor, row: JsonObject): PaperSlip {
  const idRaw = firstField(row, ['paperId', 'id']);
  if (typeof idRaw === 'string') {
    return paperAt(view, aliasKey({paperId: idRaw}, ['paperId'], 'paperId'), actor);
  }
  const receiptRaw = firstField(row, ['paperReceipt', 'receipt']);
  if (typeof receiptRaw === 'string') {
    const receipt = aliasKey(row, ['paperReceipt', 'receipt'], 'paperReceipt');
    const slip = paperByReceipt(view, actor.station, receipt);
    if (!slip) {
      return fail('not_found', 'Paper slip was not found at this station', 404);
    }
    return slip;
  }
  return fail('invalid_field', 'Provide paperId or paperReceipt to review a paper slip', 400);
}

function expectedVersion(row: JsonObject): number | undefined {
  const raw = firstField(row, ['paperVersion', 'version']);
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    return fail('invalid_field', 'Invalid paperVersion', 400);
  }
  return raw;
}

function normalizeDecision(value: unknown): 'confirm' | 'reject' {
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Invalid review decision', 400);
  }
  const normalized = value.trim().toLowerCase();
  if (['confirm', 'confirmed', 'approve', 'approved', 'accept', 'accepted', 'verify', 'verified', 'ok', 'pass', 'passed'].includes(normalized)) {
    return 'confirm';
  }
  if (['reject', 'rejected', 'decline', 'declined', 'refuse', 'refused', 'cancel', 'cancelled'].includes(normalized)) {
    return 'reject';
  }
  return fail('invalid_field', 'Unsupported review decision: ' + value, 400);
}

function confirmResultBase(
  confirmationId: string,
  slip: PaperSlip,
  effect: PaperSlip['effect'],
  deltas: readonly MonthDelta[],
  differenceIds: readonly string[],
): PaperCommandResult {
  return {
    id: confirmationId, version: 1, status: 'confirmed',
    paperId: slip.id, confirmationId, effect, monthDeltas: deltas, differenceIds,
  };
}

export function confirmPaperSlip(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const decisionRaw = firstField(row, ['decision', 'action']);
  const decision = decisionRaw === undefined
    ? 'confirm'
    : normalizeDecision(decisionRaw);
  const slip = locateSlip(view, cx.actor, row);
  const version = expectedVersion(row);
  if (version !== undefined && slip.version !== version) {
    return fail('stale_version', 'Read the latest paper slip before reviewing it');
  }
  if (slip.status !== 'pending') {
    return fail('paper_state', 'Paper slip ' + slip.id + ' is already ' + slip.status);
  }
  const reason = optionalText(row, ['reason', 'note', 'comment', 'reviewNote'], 'reason', 500)
    ?? 'Supervisor verified the paper slip against the equipment, application and fitting history';

  if (decision === 'reject') {
    const reviewed: PaperSlip = {
      ...slip,
      version: slip.version + 1,
      status: 'rejected',
      review: {decision: 'rejected', by: cx.actor.id, at: cx.now, reason},
    };
    const result: PaperCommandResult = {
      id: slip.id, version: reviewed.version, status: 'rejected', paperId: slip.id,
    };
    return makePending(result, [{kind: 'paper', value: reviewed}], [
      makeAudit(cx, 'paper-slip-rejected', {
        paperId: slip.id, assetId: slip.assetId, caseId: slip.caseId,
        paperReceipt: slip.paperReceipt, docKind: slip.docKind, reason,
      }),
    ]);
  }

  const effectiveAt = optionalInstant(row, ['occurredAt', 'at', 'actualAt'], 'occurredAt') ?? slip.occurredAt;
  const requestedDue = optionalInstant(row, ['dueAt', 'dueDate'], 'dueAt');
  const effectiveDue = requestedDue ?? slip.dueAt;
  if (effectiveDue && effectiveDue <= effectiveAt) {
    return fail('invalid_time', 'Due date must be after the occurrence time', 422);
  }
  const overrideCaseId = optionalText(row, ['caseId'], 'caseId', 72) === undefined
    ? undefined
    : aliasKey(row, ['caseId'], 'caseId');
  const evidence = optionalText(row, ['evidence', 'proof'], 'evidence', 500) ?? slip.evidence;
  const asset = view.assets.get(slip.assetId);
  if (!asset || asset.station !== cx.actor.station) {
    return fail('not_found', 'Linked asset was not found at this station', 404);
  }
  if (asset.serial !== slip.serial) {
    return fail('paper_state', 'The equipment serial changed after the slip was submitted', 409);
  }

  const confirmationId = 'conf-' + randomUUID().replaceAll('-', '').slice(0, 20);
  const publicationByMonth = new Map<string, MonthlyPublication>();
  for (const publication of view.publications.values()) {
    if (publication.station === cx.actor.station) {
      publicationByMonth.set(publication.month, publication);
    }
  }

  const changes: Change[] = [];
  const differences: ReportDifference[] = [];
  let updatedSlip: PaperSlip;
  let confirmation: PaperConfirmation;
  let deltas: MonthDelta[];
  let fact: PaperFact;
  let effect: PaperSlip['effect'];

  const receiptMatch = locateCustodyReceipt(view, cx.actor.station, slip.paperReceipt);

  if (receiptMatch) {
    /* ---- Correction of an event already recorded in a case ---- */
    const target = receiptMatch;
    const targetDoc: PaperDocKind = target.event === 'handover' ? 'handover' : 'return';
    if (slip.docKind !== targetDoc) {
      return fail('paper_receipt_kind',
        'This paper document is a ' + slip.docKind + ' slip but the receipt is recorded as a ' + targetDoc, 422);
    }
    const oldAt = target.at;
    const linkedCase = target.case;
    if (target.event === 'handover') {
      if (linkedCase.fitting && effectiveAt < linkedCase.fitting.at) {
        return fail('ordering_conflict', 'The confirmed handover time predates the effective fitting', 409);
      }
      if (linkedCase.returnReceipt && effectiveAt > linkedCase.returnReceipt.at) {
        return fail('ordering_conflict', 'A handover cannot be timed after the recorded return', 409);
      }
    } else if (linkedCase.handover && effectiveAt < linkedCase.handover.at) {
      return fail('ordering_conflict', 'The confirmed return time predates the handover', 409);
    }
    const overlap = correctionOverlap(view, cx.actor.station, asset.id, target, effectiveAt);
    if (overlap) {
      return fail('custody_overlap',
        'The corrected time overlaps another custody segment of ' + asset.serial + ' (' + overlap.caseId + ')', 409);
    }
    const oldLate = target.event === 'handover' && oldAt > linkedCase.targetAt;
    const newLate = target.event === 'handover' && effectiveAt > linkedCase.targetAt;
    deltas = moveDeltas(target.event === 'handover' ? 'handedOver' : 'returned', oldAt, effectiveAt, oldLate, newLate);

    let revisedCase: CaseRecord = {...linkedCase, version: linkedCase.version + 1};
    if (target.event === 'handover') {
      const handover = linkedCase.handover;
      if (!handover) {
        return fail('paper_state', 'Handover record disappeared', 409);
      }
      revisedCase = {
        ...revisedCase,
        handover: {
          ...handover,
          at: effectiveAt,
          ...(effectiveDue ? {dueAt: effectiveDue} : {}),
        },
      };
    } else {
      const returnReceipt = linkedCase.returnReceipt;
      if (!returnReceipt) {
        return fail('paper_state', 'Return record disappeared', 409);
      }
      revisedCase = {...revisedCase, returnReceipt: {...returnReceipt, at: effectiveAt}};
    }
    changes.push({kind: 'case', value: revisedCase});
    effect = 'time-correction';
    fact = {
      docKind: slip.docKind, assetId: asset.id, serial: asset.serial, caseId: linkedCase.id,
      occurredAt: effectiveAt, dueAt: effectiveDue, previousAt: oldAt, effect,
    };
    updatedSlip = {
      ...slip,
      version: slip.version + 1,
      status: 'confirmed',
      occurredAt: effectiveAt,
      dueAt: effectiveDue ?? slip.dueAt,
      caseId: linkedCase.id,
      effect,
      countedVia: 'case-event',
      review: {
        decision: 'confirmed', by: cx.actor.id, at: cx.now, reason, confirmationId,
        occurredAt: effectiveAt, dueAt: effectiveDue,
      },
    };
  } else {
    /* ---- New paper fact: backfill ---- */
    let targetCase: CaseRecord | undefined;
    const caseId = overrideCaseId ?? slip.caseId;
    if (caseId) {
      targetCase = caseAt(view, caseId, cx.actor);
      if (targetCase.hold?.assetId && targetCase.hold.assetId !== asset.id) {
        return fail('paper_case_asset_mismatch', 'The application is linked to different equipment', 422);
      }
    }
    const awaiting = awaitingCases(view, cx.actor.station, asset.id);
    const liveCase = targetCase &&
      targetCase.status === 'fitting' && targetCase.fitting?.satisfactory === true &&
      !targetCase.handover && targetCase.hold?.assetId === asset.id
      ? targetCase
      : (!targetCase && awaiting.length === 1 ? awaiting[0] : undefined);

    if (liveCase) {
      /* Path B: the paper handover completes the still-open current loan. */
      const fitting = liveCase.fitting;
      if (!fitting) {
        return fail('case_state', 'The matched case has no satisfactory fitting', 409);
      }
      if (effectiveAt < fitting.at) {
        return fail('before_fitting',
          'The handover time ' + effectiveAt + ' predates the effective fitting at ' + fitting.at, 409);
      }
      const overlap = overlappingSegment(caseSegments(view, cx.actor.station, asset.id), effectiveAt);
      if (overlap) {
        return fail('custody_overlap',
          'The handover time overlaps another custody segment of ' + asset.serial + ' (' + overlap.caseId + ')', 409);
      }
      const due = effectiveDue ?? slip.dueAt ?? addDays(effectiveAt, 14);
      if (due <= effectiveAt) {
        return fail('invalid_time', 'Due date must be after the occurrence time', 422);
      }
      const revisedCase: CaseRecord = {
        ...liveCase,
        version: liveCase.version + 1,
        status: 'on-loan',
        handover: {officer: slip.submittedBy, at: effectiveAt, dueAt: due, receipt: slip.paperReceipt},
      };
      const revisedAsset: Asset = {...asset, version: asset.version + 1, status: 'on-loan'};
      changes.push({kind: 'case', value: revisedCase});
      changes.push({kind: 'asset', value: revisedAsset});
      deltas = handoverAddDeltas(effectiveAt, effectiveAt > liveCase.targetAt, 1);
      effect = 'live-loan';
      fact = {
        docKind: 'handover', assetId: asset.id, serial: asset.serial, caseId: liveCase.id,
        occurredAt: effectiveAt, dueAt: due, effect,
      };
      updatedSlip = {
        ...slip,
        version: slip.version + 1,
        status: 'confirmed',
        occurredAt: effectiveAt,
        dueAt: due,
        caseId: liveCase.id,
        effect,
        countedVia: 'case-event',
        review: {
          decision: 'confirmed', by: cx.actor.id, at: cx.now, reason, confirmationId,
          occurredAt: effectiveAt, dueAt: due,
        },
      };
    } else {
      /* Path C: a historical loan that no longer owns the live arrangement. */
      if (targetCase) {
        if (slip.docKind === 'handover' && targetCase.fitting && effectiveAt < targetCase.fitting.at) {
          return fail('before_fitting',
            'The handover time predates the effective fitting of case ' + targetCase.id, 409);
        }
        if (slip.docKind === 'return' && targetCase.handover && effectiveAt < targetCase.handover.at) {
          return fail('return_before_handover', 'The return time predates the handover', 409);
        }
      }
      const overlap = overlappingSegment(caseSegments(view, cx.actor.station, asset.id), effectiveAt);
      if (overlap) {
        return fail('custody_overlap',
          'The paper fact overlaps an existing custody segment of ' + asset.serial + ' (' + overlap.caseId + ')', 409);
      }
      deltas = slip.docKind === 'handover'
        ? handoverAddDeltas(effectiveAt, Boolean(targetCase && effectiveAt > targetCase.targetAt), 1)
        : returnAddDeltas(effectiveAt, 1);
      effect = 'historical';
      fact = {
        docKind: slip.docKind, assetId: asset.id, serial: asset.serial,
        caseId: targetCase?.id ?? caseId, occurredAt: effectiveAt,
        dueAt: effectiveDue ?? slip.dueAt, effect,
      };
      updatedSlip = {
        ...slip,
        version: slip.version + 1,
        status: 'confirmed',
        occurredAt: effectiveAt,
        dueAt: effectiveDue ?? slip.dueAt,
        caseId: targetCase?.id ?? slip.caseId,
        effect,
        countedVia: 'paper-fact',
        review: {
          decision: 'confirmed', by: cx.actor.id, at: cx.now, reason, confirmationId,
          occurredAt: effectiveAt, dueAt: effectiveDue,
        },
      };
    }
  }

  for (const delta of deltas) {
    const id = 'diff-' + confirmationId + '-' + delta.month + '-' + delta.metric;
    const publication = publicationByMonth.get(delta.month);
    const difference: ReportDifference = {
      id,
      station: cx.actor.station,
      version: 1,
      confirmationId,
      paperId: slip.id,
      paperReceipt: slip.paperReceipt,
      publicationId: publication?.id,
      month: delta.month,
      from: delta.from,
      until: delta.until,
      metric: delta.metric as DifferenceMetricName,
      delta: delta.delta,
      at: cx.now,
      actor: cx.actor.id,
      reason,
    };
    differences.push(difference);
    changes.push({kind: 'difference', value: difference});
  }

  confirmation = {
    id: confirmationId,
    station: cx.actor.station,
    version: 1,
    paperId: slip.id,
    paperReceipt: slip.paperReceipt,
    docKind: slip.docKind,
    decision: 'confirmed',
    kind: slip.detected,
    at: cx.now,
    actor: cx.actor.id,
    reason,
    evidence,
    fact,
    monthDeltas: deltas,
  };
  changes.push({kind: 'confirmation', value: confirmation});
  changes.push({kind: 'paper', value: updatedSlip});

  const result = confirmResultBase(confirmationId, slip, effect, deltas, differences.map(item => item.id));
  return makePending(result, changes, [
    makeAudit(cx, 'paper-slip-confirmed', {
      confirmationId, paperId: slip.id, assetId: asset.id,
      caseId: updatedSlip.caseId, paperReceipt: slip.paperReceipt, docKind: slip.docKind, reason,
    }),
  ]);
}

export function rejectPaperSlip(view: View, cx: CommandContext, row: JsonObject): Pending {
  return confirmPaperSlip(view, cx, {...row, decision: 'reject'});
}

/* ------------------------------------------------------------------ */
/* Monthly publication                                                 */
/* ------------------------------------------------------------------ */

export function publishMonthlyReport(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const monthRaw = firstField(row, ['month', 'monthKey']);
  let month: string;
  if (typeof monthRaw === 'string') {
    month = monthRaw;
  } else {
    const from = optionalInstant(row, ['from'], 'from');
    if (!from) {
      return fail('invalid_field', 'Provide month as YYYY-MM or a from timestamp', 400);
    }
    month = monthKey(from);
  }
  const range = monthRange(month);
  const fromRaw = firstField(row, ['from']);
  if (typeof fromRaw === 'string' && readInstant(fromRaw, 'from') !== range.from) {
    return fail('invalid_interval', 'A monthly publication must cover exactly one calendar month', 422);
  }
  const untilRaw = firstField(row, ['until']);
  if (typeof untilRaw === 'string' && readInstant(untilRaw, 'until') !== range.until) {
    return fail('invalid_interval', 'A monthly publication must cover exactly one calendar month', 422);
  }
  const existing = [...view.publications.values()].find(
    publication => publication.station === cx.actor.station && publication.month === month,
  );
  if (existing) {
    return fail('publication_exists',
      'Month ' + month + ' was already published as ' + existing.id + '; confirmed changes are tracked as differences', 409);
  }
  const id = firstField(row, ['id', 'publicationId']) === undefined
    ? 'pub-' + cx.actor.station + '-' + month
    : aliasKey(row, ['id', 'publicationId'], 'id');
  if (view.publications.has(id)) {
    return fail('duplicate_id', 'Publication identifier already exists');
  }
  const note = optionalText(row, ['note', 'reason'], 'note', 500);
  const report = buildActivity(view, cx.actor, range);
  const publication: MonthlyPublication = {
    id,
    station: cx.actor.station,
    version: 1,
    month,
    from: range.from,
    until: range.until,
    publishedAt: cx.now,
    publishedBy: cx.actor.id,
    sequence: view.sequence,
    note,
    report,
  };
  const result: PaperCommandResult = {
    id, version: 1, status: 'published', paperId: id, publicationId: id, month,
  };
  return makePending(result, [{kind: 'publication', value: publication}], [
    makeAudit(cx, 'monthly-report-published', {publicationId: id, month, reason: note}),
  ]);
}

/* ------------------------------------------------------------------ */
/* Queries                                                             */
/* ------------------------------------------------------------------ */

export interface PaperListFilters {
  readonly status?: string;
  readonly docKind?: string;
  readonly month?: string;
  readonly receipt?: string;
}

export function paperDesk(view: View, actor: Actor, filters: PaperListFilters = {}) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  let items = [...view.papers.values()].filter(slip => slip.station === actor.station);
  if (filters.status) {
    items = items.filter(slip => slip.status === filters.status);
  }
  if (filters.docKind) {
    items = items.filter(slip => slip.docKind === filters.docKind);
  }
  if (filters.month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(filters.month)) {
      return fail('invalid_month', 'Use a YYYY-MM month', 400);
    }
    items = items.filter(slip => monthKey(slip.occurredAt) === filters.month);
  }
  if (filters.receipt) {
    items = items.filter(slip => slip.paperReceipt === filters.receipt);
  }
  items.sort((left, right) =>
    right.submittedAt.localeCompare(left.submittedAt) || right.id.localeCompare(left.id));
  return {
    sequence: view.sequence,
    station: actor.station,
    items: items.map(slip => ({
      id: slip.id,
      paperReceipt: slip.paperReceipt,
      docKind: slip.docKind,
      status: slip.status,
      version: slip.version,
      submittedBy: slip.submittedBy,
      submittedAt: slip.submittedAt,
      claimedOccurredAt: slip.claimedOccurredAt,
      occurredAt: slip.occurredAt,
      serial: slip.serial,
      assetId: slip.assetId,
      caseId: slip.caseId,
      dueAt: slip.dueAt,
      issues: slip.issues,
      flagged: slip.flagged,
      detected: slip.detected,
      effect: slip.effect,
      countedVia: slip.countedVia,
      confirmationId: slip.review?.confirmationId,
      matchCount: slip.matches.length,
    })),
  };
}

export function paperDetail(view: View, actor: Actor, id: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const slip = paperAt(view, id, actor);
  const confirmation = slip.review?.confirmationId ? view.confirmations.get(slip.review.confirmationId) : undefined;
  const differences = [...view.differences.values()].filter(difference =>
    difference.station === actor.station && difference.paperId === slip.id);
  return {sequence: view.sequence, ...slip, slip, matches: slip.matches, confirmation: confirmation ?? null, differences};
}

export function listPublications(view: View, actor: Actor) {
  assertRole(actor, 'supervisor');
  const differences = [...view.differences.values()].filter(difference => difference.station === actor.station);
  const items = [...view.publications.values()]
    .filter(publication => publication.station === actor.station)
    .sort((left, right) => right.month.localeCompare(left.month) || right.publishedAt.localeCompare(left.publishedAt))
    .map(publication => {
      const linked = differences.filter(difference => difference.publicationId === publication.id);
      return {
        id: publication.id,
        month: publication.month,
        from: publication.from,
        until: publication.until,
        publishedAt: publication.publishedAt,
        publishedBy: publication.publishedBy,
        sequence: publication.sequence,
        note: publication.note,
        differenceCount: linked.length,
        netDelta: linked.reduce((total, difference) => total + difference.delta, 0),
      };
    });
  return {sequence: view.sequence, station: actor.station, items};
}

export function publicationDetail(view: View, actor: Actor, id: string) {
  assertRole(actor, 'supervisor');
  const publication = view.publications.get(id);
  if (!publication || publication.station !== actor.station) {
    return fail('not_found', 'Monthly publication was not found at this station', 404);
  }
  const differences = [...view.differences.values()]
    .filter(difference => difference.station === actor.station && difference.publicationId === publication.id)
    .sort((left, right) => left.month.localeCompare(right.month) || left.metric.localeCompare(right.metric) || left.id.localeCompare(right.id));
  const current = buildActivity(view, actor, {from: publication.from, until: publication.until});
  return {
    ...publication,
    sequence: view.sequence,
    publication,
    /** The frozen published original: publication.report is never mutated. */
    report: publication.report,
    original: publication.report,
    differences,
    /** Recomputed truth after all confirmed differences. */
    current,
  };
}

export interface DifferenceFilters {
  readonly month?: string;
  readonly publicationId?: string;
  readonly confirmationId?: string;
  readonly paperReceipt?: string;
}

export function listDifferences(view: View, actor: Actor, filters: DifferenceFilters = {}) {
  assertRole(actor, 'supervisor');
  let items = [...view.differences.values()].filter(difference => difference.station === actor.station);
  if (filters.month) {
    items = items.filter(difference => difference.month === filters.month);
  }
  if (filters.publicationId) {
    items = items.filter(difference => difference.publicationId === filters.publicationId);
  }
  if (filters.confirmationId) {
    items = items.filter(difference => difference.confirmationId === filters.confirmationId);
  }
  if (filters.paperReceipt) {
    items = items.filter(difference => difference.paperReceipt === filters.paperReceipt);
  }
  items.sort((left, right) =>
    left.month.localeCompare(right.month) || left.metric.localeCompare(right.metric) ||
    left.at.localeCompare(right.at) || left.id.localeCompare(right.id));
  return {
    sequence: view.sequence,
    station: actor.station,
    items: items.map(difference => ({
      ...difference,
      confirmation: view.confirmations.get(difference.confirmationId) ?? null,
    })),
  };
}

export function confirmationDetail(view: View, actor: Actor, id: string) {
  assertRole(actor, 'supervisor');
  const confirmation = view.confirmations.get(id);
  if (!confirmation || confirmation.station !== actor.station) {
    return fail('not_found', 'Confirmation record was not found at this station', 404);
  }
  const differences = [...view.differences.values()]
    .filter(difference => difference.station === actor.station && difference.confirmationId === id)
    .sort((left, right) => left.month.localeCompare(right.month) || left.metric.localeCompare(right.metric));
  return {sequence: view.sequence, ...confirmation, confirmation, differences};
}

export function listConfirmations(view: View, actor: Actor, filters: DifferenceFilters = {}) {
  assertRole(actor, 'supervisor');
  let items = [...view.confirmations.values()].filter(confirmation => confirmation.station === actor.station);
  if (filters.confirmationId) {
    items = items.filter(confirmation => confirmation.id === filters.confirmationId);
  }
  if (filters.paperReceipt) {
    items = items.filter(confirmation => confirmation.paperReceipt === filters.paperReceipt);
  }
  items.sort((left, right) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id));
  return {sequence: view.sequence, station: actor.station, items};
}

export {differenceMetrics};

/* ------------------------------------------------------------------ */
/* Compatibility aliases for command and module callers                */
/* ------------------------------------------------------------------ */

export const registerPaperHandover = submitPaperSlip;
export const submitPaperHandover = submitPaperSlip;
export const backfillPaperHandover = submitPaperSlip;
export const recordPaperHandover = submitPaperSlip;
export const createPaperSlip = submitPaperSlip;
export const addPaperSlip = submitPaperSlip;
export const registerPaperSlip = submitPaperSlip;
export const reportPaperSlip = submitPaperSlip;
export const submitPaperReceipt = submitPaperSlip;
export const registerPaperReceipt = submitPaperSlip;
export const filePaperSlip = submitPaperSlip;
export const paperBackfill = submitPaperSlip;

export const verifyPaperSlip = confirmPaperSlip;
export const reviewPaperSlip = confirmPaperSlip;
export const approvePaperSlip = confirmPaperSlip;
export const checkPaperSlip = confirmPaperSlip;
export const auditPaperSlip = confirmPaperSlip;
export const verifyPaperHandover = confirmPaperSlip;
export const confirmPaperHandover = confirmPaperSlip;
export const reviewPaperHandover = confirmPaperSlip;
export const approvePaperHandover = confirmPaperSlip;
export const checkPaperHandover = confirmPaperSlip;
export const confirmPaperBackfill = confirmPaperSlip;
export const rejectPaperHandover = rejectPaperSlip;

export const publishMonthly = publishMonthlyReport;
export const publishMonth = publishMonthlyReport;
export const publishMonthReport = publishMonthlyReport;
export const publishReport = publishMonthlyReport;
export const publishMonthlyActivity = publishMonthlyReport;
export const releaseMonthlyReport = publishMonthlyReport;
export const publishActivityReport = publishMonthlyReport;
export const closeMonthlyReport = publishMonthlyReport;

export const listPaperSlips = paperDesk;
export const getPaperSlip = paperDetail;
export const listMonthlyPublications = listPublications;
export const getMonthlyPublication = publicationDetail;
export const listReportDifferences = listDifferences;
export const getConfirmation = confirmationDetail;
