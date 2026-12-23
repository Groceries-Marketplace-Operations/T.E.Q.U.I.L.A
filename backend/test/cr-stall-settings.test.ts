import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { validate } from 'class-validator';
import { AppConfigService } from '../src/app-config/app-config.service';
import { CompletionRateService } from '../src/integrations/completion-rate.service';
import { UpdateCompletionRateDto } from '../src/integrations/dto/update-completion-rate.dto';
import { CR_STALL_CATEGORY, getStallSettings, listStallSettings, resolveStallSettings } from '../src/integrations/cr-stall-settings';

const actor = { id: 'actor', email: 'editor@example.com' };
const config = new ConfigService({ DCHAT_URL: 'https://notification.invalid/', DCHAT_STORE_CLOSURE_GROUP_ID: 'closures' });
const base = { crAlertsEnabled: false, crBaselineCancelRate: 10, crDeviationPoints: 15, crMinOrders: 10 };
const defaults = { crStallMinOrders: 3, crStallMinutes: 60 };
const active = { ...defaults, crStallClosureEnabled: true };
const inactive = { ...defaults, crStallClosureEnabled: false };

function fixture() {
  const application = { appName: 'App', deletedAt: null, orderWebhookCreatedAt: new Date(), orderWebhookTokenHash: 'hidden', orderWebhookDisabledAt: null };
  const brands = [{ id: 'enabled', crAutoClosureEnabled: true, ...base, application },
    { id: 'disabled', crAutoClosureEnabled: false, ...base, application }];
  const options = new Map<string, { value: string; label: string; active: boolean }>();
  const audits: any[] = [];
  const reads = { many: 0, unique: 0 };
  const db: any = {
    brand: {
      findFirst: async ({ where }: any) => ({ ...brands.find(b => b.id === where.id) }),
      findMany: async () => brands,
      update: async ({ where, data }: any) => {
        assert.ok(!Object.keys(data).some(key => key.startsWith('crStall')));
        return Object.assign(brands.find(b => b.id === where.id)!, data);
      },
    },
    brandConfigChange: { create: async ({ data }: any) => audits.push(data) },
    appConfigOption: {
      findUnique: async ({ where }: any) => {
        reads.unique++;
        assert.equal(where.category_value.category, CR_STALL_CATEGORY);
        return options.get(where.category_value.value) ?? null;
      },
      findMany: async ({ where }: any) => {
        reads.many++;
        assert.equal(where.category, CR_STALL_CATEGORY);
        return [...options.values()];
      },
      upsert: async ({ where, create, update }: any) => {
        const { category, value } = where.category_value;
        assert.equal(category, CR_STALL_CATEGORY);
        const previous = options.get(value);
        options.set(value, previous ? { ...previous, ...update } : create);
      },
    },
    $executeRaw: async () => 1,
    $transaction: async (work: any) => work(db),
  };
  return { db, brands, options, audits, reads, service: new CompletionRateService(db, config) };
}

test('only existing CR closures inherit the default and listing uses one settings query', async () => {
  const { service, reads, db, brands } = fixture();
  const list = await service.list();
  assert.deepEqual(reads, { many: 1, unique: 0 });
  assert.deepEqual(list.brands.map(b => b.crStallClosureEnabled), [true, false]);
  assert.doesNotMatch(JSON.stringify(list), /hidden/);
  assert.deepEqual(await getStallSettings(db, brands[0]), active);
  assert.deepEqual(await getStallSettings(db, brands[1]), inactive);
});

test('enabling CR from an older client does not opt a new brand into stalled-order closures', async () => {
  const { service, db, brands, audits } = fixture();
  await service.update('disabled', { ...base, crAutoClosureEnabled: true }, actor);
  assert.equal(brands[1].crAutoClosureEnabled, true);
  assert.deepEqual(await getStallSettings(db, brands[1]), inactive);
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].changes.map((c: any) => c.field), ['crAutoClosureEnabled']);
});

