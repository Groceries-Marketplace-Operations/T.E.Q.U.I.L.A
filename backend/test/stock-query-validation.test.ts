import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { AccountRole, FileIntegrationKind } from '@prisma/client';
import { FileIntegrationsController } from '../src/file-integrations/file-integrations.controller';
import { parseStockListFilters, parseStockPage, StockControlItemService } from '../src/file-integrations/stock-control-item.service';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';

const admin = { id: 'admin-id', roles: [AccountRole.admin], sectionId: null } as JwtUser;
const badRequest = (error: unknown) => error instanceof BadRequestException && error.getStatus() === 400;
const queryShapes: unknown[] = [[], ['x'], ['x', 'y'], {}, { length: 0 }, { value: 'x' }, null, 1, true];

function controllerFixture() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record = (method: string) => async (...args: unknown[]) => { calls.push({ method, args }); return []; };
  const controller = new FileIntegrationsController(
    { stockCatalog: record('catalog'), executions: record('executions') } as never,
    { fileIntegrationRule: { findFirst: async () => ({ kind: FileIntegrationKind.stock_transform }) } } as never,
    { can: async () => true } as never,
    {} as never,
    { list: record('items') } as never,
  );
  return { controller, calls };
}

test('stock service rejects array/object text filters with HTTP 400 before database queries', async () => {
  const noDatabase = new Proxy({}, { get() { throw new Error('Malformed filter reached database'); } });
  const service = new StockControlItemService(noDatabase as never, {} as never);
  for (const input of queryShapes) {
    await assert.rejects(service.list(1, input, 'all'), badRequest);
    await assert.rejects(service.list(1, '', input), badRequest);
  }
  await assert.rejects(service.list(1, 'a'.repeat(121), 'all'), badRequest);
  await assert.rejects(service.list(1, '', 'unknown'), badRequest);
});

test('stock pagination rejects coercible arrays, objects, unsafe numbers and fractional pages', async () => {
  const invalid: unknown[] = [[], ['1'], ['1', '2'], {}, { valueOf: () => 1 }, null, true,
    0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, '1.5', '1e2', ' 1 ', '', '0', '-1'];
  const service = new StockControlItemService({} as never, {} as never);
  for (const input of invalid) {
    assert.throws(() => parseStockPage(input), badRequest);
    await assert.rejects(service.list(input, '', 'all'), badRequest);
  }
  assert.equal(parseStockPage(), 1);
  assert.equal(parseStockPage('2'), 2);
  assert.equal(parseStockPage(3), 3);
});

test('stock HTTP filters preserve raw runtime types through the global ValidationPipe', async () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  for (const method of ['stockItemsList', 'stockRules'] as const) {
    const { controller, calls } = controllerFixture();
    const metadata = Reflect.getMetadata('design:paramtypes', FileIntegrationsController.prototype, method);
    for (const index of [1, 2, 3]) {
      assert.equal(metadata[index], Object, 'Unknown query values must not be implicitly converted into strings/numbers');
      for (const value of [[], ['1'], ['active'], {}, { length: 0 }, null]) {
        const raw = await pipe.transform(value, { type: 'query', metatype: metadata[index], data: ['page', 'search', 'status'][index - 1] });
        assert.equal(raw, value);
        const args: [unknown, unknown, unknown] = [1, '', 'all'];
        args[index - 1] = raw;
        await assert.rejects(controller[method](admin, ...args), badRequest);
      }
    }
    assert.deepEqual(calls, []);
  }
});

test('execution pagination also rejects HTTP arrays and objects without coercion', async () => {
  const { controller, calls } = controllerFixture();
  const metadata = Reflect.getMetadata('design:paramtypes', FileIntegrationsController.prototype, 'executions');
  const pipe = new ValidationPipe({ transform: true });
  assert.equal(metadata[1], Object);
  const invalidPages: unknown[] = [[], ['1'], {}, { valueOf: () => 1 }, null, 0, 1.5, Infinity];
  for (const value of invalidPages) {
    const raw = await pipe.transform(value, { type: 'query', metatype: metadata[1], data: 'page' });
    await assert.rejects(controller.executions('rule-id', raw, admin), badRequest);
  }
  assert.deepEqual(calls, []);
});

test('valid stock filters keep existing defaults, text and status while parsing scalar pages', async () => {
  const { controller, calls } = controllerFixture();
  await controller.stockItemsList(admin, '2', '  Soriana  ', 'active', 'selected-account');
  await controller.stockRules(admin, undefined, undefined, undefined);
  await controller.executions('rule-id', '3', admin);
  assert.deepEqual(calls, [
    { method: 'items', args: [2, '  Soriana  ', 'active', 'selected-account'] },
    { method: 'catalog', args: [1, '', 'all'] },
    { method: 'executions', args: ['rule-id', 3] },
  ]);
  assert.deepEqual(parseStockListFilters(1, 'a'.repeat(120), 'paused'),
    { page: 1, search: 'a'.repeat(120), status: 'paused' });
});