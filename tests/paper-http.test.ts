import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import type {StaffRole} from '../src/contracts.js';
import {JournalStore} from '../src/state.js';
import {StaffAccounts, stationServer} from '../src/http.js';

interface JsonResponse {
  status?: string;
  id?: string;
  error?: string;
  confirmationId?: string;
  effect?: string;
  [key: string]: unknown;
}

test('paper backfill and monthly corrections work over HTTP and survive reopening', async (t: TestContext) => {
  const directory = await mkdtemp(join(tmpdir(), 'paper-http-'));
  const journal = join(directory, 'station.json');
  const roles: StaffRole[] = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'];
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const accounts = new StaffAccounts(staff);
  let now = '2026-10-05T08:00:00.000Z';
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;

  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    base = 'http://127.0.0.1:' + (next.address() as AddressInfo).port;
    return next;
  }
  async function closeServer(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function token(role: StaffRole): string {
    const account = staff.find(value => value.role === role);
    assert(account);
    return account.token;
  }
  async function command(role: StaffRole, name: string, data: Record<string, unknown>, expected = 200): Promise<JsonResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + token(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'http-paper-' + ++requestId, ...data}),
    });
    const value = await response.json() as JsonResponse;
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  }
  async function get(role: StaffRole | undefined, path: string, expected = 200): Promise<any> {
    const headers: Record<string, string> = {};
    if (role) {
      headers.Authorization = 'Bearer ' + token(role);
    }
    const response = await fetch(base + path, {headers});
    const value = await response.json();
    assert.equal(response.status, expected, path + ' => ' + JSON.stringify(value));
    return value;
  }

  try {
    server = await listen();

    // Baseline online flow up to the satisfactory fitting, with no online handover.
    await command('stock', 'registerAsset', {
      id: 'wh-1', serial: 'wh-serial', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'wh-1', assetVersion: 1, passed: true, note: 'ok'});
    await command('assessor', 'addSlot', {
      id: 'slot-http', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'case-http',
      applicant: {reference: 'person-http', contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'case-http', caseVersion: 1, evidence: 'measured',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'reserve', {
      caseId: 'case-http', caseVersion: 2, assetId: 'wh-1', assetVersion: 2,
      slotId: 'slot-http', slotVersion: 1,
    });
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'case-http', caseVersion: 3, satisfactory: true, evidence: 'accepted',
    });

    // November 1: supervisor publishes the frozen October report.
    now = '2026-11-01T09:00:00.000Z';
    const published = await command('supervisor', 'publishMonthlyReport', {month: '2026-10', note: 'Oct close'});
    assert.equal(published.status, 'published');
    assert.equal(published.id, 'pub-east-2026-10');
    const publications = await get('supervisor', '/reports/monthly');
    assert.equal(publications.items[0]?.id, 'pub-east-2026-10');
    const original = await get('supervisor', '/reports/monthly/pub-east-2026-10');
    assert.equal(original.original.kinds.find((r: {kind: string}) => r.kind === 'walker').handedOver, 0);

    // Auth and role boundaries on the new read endpoints.
    await get(undefined, '/reports/monthly', 401);
    await get('dispatch', '/reports/monthly', 403);
    await get('stock', '/reports/differences', 403);

    // November 2: the paper slip arrives and is submitted through a compatibility command alias.
    now = '2026-11-02T10:00:00.000Z';
    const submitted = await command('dispatch', 'registerPaperHandover', {
      id: 'paper-http', paperReceipt: 'HTTP-PAPER-1', docKind: 'handover',
      occurredAt: '2026-10-20T10:00:00.000Z', serial: 'wh-serial', caseId: 'case-http',
      dueAt: '2026-11-05T10:00:00.000Z',
    });
    assert.equal(submitted.status, 'pending');
    const pending = await get('dispatch', '/paper-slips?status=pending');
    assert.equal(pending.items.length, 1);
    const receipt = await get('dispatch', '/paper-receipts/HTTP-PAPER-1');
    assert.equal(receipt.source, 'paper');
    assert.equal(receipt.occurredAt, '2026-10-20T10:00:00.000Z');

    // Supervisor confirms through another alias; the current loan becomes live.
    const confirmed = await command('supervisor', 'confirmPaperHandover', {
      paperId: 'paper-http', paperVersion: 1, reason: 'History and serial agree',
    });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.effect, 'live-loan');
    const confirmationId = confirmed.confirmationId as string;

    const differences = await get('supervisor', '/reports/differences?confirmationId=' + confirmationId);
    assert.equal(differences.items.length, 2);
    assert.ok(differences.items.every((d: {confirmationId: string}) => d.confirmationId === confirmationId));
    const confirmation = await get('supervisor', '/confirmations/' + confirmationId);
    assert.equal(confirmation.confirmation.monthDeltas.length, 2);

    // The published original stays at zero; the reconciled current report shows the backfill.
    const reconciled = await get('supervisor', '/reports/monthly/pub-east-2026-10');
    assert.equal(reconciled.original.kinds.find((r: {kind: string}) => r.kind === 'walker').handedOver, 0);
    assert.equal(reconciled.current.kinds.find((r: {kind: string}) => r.kind === 'walker').handedOver, 1);
    const custody = await get('dispatch', '/custody');
    const item = custody.items.find((row: {caseId: string}) => row.caseId === 'case-http');
    assert.equal(item.handoverReceipt, 'HTTP-PAPER-1');
    assert.equal(item.handedOverAt, '2026-10-20T10:00:00.000Z');

    // Reopen the journal with a fresh process-like store and server: everything is queryable.
    await closeServer();
    store = new JournalStore(journal);
    server = await listen();
    const restartedPubs = await get('supervisor', '/reports/monthly');
    assert.equal(restartedPubs.items[0]?.differenceCount, 2);
    const restartedSlips = await get('dispatch', '/paper-slips');
    assert.equal(restartedSlips.items[0]?.status, 'confirmed');
    const restartedDiff = await get('supervisor', '/reports/differences?month=2026-10');
    assert.equal(restartedDiff.items.length, 2);
    const restartedConf = await get('supervisor', '/confirmations/' + confirmationId);
    assert.equal(restartedConf.differences.length, 2);
  } finally {
    await closeServer();
    await rm(directory, {recursive: true, force: true});
  }
});
