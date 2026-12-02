import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk} from '../src/custody.js';
import {stationActivity} from '../src/reporting.js';
import {
  confirmationDetail, listDifferences, listPublications, paperDesk, paperDetail,
  publicationDetail,
} from '../src/paper.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';
import type {View} from '../src/state.js';

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function isoAddDays(value: string, days: number): string {
  return new Date(Date.parse(value) + days * 86_400_000).toISOString();
}

interface LoanConfig {
  caseId: string;
  assetId: string;
  serial: string;
  slotId: string;
  openAt: string;
  assessAt: string;
  reserveAt: string;
  fitAt: string;
  slotStart: string;
  slotEnd: string;
  targetAt: string;
  handoverAt?: string;
  dueAt?: string;
  handoverReceipt?: string;
  widthMm?: number;
  features?: string[];
  skipAsset?: boolean;
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'paper-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let now = '2026-10-05T08:00:00.000Z';
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function command(role: StaffRole | Actor, action: string, input: Record<string, unknown>): any {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, now, action, {requestId: 'q' + ++counter, ...input});
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function raw(caller: Actor, action: string, input: Record<string, unknown>, requestId: string): any {
    return execute(store, caller, now, action, {requestId, ...input});
  }
  return {
    get store() {
      return store;
    },
    path,
    now: () => now,
    setNow: (value: string) => {
      now = value;
    },
    reopen: () => {
      store.close();
      store = new JournalStore(path);
    },
    view: (): View => store.read(),
    command,
    raw,
    caseVersion: (id: string) => store.read().cases.get(id)?.version ?? 0,
    assetVersion: (id: string) => store.read().assets.get(id)?.version ?? 0,
    slotVersion: (id: string) => store.read().slots.get(id)?.version ?? 0,
    loan(cfg: LoanConfig) {
      const features = cfg.features ?? ['brake'];
      now = cfg.openAt;
      if (!cfg.skipAsset) {
        command('stock', 'registerAsset', {
          id: cfg.assetId, serial: cfg.serial, kind: 'walker',
          widthMm: cfg.widthMm ?? 500, loadKg: 190, features,
        });
        command('stock', 'inspect', {assetId: cfg.assetId, assetVersion: 1, passed: true, note: 'Checked'});
      }
      command('supervisor', 'addSlot', {
        id: cfg.slotId, specialist: 'assessor', kinds: ['walker'],
        startsAt: cfg.slotStart, endsAt: cfg.slotEnd,
      });
      command('intake', 'openCase', {
        id: cfg.caseId,
        applicant: {reference: 'person-' + cfg.caseId, contactChannel: 'front desk', district: 'river'},
        requestedKind: 'walker', priority: 'urgent', targetAt: cfg.targetAt,
      });
      now = cfg.assessAt;
      command('assessor', 'assess', {
        caseId: cfg.caseId, caseVersion: 1, evidence: 'Measured at the station',
        profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: features},
      });
      now = cfg.reserveAt;
      command('intake', 'reserve', {
        caseId: cfg.caseId, caseVersion: this.caseVersion(cfg.caseId),
        assetId: cfg.assetId, assetVersion: this.assetVersion(cfg.assetId),
        slotId: cfg.slotId, slotVersion: this.slotVersion(cfg.slotId),
      });
      now = cfg.fitAt;
      command('assessor', 'fit', {
        caseId: cfg.caseId, caseVersion: this.caseVersion(cfg.caseId),
        satisfactory: true, evidence: 'Fitting accepted',
      });
      if (cfg.handoverAt) {
        now = cfg.handoverAt;
        command('dispatch', 'handover', {
          caseId: cfg.caseId, caseVersion: this.caseVersion(cfg.caseId),
          serial: cfg.serial, dueAt: cfg.dueAt ?? isoAddDays(cfg.handoverAt, 14),
          receipt: cfg.handoverReceipt ?? 'receipt-' + cfg.caseId,
        });
      }
    },
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status),
    'expected DeskError ' + code);
}

const octReport = {from: '2026-10-01T00:00:00.000Z', until: '2026-11-01T00:00:00.000Z'};
const novReport = {from: '2026-11-01T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z'};

