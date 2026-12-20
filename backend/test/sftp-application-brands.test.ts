import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../src/access-control/permissions.decorator';
import { WriteAccessGuard } from '../src/auth/guards/write-access.guard';
import { PrismaService } from '../src/prisma/prisma.service';
import { UpdateSftpApplicationDto } from '../src/sftp-applications/dto/update-sftp-application.dto';
import { SftpApplicationsController } from '../src/sftp-applications/sftp-applications.controller';
import { SftpApplicationsService } from '../src/sftp-applications/sftp-applications.service';

const first = 'f200643f-b7ea-4064-b9db-533a7d80ae61';
const second = '5696781c-eaa2-4aaa-9928-28dd921b8796';
const third = 'c06f6fa0-57f8-4989-af8e-212cd014f38f';
const sftp = 'd5cf1820-c547-4562-89b0-535192a23e90';
const editor = '7d108747-0c56-4561-8277-63f07b695928';
const revision = '2026-12-01T08:10:30.123Z';
const standardLayout = { shopColumn: 1, upcColumn: 2, stockColumn: 6, columnCount: 6, delimiter: '|' };
const customLayout = { shopColumn: 2, upcColumn: 1, stockColumn: 4, columnCount: 7, delimiter: '\t' };
const app = { id: 'a', appName: 'MX_Example', deletedAt: null };
const catalog = [
  { id: first, brandId: '5764608570000000123', brandName: 'Farmacia', application: app, _count: { shops: 10 } },
  { id: second, brandId: '5764608570000000124', brandName: 'Farmacia 2', application: app, _count: { shops: 5 } },
  { id: third, brandId: '5764608570000000125', brandName: 'Otra', application: { ...app, id: 'b' }, _count: { shops: 1 } },
];

function fixture(previous: string[] = [first], stock?: 'rule' | 'running' | 'idle') {
  const writes: Record<string, any>[] = [];
  const engineWrites: Record<string, any>[] = [];
  const stateWrites: Record<string, any>[] = [];
  const record = {
    id: sftp, purpose: stock ? 'catalog' : 'promotions', updatedAt: new Date(revision),
    stockControlEnabled: !!stock, active: true, name: previous.length ? 'Woolworth' : 'Soriana',
    stockLayout: null, stockLayoutVerifiedAt: stock ? new Date(revision) : null,
    rootPath: null, host: 'sftp.invalid', username: 'test', port: 22,
    brandLinks: catalog.filter(b => previous.includes(b.id)).map(brand => ({ brand })),
    linksUpdatedBy: { name: 'Operator' },
  };
  const save = ({ data }: any) => {
    writes.push(data);
    return record;
  };
  const db = {
    account: { findFirst: async ({ where }: any) => {
      assert.deepEqual(where.roles, { has: "super_admin" });
      assert.equal(where.deletedAt, null);
      return where.id === editor ? { id: editor } : null;
    } },
    $transaction: (fn: (tx: unknown) => unknown) => fn(db),
    $queryRaw: async () => [{ id: sftp, count: 2 }],
    stockControlItemRule: { findFirst: async ({ where }: any) => {
      assert.deepEqual(where, { sftpApplicationId: sftp, deletedAt: null });
      return stock === 'rule' ? { id: first } : null;
    } },
    fileIntegrationRule: {
      findFirst: async ({ where }: any) => {
        assert.equal(where.sftpApplicationId, sftp);
        assert.equal(where.kind, 'stock_transform');
        assert.deepEqual(where.OR, [{ active: true }, { executions: { some: { status: { in: ['pending', 'running'] } } } }]);
        return stock === 'running' ? { id: first } : null;
      },
      updateMany: async (args: any) => { engineWrites.push(args); return { count: 1 }; },
    },
    fileIntegrationFileState: { updateMany: async (args: any) => {
      stateWrites.push(args);
      return { count: 4 };
    } },
    shop: { findMany: async () => [{ shopId: '5764608570000000999', appShopId: '09' }] },
    sftpApplication: {
      findFirst: async ({ where }: any) => {
        if (where.stockControlEnabled) {
          const data = writes[writes.length - 1];
          assert.ok(data?.stockControlEnabled);
          assert.equal(data.purpose, 'catalog');
          return { ...record, brandLinks: data.brandLinks?.create ?? previous.map(brandId => ({ brandId })) };
        }
        return { ...record, brandLinks: previous.map(brandId => ({ brandId })) };
      },
      findMany: async ({ where, select }: any) => {
        assert.equal(where.purpose, 'promotions');
        assert.equal(where.OR[3].brandLinks.some.brand.OR[1].brandId.contains, '576460');
        assert.equal(select.password, undefined);
        return [record];
      },
      count: async () => 1,
      create: save, update: save,
    },
    brand: {
      findMany: async ({ where, select }: any) => {
        assert.equal(where.deletedAt, null);
        if (where.country === 'MX') return catalog.filter(b => b.id !== third && (!where.id || where.id.in.includes(b.id)));
        assert.equal(select.application.select.appSecret, undefined);
        return catalog.filter(b => !where.id || where.id.in.includes(b.id));
      },
      count: async () => catalog.length,
    },
  };
  const service = new SftpApplicationsService(db as unknown as PrismaService, new ConfigService({ APP_SECRET_ENCRYPTION_KEY: '52'.repeat(32) }));
  return { service, writes, engineWrites, stateWrites };
}

