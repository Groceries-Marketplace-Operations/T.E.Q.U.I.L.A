import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { test, mock } from 'node:test';
import SftpClient = require('ssh2-sftp-client');
import didi = require('../src/queue/handlers/didi-food.util');
import { SftpApiProcessor } from '../src/sftp-api/sftp-api.processor';
import { workloadMiddleware } from '../src/prisma/prisma.service';
import { decrypt, encrypt } from '../src/common/crypto.util';
import fs = require('node:fs/promises');
import sftpUtil = require('../src/sftp-api/sftp-api.util');

const key = '01'.repeat(32);
function harness(mode: 'full' | 'delta', options: { fail?: boolean; reject?: boolean; previous?: boolean; interrupted?: boolean; content?: string; files?: { name: string; content?: string; ageMinutes?: number }[]; rejectShop?: string; authFailShop?: string; uncertainShop?: string } = {}) {
  const content = Buffer.from(options.content ?? '001234|Leche|||18||7||20');
  const rule = { id: 'rule', brandId: 'brand', applicationId: 'api', sftpApplicationId: 'sftp', maxFileAgeMinutes: 30, fileRegex: '\\.csv$', hasHeader: false, delimiter: '|', shopSource: 'filename', shopRegex: '(\\d{4})\\.csv$', mapping: { app_item_id: 'A', upc: 'A', item_name: 'B', activity_price: 'E', stock: 'G', price: 'I' }, active: true };
  const application = { id: 'api', country: 'MX', appId: 'app', appSecret: encrypt('api-secret', key) };
  const sftpApplication = { id: 'sftp', brandId: 'brand', brandLinks: [] as { brandId: string }[], rootPath: '/upload' as string | null, host: 'example.test', port: 22, username: 'test', password: encrypt('sftp-secret', key) };
  const connections: any[] = [];
  const requests: any[] = [];
  const confirmations: { task_id: string; auth_token: string }[] = [];
  const replies: Response[] = [];
  const submissions: Response[] = [];
  mock.method(didi, 'sleep', async () => {});
  const paths: { list: string[]; get: string[]; stat: string[] } = { list: [], get: [], stat: [] };
  const run = { id: 'run', ruleId: 'rule', mode, snapshot: rule, status: options.interrupted ? 'running' : 'pending' };
  const uploads: any[] = [];
  const posts: any[] = [];
  const modified = Date.now() - 120_000;
  const files = (options.files ?? [{ name: '0043.csv' }]).map(file => ({ name: file.name, buffer: file.content === undefined ? content : Buffer.from(file.content), modified: file.ageMinutes === undefined ? modified : Date.now() - file.ageMinutes * 60_000 }));
  const records: any[] = options.previous ? [{ id: 'previous', ruleId: 'rule', fileName: '0043.csv', status: 'processed' }] : [];
  const findFile = (path: string) => files.find(file => path.endsWith('/' + file.name))!;
  mock.method(SftpClient.prototype, 'connect', async (options: any) => { connections.push(options); return true; });
  mock.method(SftpClient.prototype, 'list', async (path: string) => { paths.list.push(path); return files.map(file => ({ name: file.name, type: '-', size: file.buffer.length, modifyTime: file.modified })); });
  mock.method(SftpClient.prototype, 'stat', async (path: string) => { paths.stat.push(path); const file = findFile(path); return { size: file.buffer.length, modifyTime: file.modified }; });
  mock.method(SftpClient.prototype, 'end', async () => true);
  mock.method(SftpClient.prototype, 'get', async (_path: string, stream: any) => { paths.get.push(_path); stream.end(findFile(_path).buffer); return stream; });
  mock.method(globalThis, 'fetch', async (_input: any, init: any) => {
    requests.push({ url: String(_input), init });
    assert.equal(new URL(_input).origin, 'https://openapi.didi-food.com');
    if (init?.method !== 'POST') {
      const shop = new URL(_input).searchParams.get('app_shop_id');
      return new Response(JSON.stringify({ errno: options.authFailShop === shop ? 1 : 0, data: { auth_token: 'private-token:' + shop } }));
    }
    const shop = JSON.parse(init.body).auth_token.split(':')[1];
    if (new URL(_input).pathname === '/v3/item/item/getGroceryMenuTaskInfo') {
      const body = JSON.parse(init.body);
      confirmations.push(body);
      assert.ok(uploads.find(u => u.shopId === shop && u.taskId === body.task_id && u.status === 'confirmation_pending'));
      return replies.shift() ?? Response.json({ errno: 0, data: { status: 1, taskID: body.task_id } });
    }
    assert.equal(uploads.at(-1).status, 'sending', 'audit must be durable before sending');
    posts.push(JSON.parse(init.body));
    if (options.fail || options.uncertainShop === shop) throw new Error('network interrupted');
    if (options.reject || options.rejectShop === shop) return Response.json({ errno: 1 });
    return submissions.shift() ?? Response.json({ errno: 0, data: { taskID: String(1234567890123456789n + BigInt(posts.length - 1)), auth_token: 'private-token' } });
  });
  const prisma: any = {
    shop: { findMany: async ({ where }: any) => {
      assert.deepEqual(where, { brandId: 'brand', deletedAt: null });
      return ['0043', '0044', '0045', '0046', '0047', '0048', '01', '02', '03'].map(appShopId => ({ appShopId }));
    } },
    brand: { findFirst: async () => ({ country: 'MX' }) },
    application: { findFirst: async () => application },
    sftpApplication: { findFirst: async () => sftpApplication },
    sftpApiRun: {
      updateMany: async ({ where, data }: any) => { if (where.status && where.status !== run.status) return { count: 0 }; Object.assign(run, data); return { count: 1 }; },
      findUniqueOrThrow: async () => run, findUnique: async () => run,
      update: async ({ data }: any) => Object.assign(run, data), count: async () => Number(run.status === 'running'),
    },
    sftpApiProcessedFile: {
      findMany: async ({ where }: any) => records.filter(r => r.ruleId === where.ruleId && (!where.fileName || where.fileName.in.includes(r.fileName))),
      createMany: async ({ data }: any) => { let count = 0; for (const value of data) { if (!records.some(r => r.ruleId === value.ruleId && r.fileName === value.fileName)) { records.push({ id: 'record-' + records.length, ...value }); count++; } } return { count }; },
      update: async ({ where, data }: any) => Object.assign(records.find(r => r.ruleId === where.ruleId_fileName.ruleId && r.fileName === where.ruleId_fileName.fileName), data),
      updateMany: async ({ where, data }: any) => { const selected = records.filter(r => Object.entries(where).every(([k, v]) => v instanceof Date ? v.getTime() === r[k]?.getTime() : r[k] === v)); selected.forEach(r => Object.assign(r, data)); return { count: selected.length }; },
    },
    sftpApiRule: { update: async ({ data }: any) => Object.assign(rule, data) },
    sftpApiUpload: {
      count: async ({ where }: any) => where.configHash ? Number(options.previous) : uploads.filter(u => u.status === where.status).length,
      create: async ({ data }: any) => { const value = { status: 'sending', ...data, id: `upload-${uploads.length}` }; uploads.push(value); return value; },
      update: async ({ where, data }: any) => Object.assign(uploads.find(u => u.id === where.id), data),
      updateMany: async ({ where, data }: any) => { uploads.filter(u => u.status === where.status).forEach(u => Object.assign(u, data)); return { count: 1 }; },
    },
    $transaction: async (actions: any[]) => Promise.all(actions),
  };
  const limits: string[] = [];
  const processor = new SftpApiProcessor(prisma, { getOrThrow: () => key } as any, { acquire: async (app: string, shop: string, check: () => Promise<void>) => { await check(); limits.push(app + ':' + shop); return async () => { limits.push('cooldown'); }; } } as any);
  return { processor, prisma, run, rule, uploads, posts, application, sftpApplication, connections, requests, paths, files, records, limits, confirmations, replies, submissions };
}

