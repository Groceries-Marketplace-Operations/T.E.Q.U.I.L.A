import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as Excel from 'exceljs';
import { AutoOpenProcessor } from '../src/integrations/auto-open.processor';
import { AutoOpenPoolsService } from '../src/integrations/auto-open-pools.service';
import { exportOpenResults, openResultFilter } from '../src/integrations/auto-open-report';
import { WebhookSenderService } from '../src/webhooks/webhook-sender.service';

test('report scope includes unconfirmed shops and uses the same exact filters as the results', async () => {
  const where = openResultFilter('run', { outcome: 'issues', brandRunId: 'brand', search: 'abc', page: 5 });
  assert.deepEqual(where.brandRun, { executionId: 'run' });
  assert.equal(where.brandRunId, 'brand');
  assert.equal(where.OR?.length, 4);
  assert.deepEqual(where.outcome, { in: ['failed', 'closed', 'unverified', 'configuration'] });
  const calls: unknown[] = [];
  const prisma = { autoOpenExecution: { findFirst: async ({ where }: any) => { calls.push(where); return null; } } };
  const service = new AutoOpenPoolsService(prisma as never, {} as never, {} as never, {} as never, {} as never);
  await assert.rejects(service.getExecution('p', 'r'), /not found/);
  await assert.rejects(service.exportResults('p', 'r', { page: 1 }), /not found/);
  assert.deepEqual(calls, [{ poolId: 'p', id: 'r' }, { poolId: 'p', id: 'r' }]);
});

test('Excel includes all result pages, keeps 19-digit and padded IDs as text, and uses literal names', async () => {
  const rows = Array.from({ length: 1001 }, (_, i) => ({
    brandRunId: 'b', shopId: String(5764608312377872335n + BigInt(i)), appShopId: '001',
    shopName: '=1+1', brandRun: { brandName: 'Brand' }, outcome: 'failed', reason: 'auth', code: '10101', recordedAt: new Date(),
  }));
  const prisma = { autoOpenShopResult: { findMany: async ({ cursor, take, skip, where }: any) => {
    assert.equal(where.brandRun.executionId, 'execution');
    assert.deepEqual(where.outcome, { in: ['failed', 'closed', 'unverified', 'configuration'] });
    const offset = cursor ? rows.findIndex(row => row.shopId === cursor.brandRunId_shopId.shopId) + skip : 0;
    return rows.slice(offset, offset + take);
  } } };
  const data = await exportOpenResults(prisma as never, 'execution', { page: 4, outcome: 'issues' });
  const book = new Excel.Workbook();
  await book.xlsx.load(data as never);
  const sheet = book.worksheets[0];
  assert.equal(sheet.rowCount, 1002);
  assert.equal(sheet.getCell('B2').value, '=1+1');
  assert.equal(sheet.getCell('C2').value, rows[0].shopId);
  assert.equal(sheet.getCell('D2').value, '001');
  assert.equal(sheet.getCell('C1002').value, rows[1000].shopId);
  assert.equal(sheet.getCell('G1002').value, '10101');
});

test('stale progress notice is shared across scheduler runs and ignores recent or finished runs', async () => {
  const run = { status: 'running', heartbeatAt: new Date(), pool: { id: 'p', webhookId: 'w', name: 'Test', country: 'MX' } };
  let claim = false;
  const notices: string[] = [];
  const processor = new AutoOpenProcessor(
    { autoOpenExecution: { findUnique: async () => run } } as never,
    { get: () => 'https://example.com/tequila' } as never,
    { sendToWebhook: async (_id: string, p: { text: string }) => { notices.push(p.text); } } as never,
    { toKey: (s: string) => s, client: { defineCommand: (_name: string, options: { lua: string }) => {
      assert.match(options.lua, /'EX', 1800, 'NX'/);
    }, runCommand: async (name: string, args: unknown[]) => {
      assert.equal(name, 'claimAutoOpenStall');
      assert.deepEqual(args, ['stale-notice:test']);
      if (claim) return null;
      claim = true; return 'OK';
    } } } as never, {} as never, {} as never, {} as never,
  );
  await processor.sendStaleNotification('test');
  assert.equal(notices.length, 0);
  run.heartbeatAt = new Date(Date.now() - 11 * 60_000);
  await processor.sendStaleNotification('test');
  await processor.sendStaleNotification('test');
  assert.equal(notices.length, 1);
  assert.match(notices[0], /11 min sin registrar avance/);
  run.status = 'done';
  claim = false;
  await processor.sendStaleNotification('test');
  assert.equal(notices.length, 1);
});

test('automatic notices detect HTTP failure instead of silently marking a notification sent', async t => {
  const sender = new WebhookSenderService({ webhook: { findUnique: async () => ({ url: 'https://example.invalid' }) } } as never);
  const prev = global.fetch;
  t.after(() => { global.fetch = prev; });
  global.fetch = async () => new Response('', { status: 503 });
  await assert.rejects(sender.sendToWebhook('w', { text: 'test' }, { requireSuccess: true }), /503/);
});
