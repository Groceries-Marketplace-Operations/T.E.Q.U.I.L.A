import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { validate } from 'class-validator';
import { ConfirmedOrderValueQueryDto } from '../src/didi-order-webhooks/dto/confirmed-order-value-query.dto';
import { confirmedOrderValue, confirmedOrderValueSql } from '../src/didi-order-webhooks/confirmed-order-value';

const dates = { from: '2026-12-23', to: '2026-12-23' };

test('confirmed values require valid inclusive calendar dates and valid scopes', async () => {
  const errors = (args: object) => validate(Object.assign(new ConfirmedOrderValueQueryDto(), args));
  assert.deepEqual(await errors(dates), []);
  assert.equal((await errors({})).length, 2);
  for (const extra of [
    { from: '2026-02-31' }, { to: '2026-12-23T00:00:00Z' }, { country: 'ZZ' },
    { applicationId: 'not-an-id' }, { shop: 'a'.repeat(129) },
  ]) assert.ok((await errors({ ...dates, ...extra })).length > 0);
  assert.throws(() => confirmedOrderValueSql({ ...dates, to: '2026-01-01' }), BadRequestException);
});

test('scope values are bound and exact shop identifiers are preserved', () => {
  const applicationId = '0abfb6b8-e159-4f56-bb45-922d25acfd8c';
  const shop = '00023567890123456789';
  const q = confirmedOrderValueSql({ ...dates, applicationId, shop: ' ' + shop, country: 'MX' });
  assert.equal(q.text.includes(shop), false);
  assert.equal(q.text.includes(applicationId), false);
  assert.deepEqual(q.values.slice(-4), [applicationId, 'MX', shop, shop]);
});

test('currency totals stay separate from per-app rows and never coerce unknowns or big values', async () => {
  const rows = [
    { currency: 'MXN', applicationId: null, orders: 2, pricedOrders: 1, value: '9007199254740993.01', realPrice: null },
    { currency: 'COP', applicationId: null, orders: 1, pricedOrders: 0, value: null, realPrice: '0.00' },
    { currency: 'MXN', applicationId: 'one', orders: 1, pricedOrders: 1, value: '9007199254740993.01' },
  ];
  const report = await confirmedOrderValue({ $queryRaw: async () => rows } as never, dates);
  assert.deepEqual(report.currencies, rows.slice(0, 2));
  assert.deepEqual(report.applications, [rows[2]]);
  assert.equal(report.timezone, 'America/Mexico_City');
  const empty = await confirmedOrderValue({ $queryRaw: async () => [] } as never, dates);
  assert.deepEqual(empty.currencies, []);
  assert.deepEqual(empty.applications, []);
});
