import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});

    // Paper handover backfill and monthly report correction (problem 007).
    await command('stock', 'registerAsset', {
      id: 'chair-paper', serial: 'paper-serial-1', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    await command('stock', 'inspect', {
      assetId: 'chair-paper', assetVersion: 1, passed: true, note: 'Checked for paper flow',
    });
    now = '2026-10-20T08:00:00.000Z';
    await command('assessor', 'addSlot', {
      id: 'slot-paper', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-20T09:00:00.000Z', endsAt: '2026-10-20T09:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'paper-case',
      applicant: {reference: 'paper-local', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'routine', targetAt: '2026-10-20T12:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'paper-case', caseVersion: 1, evidence: 'Measured for the paper case',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    await command('intake', 'reserve', {
      caseId: 'paper-case', caseVersion: 2, assetId: 'chair-paper', assetVersion: 2,
      slotId: 'slot-paper', slotVersion: 1,
    });
    now = '2026-10-20T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'paper-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    // November 1: the supervisor publishes October while the paper slip is still unentered.
    now = '2026-11-01T09:00:00.000Z';
    const paperPub = await command('supervisor', 'publishMonthlyReport', {month: '2026-10', note: 'October closed before late slips'});
    assert.equal(paperPub.id, 'pub-east-2026-10');
    const publishedBefore = await get<{
      original: {kinds: {kind: string; handedOver: number}[]};
    }>('supervisor', '/reports/monthly/pub-east-2026-10');
    const octWheelchairBefore = publishedBefore.original.kinds.find(row => row.kind === 'wheelchair')?.handedOver ?? 0;
    assert.equal(octWheelchairBefore, 1);
    // November 2: the paper slip arrives with the real October time and is confirmed.
    now = '2026-11-02T10:00:00.000Z';
    const paperSubmitted = await command('dispatch', 'submitPaperSlip', {
      id: 'paper-slip-1', paperReceipt: 'PAPER-OCT-001', docKind: 'handover',
      occurredAt: '2026-10-20T10:30:00.000Z', serial: 'paper-serial-1', caseId: 'paper-case',
      dueAt: '2026-11-20T10:30:00.000Z',
    });
    assert.equal(paperSubmitted.status, 'pending');
    const paperConfirmed = await command('supervisor', 'confirmPaperSlip', {
      paperId: 'paper-slip-1', paperVersion: 1, reason: 'Paper number, serial and fitting history agree',
    }) as BasicResponse & {confirmationId?: string; effect?: string};
    assert.equal(paperConfirmed.status, 'confirmed');
    assert.equal(paperConfirmed.effect, 'live-loan');
    const paperConfId = paperConfirmed.confirmationId as string;
    const paperDiffs = await get<{items: {delta: number; month: string}[]}>(
      'supervisor', '/reports/differences?confirmationId=' + paperConfId,
    );
    assert.equal(paperDiffs.items.length, 1);
    assert.equal(paperDiffs.items[0]?.month, '2026-10');
    assert.equal(paperDiffs.items[0]?.delta, 1);
    const publishedAfter = await get<{
      original: {kinds: {kind: string; handedOver: number}[]};
      current: {kinds: {kind: string; handedOver: number}[]};
    }>('supervisor', '/reports/monthly/pub-east-2026-10');
    assert.equal(publishedAfter.original.kinds.find(row => row.kind === 'wheelchair')?.handedOver, octWheelchairBefore);
    assert.equal(publishedAfter.current.kinds.find(row => row.kind === 'wheelchair')?.handedOver, octWheelchairBefore + 1);
    const paperCustody = await get<{items: {caseId: string; handoverReceipt: string}[]}>('dispatch', '/custody');
    assert.equal(paperCustody.items.find(row => row.caseId === 'paper-case')?.handoverReceipt, 'PAPER-OCT-001');
    checks.push({name: 'paper-backfill', observed: 'The published October original stayed frozen while the confirmed late slip added one traceable October difference and updated the current loan'});
    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    const restartedPaperDiffs = await get<{items: unknown[]}>(
      'supervisor', '/reports/differences?confirmationId=' + paperConfId,
    );
    assert.equal(restartedPaperDiffs.items.length, 1);
    const restartedPaperPub = await get<{original: {kinds: {kind: string; handedOver: number}[]}}>(
      'supervisor', '/reports/monthly/pub-east-2026-10',
    );
    assert.equal(restartedPaperPub.original.kinds.find(row => row.kind === 'wheelchair')?.handedOver, octWheelchairBefore);
    const restartedSlip = await get<{slip: {status: string; effect: string}}>('dispatch', '/paper-slips/paper-slip-1');
    assert.equal(restartedSlip.slip.status, 'confirmed');
    assert.equal(restartedSlip.slip.effect, 'live-loan');
    checks.push({name: 'restart', observed: 'Closed case, recall, original receipt, the published monthly original and the confirmed difference survived reopening'});
    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