function interruptedFiles() {
  const h = harness('delta', { files: [
    { name: '0043.csv' }, { name: '0044.csv' }, { name: '0045.csv' },
  ] });
  const source = { id: 'prior', snapshot: { ...h.rule }, createdAt: new Date(Date.now() - 60_000) };
  const writes: any[] = [];
  for (const file of h.files.slice(0, 2)) {
    h.records.push({ id: file.name, ruleId: 'rule', runId: source.id, fileName: file.name,
      status: 'needs_review', modifiedAt: new Date(file.modified), fileHash: createHash('sha256').update(file.buffer).digest('hex') });
  }
  Object.assign(h.rule, { recoveryOf: source.id });
  Object.assign(h.run, { trigger: 'recovery' });
  h.prisma.sftpApiRun.findMany = async ({ where }: any) => {
    assert.equal(where.mode, 'delta');
    assert.deepEqual(where.id.in, [source.id]);
    assert.ok(where.createdAt.gt > new Date(Date.now() - 72 * 3600_000));
    return [source];
  };
  h.prisma.sftpApiUpload.findMany = async ({ where }: any) => {
    assert.equal(where.run.ruleId, 'rule');
    assert.equal(where.endpoint.not, '/v1/auth/authtoken/get');
    return writes;
  };
  h.prisma.sftpApiProcessedFile.updateMany = async ({ where, data }: any) => {
    const row = h.records.find(r => r.id === where.id && r.runId === where.runId && r.fileHash === where.fileHash
      && r.status === where.status && r.modifiedAt.getTime() === where.modifiedAt.getTime());
    if (!row) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  };
  return { ...h, source, writes, process: () => h.processor.process({ data: { runId: 'run' } } as any) };
}

test('recovery reads only unsent files of its source, protecting unknown and unrelated files', async () => {
  const h = interruptedFiles();
  h.writes.push({ runId: 'prior', fileName: '0044.csv', shopId: '0044', status: 'unknown', run: h.source });
  try {
    await h.process();
    assert.deepEqual(h.paths.get, ['/upload/0043.csv']);
    assert.deepEqual(h.uploads.map(u => u.shopId), ['0043']);
    assert.equal(h.records[0].status, 'processed');
    assert.match(h.records[0].error, /Recuperado.*prior/);
    assert.equal(h.records[1].status, 'needs_review');
    assert.equal(h.records[1].runId, 'prior');
    h.run.status = 'pending';
    await h.process();
    assert.equal(h.posts.length, 1);
  } finally { mock.restoreAll(); }
});

test('normal cycle also picks up eligible interrupted files without blocking fresh ones', async () => {
  const h = interruptedFiles();
  Object.assign(h.rule, { recoveryOf: undefined });
  Object.assign(h.run, { trigger: 'scheduled' });
  h.records[0].status = 'failed';
  h.writes.push({ runId: 'prior', fileName: '0044.csv', shopId: '0044', status: 'succeeded', run: h.source });
  try {
    await h.process();
    assert.deepEqual(h.uploads.map(u => u.shopId), ['0043', '0045']);
    assert.equal(h.records[1].runId, 'prior');
  } finally { mock.restoreAll(); }
});

for (const reason of ['changed', 'config', 'later', 'lost claim', 'expired after cooldown', 'different source'] as const) {
  test('recovery will not replay a file when ' + reason, async () => {
    const h = interruptedFiles();
    h.records[1].status = 'processed';
    if (reason === 'changed') h.files[0].buffer = Buffer.from('001234|Leche|||18||9||20');
    if (reason === 'config') h.source.snapshot.applicationId = 'different';
    if (reason === 'later') h.writes.push({ runId: 'newer', fileName: 'other.csv', shopId: '0043', run: { createdAt: new Date() } });
    if (reason === 'lost claim') h.prisma.sftpApiProcessedFile.updateMany = async () => ({ count: 0 });
    if (reason === 'different source') h.records[0].runId = 'other';
    if (reason === 'expired after cooldown') {
      const after = Date.now() + 31 * 60_000;
      mock.method((h.processor as any).stockLimiter, 'acquire', async () => {
        mock.method(Date, 'now', () => after);
        return async () => { h.limits.push('cooldown'); };
      });
    }
    try {
      await h.process();
      assert.equal(h.posts.length, 0);
      assert.equal(h.uploads.length, 0);
      if (reason === 'expired after cooldown') assert.deepEqual(h.limits, ['cooldown']);
      if (reason === 'later') assert.equal(h.records[0].status, 'superseded');
    } finally { mock.restoreAll(); }
  });
}

