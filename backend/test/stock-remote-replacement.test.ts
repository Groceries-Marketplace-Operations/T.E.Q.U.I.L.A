import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { FileIntegrationProcessor } from '../src/file-integrations/file-integration.processor';

type ChangeDuring = 'upload' | 'verification' | 'none';

function fixture(changeDuring: ChangeDuring = 'none', corruptTemporary = false, rejectPublication = false) {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => dateParts.find(value => value.type === type)!.value;
  const fileName = `preciosdidi_suc_10_${part('year')}${part('month')}${part('day')}_3.csv`;
  const rootPath = '/upload';
  const executionId = 'execution';
  const sourcePath = `${rootPath}/${fileName}`;
  const temporaryPath = `${rootPath}/.${fileName}.${executionId}.tmp`;
  const backupPath = `${rootPath}/.tequila-backup/${executionId}/${fileName}`;
  const original = Buffer.from('10|12345|item|10|10|5\n');
  // Keep exactly the same size: metadata/size checks cannot catch this update.
  const providerUpdate = Buffer.from('10|12345|item|10|10|9\n');
  const output = Buffer.from('10|12345|item|10|10|0\n');
  const remote = new Map<string, Buffer>([[sourcePath, original]]);
  const actions: string[] = [];
  const failures: string[] = [];
  let finalResult: any;
  let completed = 0;
  const file = { name: fileName, type: '-', size: original.length, modifyTime: Date.now() };
  const client: any = {
    list: async () => [file],
    mkdir: async () => true,
    get: async (path: string) => {
      actions.push(`get:${path}`);
      const value = remote.get(path);
      assert.ok(value, `Missing remote file ${path}`);
      if (path === temporaryPath && changeDuring === 'verification') remote.set(sourcePath, providerUpdate);
      return Buffer.from(value);
    },
    put: async (value: Buffer, path: string) => {
      actions.push(`put:${path}`);
      remote.set(path, corruptTemporary ? Buffer.from('corrupt') : Buffer.from(value));
      if (changeDuring === 'upload') remote.set(sourcePath, providerUpdate);
    },
    delete: async (path: string) => { actions.push(`delete:${path}`); remote.delete(path); },
    rename: async (from: string, to: string) => {
      actions.push(`rename:${from}:${to}`);
      if (rejectPublication && from === temporaryPath) throw new Error('Publication rejected');
      const value = remote.get(from);
      assert.ok(value, `Missing rename source ${from}`);
      assert.equal(remote.has(to), false, `Refuse overwrite of ${to}`);
      remote.set(to, value);
      remote.delete(from);
    },
    stat: async (path: string) => ({ size: remote.get(path)!.length, modifyTime: Date.now() }),
  };
  const rule: any = {
    id: 'rule', name: 'Soriana stock', kind: 'stock_transform', country: 'MX',
    sftpApplicationId: '33333333-3333-4333-8333-333333333333', active: true, filePattern: 'preciosdidi*', sourceScope: 'all',
    includedAppShopIds: [], excludedUpcs: [], delimiter: '|', stockColumn: 5, stockRules: [],
    stockTargets: [{ appShopId: '10', upc: '*', overrides: [{ operator: 'gt', value: 2, setTo: 0 }] }],
    maxFilesPerRun: 250, fileStateInitializedAt: new Date(), lastRemoteModifiedAt: null,
  };
  const prisma: any = {
    sftpApplication: { findFirst: async () => ({ id: rule.sftpApplicationId, stockLayoutVerifiedAt: new Date(), name: 'Woolworth', brandLinks: [{ brandId: 'brand' }] }) },
    brand: { findMany: async () => [{ id: 'brand', brandName: 'Del Sol' }] },
    shop: { findMany: async () => rule.stockTargets.map(({ appShopId }: any) => ({ appShopId, shopId: appShopId })) },
    fileIntegrationExecution: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ rule }),
      update: async ({ data }: any) => { if (data.status) finalResult = data; return {}; },
    },
    fileIntegrationFileState: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ stockFingerprint: null, stockOutputValues: null }),
      count: async () => 0,
    },
    fileIntegrationRule: { update: async () => ({}) },
    $transaction: async (actions: Promise<unknown>[]) => Promise.all(actions),
  };
  const sftp: any = {
    withClientPool: async (_id: string, _size: number, callback: any) => callback([client], rootPath),
    safeRemotePath: (root: string, name: string) => `${root}/${name}`,
  };
  const config: any = { get: (key: string, fallback: string) =>
    key === 'FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED' ? 'true' : fallback };
  const processor = new FileIntegrationProcessor(prisma, sftp, {} as any, config);
  (processor as any).ensureActive = async () => {};
  (processor as any).priceFilterCandidates = async () => ({ scanAt: new Date(), files: [file] });
  (processor as any).markFileDone = async () => { completed++; };
  (processor as any).markFileFailed = async (_rule: string, _file: string, error: string) => { failures.push(error); };
  const expectedHash = createHash('sha256').update(original).digest('hex');
  return { processor, client, remote, actions, failures, original, providerUpdate, output, sourcePath,
    temporaryPath, backupPath, expectedHash, run: async () => {
      await processor.process({ data: { executionId } } as any);
      return { finalResult, completed };
    }, replace: (withFreshness = true) => (processor as any).replaceRemoteFile(
      client, rootPath, fileName, output, executionId, true, withFreshness ? expectedHash : undefined,
    ) };
}