function walkerTotals(view: View, range: {from: string; until: string}, store: {readAt: (n: number) => View}) {
  const report = stationActivity(view, actor('supervisor'), range, sequence => store.readAt(sequence));
  return report.kinds.find(row => row.kind === 'walker')!;
}

test('paper backfill confirms a current loan, updates overdue custody, freezes the published month and records traceable differences', t => {
  const f = fixture(t);
  // A normal October loan already published in the October report.
  f.loan({
    caseId: 'case-normal', assetId: 'asset-normal', serial: 'serial-normal', slotId: 'slot-normal',
    openAt: '2026-10-08T08:00:00.000Z', assessAt: '2026-10-08T08:10:00.000Z',
    reserveAt: '2026-10-08T08:20:00.000Z', fitAt: '2026-10-10T09:04:00.000Z',
    slotStart: '2026-10-10T09:00:00.000Z', slotEnd: '2026-10-10T09:30:00.000Z',
    targetAt: '2026-10-12T12:00:00.000Z', handoverAt: '2026-10-10T10:00:00.000Z',
    dueAt: '2026-12-10T12:00:00.000Z', handoverReceipt: 'normal-oct',
  });
  // The late paper slip belongs to a case that finished fitting but was never handed over online.
  f.loan({
    caseId: 'case-p1', assetId: 'asset-p1', serial: 'serial-p1', slotId: 'slot-p1',
    openAt: '2026-10-05T08:00:00.000Z', assessAt: '2026-10-05T08:05:00.000Z',
    reserveAt: '2026-10-05T08:20:00.000Z', fitAt: '2026-10-05T09:04:00.000Z',
    slotStart: '2026-10-05T09:00:00.000Z', slotEnd: '2026-10-05T09:30:00.000Z',
    targetAt: '2026-10-05T12:00:00.000Z',
  });
  assert.equal(f.view().cases.get('case-p1')?.status, 'fitting');

  // Supervisor publishes October on November 1, before the late slip arrives.
  f.setNow('2026-11-01T09:00:00.000Z');
  const published = f.command('supervisor', 'publishMonthlyReport', {month: '2026-10', note: 'October closure'});
  assert.equal(published.status, 'published');
  const pubId = published.id as string;
  const frozen = publicationDetail(f.view(), actor('supervisor'), pubId);
  assert.equal(frozen.original.kinds.find(row => row.kind === 'walker')?.handedOver, 1);
  assert.equal(frozen.original.kinds.find(row => row.kind === 'walker')?.handedOverLate, 0);
  rejects(() => f.command('supervisor', 'publishMonthlyReport', {month: '2026-10'}), 'publication_exists');
  rejects(() => f.command('dispatch', 'publishMonthlyReport', {month: '2026-11'}), 'forbidden', 403);

  // Next month the paper handover slip is submitted with the real October time.
  f.setNow('2026-11-02T10:00:00.000Z');
  rejects(() => f.command('intake', 'submitPaperSlip', {
    id: 'paper-x', paperReceipt: 'X', occurredAt: '2026-10-20T14:30:00.000Z', serial: 'serial-p1',
  }), 'forbidden', 403);
  const submitted = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-1',
    paperReceipt: 'HZ-2026-10-001',
    docKind: 'handover',
    occurredAt: '2026-10-20T14:30:00.000Z',
    serial: 'serial-p1',
    caseId: 'case-p1',
    dueAt: '2026-10-27T14:30:00.000Z',
    note: 'External-site paper handover, entered after month close',
    evidence: 'paper slip photo held by station',
  });
  assert.equal(submitted.status, 'pending');
  assert.deepEqual(submitted.issues, []);
  const slipView = paperDetail(f.view(), actor('dispatch'), 'paper-1');
  assert.equal(slipView.slip.status, 'pending');
  assert.equal(slipView.slip.matches.some(match => match.caseId === 'case-p1' && match.relation === 'provided'), true);
  assert.equal(paperDesk(f.view(), actor('supervisor'), {status: 'pending'}).items.length, 1);

  // Same paper number cannot be registered twice.
  rejects(() => f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-dup', paperReceipt: 'HZ-2026-10-001',
    occurredAt: '2026-10-20T14:30:00.000Z', serial: 'serial-p1',
  }), 'paper_receipt_exists');

  // Supervisor checks asset, application and fitting history, then confirms.
  f.setNow('2026-11-02T10:05:00.000Z');
  const confirmed = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-1', paperVersion: 1,
    reason: 'Serial matches chair-p1; case-p1 has a satisfactory 2026-10-05 fitting; order is coherent',
  }) as {status: string; confirmationId: string; effect: string; monthDeltas: {month: string; from: string; until: string; metric: string; delta: number}[]};
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.effect, 'live-loan');
  assert.deepEqual(confirmed.monthDeltas, [
    {month: '2026-10', from: octReport.from, until: octReport.until, metric: 'handedOver', delta: 1},
    {month: '2026-10', from: octReport.from, until: octReport.until, metric: 'handedOverLate', delta: 1},
  ]);
  const confirmationId = confirmed.confirmationId;

  // The current loan record and overdue reminder state were updated.
  const currentCase = f.view().cases.get('case-p1')!;
  assert.equal(currentCase.status, 'on-loan');
  assert.equal(currentCase.handover?.at, '2026-10-20T14:30:00.000Z');
  assert.equal(currentCase.handover?.receipt, 'HZ-2026-10-001');
  assert.equal(currentCase.handover?.dueAt, '2026-10-27T14:30:00.000Z');
  assert.equal(f.view().assets.get('asset-p1')?.status, 'on-loan');
  assert.equal(f.view().assets.get('asset-p1')?.caseId, 'case-p1');
  const custody = custodyDesk(f.view(), actor('dispatch'), '2026-11-02T11:00:00.000Z');
  const custodyItem = custody.items.find(item => item.caseId === 'case-p1')!;
  assert.equal(custodyItem.status, 'overdue');
  assert.equal(custodyItem.handoverReceipt, 'HZ-2026-10-001');
  assert.equal(custody.knownOverdue, 1);

  // The published original is untouched; the current October report includes the backfill.
  const afterPub = publicationDetail(f.view(), actor('supervisor'), pubId);
  assert.equal(afterPub.original.kinds.find(row => row.kind === 'walker')?.handedOver, 1);
  assert.equal(afterPub.current.kinds.find(row => row.kind === 'walker')?.handedOver, 2);
  assert.equal(afterPub.current.kinds.find(row => row.kind === 'walker')?.handedOverLate, 1);
  const octCurrent = walkerTotals(f.view(),octReport, f.store);
  assert.equal(octCurrent.handedOver, 2);
  assert.equal(octCurrent.handedOverLate, 1);

  // Differences are queryable separately and all share the confirmation record.
  const diffs = listDifferences(f.view(), actor('supervisor'), {confirmationId});
  assert.equal(diffs.items.length, 2);
  assert.ok(diffs.items.every(item => item.confirmationId === confirmationId));
  assert.ok(diffs.items.every(item => item.publicationId === pubId));
  const pubDiffs = publicationDetail(f.view(), actor('supervisor'), pubId).differences;
  assert.equal(pubDiffs.length, 2);
  const conf = confirmationDetail(f.view(), actor('supervisor'), confirmationId);
  assert.equal(conf.differences.length, 2);
  assert.equal(conf.confirmation.fact.effect, 'live-loan');
  assert.equal(listPublications(f.view(), actor('supervisor')).items[0]?.differenceCount, 2);

  // Version guard and role guard on review.
  rejects(() => f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-1', paperVersion: 1, reason: 'repeat',
  }), 'stale_version');
  rejects(() => f.command('stock', 'confirmPaperSlip', {
    paperId: 'paper-1', paperVersion: 2, reason: 'no',
  }), 'forbidden', 403);

  // Restart replays the journal: publication original, confirmation and differences survive.
  f.reopen();
  const restartedPub = publicationDetail(f.view(), actor('supervisor'), pubId);
  assert.equal(restartedPub.original.kinds.find(row => row.kind === 'walker')?.handedOver, 1);
  assert.equal(restartedPub.differences.length, 2);
  const restartedConf = confirmationDetail(f.view(), actor('supervisor'), confirmationId);
  assert.equal(restartedConf.confirmation.monthDeltas.length, 2);
  assert.equal(restartedConf.differences.length, 2);
  assert.equal(paperDetail(f.view(), actor('dispatch'), 'paper-1').slip.status, 'confirmed');
  assert.equal(f.view().cases.get('case-p1')?.handover?.receipt, 'HZ-2026-10-001');
});