test('a dropped download records an unsent read and other stores still run', async () => {
  const h = harness('delta', { files: [{ name: '0043.csv' }, { name: '0044.csv' }] });
  const read = SftpClient.prototype.get;
  mock.method(SftpClient.prototype, 'get', async function (this: SftpClient, file: string, dest: any) {
    if (file.endsWith('0043.csv')) throw new Error('get: Keepalive timeout');
    return read.call(this, file, dest);
  });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'partial_failure');
    assert.equal(h.records[0].status, 'read_pending');
    assert.deepEqual(h.uploads.map(u => u.shopId), ['0044']);
  } finally { mock.restoreAll(); }
});

test('a failed download is read again only with matching mtime and no later update', async () => {
  const h = interruptedFiles();
  for (const row of h.records) Object.assign(row, { status: 'read_pending', fileHash: null });
  h.files[1].modified += 1000;
  try {
    await h.process();
    assert.deepEqual(h.paths.get, ['/upload/0043.csv']);
    assert.equal(h.records[0].status, 'processed');
    assert.equal(h.records[0].fileHash.length, 64);
    assert.equal(h.records[1].status, 'read_pending');
  } finally { mock.restoreAll(); }
});

test('a partial run cannot replay a partially sent file, including after a rename error', async () => {
  const h = interruptedFiles();
  for (const row of h.records) row.status = 'partial_failure';
  h.writes.push({ runId: 'prior', fileName: '0044.csv', shopId: '0044', status: 'accepted', run: h.source });
  try {
    await h.process();
    assert.deepEqual(h.paths.get, ['/upload/0043.csv']);
    assert.equal(h.records[1].runId, 'prior');
  } finally { mock.restoreAll(); }
});

test('a shop code used by two brands of the same SFTP cannot be uploaded', async () => {
  const h = harness('full', { files: [
    { name: 'mixed.csv', content: '0043|001|Pan|10|2\n0044|002|Agua|12|3' },
  ] });
  Object.assign(h.rule, { shopSource: 'column', mapping: { app_shop_id: 'A', app_item_id: 'B', upc: 'B', item_name: 'C', price: 'D', stock: 'E' } });
  h.sftpApplication.brandLinks = [{ brandId: 'brand' }, { brandId: 'other' }];
  h.prisma.shop.findMany = async ({ where }: any) => {
    if (where.brandId === 'brand') return [{ appShopId: '0043' }, { appShopId: '0044' }];
    assert.deepEqual(where.brandId, { in: ['other'] });
    return [{ appShopId: '0044' }];
  };
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.deepEqual(h.uploads.map(u => u.shopId), ['0043']);
  } finally { mock.restoreAll(); }
});

for (const mode of ['full', 'delta'] as const) {
  test(`${mode}: skip unregistered filename IDs before download, registration and auth`, async () => {
    const h = harness(mode, { files: [{ name: '0043.csv' }, { name: '9999.csv' }] });
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.deepEqual(h.paths.get, ['/upload/0043.csv']);
      assert.deepEqual(h.records.map(r => r.fileName), ['0043.csv']);
      assert.deepEqual(h.uploads.map(u => u.shopId), ['0043']);
      assert.equal(h.requests.length, mode === 'full' ? 3 : 2);
      assert.equal((h.run as any).filesSkipped, 1);
    } finally { mock.restoreAll(); }
  });

  test(`${mode}: filter shared files before validating products and skip unrelated files`, async () => {
    const h = harness(mode, { files: [
      { name: 'mixed.csv', content: '43|bad|x|invalid|bad\n0043|001|Pan|10|2\n9999|002|Agua|12|3' },
      { name: 'other.csv', content: '9999|003|Pan|10|2' },
    ] });
    Object.assign(h.rule, { shopSource: 'column', mapping: { app_shop_id: 'A', app_item_id: 'B', upc: 'B', item_name: 'C', price: 'D', stock: 'E' } });
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, 'succeeded');
      assert.deepEqual(h.uploads.map(u => u.shopId), ['0043']);
      assert.equal(h.requests.length, mode === 'full' ? 3 : 2);
      assert.equal(h.records.find(r => r.fileName === 'other.csv').status, 'excluded');
      assert.match(h.records.find(r => r.fileName === 'mixed.csv').error, /^2 filas omitidas/);
    } finally { mock.restoreAll(); }
  });
}

test('empty brand catalog never connects to SFTP or DiDi', async () => {
  const h = harness('delta');
  h.prisma.shop.findMany = async () => [];
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'no_files');
    assert.equal(h.connections.length + h.requests.length, 0);
  } finally { mock.restoreAll(); }
});

