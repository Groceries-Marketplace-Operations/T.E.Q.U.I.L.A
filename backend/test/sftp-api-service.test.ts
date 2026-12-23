import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { resolveSftpApiApplications } from '../src/sftp-api/sftp-api.credentials';
import { SftpApiService, RULE_SELECT } from '../src/sftp-api/sftp-api.service';
import { SftpApiScheduler } from '../src/sftp-api/sftp-api.scheduler';
import { SftpApiDto } from '../src/sftp-api/sftp-api.dto';
import { SftpApiController } from '../src/sftp-api/sftp-api.controller';

test('brand search rejects repeated or structured query values before calling the service', () => {
  const searches: string[] = [];
  const controller = new SftpApiController({ brandOptions: (q: string) => { searches.push(q); return []; } } as any);
  for (const value of [['a', 'b'], { name: 'a' }, null, 42]) {
    assert.throws(() => controller.brands(value), { status: 400 });
  }
  assert.equal(searches.length, 0);
  controller.brands();
  controller.brands('store');
  controller.brands('a'.repeat(101));
  assert.deepEqual(searches, ['', 'store', 'a'.repeat(100)]);
});

const actor = { id: 'actor', email: 'editor@example.com' };
const dto = {
  brandId: '10000000-0000-4000-8000-000000000001',
  applicationId: '10000000-0000-4000-8000-000000000002',
  sftpApplicationId: '10000000-0000-4000-8000-000000000003',
  maxFileAgeMinutes: 30, fileRegex: '\\.csv$', delimiter: '|', hasHeader: false,
  shopSource: 'filename' as const, shopRegex: '(\\d+)\\.csv$',
  mapping: { app_item_id: 'A', stock: 'B', upc: 'A', item_name: 'C', price: 'D' },
  schedules: [{ time: '08:00', mode: 'full' as const }], active: false,
};

function harness() {
  const application = { country: 'MX', appSecret: 'private-api-secret' };
  const sftpApplication = { brandId: dto.brandId as string | null, brandLinks: [] as {brandId: string}[], password: 'private-sftp-secret' };
  const saved: any[] = [];
  const audits: any[] = [];
  const prisma: any = {
    $transaction: (fn: any) => fn(prisma),
    $queryRaw: async () => [],
    brandConfigChange: { create: async ({ data }: any) => audits.push(data) },
    brand: { findFirst: async () => ({ country: 'MX' }) },
    application: { findFirst: async ({ where }: any) => { assert.equal(where.deletedAt, null); return application; } },
    sftpApplication: { findFirst: async ({ where }: any) => { assert.equal(where.active, true); assert.equal(where.deletedAt, null); return sftpApplication; } },
    sftpApiRule: {
      create: async (args: any) => { saved.push(args); return { id: 'rule', ...args.data }; },
      findUnique: async () => ({ id: 'rule', ...dto }),
    },
  };
  const service = new SftpApiService(prisma, { getJob: async () => null, add: async () => {} } as any);
  return { service, prisma, audits, saved, application, sftpApplication };
}

test('save rejects invalid regex syntax and oversized patterns before writing', async () => {
  const h = harness();
  for (const field of ['fileRegex', 'shopRegex']) {
    for (const pattern of ['[', 'a'.repeat(501)]) {
      await assert.rejects(h.service.save({ ...dto, [field]: pattern }, actor), { status: 400 });
    }
  }
  assert.equal(h.saved.length, 0);
});

test('save stores required catalog relations and never duplicates credentials', async () => {
  const h = harness();
  await h.service.save(dto, actor);
  assert.equal(h.saved[0].data.timeZone, 'America/Mexico_City');
  assert.equal(h.audits[0].actorEmail, actor.email);
  assert.equal(h.audits[0].brandId, dto.brandId);
  assert.equal(h.saved[0].data.applicationId, dto.applicationId);
  assert.equal(h.saved[0].data.sftpApplicationId, dto.sftpApplicationId);
  assert.equal(h.saved[0].data.nextRunAt, null);
  for (const key of ['password', 'appSecret', 'host', 'username', 'appId', 'folder']) assert.ok(!(key in h.saved[0].data));
  const select = JSON.stringify(RULE_SELECT);
  assert.ok(!select.includes('password'));
  assert.ok(!select.includes('appSecret'));
});

