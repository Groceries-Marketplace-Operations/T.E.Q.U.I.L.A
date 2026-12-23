import assert from 'node:assert/strict';
import test from 'node:test';
import { monitorMetrics } from '../src/pages/integrations/store-monitor-metrics.ts';
import { monitorCopy } from '../src/pages/integrations/store-monitor-copy.ts';

test('a rejection alone is visible as closed without a direct verification', () => {
  const result = monitorMetrics({ counts: { open: 0, closed: 3 }, closedByRejection: 3, lastVerified: null });
  assert.deepEqual(result, { verified: 0, verifiedClosed: 0, rejected: 3, showClosed: true });
});

test('the verification percentage excludes rejections without counting stores twice', () => {
  const result = monitorMetrics({
    counts: { open: 15, closed: 9 }, closedByRejection: 6, lastVerified: '2026-12-23T10:30:00Z',
  });
  assert.equal(result.verified, 18);
  assert.equal(result.verifiedClosed, 3);
  assert.equal(result.verifiedClosed + result.rejected, 9);
});

test('empty and previous-version reports still render their verification state', () => {
  assert.equal(monitorMetrics({ counts: { open: 0, closed: 0 }, lastVerified: null }).showClosed, false);
  assert.deepEqual(monitorMetrics({ counts: { open: 1, closed: 2 }, lastVerified: '2026-12-23T10:30:00Z' }),
    { verified: 3, verifiedClosed: 2, rejected: 0, showClosed: true });
});

test('all monitor languages distinguish rejected openings from direct closure checks', () => {
  for (const locale of ['es', 'en', 'zh-CN']) {
    const label = monitorCopy(locale);
    assert.notEqual(label('biz_closed'), label('opening_rejected'));
    assert.match(label('opening_rejected'), /DiDi/);
    assert.notEqual(label('closedVerified'), label('closedRejected'));
    assert.match(label('checked'), /direct|直接/i);
  }
});