test('full processes more than 100 MiB with encrypted staging and cleans up afterward', async () => {
  const h = harness('full', { files: Array.from({ length: 6 }, (_, i) => ({ name: `00${43 + i}.csv` })) });
  // Transfer 132 MiB through the actual download/size/hash path. Parsing is
  // isolated here; CSV validation is covered by the real-parser tests below.
  const buffer = Buffer.alloc(22 * 1024 * 1024, 'x');
  h.files.forEach(file => { file.buffer = buffer; });
  mock.method(sftpUtil, 'parseFile', (_content: string, name: string) => new Map([
    [name.slice(0, 4), new Map([['001234', { app_item_id: '001234', upc: '001234', item_name: 'Leche', stock: 7, price: 2000, status: 1 }]])],
  ]));
  const originalWrite = fs.writeFile;
  const originalRead = fs.readFile;
  const stagedPaths: string[] = [];
  mock.method(fs, 'writeFile', async (path: string, data: string, options: any) => {
    assert.ok(!data.includes('Leche'));
    assert.equal(JSON.parse(decrypt(data, key)).stores[0][1][0].item_name, 'Leche');
    stagedPaths.push(path);
    return originalWrite(path, data, options);
  });
  mock.method(fs, 'readFile', async (path: string, options: any) => {
    if (stagedPaths.includes(path)) assert.equal(h.paths.get.length, 6, 'validate the entire selection before sending');
    return originalRead(path, options);
  });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.posts.length, 6);
    assert.equal(stagedPaths.length, 6);
    assert.ok(h.records.every(record => record.status === 'processed'));
    for (const path of stagedPaths) await assert.rejects(fs.stat(path), { code: 'ENOENT' });
    await assert.rejects(fs.stat(require('node:path').dirname(stagedPaths[0])), { code: 'ENOENT' });
  } finally { mock.restoreAll(); }
});

test('full selects the latest valid menu per shop across staged multi-shop files', async () => {
  const h = harness('full', { files: [
    { name: 'old.csv', ageMinutes: 4, content: '0043|001|Leche|20|7\n0044|002|Pan|10|3' },
    { name: 'new.csv', ageMinutes: 2, content: '0043|003|Arroz|30|8' },
    { name: 'invalid.csv', ageMinutes: 1, content: '0044|004|Pan|invalid|2' },
  ] });
  h.rule.shopSource = 'column';
  h.rule.mapping = { app_shop_id: 'A', app_item_id: 'B', upc: 'B', item_name: 'C', price: 'D', stock: 'E', activity_price: '' } as any;
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'partial_failure');
    assert.deepEqual(h.uploads.map(u => [u.shopId, u.fileName]), [['0044', 'old.csv'], ['0043', 'new.csv']]);
    assert.deepEqual(h.posts.map(p => p.items[0].app_item_id), ['002', '003']);
    assert.equal(h.records.find(r => r.fileName === 'invalid.csv').status, 'failed');
  } finally { mock.restoreAll(); }
});

for (const [count, size, error] of [[501, 1, /501 archivos.*500/], [21, 25 * 1024 * 1024, /525\.00 MiB.*500 MiB/]] as const) {
  test(`volume limit rejects ${count} files of ${size} bytes before downloading`, async () => {
    const h = harness('full');
    mock.method(SftpClient.prototype, 'list', async () => Array.from({ length: count }, (_, i) => ({
      name: `${i}_0043.csv`, type: '-', size, modifyTime: Date.now() - 120_000,
    })));
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, 'failed');
      assert.match((h.run as any).error, error);
      assert.equal(h.paths.get.length, 0);
      assert.equal(h.posts.length, 0);
      assert.equal(h.rule.active, true);
    } finally { mock.restoreAll(); }
  });
}

test('staging files are removed after a failure saving an API result', async () => {
  const h = harness('full');
  const originalMkdtemp = fs.mkdtemp;
  let directory = '';
  mock.method(fs, 'mkdtemp', async (prefix: string) => { directory = await originalMkdtemp(prefix); return directory; });
  mock.method(h.prisma.sftpApiUpload, 'update', async () => { throw new Error('database interrupted'); });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'needs_review');
    assert.equal(h.rule.active, true);
    assert.ok(directory);
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  } finally { mock.restoreAll(); }
});

test('a compact file marker retained by cleanup prevents resubmission without its old run', async () => {
  const h = harness('full', { previous: true });
  Object.assign(h.records[0], { runId: null, fileHash: null, error: null });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'no_files');
    assert.equal(h.paths.get.length, 0);
    assert.equal(h.posts.length, 0);
    assert.equal(h.records.length, 1);
  } finally { mock.restoreAll(); }
});

for (const failure of ['rejectShop', 'authFailShop', 'uncertainShop'] as const) {
  test(`${failure}: later shops continue and the failed store has a durable report`, async () => {
    const h = harness('delta', { [failure]: '0043', files: [{ name: '0043.csv' }, { name: '0044.csv' }] });
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, 'partial_failure');
      assert.equal(h.rule.active, true);
      assert.ok(h.uploads.some(u => u.shopId === '0043' && ['failed', 'unknown'].includes(u.status)));
      assert.ok(h.uploads.some(u => u.shopId === '0044' && u.status === 'succeeded'));
      assert.equal(h.records.find(r => r.fileName === '0044.csv').status, 'processed');
      assert.ok(h.records.find(r => r.fileName === '0043.csv').error.includes('0043'));
    } finally { mock.restoreAll(); }
  });
}

test('stores sharing one file continue after one store fails', async () => {
  const h = harness('delta', { rejectShop: '0043', content: '0043|001|3\n0044|002|4' });
  h.rule.shopSource = 'column';
  Object.assign(h.rule.mapping, { app_shop_id: 'A', app_item_id: 'B', stock: 'C' });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'partial_failure');
    assert.ok(h.uploads.some(u => u.shopId === '0044' && u.status === 'succeeded'));
    assert.equal(h.records.length, 1);
    assert.equal(h.records[0].status, 'partial_failure');
  } finally { mock.restoreAll(); }
});

test('age filter includes its cutoff and excludes old, future and nonmatching filenames', async () => {
  const now = Date.now();
  const h = harness('delta', { files: [
    { name: '0043.csv', ageMinutes: 30 }, { name: '0044.csv', ageMinutes: 31 },
    { name: '0045.csv', ageMinutes: -1 }, { name: '0046.txt', ageMinutes: 1 }, { name: '0047.csv', ageMinutes: 0.2 },
  ] });
  h.files[0].modified = now - 30 * 60_000;
  mock.method(Date, 'now', () => now);
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.deepEqual(h.paths.get.sort(), ['/upload/0043.csv', '/upload/0047.csv']);
    assert.equal(h.records.length, 2);
  } finally { mock.restoreAll(); }
});