test('save rejects API applications from another country and SFTP applications from another brand', async () => {
  const h = harness();
  h.application.country = 'CO';
  await assert.rejects(h.service.save(dto, actor), /país/);
  h.application.country = 'MX';
  h.sftpApplication.brandId = 'other-brand';
  await assert.rejects(h.service.save(dto, actor), /otra marca/);
  assert.equal(h.saved.length, 0);
  h.sftpApplication.brandId = null;
  await h.service.save(dto, actor);
  assert.equal(h.saved.length, 1);
});

test('missing or deleted catalog entries fail validation', async () => {
  for (const model of ['brand', 'application', 'sftpApplication']) {
    const h = harness();
    h.prisma[model].findFirst = async () => null;
    await assert.rejects(resolveSftpApiApplications(h.prisma, dto));
  }
});

test('DTO accepts relation IDs and rejects legacy credential fields', async () => {
  assert.equal((await validate(plainToInstance(SftpApiDto, dto))).length, 0);
  const errors = await validate(plainToInstance(SftpApiDto, { ...dto, password: 'secret', appSecret: 'secret' }), { whitelist: true, forbidNonWhitelisted: true });
  assert.deepEqual(errors.map(e => e.property).sort(), ['appSecret', 'password']);
});

test('run snapshots contain relation IDs only and unavailable applications are rejected before enqueue', async () => {
  const h = harness();
  const snapshots: any[] = [];
  h.prisma.$queryRaw = async () => [];
  h.prisma.sftpApiRun = { count: async () => 0, create: async ({ data }: any) => { snapshots.push(data.snapshot); return { id: 'run' }; } };
  h.prisma.$transaction = async (fn: any) => fn(h.prisma);
  await h.service.run('rule', 'delta', 'actor');
  assert.equal(snapshots[0].applicationId, dto.applicationId);
  assert.equal(snapshots[0].sftpApplicationId, dto.sftpApplicationId);
  assert.ok(!JSON.stringify(snapshots).includes('secret'));
  h.prisma.application.findFirst = async () => null;
  await assert.rejects(h.service.run('rule', 'delta', 'actor'), /no está disponible/);
  assert.equal(snapshots.length, 1);
});

test('maximum file age must be a positive integer in minutes', async () => {
  for (const value of [0, -1, 1.5, 525601, '30', undefined]) {
    const errors = await validate(plainToInstance(SftpApiDto, { ...dto, maxFileAgeMinutes: value }));
    assert.ok(errors.some(e => e.property === 'maxFileAgeMinutes'));
  }
});

test('file reset is scoped to a rule and preserves upload audits', async () => {
  const h = harness();
  const deleted: any[] = [];
  h.prisma.$queryRaw = async () => [];
  h.prisma.sftpApiRun = { count: async () => 0 };
  h.prisma.sftpApiProcessedFile = { deleteMany: async ({ where }: any) => { deleted.push(where); return { count: 1 }; } };
  h.prisma.$transaction = async (fn: any) => fn(h.prisma);
  assert.deepEqual(await h.service.forgetProcessedFiles('rule', 'file'), { deleted: 1 });
  assert.deepEqual(deleted[0], { ruleId: 'rule', id: 'file' });
  await h.service.forgetProcessedFiles('rule');
  assert.deepEqual(deleted[1], { ruleId: 'rule' });
  h.prisma.sftpApiRun.count = async () => 1;
  await assert.rejects(h.service.forgetProcessedFiles('rule', 'file'), /termine/);
  assert.equal(deleted.length, 2);
  h.prisma.sftpApiRun.count = async () => 0;
  h.prisma.sftpApiProcessedFile.deleteMany = async () => ({ count: 0 });
  await assert.rejects(h.service.forgetProcessedFiles('rule', 'other-brand-file'), /no encontrado/);
});