for (const phase of ['upload', 'verification'] as const) {
  test(`stock refuses provider change during temporary ${phase} without renaming source`, async () => {
    const f = fixture(phase);
    const { finalResult, completed } = await f.run();
    assert.equal(finalResult.status, 'failed');
    assert.equal(completed, 0);
    assert.match(f.failures[0], /Source changed during stock processing/);
    assert.deepEqual(f.remote.get(f.sourcePath), f.providerUpdate);
    assert.equal(f.remote.has(f.temporaryPath), false);
    assert.equal(f.remote.has(f.backupPath), false);
    assert.equal(f.actions.filter(value => value.startsWith('rename:')).length, 0);
    assert.equal(f.actions.filter(value => value === `get:${f.sourcePath}`).length, 2,
      'Only the initial download and the moved full freshness download are needed');
    assert.equal(f.actions.filter(value => value === `get:${f.temporaryPath}`).length, 1);
    assert.equal(f.actions.filter(value => value.startsWith('put:')).length, 1);
    assert.ok(f.actions.lastIndexOf(`get:${f.sourcePath}`) > f.actions.indexOf(`get:${f.temporaryPath}`));
  });
}

test('stock publishes unchanged source after full temporary and source verification', async () => {
  const f = fixture();
  const { finalResult, completed } = await f.run();
  assert.equal(finalResult.status, 'done');
  assert.equal(completed, 1);
  assert.deepEqual(f.remote.get(f.sourcePath), f.output);
  assert.deepEqual(f.remote.get(f.backupPath), f.original);
  assert.equal(f.remote.has(f.temporaryPath), false);
  assert.equal(f.actions.filter(value => value === `get:${f.sourcePath}`).length, 2);
  const finalRead = f.actions.lastIndexOf(`get:${f.sourcePath}`);
  assert.equal(f.actions[finalRead + 1], `rename:${f.sourcePath}:${f.backupPath}`);
});

test('non-stock replacement keeps its existing transfers without source freshness argument', async () => {
  const f = fixture();
  await f.replace(false);
  assert.deepEqual(f.remote.get(f.sourcePath), f.output);
  assert.deepEqual(f.remote.get(f.backupPath), f.original);
  assert.deepEqual(f.actions.filter(value => value.startsWith('get:')), [`get:${f.temporaryPath}`]);
});

test('stock temporary hash mismatch cleans temporary and preserves original', async () => {
  const f = fixture('none', true);
  await assert.rejects(f.replace(), /temporary file verification failed/);
  assert.deepEqual(f.remote.get(f.sourcePath), f.original);
  assert.equal(f.remote.has(f.temporaryPath), false);
  assert.equal(f.actions.filter(value => value.startsWith('rename:')).length, 0);
});

test('stock publication rejection retains existing rollback of original file', async () => {
  const f = fixture('none', false, true);
  await assert.rejects(f.replace(), /Publication rejected/);
  assert.deepEqual(f.remote.get(f.sourcePath), f.original);
  assert.equal(f.remote.has(f.temporaryPath), false);
  assert.equal(f.remote.has(f.backupPath), false);
  assert.ok(f.actions.includes(`rename:${f.backupPath}:${f.sourcePath}`));
});