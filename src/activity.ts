import type {
  Actor, ActivityReportData, CaseRecord, EquipmentKind, KindActivityTotals,
} from './contracts.js';
import {equipmentKinds} from './contracts.js';
import type {TraceEntry, View} from './state.js';

export interface Range {
  readonly from: string;
  readonly until: string;
}

function during(stamp: string | undefined, range: Range): boolean {
  return typeof stamp === 'string' && range.from <= stamp && stamp < range.until;
}

function active(item: CaseRecord): boolean {
  return item.status !== 'closed' && item.status !== 'cancelled';
}

type KindTotals = KindActivityTotals;

function newKind(kind: EquipmentKind): KindTotals {
  return {
    kind, opened: 0, completedFitting: 0, satisfactoryFitting: 0, handedOver: 0,
    handedOverLate: 0, returned: 0, closed: 0, redirectedIn: 0, redirectedOut: 0,
    active: 0, overdue: 0,
  };
}

function byAction(rows: readonly TraceEntry[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    totals.set(row.action, (totals.get(row.action) ?? 0) + 1);
  }
  return totals;
}

const auditCountActions = new Set([
  'case-opened', 'return-cleared', 'case-cancelled', 'case-redirected', 'redirected-case-received',
]);

function kindForAudit(
  view: View,
  event: TraceEntry,
  getSnapshot: ((sequence: number) => View) | undefined,
): EquipmentKind | undefined {
  const id = event.metadata.caseId;
  if (!id) {
    return undefined;
  }
  const current = view.cases.get(id);
  if (current) {
    return current.requestedKind;
  }
  const snapshot = getSnapshot?.(event.sequence);
  return snapshot?.cases.get(id)?.requestedKind;
}

/**
 * Builds the activity report for one view. Custody counts (handed over and
 * returned) are attributed by the actual custody timestamp on the record, so
 * paper backfills and confirmed time corrections land in their real month.
 * Paper facts that never became case events are added from the paper ledger.
 */
export function buildActivity(
  view: View,
  actor: Actor,
  range: Range,
  getSnapshot?: (sequence: number) => View,
): ActivityReportData {
  const relevant = view.audits.filter(event => event.station === actor.station && during(event.at, range));
  const totals = new Map(equipmentKinds.map(kind => [kind, newKind(kind)]));
  for (const event of relevant) {
    if (event.action === 'fitting-registered') {
      const kind = kindForAudit(view, event, getSnapshot);
      const row = kind ? totals.get(kind) : undefined;
      if (!row) {
        continue;
      }
      row.completedFitting += 1;
      const satisfactory = typeof event.metadata.satisfactory === 'boolean'
        ? event.metadata.satisfactory
        : getSnapshot?.(event.sequence).cases.get(event.metadata.caseId ?? '')?.fitting?.satisfactory === true;
      row.satisfactoryFitting += Number(satisfactory);
      continue;
    }
    if (!auditCountActions.has(event.action)) {
      continue;
    }
    const kind = kindForAudit(view, event, getSnapshot);
    const row = kind ? totals.get(kind) : undefined;
    if (!row) {
      continue;
    }
    switch (event.action) {
      case 'case-opened':
        row.opened += 1;
        break;
      case 'return-cleared':
      case 'case-cancelled':
        row.closed += 1;
        break;
      case 'case-redirected':
        row.redirectedOut += 1;
        break;
      case 'redirected-case-received':
        row.redirectedIn += 1;
        break;
    }
  }
  for (const item of view.cases.values()) {
    if (item.station !== actor.station) {
      continue;
    }
    const row = totals.get(item.requestedKind);
    if (!row) {
      throw new Error('Case has an unknown equipment kind');
    }
    if (item.handover && during(item.handover.at, range)) {
      row.handedOver += 1;
      row.handedOverLate += Number(item.handover.at > item.targetAt);
    }
    if (item.returnReceipt && during(item.returnReceipt.at, range)) {
      row.returned += 1;
    }
  }
  for (const slip of view.papers.values()) {
    if (slip.station !== actor.station || slip.status !== 'confirmed' || slip.countedVia !== 'paper-fact') {
      continue;
    }
    if (!during(slip.occurredAt, range)) {
      continue;
    }
    const linked = slip.caseId ? view.cases.get(slip.caseId) : undefined;
    const kind = linked?.requestedKind ?? view.assets.get(slip.assetId)?.kind;
    const row = kind ? totals.get(kind) : undefined;
    if (!row) {
      throw new Error('Paper fact has an unknown equipment kind');
    }
    if (slip.docKind === 'handover') {
      row.handedOver += 1;
      row.handedOverLate += Number(Boolean(linked && slip.occurredAt > linked.targetAt));
    } else {
      row.returned += 1;
    }
  }
  for (const item of view.cases.values()) {
    if (item.station !== actor.station || !active(item)) {
      continue;
    }
    const row = totals.get(item.requestedKind);
    if (!row) {
      throw new Error('Case has an unknown equipment kind');
    }
    row.active += 1;
    row.overdue += Number(item.targetAt < range.until && !item.handover);
  }
  return {
    station: actor.station,
    eventRange: range,
    currentAtSequence: view.sequence,
    kinds: [...totals.values()],
    actions: Object.fromEntries([...byAction(relevant)].sort(([a], [b]) => a.localeCompare(b))),
  };
}