test('file history excludes compact markers retained after automatic cleanup', async () => {
  const h = harness();
  const expected = { ruleId: 'rule', runId: { not: null } };
  h.prisma.sftpApiProcessedFile = {
    findMany: async ({ where }: any) => { assert.deepEqual(where, expected); return []; },
    count: async ({ where }: any) => { assert.deepEqual(where, expected); return 0; },
  };
  assert.deepEqual(await h.service.processedFiles('rule', 1), { data: [], total: 0, page: 1 });
});

test('file listing and reset stay scoped to the selected execution', async () => {
  const h = harness();
  let exists = true;
  h.prisma.sftpApiRun = {
    count: async () => 0,
    findFirst: async ({ where }: any) => { assert.deepEqual(where, { id: 'run', ruleId: 'rule' }); return exists ? { id: 'run' } : null; },
  };
  const expected = { ruleId: 'rule', runId: 'run' };
  const deleted: any[] = [];
  h.prisma.sftpApiProcessedFile = {
    findMany: async ({ where, skip, take }: any) => { assert.deepEqual(where, expected); assert.equal(skip, 20); assert.equal(take, 20); return [{ runId: 'run', status: 'error' }]; },
    count: async ({ where }: any) => { assert.deepEqual(where, expected); return 21; },
    deleteMany: async ({ where }: any) => { deleted.push(where); return { count: 1 }; },
  };
  h.prisma.$queryRaw = async () => [];
  h.prisma.$transaction = async (fn: any) => fn(h.prisma);
  assert.deepEqual(await h.service.processedFiles('rule', 2, 'run'), { data: [{ runId: 'run', status: 'error' }], total: 21, page: 2 });
  await h.service.forgetProcessedFiles('rule', undefined, 'run');
  await h.service.forgetProcessedFiles('rule', 'file', 'run');
  assert.deepEqual(deleted, [expected, { ...expected, id: 'file' }]);
  exists = false;
  await assert.rejects(h.service.processedFiles('rule', 2, 'run'), { status: 404 });
  await assert.rejects(h.service.forgetProcessedFiles('rule', undefined, 'run'), { status: 404 });
  assert.equal(deleted.length, 2);
});

test('picker filters catalogs by country and brand without selecting secrets', async () => {
  const h = harness();
  h.prisma.application.findMany = async ({ where, select }: any) => {
    assert.deepEqual(where, { deletedAt: null, country: 'MX' });
    assert.ok(!select.appSecret);
    return [];
  };
  h.prisma.sftpApplication.findMany = async ({ where, select }: any) => {
    assert.equal(where.active, true);
    assert.equal(where.deletedAt, null);
    assert.equal(where.purpose, 'catalog');
    assert.equal(where.deletedAt, null);
    assert.deepEqual(where.OR, [
      { brandLinks: { some: { brandId: dto.brandId } } },
      { brandLinks: { none: {} }, OR: [{ brandId: dto.brandId }, { brandId: null, linksUpdatedAt: null }] },
    ]);
    assert.ok(!select.password);
    return [];
  };
  assert.deepEqual(await h.service.applicationOptions(dto.brandId), { applications: [], sftpApplications: [] });
});


test('save persists encoding and rename options and rejects unsafe replacements', async () => {
  const h = harness();
  const options = { renameFile: true, renameRegex: '^DJ_PVP_DIDI', renameReplacement: 'Procesed', convertEncoding: true, sourceEncoding: 'windows-1252' };
  await h.service.save({ ...dto, ...options }, actor);
  for (const [key, value] of Object.entries(options)) assert.equal(h.saved[0].data[key], value);
  for (const renameRegex of ['', '[']) await assert.rejects(h.service.save({ ...dto, ...options, renameRegex }, actor), { status: 400 });
  await assert.rejects(h.service.save({ ...dto, ...options, renameReplacement: '../done' }, actor), { status: 400 });
  const errors = await validate(plainToInstance(SftpApiDto, { ...dto, sourceEncoding: 'invalid' }));
  assert.ok(errors.some(error => error.property === 'sourceEncoding'));
});

