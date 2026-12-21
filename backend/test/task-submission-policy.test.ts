import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ExecutionContext, Module, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { NestFactory } from '@nestjs/core';
import { PrismaClient } from '@prisma/client';
import { PERMISSIONS_KEY } from '../src/access-control/permissions.decorator';
import { PermissionAccessService } from '../src/access-control/permission-access.service';
import { ROLES_KEY } from '../src/auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import type { PrismaService } from '../src/prisma/prisma.service';
import { SectionAccessService } from '../src/sections/section-access.service';
import { BUSINESS_HOURS_HANDLER } from '../src/tasks/business-hours';
import { TaskTypesController } from '../src/task-types/task-types.controller';
import { TaskTypesService } from '../src/task-types/task-types.service';

test('submission-policy endpoints override task_types.manage and require super_admin', () => {
  const handlers = TaskTypesController.prototype;
  for (const [method, handler] of [
    [RequestMethod.GET, handlers.getSubmissionPolicy], [RequestMethod.PUT, handlers.saveSubmissionPolicy],
  ] as const) {
    assert.equal(Reflect.getMetadata(PATH_METADATA, handler), ':id/submission-policy');
    assert.equal(Reflect.getMetadata(METHOD_METADATA, handler), method);
    assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, handler), []);
    assert.deepEqual(Reflect.getMetadata(ROLES_KEY, handler), ['super_admin']);
  }
});