test('a handover earlier than the effective fitting is held pending and cannot be confirmed until the time is verified', t => {
  const f = fixture(t);
  f.loan({
    caseId: 'case-time', assetId: 'asset-time', serial: 'serial-time', slotId: 'slot-time',
    openAt: '2026-10-05T08:00:00.000Z', assessAt: '2026-10-05T08:05:00.000Z',
    reserveAt: '2026-10-05T08:20:00.000Z', fitAt: '2026-10-05T09:04:00.000Z',
    slotStart: '2026-10-05T09:00:00.000Z', slotEnd: '2026-10-05T09:30:00.000Z',
    targetAt: '2026-10-05T12:00:00.000Z',
  });
  f.setNow('2026-11-02T09:00:00.000Z');
  const submitted = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-early', paperReceipt: 'P-EARLY', docKind: 'handover',
    occurredAt: '2026-10-05T08:30:00.000Z', serial: 'serial-time', caseId: 'case-time',
  });
  assert.equal(submitted.status, 'pending');
  assert.deepEqual((submitted as {issues: string[]}).issues, ['before_fitting']);
  const sequenceAfterSubmit = f.view().sequence;

  rejects(() => f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-early', paperVersion: 1, reason: 'Looks too early',
  }), 'before_fitting', 409);
  assert.equal(f.view().sequence, sequenceAfterSubmit);
  assert.equal(f.view().cases.get('case-time')?.status, 'fitting');
  assert.equal(f.view().assets.get('asset-time')?.status, 'held');
  assert.equal(paperDetail(f.view(), actor('supervisor'), 'paper-early').slip.status, 'pending');

  // Supervisor verifies the actual stamped time after the fitting.
  const ok = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-early', paperVersion: 1,
    occurredAt: '2026-10-05T09:20:00.000Z', reason: 'Paper clock was 10 minutes slow; fitting finished 09:04',
  }) as {effect: string};
  assert.equal(ok.effect, 'live-loan');
  assert.equal(f.view().cases.get('case-time')?.handover?.at, '2026-10-05T09:20:00.000Z');
});