test('additional products can only be saved on an existing SFTP configuration', async () => {
  const h = harness();
  let writes = 0;
  h.prisma.sftpApiRule.update = async ({ data }: any) => { writes++; return data; };
  const product = { app_item_id: '000123', price: 12000, stock: 21 };
  assert.deepEqual(await h.service.saveProducts('rule', [product], actor), { additionalProducts: [product] });
  await assert.rejects(h.service.saveProducts('rule', [{ ...product, stock: -1 }], actor), { status: 400 });
  assert.equal(writes, 1);
  h.prisma.sftpApiRule.findUnique = async () => null;
  await assert.rejects(h.service.saveProducts('missing', [product], actor), { status: 404 });
  assert.equal(writes, 1);
});

test('updates only log changed settings and preserve zone for older clients', async () => {
  const h = harness();
  const rule = { ...dto, timeZone: 'America/Bogota', password: 'secret' };
  h.prisma.sftpApiRule.findUnique = async () => rule;
  h.prisma.sftpApiRule.update = async ({ data }: any) => data;
  const result = await h.service.save(dto, actor, 'rule');
  assert.equal(result.timeZone, rule.timeZone);
  assert.equal(h.audits.length, 0);
  await h.service.save({ ...dto, timeZone: 'America/Costa_Rica' }, actor, 'rule');
  assert.deepEqual(h.audits[0].changes, [{ field: 'timeZone', previous: rule.timeZone, current: 'America/Costa_Rica' }]);
  assert.ok((await validate(plainToInstance(SftpApiDto, { ...dto, timeZone: 'UTC' }))).some(e => e.property === 'timeZone'));
});

test('shared SFTP accounts only accept linked brands, even with an empty or stale legacy brand', async () => {
  const h = harness();
  h.sftpApplication.brandLinks = [{ brandId: 'other-brand' }, { brandId: 'third-brand' }];
  await assert.rejects(h.service.save(dto, actor), /otra marca/);
  h.sftpApplication.brandId = null;
  await assert.rejects(h.service.save(dto, actor), /otra marca/);
  assert.equal(h.saved.length, 0);
  h.sftpApplication.brandLinks.push({ brandId: dto.brandId });
  await h.service.save(dto, actor);
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].data.applicationId, dto.applicationId);
});

test('SFTP to API cannot use a promotion source or one cleared by an administrator', async () => {
  const h = harness();
  Object.assign(h.sftpApplication, { purpose: 'promotions' });
  await assert.rejects(h.service.save(dto, actor), /SFTP de catálogo/);
  Object.assign(h.sftpApplication, { purpose: 'catalog', brandId: null, linksUpdatedAt: new Date() });
  await assert.rejects(h.service.save(dto, actor), /otra marca/);
});

function recoveryHarness() {
  const h = harness();
  const rule = { id: 'rule', ...dto, active: true, nextRunAt: new Date(Date.now() + 3600_000) };
  const source = { id: 'source', mode: 'delta', trigger: 'scheduled', status: 'needs_review', finishedAt: new Date(Date.now() - 120_000) };
  const files = [{ fileName: 'uncertain.csv' }, { fileName: 'unsent.csv' }];
  const writes = [{ fileName: 'uncertain.csv' }];
  let locked = false;
  h.prisma.$queryRaw = async (query: TemplateStringsArray) => { assert.match(query.join('?'), /FOR UPDATE/); locked = true; };
  h.prisma.sftpApiRule.findUnique = async () => rule;
  h.prisma.sftpApiRule.update = async () => assert.fail('recovery must not move the schedule');
  h.prisma.sftpApiRun = {
    count: async () => 0,
    findFirst: async ({ where, orderBy }: any) => {
      assert.ok(locked);
      assert.deepEqual(where, { ruleId: rule.id });
      assert.equal(orderBy[0].createdAt, 'desc');
      return h.saved.at(-1) ?? source;
    },
    create: async ({ data }: any) => {
      const created = { id: 'recovery', ...data };
      h.saved.push(created);
      return created;
    },
  };
  h.prisma.sftpApiProcessedFile = { findMany: async ({ where, select }: any) => {
    assert.equal(where.ruleId, rule.id);
    assert.equal(where.runId, source.id);
    assert.deepEqual(where.status.in.sort(), ['failed', 'needs_review']);
    assert.deepEqual(where.fileHash, { not: '' });
    assert.equal(where.modifiedAt.lte - where.modifiedAt.gte, rule.maxFileAgeMinutes * 60_000);
    assert.deepEqual(select, { fileName: true });
    return files;
  } };
  h.prisma.sftpApiUpload = { findMany: async ({ where, select }: any) => {
    assert.deepEqual(where, { runId: source.id, fileName: { in: files.map(f => f.fileName) }, endpoint: { not: '/v1/auth/authtoken/get' } });
    assert.deepEqual(select, { fileName: true });
    return writes;
  } };
  return { ...h, rule, source, files, writes };
}

