import type {Actor, Asset, Audit, CaseRecord, Slot} from './contracts.js';
import {assertRole, fail} from './contracts.js';
import {buildActivity, type Range} from './activity.js';
import {candidatePlans} from './planning.js';
import type {View} from './state.js';

export type {Range} from './activity.js';

const compareId = (a: {id: string}, b: {id: string}) => a.id.localeCompare(b.id, 'en');

function validateRange(range: Range): void {
  const days = (Date.parse(range.until) - Date.parse(range.from)) / 86_400_000;
  if (!Number.isFinite(days) || days <= 0 || days > 366) {
    fail('invalid_interval', 'Report interval must be positive and at most 366 days', 422);
  }
}

export {buildActivity};

export function stationActivity(
  view: View,
  actor: Actor,
  range: Range,
  getSnapshot: (sequence: number) => View,
) {
  assertRole(actor, 'supervisor');
  validateRange(range);
  return buildActivity(view, actor, range, getSnapshot);
}

interface InspectionTask {
  readonly id: string;
  readonly serial: string;
  readonly caseId?: string;
  readonly reason: string;
  readonly availableAt?: string;
}

function inspectionTask(item: Asset): InspectionTask | undefined {
  if (item.withdrawal) {
    return {id: item.id, serial: item.serial, caseId: item.caseId,
      reason: item.caseId ? 'withdrawn-awaiting-return' : 'withdrawn-awaiting-clearance'};
  }
  if (item.status === 'inspection') {
    return {id: item.id, serial: item.serial, caseId: item.caseId,
      reason: item.caseId ? 'inspect-return' : 'inspect-stock'};
  }
  if (item.status === 'maintenance') {
    return {id: item.id, serial: item.serial, reason: 'check-maintenance'};
  }
  return undefined;
}

function expiredReservations(cases: readonly CaseRecord[], at: string) {
  return cases.flatMap(item => {
    const hold = item.hold;
    if (item.status !== 'reserved' || !hold || hold.expiresAt > at) {
      return [];
    }
    return [{
      id: item.id, version: item.version, assetId: hold.assetId, slotId: hold.slotId, deadline: hold.expiresAt,
    }];
  }).sort((a, b) => a.deadline.localeCompare(b.deadline) || compareId(a, b));
}

function lateLoans(cases: readonly CaseRecord[], at: string) {
  return cases.flatMap(item => {
    if (item.status !== 'on-loan' || !item.handover || item.handover.dueAt > at) {
      return [];
    }
    return [{id: item.id, dueAt: item.handover.dueAt, assetId: item.hold?.assetId}];
  }).sort((a, b) => a.dueAt.localeCompare(b.dueAt) || compareId(a, b));
}

function unusedSessions(slots: readonly Slot[], at: string) {
  return slots.filter(slot => slot.status === 'available' && slot.endsAt <= at)
    .sort((a, b) => a.endsAt.localeCompare(b.endsAt) || compareId(a, b))
    .map(({id, endsAt, specialist}) => ({id, endsAt, specialist}));
}

export function exceptionDesk(view: View, actor: Actor, at: string) {
  assertRole(actor, 'supervisor', 'stock', 'intake', 'dispatch');
  const cases = [...view.cases.values()].filter(item => item.station === actor.station);
  const assets = [...view.assets.values()].filter(item => item.station === actor.station);
  const slots = [...view.slots.values()].filter(item => item.station === actor.station);
  return {
    at,
    sequence: view.sequence,
    expiredReservations: actor.role === 'supervisor' || actor.role === 'intake'
      ? expiredReservations(cases, at) : [],
    lateLoans: actor.role === 'supervisor' || actor.role === 'dispatch' ? lateLoans(cases, at) : [],
    unusedAppointments: actor.role === 'supervisor' || actor.role === 'intake'
      ? unusedSessions(slots, at) : [],
    inspectionTasks: actor.role === 'supervisor' || actor.role === 'stock'
      ? assets.sort(compareId).flatMap(asset => {
          const task = inspectionTask(asset);
          return task ? [task] : [];
        }) : [],
  };
}

function quote(value: string | number | undefined): string {
  const text = String(value ?? '');
  const guarded = /^[=+@-]/.test(text) ? "'" + text : text;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

function csv(headers: readonly string[], rows: readonly (readonly (string | number | undefined)[])[]): string {
  return [headers, ...rows].map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
}

export function allocationWorklist(view: View, actor: Actor, at: string): string {
  assertRole(actor, 'supervisor', 'intake');
  const candidates = [...view.cases.values()]
    .filter(item => item.station === actor.station && item.status === 'assessed')
    .sort((a, b) => Number(b.priority === 'urgent') - Number(a.priority === 'urgent') ||
      a.targetAt.localeCompare(b.targetAt) || compareId(a, b));
  return csv(
    ['case', 'category', 'priority', 'target', 'candidate asset', 'candidate appointment', 'position', 'reason'],
    candidates.map((item, index) => {
      const plans = candidatePlans(view, actor, item.id, at, 1);
      const pick = plans.candidates[0];
      const noCandidate = !pick
        ? Object.keys(plans.assetIssues).length
          ? 'Review stock availability and measurements'
          : 'Review compatible future appointments and stock'
        : undefined;
      return [item.id, item.requestedKind, item.priority, item.targetAt, pick?.assetId, pick?.slotId, index + 1, noCandidate];
    }),
  );
}

export function assetHistory(view: View, actor: Actor, id: string): Audit[] {
  assertRole(actor, 'supervisor', 'stock');
  const asset = view.assets.get(id);
  if (!asset || asset.station !== actor.station) {
    fail('not_found', 'Asset does not exist at this station', 404);
  }
  return view.audits.filter(event => event.station === actor.station && event.metadata.assetId === id);
}
