import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchIssue, needsVerification, reviewStores } from '../src/pages/integrations/storeFetchReview.ts';
import { applicationCounts, storeFetchText } from '../src/pages/integrations/storeFetchText.ts';

const done = {
  id: 'country', trigger: 'scheduled', status: 'done', totalBrands: 2, brandsSucceeded: 2,
  finishedAt: '2026-12-27T10:15:00Z',
};
const partial = {
  ...done, id: 'partial', status: 'partial_success', finishedAt: '2026-12-28T10:15:00Z',
  logs: { brands: [
    { brandId: 'a', success: true, shops: 12, detailFailures: 5, unverified: 1, authorizationFailures: 3 },
    { brandId: 'b', success: true, shops: 23, detailFailures: 5, unverified: 1, authorizationFailures: 3, missingLocal: 2 },
  ] },
};

test('partial country runs do not advance freshness or sum app details across brands', () => {
  const report = reviewStores([partial, done]);
  assert.equal(report.complete.id, done.id);
  assert.equal(report.warning, true);
  assert.equal(report.verifiedBrands, 0);
  assert.deepEqual(report.issues.map(r => r.detailFailures), [5, 5]);
  assert.equal(report.issues[1].missingLocal, 2);
  for (const labels of Object.values(storeFetchText)) {
    const text = applicationCounts(report.issues[0], labels);
    assert.ok(text.includes(labels.failures + ' 5'));
    assert.ok(text.includes(labels.authorizationFailures + ' 3'));
    assert.ok(text.includes(labels.unverified + ' 1'));
  }
});

test('a new run or a successful single-brand retry does not hide the latest partial country run', () => {
  for (const run of [{ ...done, trigger: 'manual_brand' }, { ...done, status: 'running', finishedAt: null }]) {
    const report = reviewStores([run, partial, done]);
    assert.equal(report.complete, done);
    assert.equal(report.priorCountry.run, partial);
    assert.equal(report.priorCountry.issues.length, 2);
  }
  assert.equal(reviewStores([{ ...done, trigger: 'manual' }]).complete.trigger, 'manual');
});

test('recovered throttling and unrelated brands do not create false failures', () => {
  const run = { ...done, logs: { brands: [
    { success: true, rateLimited: 9, recovered: 9 }, { success: true, otherBrands: 4 },
  ] } };
  const report = reviewStores([run]);
  assert.equal(report.complete, run);
  assert.equal(report.warning, false);
  assert.equal(report.notices.length, 1);
  assert.ok(needsVerification({ missingLocal: 1 }));
  assert.ok(needsVerification({ authorizationFailures: 1 }));
  assert.ok(needsVerification({ conflicts: 2 }));
});

test('no fabricated freshness for missing, empty, failed, cancelled or incomplete runs', () => {
  assert.equal(reviewStores([]).complete, undefined);
  for (const fields of [
    { finishedAt: null }, { finishedAt: 'invalid' }, { totalBrands: 0, brandsSucceeded: 0 },
    { status: 'cancelled' }, { status: 'failed', logs: null }, { brandsSucceeded: 1 },
    { logs: { brands: [{ success: true, error: '9 shop detail(s) failed' }] } },
  ]) assert.equal(reviewStores([{ ...done, ...fields }]).complete, undefined);
});

test('error messages map to safe categories, including active emergency before matching codes', () => {
  assert.equal(fetchIssue('Store-detail catalog sync deferred while application is protected by active emergency 401-abcd'), 'emergency');
  assert.equal(fetchIssue('Aplazado por emergencia activa'), 'emergency');
  assert.equal(fetchIssue('Conflicting store identifiers'), 'checkIds');
  assert.equal(fetchIssue('Incomplete or invalid store directory'), 'directory');
  assert.equal(fetchIssue('Invalid or changed linked application'), 'stale');
  assert.equal(fetchIssue('errno=10101'), 'authorization');
  assert.equal(fetchIssue('rate limit 10005'), 'throttled');
  assert.equal(fetchIssue('request timed out'), 'timeout');
  assert.equal(fetchIssue('9 shop detail(s) failed'), 'details');
  assert.equal(fetchIssue('unrecognized remote response'), 'incomplete');
});
