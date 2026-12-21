import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AccountRole, Prisma } from '@prisma/client';
import { PERMISSIONS_KEY } from '../src/access-control/permissions.decorator';
import { JwtUser } from '../src/auth/types/jwt-user.interface';
import { TaskTypesController } from '../src/task-types/task-types.controller';
import { TaskTypesService } from '../src/task-types/task-types.service';
import { BUSINESS_HOURS_HANDLER } from '../src/tasks/business-hours';
import { SpecialHoursController } from '../src/tasks/special-hours.controller';
import { BUSINESS_HOURS_PERMISSION, isBusinessHoursPilot } from '../src/tasks/task-type-access';
import { TaskValidationService } from '../src/tasks/task-validation.service';
import { TasksController } from '../src/tasks/tasks.controller';

const user: JwtUser = {
  id: 'editor', email: 'editor@example.test', roles: [AccountRole.director],
  sectionId: 'catalog', adminModules: [], bpoPermissions: [],
};
const step = (name: string, executionType = 'automatic') => ({
  executionType, handler: { name }, candidates: [{ id: 'internal' }], stepWebhooks: [{ id: 'private' }],
});
const pilot = {
  id: 'pilot', sectionId: 'operations', name: 'Renamed task', active: true, deletedAt: null,
  templates: ['internal'], stepDefinitions: [step(BUSINESS_HOURS_HANDLER)],
};
const foreign = [
  { ...pilot, id: 'weekly', stepDefinitions: [step('schedule_update_permanent')] },
  { ...pilot, id: 'dates', stepDefinitions: [step('schedule_update_dates')] },
  { ...pilot, id: 'manual', stepDefinitions: [step(BUSINESS_HOURS_HANDLER, 'manual_external')] },
  { ...pilot, id: 'multiple', stepDefinitions: [...pilot.stepDefinitions, step('other')] },
  { ...pilot, id: 'duplicate', stepDefinitions: [...pilot.stepDefinitions, ...pilot.stepDefinitions] },
  { ...pilot, id: 'empty', stepDefinitions: [] },
];
const rows = [
  pilot, ...foreign,
  { ...pilot, id: 'paused', active: false },
  { ...foreign[0], id: 'local', sectionId: 'catalog' },
];

function harness(keys: string[], sectionIds = ['catalog']) {
  const grants = new Set(keys);
  const permissions = { can: async (_user: JwtUser, required: string[]) => required.some(key => grants.has(key)) };
  const sections = { accessibleSectionIds: async () => sectionIds };
  const queries: Prisma.TaskTypeFindManyArgs[] = [];
  const policies: Array<{taskTypeId:string;sectionIds:string[];accountIds:string[]}> = [];
  const active={ ...user };
  const db = { account:{findFirst:async()=>active},taskSubmissionPolicy: {findMany:async()=>policies}, taskType: {
    findUnique: async ({ where }: Prisma.TaskTypeFindUniqueArgs) => rows.find(type => where.id === type.id),
    findMany: async (args: Prisma.TaskTypeFindManyArgs) => {
      queries.push(args);
      if (args.where?.stepDefinitions) {
        assert.deepEqual(args.where, {
          active: true, deletedAt: null,
          stepDefinitions: { some: { executionType: 'automatic', handler: { name: BUSINESS_HOURS_HANDLER } } },
        });
        return [pilot, foreign[3], foreign[4]].map(t => ({ id: t.id, _count: { stepDefinitions: t.stepDefinitions.length } }));
      }
      return [pilot];
    },
    count: async ({ where }: Prisma.TaskTypeCountArgs) => {
      assert.deepEqual(where, queries[queries.length - 1].where);
      return 1;
    },
  } };
  const catalog = new TaskTypesService(db as never, sections as never, permissions as never);
  const validation = new TaskValidationService(db as never, sections as never, permissions as never, {} as never);
  const hours = new SpecialHoursController({} as never, {} as never, validation, { brands: async () => [] } as never, {} as never);
  return { grants, catalog, validation, hours, queries, policies, active };
}

test('the direct grant reaches the hours and catalog endpoints only', () => {
  for (const handler of [SpecialHoursController, TaskTypesController.prototype.findCatalog, TaskTypesController.prototype.findCatalogItem]) {
    assert.ok(Reflect.getMetadata(PERMISSIONS_KEY, handler).includes(BUSINESS_HOURS_PERMISSION));
  }
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, TasksController.prototype.create), ['tasks.create']);
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, TaskTypesController), ['task_types.manage']);
});