test('overlapping custody is blocked; a re-lent asset is never moved back to the old slip', t => {
  const f = fixture(t);
  // Old loan: September, fully returned and cleared.
  f.loan({
    caseId: 'case-old', assetId: 'asset-overlap', serial: 'serial-overlap', slotId: 'slot-old',
    openAt: '2026-09-08T08:00:00.000Z', assessAt: '2026-09-08T08:10:00.000Z',
    reserveAt: '2026-09-08T08:20:00.000Z', fitAt: '2026-09-10T09:04:00.000Z',
    slotStart: '2026-09-10T09:00:00.000Z', slotEnd: '2026-09-10T09:30:00.000Z',
    targetAt: '2026-09-30T12:00:00.000Z', handoverAt: '2026-09-10T10:00:00.000Z',
    dueAt: '2026-09-24T12:00:00.000Z', handoverReceipt: 'old-handover',
  });
  f.setNow('2026-09-20T10:00:00.000Z');
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-old', caseVersion: f.caseVersion('case-old'),
    serial: 'serial-overlap', receipt: 'old-return', condition: 'clear',
  });
  f.setNow('2026-09-20T11:00:00.000Z');
  f.command('stock', 'clearReturn', {
    caseId: 'case-old', caseVersion: f.caseVersion('case-old'), passed: true, note: 'Intact',
  });
  assert.equal(f.view().assets.get('asset-overlap')?.status, 'available');

  // The same device is re-lent to a newer case in late October and is still out in November.
  f.loan({
    caseId: 'case-new', assetId: 'asset-overlap', serial: 'serial-overlap', slotId: 'slot-new',
    openAt: '2026-10-20T08:00:00.000Z', assessAt: '2026-10-20T08:10:00.000Z',
    reserveAt: '2026-10-20T08:20:00.000Z', fitAt: '2026-10-25T09:04:00.000Z',
    slotStart: '2026-10-25T09:00:00.000Z', slotEnd: '2026-10-25T09:30:00.000Z',
    targetAt: '2026-11-05T12:00:00.000Z', handoverAt: '2026-10-25T10:00:00.000Z',
    dueAt: '2026-11-10T12:00:00.000Z', handoverReceipt: 'new-handover', skipAsset: true,
  });
  assert.equal(f.view().assets.get('asset-overlap')?.caseId, 'case-new');

  f.setNow('2026-11-02T09:00:00.000Z');
  // A late paper handover claims a time inside the newer loan's custody.
  const bad = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-overlap', paperReceipt: 'P-OVERLAP', docKind: 'handover',
    occurredAt: '2026-10-26T10:00:00.000Z', serial: 'serial-overlap',
  });
  assert.deepEqual((bad as {issues: string[]}).issues, ['custody_overlap']);
  rejects(() => f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-overlap', paperVersion: 1, reason: 'Ignore overlap',
  }), 'custody_overlap', 409);
  assert.equal(f.view().assets.get('asset-overlap')?.status, 'on-loan');
  assert.equal(f.view().assets.get('asset-overlap')?.caseId, 'case-new');
  assert.equal(f.view().cases.get('case-new')?.handover?.receipt, 'new-handover');

  // Moving the OLD return time into the newer segment is blocked by the overlap guard too.
  const badReturn = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-bad-return', paperReceipt: 'old-return', docKind: 'return',
    occurredAt: '2026-10-26T11:00:00.000Z', serial: 'serial-overlap',
  });
  assert.ok((badReturn as {issues: string[]}).issues.includes('custody_overlap'));
  rejects(() => f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-bad-return', paperVersion: 1, reason: 'Move old return into October',
  }), 'custody_overlap', 409);
  assert.equal(f.view().cases.get('case-old')?.returnReceipt?.at, '2026-09-20T10:00:00.000Z');

  // Reject the bad correction, then submit the verified September handover correction.
  f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-bad-return', paperVersion: 1, decision: 'reject', reason: 'Paper clock misread',
  });
  const goodMove = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-good-move', paperReceipt: 'old-handover', docKind: 'handover',
    occurredAt: '2026-09-11T10:00:00.000Z', serial: 'serial-overlap',
  });
  assert.deepEqual((goodMove as {issues: string[]}).issues, []);
  const moved = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-good-move', paperVersion: 1, reason: 'Stamped time was one day later',
  }) as {effect: string; confirmationId: string; monthDeltas: unknown[]};
  assert.equal(moved.effect, 'time-correction');
  // The old closed case keeps its history corrected; the current re-lent loan is untouched.
  assert.equal(f.view().cases.get('case-old')?.handover?.at, '2026-09-11T10:00:00.000Z');
  assert.equal(f.view().cases.get('case-old')?.status, 'closed');
  assert.equal(f.view().assets.get('asset-overlap')?.caseId, 'case-new');
  assert.equal(f.view().assets.get('asset-overlap')?.status, 'on-loan');
  assert.equal(f.view().cases.get('case-new')?.handover?.at, '2026-10-25T10:00:00.000Z');
  // Same-month move changes no monthly total, but the confirmation keeps the before/after fact.
  const record = confirmationDetail(f.view(), actor('supervisor'), moved.confirmationId);
  assert.equal(record.confirmation.kind, 'correction');
  assert.equal(record.confirmation.fact.previousAt, '2026-09-10T10:00:00.000Z');
  assert.equal(record.confirmation.fact.occurredAt, '2026-09-11T10:00:00.000Z');
  assert.equal(record.differences.length, 0);

  // A standalone paper fact for an already-ended August loan is historical only:
  // it never moves the asset that is currently on loan to case-new.
  const hist = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-aug', paperReceipt: 'P-AUG-HIST', docKind: 'handover',
    occurredAt: '2026-08-15T10:00:00.000Z', serial: 'serial-overlap',
  });
  assert.deepEqual((hist as {issues: string[]}).issues, []);
  const histConf = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-aug', paperVersion: 1, reason: 'Paper-only August loan, long returned',
  }) as {effect: string; confirmationId: string};
  assert.equal(histConf.effect, 'historical');
  assert.equal(paperDetail(f.view(), actor('supervisor'), 'paper-aug').slip.countedVia, 'paper-fact');
  assert.equal(f.view().assets.get('asset-overlap')?.caseId, 'case-new');
  assert.equal(f.view().assets.get('asset-overlap')?.status, 'on-loan');
  const august = walkerTotals(f.view(), {from: '2026-08-01T00:00:00.000Z', until: '2026-09-01T00:00:00.000Z'}, f.store);
  assert.equal(august.handedOver, 1);
  const augDiffs = listDifferences(f.view(), actor('supervisor'), {confirmationId: histConf.confirmationId});
  assert.equal(augDiffs.items.length, 1);
  assert.equal(augDiffs.items[0]?.month, '2026-08');
  assert.equal(augDiffs.items[0]?.publicationId, undefined);
});