test('validates distinct UUIDs and explicit purpose, preserving empty selection and partial edits', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  const validate = (input: unknown) => pipe.transform(input, { type: 'body', metatype: UpdateSftpApplicationDto });
  for (const input of [{ brandIds: [first, first.toUpperCase()] }, { brandIds: ['123'] }, { brandIds: null },
    { brandIds: first }, { purpose: 'api' }, { linksUpdatedById: 'spoofed' },
    { stockControlEnabled: 'true' }, { stockControlEnabled: null }, { stockLayout: null },
    { stockLayout: [] }, { stockLayoutVerifiedAt: revision }]) {
    await assert.rejects(validate(input), BadRequestException);
  }
  await validate({ brandIds: [], purpose: 'catalog', expectedUpdatedAt: revision });
  await validate({ active: false });
  await validate({ stockControlEnabled: true });
  await validate({ stockLayout: customLayout });
  await validate({ brandId: first });
});

test('stock setup resolves linked Mexican catalog brands on create and edit, without connecting to SFTP', async () => {
  const { service, writes } = fixture();
  const account = {
    name: 'Woolworth', host: 'test.invalid', username: 'operator', password: 'example', port: 22,
    stockControlEnabled: true, brandIds: [first, second],
  };
  await assert.rejects(service.create({ ...account, brandIds: [] }, editor), BadRequestException);
  await assert.rejects(service.create({ ...account, active: false }, editor), BadRequestException);
  await assert.rejects(service.update(sftp, { stockControlEnabled: true }, editor), BadRequestException);
  assert.equal(writes.length, 0);
  await service.create(account, editor);
  await service.update(sftp, { purpose: 'catalog', stockControlEnabled: true, brandIds: [second] }, editor);
  assert.equal(writes[0].stockControlEnabled, true);
  assert.deepEqual(writes[0].stockLayout, standardLayout);
  assert.equal(writes[1].stockControlEnabled, true);
  assert.equal(writes[1].linksUpdatedById, editor);
  await assert.rejects(service.update(sftp, { purpose: 'catalog', stockControlEnabled: true, brandIds: [third] }, editor), /México/);
});

test('layout edits with paused rules invalidate verification, synchronize only this account and preserve stock outputs', async () => {
  for (const brands of [[], [first]]) {
    const { service, writes, engineWrites, stateWrites } = fixture(brands, 'rule');
    await service.update(sftp, { stockLayout: customLayout }, editor);
    assert.deepEqual(writes[0].stockLayout, customLayout);
    assert.equal(writes[0].stockLayoutVerifiedAt, null);
    assert.equal(writes[0].linksUpdatedById, editor);
    const scope = { sftpApplicationId: sftp, kind: 'stock_transform', active: false, deletedAt: null };
    assert.deepEqual(engineWrites[0].where, scope);
    assert.equal(engineWrites[0].data.stockColumn, 3);
    assert.equal(engineWrites[0].data.delimiter, '\t');
    assert.deepEqual(stateWrites[0].where, { rule: scope });
    assert.equal(stateWrites[0].data.status, 'pending');
    assert.equal('stockFingerprint' in stateWrites[0].data, false);
    assert.equal('stockOutputValues' in stateWrites[0].data, false);
  }
});

