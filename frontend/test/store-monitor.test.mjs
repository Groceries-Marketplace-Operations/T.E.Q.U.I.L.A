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

test('independent readings can include failures without counting as direct verifications', () => {
  const summary = {
    counts: { total: 3, open: 0, closed: 0, protected: 0, unknown: 3 },
    independentReadings: 3, lastVerified: null,
  };
  assert.equal(monitorMetrics(summary).verified, 0);
  assert.equal(monitorMetrics(summary).showClosed, false);
});

test('all monitor languages separate read-only checks, dashboard refreshes and record sources', () => {
  for (const locale of ['es', 'en', 'zh-CN']) {
    const label = monitorCopy(locale);
    assert.match(label('subtitle'), /30/);
    assert.match(label('subtitle'), /solo lectura|read only|只读/i);
    assert.match(label('minute'), /panel.*cada minuto|dashboard.*every minute|面板每分钟/i);
    assert.match(label('time'), /fuente|source|来源/);
    assert.match(label('monitor'), /Monitor|监控/);
    assert.match(label('auto_open'), /Auto Open|自动开店/);
    assert.match(label('independentReadings'), /monitor|监控/i);
    assert.match(label('about2'), /consultas fallidas|failed checks|查询失败/);
  }
});

test('the guide explains simulation-only exclusions and how Auto Open can replace a verified result', () => {
  for (const locale of ['es', 'en', 'zh-CN']) {
    const label = monitorCopy(locale);
    assert.match(label('about'), /apertura esté inactiva|opening is off|自动开店已停用/);
    assert.match(label('about'), /solo pertenecen a grupos de simulación|only to simulation groups|仅属于模拟分组/);
    assert.match(label('aboutVerification'), /solicitud pendiente|pending request|请求待处理/);
    assert.match(label('aboutVerification'), /más reciente|newer|随后/);
    assert.match(label('aboutVerification'), /rechazo|rejection|被拒/);
    assert.match(label('about2'), /sin confirmar|unconfirmed|未确认/);
  }
});

test('all monitor languages distinguish rejected openings from direct closure checks', () => {
  for (const locale of ['es', 'en', 'zh-CN']) {
    const label = monitorCopy(locale);
    assert.notEqual(label('biz_closed'), label('opening_rejected'));
    assert.match(label('opening_rejected'), /DiDi/);
    assert.match(label('opening_rejected'), /inferid|inferred|推断/);
    assert.notEqual(label('closedVerified'), label('closedRejected'));
    assert.match(label('checked'), /direct|直接/i);
  }
});