for (const mode of ['full', 'delta'] as const) {
  test(`${mode}: unchanged modification time skips the same name unless explicit reset`, async () => {
    const h = harness(mode);
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      const sent = h.posts.length;
      h.files[0].buffer = Buffer.from('001234|Other|||18||8||20');
      h.run.status = 'pending';
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.posts.length, sent);
      assert.equal(h.run.status, 'no_files');
      h.records.splice(0);
      h.run.status = 'pending';
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.posts.length, sent + 1, 'old upload audits must not prevent an explicit file reset');
      assert.equal(h.records[0].status, 'processed');
    } finally { mock.restoreAll(); }
  });
}


test('full submits every store before polling the durable exact task IDs and only rechecks pending IDs', async () => {
  const h = harness('full', { files: [{ name: '0043.csv' }, { name: '0044.csv' }] });
  h.submissions.push(new Response('{"errno":0,"data":{"task_id" : 5764608000000000001}}'),
    new Response('{"errno":0,"data":{"taskID":5764608000000000002}}'));
  h.replies.push(Response.json({ errno: 0, data: { status: 3 } }),
    Response.json({ errno: 0, data: { status: 1 } }), Response.json({ errno: 0, data: { status: 1 } }));
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.posts.length, 2);
    assert.deepEqual(h.requests.filter(r => r.init?.method === 'POST').map(r => new URL(r.url).pathname.split('/').at(-1)),
      ['uploadGrocery', 'uploadGrocery', 'getGroceryMenuTaskInfo', 'getGroceryMenuTaskInfo', 'getGroceryMenuTaskInfo']);
    assert.deepEqual(h.confirmations, [
      { auth_token: 'private-token:0043', task_id: '5764608000000000001' },
      { auth_token: 'private-token:0044', task_id: '5764608000000000002' },
      { auth_token: 'private-token:0043', task_id: '5764608000000000001' },
    ]);
    assert.deepEqual(h.uploads.map(u => u.response.taskConfirmation.polls), [2, 1]);
    assert.ok(h.uploads.every(u => u.status === 'succeeded' && !JSON.stringify(u.response).includes('private-token')));
  } finally { mock.restoreAll(); }
});

for (const [name, response, expected, marker] of [
  ['terminal failure', { status: 2 }, 'failed', 'partial_failure'],
  ['partial', { status: 5 }, 'partial_failure', 'partial_failure'],
  ['reported issues', { status: 1, operationList: [{ failedList: [{ appItemID: '1' }] }] }, 'partial_failure', 'partial_failure'],
  ['still processing', { status: 4 }, 'confirmation_pending', 'confirmation_pending'],
  ['mismatched task', { taskID: '999', status: 1 }, 'unknown', 'needs_review'],
  ['mismatched shop', { app_shop_id: '9999', status: 1 }, 'unknown', 'needs_review'],
  ['nested success is not a task result', { operationList: [{ status: 1 }] }, 'unknown', 'needs_review'],
] as const) {
  test('full never moves or replays an unconfirmed file: ' + name, async () => {
    const h = harness('full');
    Object.assign(h.rule, { renameFile: true, renameRegex: '0043', renameReplacement: 'done' });
    mock.method(SftpClient.prototype, 'exists', async () => false);
    let renames = 0;
    mock.method(SftpClient.prototype, 'rename', async () => { renames++; });
    for (let i = 0; i < 3; i++) h.replies.push(Response.json({ errno: 0, data: response }));
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, expected === 'confirmation_pending' ? 'confirmation_pending' : 'partial_failure');
      assert.equal(h.uploads[0].status, expected);
      assert.equal(h.records[0].status, marker);
      assert.equal(h.records.length, 1);
      assert.equal(renames, 0);
      assert.equal(h.confirmations.length, ['unknown', 'confirmation_pending'].includes(expected) ? 3 : 1);
      if (marker !== 'partial_failure') {
        h.files[0].modified += 1000;
        h.files[0].buffer = Buffer.from('001234|New|||18||5||20');
        h.run.status = 'pending';
        await h.processor.process({ data: { runId: 'run' } } as any);
        assert.equal(h.run.status, 'no_files');
        assert.equal(h.paths.get.length, 1);
      }
      assert.equal(h.posts.length, 1);
    } finally { mock.restoreAll(); }
  });
}

test('full accepts an issued task as authoritative even after a conflicting response and checks only that ID', async () => {
  const h = harness('full');
  h.submissions.push(Response.json({ errno: 101, data: { taskId: '12345' } }, { status: 503 }));
  h.replies.push(new Response('slow down', { status: 429 }), Response.json({ errno: 10102 }),
    Response.json({ errno: 0, data: { status: 1, taskID: '12345' } }));
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.posts.length, 1);
    assert.equal(h.uploads[0].status, 'succeeded');
    assert.deepEqual(h.confirmations.map(c => c.task_id), ['12345', '12345', '12345']);
    assert.equal(h.requests.filter(r => r.url.includes('/authtoken/get')).length, 2);
  } finally { mock.restoreAll(); }
});

for (const task of [{}, { taskID: '0' }, { taskId: '345', task_id: '346' }]) {
  test('full cannot be processed without a usable task ID: ' + JSON.stringify(task), async () => {
    const h = harness('full');
    h.submissions.push(Response.json({ errno: 0, data: task }));
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.posts.length, 1);
      assert.equal(h.confirmations.length, 0);
      assert.equal(h.uploads[0].status, 'unknown');
      assert.equal(h.records[0].status, 'needs_review');
      assert.equal(h.run.status, 'partial_failure');
    } finally { mock.restoreAll(); }
  });
}