test('a correction crossing month-end emits both months under one confirmation and keeps the published original', t => {
  const f = fixture(t);
  f.loan({
    caseId: 'case-cross', assetId: 'asset-cross', serial: 'serial-cross', slotId: 'slot-cross',
    openAt: '2026-10-31T22:00:00.000Z', assessAt: '2026-10-31T22:05:00.000Z',
    reserveAt: '2026-10-31T22:10:00.000Z', fitAt: '2026-10-31T22:40:00.000Z',
    slotStart: '2026-10-31T22:30:00.000Z', slotEnd: '2026-10-31T23:00:00.000Z',
    targetAt: '2026-11-30T12:00:00.000Z', handoverAt: '2026-10-31T23:40:00.000Z',
    dueAt: '2026-11-15T00:00:00.000Z', handoverReceipt: 'cross-handover',
  });
  f.setNow('2026-11-01T09:00:00.000Z');
  const pub = f.command('supervisor', 'publishMonthlyReport', {id: 'pub-cross-oct', month: '2026-10'});
  const pubId = pub.id as string;
  assert.equal(publicationDetail(f.view(), actor('supervisor'), pubId).original.kinds.find(r => r.kind === 'walker')?.handedOver, 1);

  f.setNow('2026-11-02T09:00:00.000Z');
  f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-cross', paperReceipt: 'cross-handover', docKind: 'handover',
    occurredAt: '2026-11-01T00:10:00.000Z', serial: 'serial-cross',
  });
  const confirmed = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-cross', paperVersion: 1, reason: 'External slip stamped after midnight',
  }) as {confirmationId: string; monthDeltas: {month: string; metric: string; delta: number}[]};
  assert.equal(confirmed.monthDeltas.length, 2);
  assert.deepEqual(confirmed.monthDeltas.map(d => [d.month, d.metric, d.delta]), [
    ['2026-10', 'handedOver', -1],
    ['2026-11', 'handedOver', 1],
  ]);
  const diffs = listDifferences(f.view(), actor('supervisor'), {confirmationId: confirmed.confirmationId});
  assert.equal(diffs.items.length, 2);
  const octDiff = diffs.items.find(d => d.month === '2026-10')!;
  const novDiff = diffs.items.find(d => d.month === '2026-11')!;
  assert.equal(octDiff.publicationId, pubId);
  assert.equal(novDiff.publicationId, undefined);
  assert.equal(octDiff.confirmationId, novDiff.confirmationId);

  // Published original still shows October's one handover.
  assert.equal(publicationDetail(f.view(), actor('supervisor'), pubId).original.kinds.find(r => r.kind === 'walker')?.handedOver, 1);
  // Current attribution moved to November.
  assert.equal(walkerTotals(f.view(),octReport, f.store).handedOver, 0);
  assert.equal(walkerTotals(f.view(),novReport, f.store).handedOver, 1);

  f.reopen();
  const again = confirmationDetail(f.view(), actor('supervisor'), confirmed.confirmationId);
  assert.equal(again.differences.length, 2);
  assert.equal(listDifferences(f.view(), actor('supervisor'), {month: '2026-10'}).items.length, 1);
  assert.equal(publicationDetail(f.view(), actor('supervisor'), pubId).original.kinds.find(r => r.kind === 'walker')?.handedOver, 1);
});