test('partial edits persist by brand, audit only changes and keep settings when disabling CR', async () => {
  const { service, db, brands, audits } = fixture();
  await service.update('ENABLED', { ...base, crStallMinOrders: 4, crStallMinutes: 90 }, actor);
  assert.equal(audits[0].section, 'cr');
  assert.equal(audits[0].actorId, actor.id);
  assert.deepEqual(audits[0].changes, [
    { field: 'crStallMinOrders', previous: 3, current: 4 },
    { field: 'crStallMinutes', previous: 60, current: 90 },
  ]);
  await service.update('enabled', base, actor);
  assert.equal(audits.length, 1);
  await service.update('enabled', { ...base, crAutoClosureEnabled: false }, actor);
  const saved = { crStallMinOrders: 4, crStallMinutes: 90, crStallClosureEnabled: false };
  assert.deepEqual(await getStallSettings(db, brands[0]), saved);
  assert.deepEqual(audits[1].changes.at(-1), { field: 'crStallClosureEnabled', previous: true, current: false });
  await service.update('enabled', { ...base, crAutoClosureEnabled: true }, actor);
  assert.deepEqual(await getStallSettings(db, brands[0]), saved);
  await service.update('enabled', { ...base, crStallClosureEnabled: true }, actor);
  const overrides = await listStallSettings(db);
  assert.equal(overrides.size, 1);
  assert.deepEqual(resolveStallSettings(brands[0], overrides), { ...saved, crStallClosureEnabled: true });
  assert.deepEqual(resolveStallSettings(brands[1], overrides), inactive);
  assert.deepEqual(resolveStallSettings({ ...brands[0], crAutoClosureEnabled: false }, overrides), saved);
});

test('stalls require the master switch and invalid stored overrides fail closed', async () => {
  const { service, db, options, brands } = fixture();
  await assert.rejects(service.update('disabled', { ...base, crStallClosureEnabled: true }, actor), BadRequestException);
  assert.equal(options.size, 0);
  for (const label of ['not-json', '{}', '{"crStallMinOrders":1,"crStallMinutes":0}']) {
    options.set('enabled', { value: 'enabled', label, active: true });
    assert.deepEqual(await getStallSettings(db, brands[0]), inactive);
    assert.deepEqual(resolveStallSettings(brands[0], await listStallSettings(db)), inactive);
  }
});

test('the API accepts only booleans and integer thresholds within the configured ranges', async () => {
  const errors = (fields: object) => validate(Object.assign(new UpdateCompletionRateDto(), base, fields));
  for (const values of [{}, { crStallClosureEnabled: false, crStallMinOrders: 1, crStallMinutes: 5 },
    { crStallClosureEnabled: true, crStallMinOrders: 100, crStallMinutes: 180 }]) {
    assert.equal((await errors(values)).length, 0);
  }
  for (const [field, values] of Object.entries({
    crStallClosureEnabled: [null, 0, 'true'], crStallMinOrders: [null, 0, 101, 1.1, '3'],
    crStallMinutes: [null, 4, 181, 59.5, '60'],
  })) {
    for (const value of values) assert.ok((await errors({ [field]: value })).length);
  }
});

test('generic config cannot list, create or change a private override, including by row ID', async () => {
  const blocked = async ({ where }: any) => {
    assert.deepEqual(where, { id: 'private', category: { not: CR_STALL_CATEGORY } });
    throw { code: 'P2025' };
  };
  const config = new AppConfigService({ appConfigOption: {
    findMany: async ({ where }: any) => {
      assert.deepEqual(where, { category: { not: CR_STALL_CATEGORY } });
      return [{ category: 'public', value: 'ok' }];
    },
    update: blocked, delete: blocked,
  } } as never);
  assert.deepEqual(Object.keys(await config.findAll()), ['public']);
  assert.deepEqual(await config.findByCategory(CR_STALL_CATEGORY), []);
  await assert.rejects(config.upsert({ category: CR_STALL_CATEGORY, value: 'enabled', label: 'x' }), ForbiddenException);
  await assert.rejects(config.patch('private', { active: true }), NotFoundException);
  await assert.rejects(config.remove('private'), NotFoundException);
});