for (const mode of ['full', 'delta'] as const) {
  test(mode + ': a newer mtime triggers a fingerprint check, only changed content is uploaded once', async () => {
    const h = harness(mode);
    const run = async () => {
      h.run.status = 'pending';
      await h.processor.process({ data: { runId: 'run' } } as any);
    };
    try {
      await run();
      h.files[0].modified += 1000;
      await run();
      assert.equal(h.paths.get.length, 2);
      assert.equal(h.run.status, 'no_files');
      assert.equal(h.posts.length, 1);
      await run();
      assert.equal(h.paths.get.length, 2);
      h.files[0].modified += 1000;
      h.files[0].buffer = Buffer.from('001234|Queso|||18||8||20');
      await run();
      assert.equal(h.run.status, 'succeeded');
      assert.equal(h.posts.length, 2);
      assert.equal(h.records.length, 1);
      assert.equal(h.records[0].fileHash, createHash('sha256').update(h.files[0].buffer).digest('hex'));
      await run();
      assert.equal(h.posts.length, 2);
      assert.equal(h.confirmations.length, mode === 'full' ? 2 : 0);
    } finally { mock.restoreAll(); }
  });
}

test('old compacted marker with missing hash establishes a safe baseline before future replacements', async () => {
  const h = harness('delta', { previous: true });
  Object.assign(h.records[0], { fileHash: null, runId: null, modifiedAt: new Date(h.files[0].modified - 1000) });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'no_files');
    assert.equal(h.posts.length, 0);
    assert.equal(h.records[0].fileHash, createHash('sha256').update(h.files[0].buffer).digest('hex'));
    h.files[0].modified += 1000;
    h.files[0].buffer = Buffer.from('001234|Queso|||18||8||20');
    h.run.status = 'pending';
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.posts.length, 1);
  } finally { mock.restoreAll(); }
});

test('lost replacement claim cannot overwrite the previous marker or send', async () => {
  const h = harness('delta');
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    const prior = { ...h.records[0] };
    h.files[0].modified += 1000;
    h.files[0].buffer = Buffer.from('001234|Queso|||18||8||20');
    mock.method(h.prisma.sftpApiProcessedFile, 'updateMany', async () => ({ count: 0 }));
    h.run.status = 'pending';
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.records[0], prior);
  } finally { mock.restoreAll(); }
});

test('invalid files are reported without preventing valid files from updating', async () => {
  const h = harness('full', { files: [{ name: '0043.csv', content: 'invalid' }, { name: '0044.csv' }] });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'partial_failure');
    assert.equal(h.records.find(r => r.fileName === '0043.csv').status, 'failed');
    assert.ok(h.uploads.some(u => u.shopId === '0044' && u.status === 'succeeded'));
  } finally { mock.restoreAll(); }
});

test('queued runs use the current application root for listing, download and stat, ignoring legacy folder', async () => {
  const h = harness('delta');
  Object.assign(h.run.snapshot, { folder: '/old-integration-folder' });
  h.sftpApplication.rootPath = ' /new-root/catalog/../stock/ ';
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.deepEqual(h.paths.list, ['/new-root/stock/']);
    assert.deepEqual(h.paths.get, ['/new-root/stock/0043.csv']);
    assert.deepEqual(h.paths.stat, h.paths.get);
  } finally { mock.restoreAll(); }
});

for (const rootPath of [null, '', '   ']) {
  test(`empty application root ${JSON.stringify(rootPath)} uses the existing /upload default`, async () => {
    const h = harness('delta');
    h.sftpApplication.rootPath = rootPath;
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, 'succeeded');
      assert.deepEqual(h.paths.list, ['/upload']);
      assert.deepEqual(h.paths.get, ['/upload/0043.csv']);
    } finally { mock.restoreAll(); }
  });
}

test('invalid application root fails before connecting to SFTP', async () => {
  const h = harness('delta');
  h.sftpApplication.rootPath = 'relative/path';
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'failed');
    assert.equal(h.connections.length, 0);
    assert.equal(h.requests.length, 0);
  } finally { mock.restoreAll(); }
});

test('full sends signed menu+stock and stores exact encrypted body and redacted public JSON', async () => {
  const h = harness('full');
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.posts[0].merge_policy, 1);
    assert.equal(h.posts[0].items[0].stock, 7);
    assert.deepEqual(JSON.parse(decrypt(h.uploads[0].encryptedBody, key)), h.posts[0]);
    assert.equal(h.uploads[0].payload.auth_token, '<redacted>');
    assert.equal(h.uploads[0].response.data.auth_token, '<redacted>');
    assert.equal(h.uploads[0].taskId, '1234567890123456789');
    assert.match(h.uploads[0].sentAtMx, /America\/Mexico_City/);
  } finally { mock.restoreAll(); }
});
test('P2024 between batches resumes only the pending stock batch without repeating the first', async () => {
  const h = harness('delta', { content: Array.from({ length: 2001 }, (_, i) => `${i}||||||${i}`).join('\n') });
  let failures = 0;
  const execute = workloadMiddleware('sftp');
  mock.method(h.prisma.sftpApiRun, 'count', () => execute({ model: 'SftpApiRun', action: 'count',
    args: {}, dataPath: [], runInTransaction: false }, async () => {
    if (h.posts.length === 1 && failures === 0) {
      failures++;
      throw Object.assign(new Error('busy'), { code: 'P2024' });
    }
    return Number(h.run.status === 'running');
  }));
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(failures, 1);
    assert.equal(h.run.status, 'succeeded');
    assert.deepEqual(h.posts.map(p => p.stock_list.length), [2000, 1]);
    assert.equal(h.uploads.length, 2);
  } finally { mock.restoreAll(); }
});

