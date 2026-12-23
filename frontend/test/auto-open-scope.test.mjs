import assert from 'node:assert/strict';
import test from 'node:test';
import { beforeMexicoSplit, brandsForPool, visiblePools } from '../src/pages/integrations/auto-open-scope.ts';

const mx = { country: 'MX', managedKey: 'ka-MX' };
const oxxo = { country: 'MX', managedKey: 'ka-MX-oxxo' };
const co = { country: 'CO', managedKey: 'ka-CO' };
const custom = { country: 'MX' };
const target = { country: 'MX', kaType: 'KA', brandId: '5764608733780050776', brandName: 'Renamed' };
const another = { ...target, brandId: '5764608733780050777', brandName: 'OXXO' };
const brands = [target, another, { ...target, country: 'CO' }, { ...target, kaType: 'SME' }];

test('managed MX selectors partition KA brands by exact external id, even after an exclusion', () => {
  assert.deepEqual(brandsForPool(brands, mx, true), [another]);
  assert.deepEqual(brandsForPool(brands, oxxo, true), [target]);
  assert.deepEqual(brandsForPool(brands, mx, false), [target, another]);
  assert.deepEqual(brandsForPool(brands, co, true), [brands[2]]);
  assert.deepEqual(brandsForPool(brands, custom, true), brands);
});

test('country filters retain both separate pools and leave the source list untouched', () => {
  const pools = [oxxo, co, custom, mx];
  assert.deepEqual(visiblePools(pools, ''), [mx, oxxo, co, custom]);
  assert.deepEqual(visiblePools(pools, 'MX'), [mx, oxxo, custom]);
  assert.deepEqual(visiblePools(pools, 'CO'), [co]);
  assert.deepEqual(pools, [oxxo, co, custom, mx]);
});

test('the original pool alone keeps the pre-split historical label', () => {
  const before = '2026-12-22T10:00:00Z';
  const split = '2026-12-22T10:00:01Z';
  assert.equal(beforeMexicoSplit(mx, before, split), true);
  assert.equal(beforeMexicoSplit(mx, split, split), false);
  assert.equal(beforeMexicoSplit(mx, before), false);
  assert.equal(beforeMexicoSplit(oxxo, before, split), false);
  assert.equal(beforeMexicoSplit(custom, before, split), false);
});