test('a paper return slip stamped in the other month corrects returned counts in both months', t => {
  const f = fixture(t);
  f.loan({
    caseId: 'case-ret', assetId: 'asset-ret', serial: 'serial-ret', slotId: 'slot-ret',
    openAt: '2026-10-05T08:00:00.000Z', assessAt: '2026-10-05T08:05:00.000Z',
    reserveAt: '2026-10-05T08:20:00.000Z', fitAt: '2026-10-05T09:04:00.000Z',
    slotStart: '2026-10-05T09:00:00.000Z', slotEnd: '2026-10-05T09:30:00.000Z',
    targetAt: '2026-10-05T12:00:00.000Z',
  });
  f.setNow('2026-11-02T10:00:00.000Z');
  f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-hand-ret', paperReceipt: 'HZ-RET-LOAN', docKind: 'handover',
    occurredAt: '2026-10-20T20:00:00.000Z', serial: 'serial-ret', caseId: 'case-ret',
    dueAt: '2026-11-20T20:00:00.000Z',
  });
  const handConf = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-hand-ret', paperVersion: 1, reason: 'Verified',
  }) as {confirmationId: string};

  // Counter records the return on November 2 using the paper return number.
  f.setNow('2026-11-02T12:00:00.000Z');
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-ret', caseVersion: f.caseVersion('case-ret'),
    serial: 'serial-ret', receipt: 'PR-7', condition: 'clear',
  });
  assert.equal(f.view().cases.get('case-ret')?.returnReceipt?.at, '2026-11-02T12:00:00.000Z');

  // The paper return slip was actually stamped just before midnight on October 31.
  f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-return-7', paperReceipt: 'PR-7', docKind: 'return',
    occurredAt: '2026-10-31T23:50:00.000Z', serial: 'serial-ret',
  });
  const retConf = f.command('supervisor', 'confirmPaperSlip', {
    paperId: 'paper-return-7', paperVersion: 1, reason: 'Counter stamped the return slip at the external point',
  }) as {confirmationId: string; monthDeltas: {month: string; metric: string; delta: number}[]};
  assert.deepEqual(retConf.monthDeltas.map(d => [d.month, d.metric, d.delta]), [
    ['2026-10', 'returned', 1],
    ['2026-11', 'returned', -1],
  ]);
  assert.equal(f.view().cases.get('case-ret')?.returnReceipt?.at, '2026-10-31T23:50:00.000Z');
  assert.equal(confirmationDetail(f.view(), actor('supervisor'), retConf.confirmationId).differences.length, 2);
  // The handover confirmation and the return correction are distinct records.
  assert.notEqual(handConf.confirmationId, retConf.confirmationId);
  assert.equal(walkerTotals(f.view(),octReport, f.store).returned, 1);
  assert.equal(walkerTotals(f.view(),novReport, f.store).returned, 0);

  // Clearance still proceeds on the corrected history.
  f.setNow('2026-11-03T09:00:00.000Z');
  f.command('stock', 'clearReturn', {
    caseId: 'case-ret', caseVersion: f.caseVersion('case-ret'), passed: true, note: 'Return checked',
  });
  assert.equal(f.view().cases.get('case-ret')?.status, 'closed');
});