test('delta submits only stock_list and chunks 2001 items into 2000+1', async () => {
  const h = harness('delta', { content: Array.from({ length: 2001 }, (_, i) => `${i}||||||${i}`).join('\n') });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.posts.length, 2);
    assert.deepEqual(Object.keys(h.posts[0]).sort(), ['auth_token', 'stock_list']);
    assert.equal(h.posts[0].stock_list.length, 2000);
    assert.deepEqual(h.limits, ['app:0043', 'cooldown', 'app:0043', 'cooldown']);
    assert.equal(h.posts[1].stock_list.length, 1);
    assert.deepEqual(h.posts[0].stock_list[0], { app_item_id: '0', stock: 0 });
    assert.ok(h.uploads.every(u => u.endpoint.endsWith('/setstockSync')));
  } finally { mock.restoreAll(); }
});
test('duplicate report is saved while the cheapest row is sent successfully', async () => {
  const h = harness('delta', { content: '001|Leche|||18||7||20\n001|Leche|||15||2||20' });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.posts[0].stock_list.length, 1);
    assert.equal(h.posts[0].stock_list[0].stock, 2);
    assert.equal(h.records[0].status, 'processed');
    assert.match(h.records[0].error, /Duplicado 001/);
    assert.match(h.records[0].error, /fila 2/);
  } finally { mock.restoreAll(); }
});

for (const mode of ['full', 'delta'] as const) {
  test(`${mode}: outgoing product IDs are normalized consistently with menu references`, async () => {
    const h = harness(mode, { content: '007509546695891.0|007509546695891.0|||18||7||20' });
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.posts.length, 1);
      const item = mode === 'full' ? h.posts[0].items[0] : h.posts[0].stock_list[0];
      assert.equal(item.app_item_id, '007509546695891');
      if (mode === 'full') {
        assert.equal(item.upc, '007509546695891');
        assert.equal(item.item_name, '007509546695891');
        assert.deepEqual(h.posts[0].categories[0].app_item_ids, ['007509546695891']);
      }
    } finally { mock.restoreAll(); }
  });
}

test('already recorded filenames are skipped before downloading or authenticating', async () => {
  const h = harness('delta', { previous: true });
  try { await h.processor.process({ data: { runId: 'run' } } as any); assert.equal(h.posts.length, 0); assert.equal(h.paths.get.length, 0); assert.equal(h.requests.length, 0); assert.equal(h.run.status, 'no_files'); }
  finally { mock.restoreAll(); }
});
test('network uncertainty retains audit and file marker without pausing other stores', async () => {
  const h = harness('full', { fail: true });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'partial_failure'); assert.equal(h.rule.active, true); assert.equal(h.records[0].status, 'needs_review');
    assert.equal(h.uploads[0].status, 'unknown'); assert.equal(h.posts.length, 1);
  } finally { mock.restoreAll(); }
});
test('interrupted worker preserves schedules and file deduplication while new files can run', async () => {
  const h = harness('full', { interrupted: true });
  const nextRunAt = new Date('2026-10-18T11:05:00Z');
  Object.assign(h.rule, { nextRunAt });
  h.records.push({ id: 'interrupted', ruleId: 'rule', runId: 'run', fileName: '0043.csv', status: 'processing' });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'needs_review');
    assert.equal(h.posts.length, 0);
    assert.equal(h.rule.active, true);
    assert.equal((h.rule as any).nextRunAt, nextRunAt);
    assert.equal(h.records[0].status, 'needs_review');
    h.files.push({ ...h.files[0], name: '0044.csv' });
    h.run.status = 'pending';
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.deepEqual(h.paths.get, ['/upload/0044.csv']);
    assert.equal(h.uploads.length, 1);
    assert.equal(h.uploads[0].shopId, '0044');
    assert.equal(h.records[0].status, 'needs_review');
  } finally { mock.restoreAll(); }
});

test('failure saving an API result preserves schedules and marks the upload uncertain', async () => {
  const h = harness('full');
  const nextRunAt = new Date('2026-10-18T11:05:00Z');
  Object.assign(h.rule, { nextRunAt });
  mock.method(h.prisma.sftpApiUpload, 'update', async () => { throw new Error('database interrupted'); });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'needs_review');
    assert.equal(h.posts.length, 1);
    assert.equal(h.uploads[0].status, 'unknown');
    assert.equal(h.records[0].status, 'needs_review');
    assert.equal(h.rule.active, true);
    assert.equal((h.rule as any).nextRunAt, nextRunAt);
  } finally { mock.restoreAll(); }
});

test('interruption recovery does not reactivate an already paused schedule', async () => {
  const h = harness('full', { interrupted: true });
  Object.assign(h.rule, { active: false, nextRunAt: null });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'needs_review');
    assert.equal(h.rule.active, false);
    assert.equal((h.rule as any).nextRunAt, null);
  } finally { mock.restoreAll(); }
});
test('invalid UPC symbols are saved in the file report and prevent sending that file', async () => {
  const h = harness('full', { content: 'ABC-123|Leche|||18||7||20' });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.records[0].status, 'failed');
    assert.match(h.records[0].error, /Fila 1: UPC inválido/);
    assert.equal(h.requests.length, 0);
  } finally { mock.restoreAll(); }
});

test('invalid file does not authenticate or submit partial menus', async () => {
  const h = harness('full', { content: 'bad|incomplete' });
  try { await h.processor.process({ data: { runId: 'run' } } as any); assert.equal(h.run.status, 'partial_failure'); assert.equal(h.records[0].status, 'failed'); assert.equal(h.uploads.length, 0); assert.equal(h.posts.length, 0); }
  finally { mock.restoreAll(); }
});
test('business rejection is recorded and stops subsequent stock batches', async () => {
  const h = harness('delta', { reject: true, content: Array.from({ length: 2001 }, (_, i) => `${i}||||||${i}`).join('\n') });
  try { await h.processor.process({ data: { runId: 'run' } } as any); assert.equal(h.run.status, 'partial_failure'); assert.equal(h.uploads[0].status, 'failed'); assert.equal(h.posts.length, 1); }
  finally { mock.restoreAll(); }
});