test('unmodified defaults and credentials preserve verification, destination and brand edits invalidate it', async () => {
  const { service, writes, engineWrites } = fixture([first], 'idle');
  await service.update(sftp, { stockLayout: standardLayout, password: 'new' }, editor);
  assert.equal(writes[0].stockLayoutVerifiedAt, undefined);
  assert.equal(writes[0].linksUpdatedById, undefined);
  await service.update(sftp, { rootPath: '/other' }, editor);
  await service.update(sftp, { brandIds: [second] }, editor);
  assert.equal(writes[1].stockLayoutVerifiedAt, null);
  assert.equal(writes[2].stockLayoutVerifiedAt, null);
  assert.equal(engineWrites.length, 0);
});

test('blocks layout edits while processing, on non-stock accounts and with invalid column mappings', async () => {
  const { service, writes } = fixture([first], 'running');
  await assert.rejects(service.update(sftp, { stockLayout: customLayout }, editor), /Pausa el procesamiento/);
  await assert.rejects(fixture().service.update(sftp, { stockLayout: customLayout }, editor), /Habilita/);
  for (const invalid of [{ shopColumn: 6 }, { columnCount: 101 }, { upcColumn: 0 }, { delimiter: ':' }]) {
    await assert.rejects(service.update(sftp, { stockLayout: { ...standardLayout, ...invalid } }, editor), BadRequestException);
  }
  assert.equal(writes.length, 0);
});

test('stock rules and running jobs block changes of destination, removal and disconnection while allowing password rotation', async () => {
  for (const stock of ['rule', 'running'] as const) {
    const { service, writes } = fixture([first], stock);
    for (const patch of [
      { active: false }, { stockControlEnabled: false }, { purpose: 'promotions' as const },
      { brandIds: [second] }, { host: 'new.invalid' }, { username: 'other' }, { rootPath: '/other' }, { port: 2022 },
    ]) {
      await assert.rejects(service.update(sftp, patch, editor), /Control de stock/);
    }
    await assert.rejects(service.remove(sftp), /Control de stock/);
    assert.equal(writes.length, 0);
    await service.update(sftp, { password: 'rotated', rootPath: '', username: 'test', brandIds: [first] }, editor);
    assert.equal(writes[0].stockControlEnabled, true);
  }
});

test('legacy Soriana preserves its access without explicit links, and an unused account can leave stock control', async () => {
  const soriana = fixture([], 'rule');
  await soriana.service.update(sftp, { password: 'rotated', brandIds: [], stockControlEnabled: true }, editor);
  assert.equal(soriana.writes[0].brandLinks, undefined);
  await assert.rejects(soriana.service.update(sftp, { name: 'Other' }, editor), /Control de stock/);
  const idle = fixture([first], 'idle');
  await idle.service.update(sftp, { stockControlEnabled: false }, editor);
  assert.equal(idle.writes[0].stockControlEnabled, false);
});

test('changing brand links requires write permission, listing requires view permission', () => {
  const reflector = new Reflector();
  for (const fn of ['list', 'brandOptions', 'create', 'update', 'remove'] as const) {
    const handler = SftpApplicationsController.prototype[fn];
    const view = reflector.getAllAndOverride(PERMISSIONS_KEY, [handler, SftpApplicationsController]);
    assert.deepEqual(view, ['sftp_applications.manage']);
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) ?? [];
    assert.equal(guards.includes(WriteAccessGuard), fn !== 'list' && fn !== 'brandOptions');
  }
});