test('identical request retries return the original receipt and aliases address the same workflow', t => {
  const f = fixture(t);
  f.loan({
    caseId: 'case-r', assetId: 'asset-r', serial: 'serial-r', slotId: 'slot-r',
    openAt: '2026-10-05T08:00:00.000Z', assessAt: '2026-10-05T08:05:00.000Z',
    reserveAt: '2026-10-05T08:20:00.000Z', fitAt: '2026-10-05T09:04:00.000Z',
    slotStart: '2026-10-05T09:00:00.000Z', slotEnd: '2026-10-05T09:30:00.000Z',
    targetAt: '2026-10-05T12:00:00.000Z',
  });
  f.setNow('2026-11-02T09:00:00.000Z');
  const input = {
    id: 'paper-retry', paperReceipt: 'P-RETRY', occurredAt: '2026-10-15T10:00:00.000Z',
    serial: 'serial-r', caseId: 'case-r',
  };
  const first = f.raw(actor('dispatch'), 'backfillPaperHandover', input, 'request-paper-1');
  const retry = f.raw(actor('dispatch'), 'backfillPaperHandover', input, 'request-paper-1');
  assert.deepEqual(retry, first);
  assert.equal(f.view().papers.size, 1);
  rejects(() => f.raw(actor('dispatch'), 'backfillPaperHandover',
    {...input, paperReceipt: 'P-RETRY-CHANGED'}, 'request-paper-1'), 'request_reused');

  const confirmed = f.raw(actor('supervisor'), 'confirmPaperHandover', {
    paperId: 'paper-retry', paperVersion: 1, reason: 'Alias command confirms the same slip',
  }, 'request-confirm-1') as {effect: string};
  assert.equal(confirmed.effect, 'live-loan');
  const retryConfirm = f.raw(actor('supervisor'), 'confirmPaperHandover', {
    paperId: 'paper-retry', paperVersion: 1, reason: 'Alias command confirms the same slip',
  }, 'request-confirm-1');
  assert.deepEqual(retryConfirm, confirmed);
  // Seven lifecycle commits + paper submit + paper confirm; retries add nothing.
  assert.equal(f.view().sequence, 9);
});