// Use only an empty local PostgreSQL database initialized with prisma db push.
const url = process.env.TASK_POLICY_TEST_DATABASE_URL;
test('GET and PUT submission-policy enforce current grants, validate choices and serialize edits', {
  skip: url ? false : 'Set TASK_POLICY_TEST_DATABASE_URL to a disposable local hours_test database',
}, async t => {
  const target = new URL(url!);
  assert.ok(['postgresql:', 'postgres:'].includes(target.protocol) &&
    ['127.0.0.1', 'localhost'].includes(target.hostname) && target.pathname === '/hours_test' &&
    !target.search && !target.hash, 'Requires a local disposable hours_test database');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const prisma = db as PrismaService;
  const root = randomUUID(), admin = randomUUID(), staff = randomUUID(), deleted = randomUUID();
  const section = randomUUID(), hours = randomUUID(), standard = randomUUID(), handler = randomUUID();
  const ids = [root, admin, staff, deleted];
  let seeded = false;
  t.after(async () => {
    try {
      if (seeded) await db.$transaction([
        db.accessControlAudit.deleteMany({ where: { actorId: { in: ids } } }),
        db.taskType.deleteMany({ where: { id: { in: [hours, standard] } } }),
        db.handler.deleteMany({ where: { id: handler } }),
        db.account.deleteMany({ where: { id: { in: ids } } }),
        db.section.deleteMany({ where: { id: section } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  });
  assert.equal(await db.account.count(), 0);
  assert.equal(await db.taskType.count(), 0);
  assert.equal(await db.section.count(), 0);
  seeded = true;
  await db.section.create({ data: { id: section, name: 'Operations' } });
  await db.account.createMany({ data: [
    { id: root, name: 'One', roles: ['super_admin'], email: 'root@example.invalid' },
    { id: admin, name: 'Two', roles: ['admin'], email: 'admin@example.invalid', sectionId: section },
    { id: staff, name: 'Three', roles: ['user'], email: 'user@example.invalid', sectionId: section },
    { id: deleted, name: 'Four', roles: ['super_admin'], email: 'removed@example.invalid', deletedAt: new Date() },
  ] });
  await db.taskType.create({ data: { id: standard, sectionId: section, name: 'Other task' } });
  await db.taskType.create({ data: {
    id: hours, sectionId: section, name: 'Hours',
    stepDefinitions: { create: { name: 'Update', order: 1, executionType: 'automatic', assignmentStrategy: 'fixed',
      handler: { create: { id: handler, name: BUSINESS_HOURS_HANDLER } } } },
  } });

  // The fixture supplies only the authenticated identity. Keep the real roles guard and DB checks.
  const permissions = new PermissionAccessService(prisma);
  const service = new TaskTypesService(prisma, new SectionAccessService(prisma), permissions);
  @Module({
    controllers: [TaskTypesController],
    providers: [
      { provide: TaskTypesService, useValue: service },
      { provide: PermissionAccessService, useValue: permissions },
    ],
  })
  class PolicyFixture {}
  let identity = { id: root, roles: ['super_admin'] };
  t.mock.method(JwtAuthGuard.prototype, 'canActivate', (context: ExecutionContext) => {
    const req = context.switchToHttp().getRequest();
    req.user = identity;
    return req.path.endsWith('/submission-policy');
  });
  const app = await NestFactory.create(PolicyFixture, { logger: false, abortOnError: false });
  t.after(async () => { await app.close(); });
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const get = (id: string) => fetch(base + '/task-types/' + id + '/submission-policy');
  const put = (id: string, input: unknown) => fetch(base + '/task-types/' + id + '/submission-policy', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });

  for (identity of [{ id: admin, roles: ['admin'] }, { id: admin, roles: ['super_admin'] },
    { id: deleted, roles: ['super_admin'] }]) {
    assert.equal((await get(hours)).status, 403);
    assert.equal((await put(hours, {})).status, 403);
  }
  identity = { id: root, roles: ['super_admin'] };
  assert.equal((await get(randomUUID())).status, 404);
  assert.equal((await get('invalid')).status, 400);
  const response = await get(hours);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control') ?? '', /no-store/);
  const initial = await response.json();
  const defaults = { restricted: false, approvalRequired: true, sectionIds: [], accountIds: [] };
  assert.deepEqual(initial, { ...defaults, businessHours: true, version: initial.version,
    sections: [{ id: section, name: 'Operations' }], people: [
      { id: root, name: 'One', email: 'root@example.invalid', sectionId: null },
      { id: staff, name: 'Three', email: 'user@example.invalid', sectionId: section },
      { id: admin, name: 'Two', email: 'admin@example.invalid', sectionId: section },
    ] });
  assert.equal(await db.taskSubmissionPolicy.count(), 0);
  const input = { ...defaults, restricted: true, version: initial.version };
  for (const invalid of [{ restricted: 'true' }, { approvalRequired: null }, { accountIds: staff },
    { accountIds: [deleted] }, { sectionIds: [staff] }, { sectionIds: [section, section] },
    { accountIds: [staff, staff] }, { version: '' }, { other: true }]) {
    assert.equal((await put(hours, { ...input, ...invalid })).status, 400);
  }
  const ordinary = await (await get(standard)).json();
  assert.equal(ordinary.businessHours, false);
  assert.equal((await put(standard, { ...input, version: ordinary.version, approvalRequired: false })).status, 400);
  assert.equal(await db.accessControlAudit.count(), 0);

  const changes = { restricted: true, approvalRequired: false, accountIds: [staff], sectionIds: [section] };
  const save = await put(hours, { ...changes, version: initial.version });
  assert.equal(save.status, 200);
  const saved = await save.json();
  assert.notEqual(saved.version, initial.version);
  assert.deepEqual(saved, { ...initial, ...changes, version: saved.version });
  assert.deepEqual(await (await get(hours)).json(), saved);
  const audit = await db.accessControlAudit.findFirstOrThrow();
  assert.equal(audit.actorId, root);
  assert.equal(audit.scopeType, 'task_submission_policy');
  assert.equal(audit.scopeKey, hours);
  assert.deepEqual(audit.before, defaults);
  assert.deepEqual(audit.after, changes);
  assert.equal((await put(hours, input)).status, 409);

  // Only one writer may use this version, including when changing only the approval switch.
  const edits = await Promise.all([
    put(hours, { ...changes, version: saved.version, approvalRequired: true }),
    put(hours, { ...changes, version: saved.version, restricted: false }),
  ]);
  assert.deepEqual(edits.map(r => r.status).sort(), [200, 409]);
  assert.equal(await db.accessControlAudit.count(), 2);
  const latest = await (await get(hours)).json();
  const reset = await put(hours, { ...changes, version: latest.version, restricted: false });
  assert.deepEqual(await reset.json().then(p => [p.sectionIds, p.accountIds]), [[], []]);
  const onlySuper = await put(standard, { ...input, version: ordinary.version });
  assert.equal(onlySuper.status, 200);
  assert.deepEqual(await onlySuper.json().then(p => [p.restricted, p.sectionIds, p.accountIds]), [true, [], []]);
});
