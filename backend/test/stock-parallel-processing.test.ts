import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { FileIntegrationProcessor } from '../src/file-integrations/file-integration.processor';

const dateParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit',
}).formatToParts(new Date());
const dateValue = (type: string) => dateParts.find(part => part.type === type)!.value;
const today = `${dateValue('year')}${dateValue('month')}${dateValue('day')}`;

test('Soriana stock processes one full daily wave concurrently', async () => {
  const files = Array.from({ length: 23 }, (_, index) => ({
    name: `preciosdidi_suc_${index + 10}_${today}_1.csv`,
    type: '-', size: 38, modifyTime: Date.now(),
  }));
  const targets = files.map((_, index) => ({
    appShopId: String(index + 10), upc: '*',
    overrides: [{ operator: 'gt', value: 2, setTo: 0 }],
  }));
  const rule = {
    id: 'rule', name: 'Soriana stock', kind: 'stock_transform',
    country: 'MX', sftpApplicationId: '33333333-3333-4333-8333-333333333333', active: true,
    filePattern: 'preciosdidi*', sourceScope: 'all',
    includedAppShopIds: [], excludedUpcs: [], delimiter: '|',
    stockColumn: 5, stockRules: [], stockTargets: targets,
    maxFilesPerRun: 250, fileStateInitializedAt: new Date(), lastRemoteModifiedAt: null,
  };
  let activeDownloads = 0;
  let peakDownloads = 0;
  let finalResult: any;
  let requestedLimit = 0;
  const replaced: string[] = [];
  const clients = Array.from({ length: 15 }, () => ({
    list: async () => files,
    mkdir: async () => true,
    get: async (path: string) => {
      activeDownloads++;
      peakDownloads = Math.max(peakDownloads, activeDownloads);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeDownloads--;
      const id = path.match(/preciosdidi_suc_(\d+)_/)?.[1];
      return Buffer.from(`${id}|12345|a|b|c|5\n`);
    },
  }));
  const prisma: any = {
    sftpApplication: { findFirst: async () => ({ id: rule.sftpApplicationId, stockLayoutVerifiedAt: new Date(), name: 'Soriana', brandLinks: [{ brandId: 'brand' }] }) },
    brand: { findMany: async () => [{ id: 'brand', brandName: 'Soriana' }] },
    shop: { findMany: async () => rule.stockTargets.map(({ appShopId }: any) => ({ appShopId, shopId: appShopId })) },
    fileIntegrationExecution: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ rule }),
      update: async ({ data }: any) => {
        if (data.status) finalResult = data;
        return {};
      },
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
    withClientPool: async (_id: string, size: number, action: any) => {
      assert.equal(size, 15);
      return action(clients, '/upload');
    },
    safeRemotePath: (root: string, name: string) => `${root}/${name}`,
  };
  const config: any = {
    get: (key: string, fallback: string) =>
      key === 'FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED' ? 'true' : fallback,
  };
  const processor = new FileIntegrationProcessor(prisma, sftp, {} as any, config);
  (processor as any).ensureActive = async () => {};
  (processor as any).priceFilterCandidates = async (_id: string, _initialized: Date, allFiles: any[], limit: number) => {
    requestedLimit = limit;
    return { scanAt: new Date(), files: allFiles };
  };
  (processor as any).markFileDone = async () => {};
  (processor as any).markFileFailed = async () => {};
  (processor as any).replaceRemoteFile = async (_client: any, _root: string, name: string, content: Buffer) => {
    replaced.push(name);
    return { backupPath: `/backup/${name}`, modifiedAt: new Date(), size: content.length };
  };
  await processor.process({ data: { executionId: 'execution' } } as any);
  assert.ok(peakDownloads >= 2, `Expected parallel downloads, saw ${peakDownloads}`);
  assert.equal(requestedLimit, 2_000);
  assert.equal(finalResult.status, 'done');
  assert.equal(finalResult.filesProcessed, 23);
  assert.equal(finalResult.result.files.length, 23);
  assert.equal(new Set(replaced).size, 23);
});