test('review accepts decision aliases without a reason and a rejected paper number can be resubmitted', t => {
  const f = fixture(t);
  f.loan({
    caseId: 'case-rc', assetId: 'asset-rc', serial: 'serial-rc', slotId: 'slot-rc',
    openAt: '2026-10-05T08:00:00.000Z', assessAt: '2026-10-05T08:05:00.000Z',
    reserveAt: '2026-10-05T08:20:00.000Z', fitAt: '2026-10-05T09:04:00.000Z',
    slotStart: '2026-10-05T09:00:00.000Z', slotEnd: '2026-10-05T09:30:00.000Z',
    targetAt: '2026-10-05T12:00:00.000Z',
  });
  f.setNow('2026-11-02T09:00:00.000Z');
  f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-rc-bad', paperReceipt: 'RC-1', occurredAt: '2026-10-05T07:00:00.000Z', serial: 'serial-rc',
  });
  // Reject with the friendly decision word and no explicit reason.
  const rejected = f.command('supervisor', 'confirmPaperSlip', {paperId: 'paper-rc-bad', paperVersion: 1, decision: 'decline'});
  assert.equal(rejected.status, 'rejected');
  const rejectedDetail = paperDetail(f.view(), actor('supervisor'), 'paper-rc-bad');
  assert.equal(rejectedDetail.slip.status, 'rejected');
  assert.ok((rejectedDetail.slip.review?.reason ?? '').length > 0);

  // The same paper number may be registered again after rejection.
  const resubmitted = f.command('dispatch', 'submitPaperSlip', {
    id: 'paper-rc-good', paperReceipt: 'RC-1', occurredAt: '2026-10-05T09:20:00.000Z', serial: 'serial-rc', caseId: 'case-rc',
  });
  assert.equal(resubmitted.status, 'pending');
  // Confirm by paper receipt with an alias decision and no reason field.
  const confirmed = f.command('supervisor', 'verifyPaperSlip', {paperReceipt: 'RC-1', paperVersion: 1, decision: 'approve'}) as {effect: string};
  assert.equal(confirmed.effect, 'live-loan');
  assert.equal(f.view().cases.get('case-rc')?.handover?.receipt, 'RC-1');
  assert.equal(f.view().papers.get('paper-rc-bad')?.status, 'rejected');
  assert.equal(f.view().papers.get('paper-rc-good')?.status, 'confirmed');
});
