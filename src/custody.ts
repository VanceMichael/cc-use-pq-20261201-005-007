import type {Actor, CaseRecord, PaperSlip} from './contracts.js';
import {assertRole, fail, present} from './contracts.js';
import type {View} from './state.js';

type ReceiptKind = 'handover' | 'returnReceipt';

const receiptKinds = ['handover', 'returnReceipt'] as const;

function paperReceiptMatch(view: View, station: string, id: string): PaperSlip | undefined {
  for (const slip of view.papers.values()) {
    if (slip.station === station && slip.paperReceipt === id && slip.status !== 'rejected') {
      return slip;
    }
  }
  return undefined;
}

interface CustodyItem {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assetId: string;
  readonly serial: string;
  readonly handoverReceipt: string;
  readonly handedOverAt: string;
  readonly dueAt: string;
  readonly returnedAt?: string;
  readonly returnReceipt?: string;
  readonly recordedCondition?: string;
  readonly status: 'awaiting-return' | 'overdue' | 'awaiting-inspection';
  readonly withdrawalNotice?: string;
}

export function custodyTime(at: string, after: string, operation: string): void {
  if (at < after) {
    fail('custody_time', operation + ' predates the preceding operation', 422);
  }
}

function itemForReceipt(
  view: View,
  station: string,
  id: string,
): {item: CaseRecord; kind: ReceiptKind} | undefined {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    for (const kind of receiptKinds) {
      if (item[kind]?.receipt === id) {
        return {item, kind};
      }
    }
  }
  return undefined;
}

export function checkReceipt(view: View, actor: Actor, id: string, kind: ReceiptKind): string {
  const match = itemForReceipt(view, actor.station, id);
  if (match) {
    const role = kind === 'handover' ? 'handover' : 'return';
    return fail('receipt_exists', 'This ' + role + ' receipt identifier has already been used');
  }
  const paper = paperReceiptMatch(view, actor.station, id);
  if (paper) {
    return fail('receipt_exists', 'Paper receipt ' + id + ' is already registered as a paper slip (' + paper.status + ')');
  }
  return id;
}

export function receiptLookup(view: View, actor: Actor, id: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const match = itemForReceipt(view, actor.station, id);
  if (match) {
    const asset = present(view.assets.get(present(match.item.hold, 'Allocation').assetId), 'Asset');
    return {
      source: 'custody' as const,
      sequence: view.sequence, caseId: match.item.id, caseStatus: match.item.status,
      assetId: asset.id, serial: asset.serial, kind: match.kind, receipt: match.item[match.kind],
    };
  }
  const paper = paperReceiptMatch(view, actor.station, id)
    ?? [...view.papers.values()].find(slip => slip.station === actor.station && slip.paperReceipt === id);
  if (paper) {
    const asset = view.assets.get(paper.assetId);
    const confirmation = paper.review?.confirmationId
      ? view.confirmations.get(paper.review.confirmationId)
      : undefined;
    return {
      source: 'paper' as const,
      sequence: view.sequence, paperId: paper.id, caseId: paper.caseId,
      caseStatus: paper.status, paperStatus: paper.status,
      assetId: paper.assetId, serial: asset?.serial ?? paper.serial,
      kind: paper.docKind, receipt: paper.paperReceipt, occurredAt: paper.occurredAt,
      issues: paper.issues, effect: paper.effect, confirmationId: paper.review?.confirmationId ?? confirmation?.id,
    };
  }
  return fail('not_found', 'Custody receipt was not recorded at this station', 404);
}

export function custodyDesk(view: View, actor: Actor, at: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const items: CustodyItem[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== actor.station || (item.status !== 'on-loan' && item.status !== 'returning')) {
      continue;
    }
    if (actor.role === 'stock' && item.status !== 'returning') {
      continue;
    }
    const handed = present(item.handover, 'Handover record');
    const asset = present(view.assets.get(present(item.hold, 'Allocation').assetId), 'Asset');
    const returned = item.returnReceipt;
    const status = returned ? 'awaiting-inspection' : handed.dueAt <= at ? 'overdue' : 'awaiting-return';
    items.push({
      caseId: item.id,
      caseVersion: item.version,
      assetId: asset.id,
      serial: asset.serial,
      handoverReceipt: handed.receipt,
      handedOverAt: handed.at,
      dueAt: handed.dueAt,
      returnedAt: returned?.at,
      returnReceipt: returned?.receipt,
      recordedCondition: returned?.condition,
      status,
      withdrawalNotice: asset.withdrawal?.code,
    });
  }
  items.sort((left, right) => Number(Boolean(right.withdrawalNotice)) - Number(Boolean(left.withdrawalNotice)) ||
    left.dueAt.localeCompare(right.dueAt) || left.caseId.localeCompare(right.caseId));
  return {
    evaluatedAt: at, sequence: view.sequence, station: actor.station, items,
    knownOverdue: items.filter(item => item.status === 'overdue').length,
    awaitingInspection: items.filter(item => item.status === 'awaiting-inspection').length,
  };
}