test('one early recovery per scheduled interruption, even if the recovery itself fails', async () => {
  for (const mode of ['delta', 'full'] as const) {
    const h = recoveryHarness();
    Object.assign(h.source, { mode, status: mode === 'full' ? 'failed' : 'needs_review' });
    const run = await h.service.recover('rule', mode, 'source');
    assert.equal(run?.queued, true);
    assert.equal(run?.trigger, 'recovery');
    assert.equal(run?.mode, mode);
    assert.equal(h.saved[0].snapshot.recoveryOf, 'source');
    Object.assign(h.saved[0], { status: 'failed', finishedAt: h.source.finishedAt });
    assert.equal(await h.service.recover('rule', mode, 'source'), null);
    assert.equal(await h.service.recover('rule', mode, 'recovery'), null);
    assert.equal(h.saved.length, 1);
  }
});

test('recovery skips audited or expired files and rechecks eligibility inside the rule lock', async () => {
  const h = recoveryHarness();
  const recover = () => h.service.recover('rule', 'delta', 'source');
  assert.equal(await h.service.recover('rule', 'delta', ''), null);
  assert.equal(await h.service.recover('rule', 'full', 'source'), null);
  for (const change of [
    { id: 'newer' }, { trigger: 'manual' }, { status: 'partial_failure' }, { status: 'running' },
    { finishedAt: new Date() }, { finishedAt: new Date(Date.now() - 660_000) },
  ]) {
    const original = { ...h.source };
    Object.assign(h.source, change);
    assert.equal(await recover(), null);
    Object.assign(h.source, original);
  }
  h.rule.active = false;
  assert.equal(await recover(), null);
  h.rule.active = true;
  h.rule.nextRunAt = new Date(Date.now() - 1000);
  assert.equal(await recover(), null);
  h.rule.nextRunAt = new Date(Date.now() + 3600_000);
  h.writes.push({ fileName: 'unsent.csv' });
  assert.equal(await recover(), null);
  h.files.length = 0;
  assert.equal(await recover(), null);
  assert.equal(h.saved.length, 0);
});

test('scheduler prioritizes normal runs and checks just the latest interruption per rule, one to ten minutes after completion', async () => {
  const calls: string[] = [];
  const due = new Date('2026-12-23T08:00:00Z');
  const prisma = {
    sftpApiRun: { findMany: async ({ where, orderBy }: any) => {
      if (!where.trigger) return [{ id: 'pending' }];
      assert.equal(where.trigger, 'scheduled');
      assert.deepEqual(where.status.in.sort(), ['failed', 'needs_review']);
      assert.equal(where.rule.active, true);
      assert.equal(where.rule.brand.deletedAt, null);
      const now = where.rule.nextRunAt.gt;
      assert.equal(now - where.finishedAt.lte, 60_000);
      assert.equal(now - where.finishedAt.gte, 600_000);
      assert.deepEqual(orderBy, { finishedAt: 'desc' });
      return [{ id: 'latest', ruleId: 'a', mode: 'delta' }, { id: 'old', ruleId: 'a', mode: 'full' }, { id: 'second', ruleId: 'b', mode: 'full' }];
    } },
    sftpApiRule: { findMany: async () => [{ id: 'due', nextRunAt: due, schedules: [{ time: '08:00', mode: 'full' }], timeZone: 'UTC' }] },
  };
  const service = {
    enqueue: async (id: string) => { calls.push(id); },
    run: async (id: string) => { calls.push(id); },
    recover: async (id: string, mode: string, source: string) => { calls.push([id, mode, source].join('/')); },
  };
  await new SftpApiScheduler(prisma as any, service as any).tick();
  assert.deepEqual(calls, ['pending', 'due', 'a/delta/latest', 'b/full/second']);
});