test('the standalone grant returns the pilot alone even if the creation parameter is omitted', async () => {
  const { catalog, validation, hours, queries } = harness([BUSINESS_HOURS_PERMISSION, 'tasks.create_all_sections']);
  for (const forCreation of [false, true]) {
    const { data } = await catalog.findCatalog(user, { forCreation, page: 2, limit: 5, q: 'Renamed' });
    const args = queries[queries.length - 1];
    assert.equal(args.skip, 5);
    assert.equal(args.take, 5);
    assert.deepEqual(args.where?.OR, [{ sectionId: { in: [] } }, { id: { in: ['pilot'] }, active: true }]);
    assert.deepEqual(args.where?.name, { contains: 'Renamed', mode: 'insensitive' });
    assert.equal(data[0].businessHours, true);
    const item = await catalog.findCatalogItem('pilot', user, forCreation);
    assert.deepEqual(item.stepDefinitions[0].candidates, []);
    assert.deepEqual(item.stepDefinitions[0].stepWebhooks, []);
    assert.deepEqual(item.templates, []);
    await assert.rejects(catalog.findCatalogItem('local', user, forCreation), ForbiddenException);
  }
  assert.deepEqual(await hours.brands('pilot', user), []);
  assert.equal((await validation.assertTaskTypeAccess('pilot', user)).id, 'pilot');
  for (const type of foreign) {
    assert.equal(isBusinessHoursPilot(type), false);
    await assert.rejects(catalog.findCatalogItem(type.id, user), ForbiddenException);
    await assert.rejects(validation.assertTaskTypeAccess(type.id, user), ForbiddenException);
    await assert.rejects(hours.guide(type.id, 'en', user, {} as never), ForbiddenException);
  }
  await assert.rejects(validation.assertTaskTypeAccess('paused', user), NotFoundException);
  await assert.rejects(catalog.findCatalogItem('paused', user, true), NotFoundException);
});

test('read-only access cannot turn into general creation, and revocation reaches the next request', async () => {
  for (const key of ['tasks.view', 'bpo.team']) {
    const { grants, catalog, hours, validation, queries } = harness([key, BUSINESS_HOURS_PERMISSION]);
    assert.equal((await catalog.findCatalogItem('local', user)).id, 'local');
    await assert.rejects(catalog.findCatalogItem('local', user, true), ForbiddenException);
    await assert.rejects(validation.assertTaskTypeAccess('local', user), ForbiddenException);
    assert.deepEqual(await hours.brands('pilot', user), []);
    grants.delete(BUSINESS_HOURS_PERMISSION);
    await catalog.findCatalog(user, { forCreation: true });
    assert.deepEqual(queries[queries.length - 1].where?.OR, [{ sectionId: { in: [] } }]);
    await assert.rejects(hours.brands('pilot', user), ForbiddenException);
  }
});

test('section and all-section creators retain existing grants without adding the pilot permission', async () => {
  const { catalog, validation, grants, hours } = harness(['tasks.create']);
  await assert.rejects(hours.brands('pilot', user), ForbiddenException);
  assert.equal((await catalog.findCatalogItem('local', user, true)).id, 'local');
  grants.add(BUSINESS_HOURS_PERMISSION);
  assert.deepEqual(await hours.brands('pilot', user), []);
  await assert.rejects(validation.assertTaskTypeAccess('weekly', user), ForbiddenException);
  grants.delete(BUSINESS_HOURS_PERMISSION);
  grants.add('tasks.create_all_sections');
  assert.deepEqual(await hours.brands('pilot', user), []);
  assert.equal((await validation.assertTaskTypeAccess('weekly', user)).id, 'weekly');
  assert.deepEqual(await harness(['tasks.create'], ['operations']).hours.brands('pilot', user), []);
});

test('restricted submissions exclude all three hours paths even with all-section and pilot grants', async () => {
  const { catalog,validation,hours,policies,queries,active }=harness(['tasks.create','tasks.create_all_sections',BUSINESS_HOURS_PERMISSION]);
  const restricted=['pilot','weekly','dates'];
  for(const taskTypeId of restricted) policies.push({taskTypeId,sectionIds:['operations'],accountIds:[]});
  for(const forCreation of [true,false]) {
    await catalog.findCatalog(user,{forCreation});
    assert.deepEqual(queries.at(-1)?.where?.id,{notIn:restricted});
    for(const id of restricted) {
      await assert.rejects(catalog.findCatalogItem(id,user,forCreation),ForbiddenException);
      await assert.rejects(validation.assertTaskTypeAccess(id,user),ForbiddenException);
    }
  }
  await assert.rejects(hours.brands('pilot', {...user,roles:[AccountRole.super_admin],sectionId:'operations'}),ForbiddenException);
  assert.equal((await validation.assertTaskTypeAccess('local',user)).id,'local');
  active.sectionId='operations';
  for(const id of restricted)assert.equal((await validation.assertTaskTypeAccess(id,user)).id,id);
  active.sectionId=null;
  active.roles=[AccountRole.super_admin];
  for(const id of restricted)assert.equal((await validation.assertTaskTypeAccess(id,user)).id,id);
});

test('a selected person can create the one restricted type without access to the surrounding section', async()=>{
  const {catalog,validation,policies,grants,queries}=harness(['tasks.create']);
  policies.push({taskTypeId:'weekly',sectionIds:[],accountIds:[user.id]});
  assert.equal((await validation.assertTaskTypeAccess('weekly',user)).id,'weekly');
  await catalog.findCatalog(user,{forCreation:true});
  assert.deepEqual(queries.at(-1)?.where?.OR,[{sectionId:{in:['catalog']}},{id:{in:['weekly']}}]);
  await assert.rejects(validation.assertTaskTypeAccess('dates',user),ForbiddenException);
  grants.delete('tasks.create');
  grants.add('tasks.view');
  await assert.rejects(validation.assertTaskTypeAccess('weekly',user),ForbiddenException);
});