test('one brand may belong to independent catalog and shared promotion SFTPs without touching the API', async () => {
  const { service, writes } = fixture();
  const connection = { host: 'test.invalid', username: 'operator', password: 'example', port: 22 };
  await service.create({ ...connection, name: 'Normal', brandId: first }, editor);
  await service.create({ ...connection, name: 'Promo', purpose: 'promotions', brandIds: [first, second] }, editor);
  assert.equal(writes[0].purpose, 'catalog');
  assert.equal(writes[0].brandId, first);
  assert.equal(writes[1].brandId, null);
  assert.equal(writes[1].linksUpdatedById, editor);
  assert.deepEqual(writes[1].brandLinks.create, [{ brandId: first }, { brandId: second }]);
  assert.notEqual(writes[1].password, connection.password);
  assert.equal(writes[1].applicationId, undefined);
});

test('rejects unknown brands, mixed promotion apps, conflicting legacy input and stale edits before writing', async () => {
  const { service, writes } = fixture([first, second]);
  await assert.rejects(service.update(sftp, { brandIds: [editor] }, editor), BadRequestException);
  await assert.rejects(service.update(sftp, { brandIds: [first, third] }, editor), BadRequestException);
  await assert.rejects(service.update(sftp, { brandId: first, brandIds: [first] }, editor), BadRequestException);
  await assert.rejects(service.update(sftp, { brandId: null }, editor), ConflictException);
  await assert.rejects(service.update(sftp, { expectedUpdatedAt: '2025-01-01', brandIds: [] }, editor), ConflictException);
  assert.equal(writes.length, 0);
  await service.update(sftp, { purpose: 'catalog', brandIds: [first, third] }, editor);
  assert.equal(writes[0].purpose, 'catalog');
});

test('reordering and editing credentials preserve link audit, replacing and clearing links updates it', async () => {
  const { service, writes } = fixture([first, second]);
  await service.update(sftp, { rootPath: '/updated' }, editor);
  await service.update(sftp, { brandIds: [second, first] }, editor);
  for (const write of writes) {
    assert.equal(write.brandLinks, undefined);
    assert.equal(write.linksUpdatedById, undefined);
    assert.equal(write.linksUpdatedAt, undefined);
  }
  await service.update(sftp, { brandIds: [second], expectedUpdatedAt: revision }, editor);
  assert.equal(writes[2].brandId, second);
  assert.equal(writes[2].linksUpdatedById, editor);
  assert.ok(writes[2].linksUpdatedAt instanceof Date);
  await service.update(sftp, { brandIds: [] }, editor);
  assert.equal(writes[3].brandId, null);
  assert.deepEqual(writes[3].brandLinks.create, []);
});

test('account and brand selectors expose commercial IDs as strings, active store counts and ambiguity warnings', async () => {
  const { service } = fixture([first, second]);
  const page = await service.list({ purpose: 'promotions', q: '576460' });
  assert.equal(page.data[0].storeCount, 15);
  assert.equal(page.data[0].ambiguousShopCount, 2);
  assert.equal(page.data[0].updatedByName, 'Operator');
  const options = await service.brandOptions({ limit: 999 });
  assert.equal(options.limit, 100);
  assert.equal(options.data[0].brandId, '5764608570000000123');
  assert.equal(options.data[0].applicationName, 'MX_Example');
  assert.equal('application' in options.data[0], false);
  assert.deepEqual(page.data[0].brands, options.data.slice(0, 2));
});

test('ordinary administrators cannot set stock column positions on create or update, even by API', async () => {
  const { service, writes, engineWrites, stateWrites } = fixture([first], 'rule');
  const admin = '18f503a2-d63f-44aa-83a9-00f423606217';
  await assert.rejects(service.create({
    name: 'Catalog', host: 'test.invalid', username: 'operator', password: 'example', port: 22,
    stockControlEnabled: true, brandIds: [first], stockLayout: customLayout,
  }, admin), ForbiddenException);
  await assert.rejects(service.update(sftp, { stockLayout: customLayout }, admin), ForbiddenException);
  await assert.rejects(service.update(sftp, { stockLayout: standardLayout }, admin), ForbiddenException);
  assert.deepEqual([writes.length, engineWrites.length, stateWrites.length], [0, 0, 0]);
});
