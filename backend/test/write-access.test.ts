import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ExecutionContext, Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AccountRole } from '@prisma/client';
import { AutoOpenPoolsController } from '../src/integrations/auto-open-pools.controller';
import { PermissionAccessService } from '../src/access-control/permission-access.service';
import { RolesGuard } from '../src/auth/guards/roles.guard';
import { WriteAccessGuard } from '../src/auth/guards/write-access.guard';
import { BrandMenuController } from '../src/catalog/brand-menu.controller';
import { HandlersController } from '../src/handlers/handlers.controller';
import { ForcedOpenController } from '../src/integrations/forced-open.controller';
import { SectionsController } from '../src/sections/sections.controller';
import { ShopsController } from '../src/shops/shops.controller';
import { SftpApplicationsController } from '../src/sftp-applications/sftp-applications.controller';

// Use each endpoint's actual metadata, with no HTTP handlers, database or jobs.
async function allowed<T>(controller: Type<T>, action: keyof T, role: AccountRole, permissions: string[]) {
  const handler = controller.prototype[action];
  const user = { id: 'editor', roles: [role], sectionId: null };
  const context = {
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  const access = new PermissionAccessService({
    rolePermission: { findMany: async () => permissions.map(permission => ({ permission })) },
    accountPermissionOverride: { findMany: async () => [] },
  } as never);
  const reflector = new Reflector();
  assert.ok(Reflect.getMetadata(GUARDS_METADATA, controller).includes(RolesGuard));
  if (!await new RolesGuard(reflector, access).canActivate(context)) return false;
  if (Reflect.getMetadata(GUARDS_METADATA, handler)?.includes(WriteAccessGuard)) {
    return new WriteAccessGuard(reflector, access).canActivate(context);
  }
  return true;
}

test('SFTP connection tests and updates each require their own grant and directory access', async () => {
  const view = 'sftp_applications.manage';
  for (const action of ['create', 'update', 'remove', 'test'] as const) {
    const write = action === 'test' ? 'sftp_applications.test' : 'sftp_applications.update';
    const other = action === 'test' ? 'sftp_applications.update' : 'sftp_applications.test';
    assert.equal(await allowed(SftpApplicationsController, action, 'admin', [view]), false);
    assert.equal(await allowed(SftpApplicationsController, action, 'admin', [view, other]), false);
    assert.equal(await allowed(SftpApplicationsController, action, 'admin', [write]), false);
    assert.equal(await allowed(SftpApplicationsController, action, 'admin', [view, write]), true);
    assert.equal(await allowed(SftpApplicationsController, action, 'user', [view, write]), false);
    assert.equal(await allowed(SftpApplicationsController, action, 'super_admin', []), true);
  }
});

test('reading the directory never authorizes shop writes, BPO editors retain their workflow', async () => {
  const view = ['brands.view'];
  assert.equal(await allowed(ShopsController, 'findAll', 'user', view), true);
  for (const action of ['create', 'createBatch', 'update', 'batchStatus'] as const) {
    assert.equal(await allowed(ShopsController, action, 'user', [...view, 'brands.update']), false);
    assert.equal(await allowed(ShopsController, action, 'admin', view), false);
    assert.equal(await allowed(ShopsController, action, 'admin', [...view, 'brands.create']), false);
    assert.equal(await allowed(ShopsController, action, 'admin', ['brands.update']), false);
    assert.equal(await allowed(ShopsController, action, 'admin', [...view, 'brands.update']), true);
    assert.equal(await allowed(ShopsController, action, 'bpo', view), false);
    assert.equal(await allowed(ShopsController, action, 'bpo', [...view, 'brands.create']), true);
    assert.equal(await allowed(ShopsController, action, 'bpo', [...view, 'brands.update']), true);
    assert.equal(await allowed(ShopsController, action, 'super_admin', []), true);
  }
});

test('only authorized administrators may change schedules, categories or delete stores', async () => {
  const view = ['brands.view'];
  const update = [...view, 'brands.update'];
  for (const action of ['addSchedule', 'removeSchedule'] as const) {
    assert.equal(await allowed(ShopsController, action, 'bpo', update), false);
    assert.equal(await allowed(ShopsController, action, 'admin', view), false);
    assert.equal(await allowed(ShopsController, action, 'admin', update), true);
  }
  assert.equal(await allowed(BrandMenuController, 'replaceCategories', 'admin', view), false);
  assert.equal(await allowed(BrandMenuController, 'replaceCategories', 'admin', update), true);
  assert.equal(await allowed(BrandMenuController, 'replaceCategories', 'bpo', update), false);
  assert.equal(await allowed(ShopsController, 'remove', 'admin', update), false);
  assert.equal(await allowed(ShopsController, 'remove', 'admin', [...view, 'brands.delete']), true);
  assert.equal(await allowed(ShopsController, 'remove', 'bpo', [...view, 'brands.delete']), false);
});

test('reading and exporting the store monitor do not grant operational actions', async () => {
  const view = ['integrations.forced_open'];
  for (const action of ['storeMonitor', 'downloadMonitor'] as const) {
    assert.equal(await allowed(AutoOpenPoolsController, action, 'admin', []), false);
    assert.equal(await allowed(AutoOpenPoolsController, action, 'bpo', view), true);
    assert.equal(await allowed(AutoOpenPoolsController, action, 'super_admin', []), true);
  }
  assert.equal(await allowed(AutoOpenPoolsController, 'runNow', 'bpo', view), false);
  assert.equal(await allowed(AutoOpenPoolsController, 'update', 'bpo', view), false);
});

test('forced opening requires its execution permission and administrator role', async () => {
  const view = ['integrations.forced_open'];
  const run = [...view, 'integrations.forced_open.execute'];
  assert.equal(await allowed(ForcedOpenController, 'list', 'admin', view), true);
  assert.equal(await allowed(ForcedOpenController, 'create', 'admin', view), false);
  assert.equal(await allowed(ForcedOpenController, 'create', 'bpo', run), false);
  assert.equal(await allowed(ForcedOpenController, 'create', 'admin', run), true);
  assert.equal(await allowed(ForcedOpenController, 'create', 'super_admin', []), true);
});

test('section managers can list sections, while role scopes and handler writes stay super-admin only', async () => {
  const view = ['sections.manage', 'config.handlers'];
  assert.equal(await allowed(SectionsController, 'findAll', 'admin', ['sections.manage']), true);
  assert.equal(await allowed(HandlersController, 'findAll', 'admin', view), true);
  for (const action of ['roleAccess', 'updateRoleAccess'] as const) {
    assert.equal(await allowed(SectionsController, action, 'admin', view), false);
    assert.equal(await allowed(SectionsController, action, 'super_admin', []), true);
  }
  for (const action of ['create', 'remove'] as const) {
    assert.equal(await allowed(HandlersController, action, 'admin', view), false);
    assert.equal(await allowed(HandlersController, action, 'super_admin', []), true);
  }
});
