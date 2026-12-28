import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPage, checkState, indexChecks, poolFreshness } from '../src/pages/integrations/storeFetchReview.ts';
import { checkReason, storeFetchText } from '../src/pages/integrations/storeFetchText.ts';

const asOf = Date.parse('2026-12-28T03:00:00Z');
const recent = '2026-12-27T03:00:00Z';
const stale = '2026-12-27T02:59:59Z';

test('store state matches the summary at the rolling 24 h boundary and after a failed check', () => {
  assert.equal(checkState({ confirmedAt: recent, reason: 'confirmed' }, asOf), 'verified');
  assert.equal(checkState({ confirmedAt: stale, reason: 'confirmed' }, asOf), 'stale');
  assert.equal(checkState({ confirmedAt: stale, reason: 'authorization' }, asOf), 'stale');
  assert.equal(checkState({ confirmedAt: recent, reason: 'limited' }, asOf), 'pending');
  assert.equal(checkState({ confirmedAt: null, reason: null }, asOf), 'pending');
  assert.equal(checkState({ confirmedAt: 'bad-date', reason: 'confirmed' }, asOf), 'pending');
});

test('incomplete or outdated coverage is not a complete country count, empty brands contribute zero', () => {
  const withData = { _count: { shops: 4 }, freshness: { verified: 1, stale: 1, pending: 2, lastFull: null } };
  assert.deepEqual(poolFreshness([withData, { _count: { shops: 0 } }, withData]), { verified: 2, stale: 2, pending: 4 });
  assert.equal(poolFreshness([withData, { _count: { shops: 3 } }]), null);
  assert.equal(poolFreshness([{ ...withData, _count: { shops: 5 } }]), null);
  assert.equal(poolFreshness([]), null);
});

test('shop search and filters use the whole result, keep exact long IDs and render only 50 rows', () => {
  const rows = Array.from({ length: 8619 }, (_, i) => ({
    shopId: '5764608220434' + i.toString().padStart(6, '0'),
    appShopId: i.toString().padStart(5, '0'),
    name: i === 8618 ? 'Álamos Sur' : null,
    confirmedAt: i % 2 ? recent : null,
    reason: i % 2 ? 'confirmed' : null,
  }));
  const { entries, counts } = indexChecks(rows, asOf);
  assert.deepEqual(counts, { verified: 4309, pending: 4310, stale: 0 });
  const first = checkPage(entries, '', 'all', 1);
  assert.equal(first.rows.length, 50);
  assert.equal(first.pages, 173);
  const last = checkPage(entries, '', 'all', 900);
  assert.equal(last.current, 173);
  assert.equal(last.rows.length, 19);
  assert.equal(checkPage(entries, ' alamos ', 'pending', 1).rows[0].row.appShopId, '08618');
  assert.equal(checkPage(entries, '08618', 'verified', 1).count, 0);
  assert.equal(checkPage(entries, rows[8618].shopId, 'all', 1).count, 1);
});

test('check reasons remain localized and hide unknown provider messages', () => {
  for (const text of Object.values(storeFetchText)) {
    assert.equal(checkReason(null, text), text.noCheck);
    assert.equal(checkReason('remote error: hidden', text), text.noConfirmation);
    for (const reason of ['transient', 'authorization', 'limited', 'invalid', 'mapping', 'missing', 'other_brand']) {
      assert.ok(checkReason(reason, text));
      assert.notEqual(checkReason(reason, text), text.noConfirmation);
    }
  }
});