test('queued runs resolve rotated catalog credentials, without secrets in snapshots', async () => {
  const h = harness('delta');
  h.application.appSecret = encrypt('rotated-api-secret', key);
  h.sftpApplication.password = encrypt('rotated-sftp-secret', key);
  h.sftpApplication.host = 'rotated.example.test';
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.connections[0].password, 'rotated-sftp-secret');
    assert.equal(h.connections[0].host, 'rotated.example.test');
    const auth = new URL(h.requests[0].url);
    assert.equal(auth.searchParams.get('app_secret'), 'rotated-api-secret');
    assert.equal(auth.searchParams.get('app_id'), 'app');
    const post = h.requests.find(r => r.init?.method === 'POST');
    assert.equal(post.init.headers['didi-header-sign'], createHash('md5').update(post.init.body + 'rotated-api-secret').digest('hex'));
    assert.ok(!('password' in h.run.snapshot));
    assert.ok(!('appSecret' in h.run.snapshot));
  } finally { mock.restoreAll(); }
});

for (const unavailable of ['application', 'sftpApplication'] as const) {
  test('unavailable ' + unavailable + ' fails before any external request', async () => {
    const h = harness('full');
    h.prisma[unavailable].findFirst = async () => null;
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.run.status, 'failed');
      assert.equal(h.connections.length, 0);
      assert.equal(h.requests.length, 0);
    } finally { mock.restoreAll(); }
  });
}

test('invalid encrypted credentials finish the run instead of leaving it running', async () => {
  const h = harness('full');
  h.application.appSecret = 'invalid';
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'failed');
    assert.equal(h.connections.length, 0);
    assert.equal(h.requests.length, 0);
  } finally { mock.restoreAll(); }
});


for (const reject of [false, true]) test('renames only after all stores are confirmed: reject=' + reject, async () => {
  const h = harness('full', { reject, files: [{ name: 'DJ_PVP_DIDI_0043.csv' }] });
  Object.assign(h.rule, { renameFile: true, renameRegex: '^DJ_PVP_DIDI', renameReplacement: 'Procesed' });
  const renames: string[][] = [];
  let ended = false;
  mock.method(SftpClient.prototype, 'end', async () => { ended = true; });
  mock.method(SftpClient.prototype, 'exists', async () => false);
  mock.method(SftpClient.prototype, 'rename', async (from: string, to: string) => {
    assert.equal(ended, false);
    assert.equal(h.uploads[0].status, 'succeeded');
    renames.push([from, to]);
  });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, reject ? 'partial_failure' : 'succeeded');
    assert.equal(renames.length, reject ? 0 : 1);
    if (!reject) {
      assert.deepEqual(renames[0], ['/upload/DJ_PVP_DIDI_0043.csv', '/upload/Procesed_0043.csv']);
      assert.equal(h.records.length, 2);
    }
    assert.equal(ended, true);
  } finally { mock.restoreAll(); }
});

test('rename collision leaves the existing destination untouched and sends nothing', async () => {
  const h = harness('full');
  Object.assign(h.rule, { renameFile: true, renameRegex: '0043', renameReplacement: 'done' });
  mock.method(SftpClient.prototype, 'exists', async () => '-');
  mock.method(SftpClient.prototype, 'rename', async () => { assert.fail('must not overwrite'); });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.posts.length, 0);
    assert.equal(h.records[0].status, 'failed');
  } finally { mock.restoreAll(); }
});


test('full sends valid products per shop and persists every invalid-item report', async () => {
  const h = harness('full', { content: [
    'store|id|name|price|stock',
    '01|001|Leche|20|7', '01|002|Pan|bad|2', '01|003|Arroz|30|3',
    '02|004|Pan|-1|2', '03|005|Agua|10|4', '03|006|Agua|10|-1',
  ].join('\n') });
  Object.assign(h.rule, { hasHeader: true, shopSource: 'column', mapping: { app_shop_id: 'A', app_item_id: 'B', upc: 'B', item_name: 'C', price: 'D', stock: 'E' } });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.records[0].status, 'processed');
    assert.deepEqual(h.uploads.map(u => u.shopId), ['01', '03']);
    assert.deepEqual(h.posts.map(p => p.items.map((item: any) => item.app_item_id)), [['001', '003'], ['005']]);
    assert.deepEqual(h.posts[0].categories[0].app_item_ids, ['001', '003']);
    assert.match(h.records[0].error, /Fila 3:.*tienda 01, producto 002/);
    assert.match(h.records[0].error, /Fila 5:.*tienda 02, producto 004/);
    assert.match(h.records[0].error, /Fila 7:.*tienda 03, producto 006/);
  } finally { mock.restoreAll(); }
});

test('all-invalid prices produce reports and no authentication or empty menu', async () => {
  const h = harness('full', { content: '001|Leche|||18||7||bad\n002|Pan|||18||7||-1' });
  try {
    await h.processor.process({ data: { runId: 'run' } } as any);
    assert.equal(h.records[0].status, 'failed');
    assert.match(h.records[0].error, /Fila 1:.*producto 001/);
    assert.match(h.records[0].error, /Fila 2:.*producto 002/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.posts.length, 0);
  } finally { mock.restoreAll(); }
});

test('Full sends configured additional products while Delta excludes them', async () => {
  for (const mode of ['full', 'delta'] as const) {
    const h = harness(mode);
    Object.assign(h.rule, { additionalProducts: [{ app_item_id: '7702085005231', price: 12000, stock: 21 }] });
    try {
      await h.processor.process({ data: { runId: 'run' } } as any);
      assert.equal(h.posts.length, 1);
      if (mode === 'full') {
        const item = h.posts[0].items.find((entry: any) => entry.app_item_id === '7702085005231');
        assert.equal(item.price, 1200000);
        assert.equal(item.upc, item.app_item_id);
        assert.equal(item.item_name, item.app_item_id);
        assert.ok(h.posts[0].categories[0].app_item_ids.includes(item.app_item_id));
        assert.equal(h.uploads[0].itemCount, 2);
      } else {
        assert.deepEqual(h.posts[0].stock_list, [{ app_item_id: '001234', stock: 7 }]);
        assert.equal(h.uploads[0].itemCount, 1);
      }
    } finally { mock.restoreAll(); }
  }
});
