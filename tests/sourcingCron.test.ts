/**
 * 새벽 소싱 수집과 관리자 비용 합계 — 조용히 틀리던 두 가지.
 *
 * 수집: 실패한 키워드가 늘 '가장 오래된 것'으로 남아 매일 밤 맨 앞에서 시간을 다 썼고, 하나도 못 모은 날도
 * 관리자 화면에는 정상으로 나왔다. 비용: 호출이 1,000건을 넘으면 넘친 만큼 빠진 원가가 나왔다.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { billing, callHandler, crawl, daysAgo, memberToken, reset, table } from './helpers/fakeBackend.ts';

beforeEach(reset);

async function crawlNight() {
  const { default: handler } = await import('../api/sourcing.ts');
  crawl.asked = [];
  const r = await callHandler(handler as any, { type: 'cron' }, {}, 'cron-secret', 'GET');
  return { body: r.body, order: [...new Set(crawl.asked)], record: table('cron_runs').at(-1)! };
}
const watch = (...keywords: string[]) => table('sourcing_rank_watch').push(...keywords.map(keyword => ({ keyword, user_id: 'u', product_id: '1' })));
const collected = (keyword: string, days: number) => table('sourcing_cache').push({ cache_key: `cp:v5:${keyword}`, payload: {}, created_at: daysAgo(days) });

test('어젯밤 실패한 키워드는 맨 뒤로 간다', async () => {
  watch('막힌것', '사흘전', '열흘전');
  collected('사흘전', 3);
  collected('열흘전', 10);
  assert.deepEqual((await crawlNight()).order, ['막힌것', '열흘전', '사흘전']); // 한 번도 못 모은 것부터

  watch('새로등록');
  table('sourcing_cache').find(r => r.cache_key === 'cron-try:v1:열흘전')!.created_at = daysAgo(1);
  assert.deepEqual((await crawlNight()).order, ['새로등록', '열흘전', '막힌것', '사흘전']);
});

test('하나도 못 모은 날은 실패로 적고 몇 개를 시도했는지 남긴다', async () => {
  watch('가', '나');
  const { body, record } = await crawlNight();
  assert.deepEqual([body.ok, body.crawled, body.tried], [false, 0, 2]);
  assert.deepEqual([record.ok, record.detail], [false, '수집 0 · 실패 2 · 등록 2개']);
});

test('Bright Data가 쿠팡 요청을 잠시 막으면 거기서 멈춘다 — 그 키워드는 내일 다시 맨 앞이다', async () => {
  watch('가', '나', '다');
  crawl.code = 'sr_rate_limit_browser';
  const { order, record } = await crawlNight();
  assert.deepEqual(order, ['가']);
  assert.match(record.detail, /잠시 막음/);
  assert.equal(table('sourcing_cache').length, 0);
});

test('모을 것이 없던 날은 실패가 아니다', async () => {
  watch('가');
  collected('가', 0);
  const { body, order } = await crawlNight();
  assert.deepEqual([body.ok, order], [true, []]);
});

test('호출이 1,000건을 넘어도 관리자 비용이 빠짐없이 더해진다', async () => {
  const { default: handler } = await import('../api/admin.ts');
  for (let i = 0; i < 1305; i++) {
    table('api_calls').push({ id: String(i).padStart(5, '0'), feature: 'qa', model: 'm', cost_usd: 0.01, input_tokens: 0, output_tokens: 0, user_id: null, created_at: new Date().toISOString() });
  }
  const costs = await callHandler(handler as any, { action: 'costs' }, {}, memberToken(true), 'GET');
  const stats = await callHandler(handler as any, { action: 'stats', period: 'all' }, {}, memberToken(true), 'GET');
  assert.deepEqual([costs.body.month.calls, stats.body.totals.calls], [1305, 1305]);
  assert.equal(stats.body.totals.costUsd.toFixed(2), '13.05');
});

test('결제가 1,000건을 넘어도 매출이 빠짐없이 더해진다', async () => {
  for (let i = 0; i < 1305; i++) {
    table('payments').push({ id: String(i).padStart(5, '0'), order_id: `o${i}`, user_id: 'u', amount: 100, discount: 0, status: 'paid', refunded_amount: 0, created_at: new Date().toISOString() });
  }
  const { body } = await billing('admin-revenue', {}, memberToken(true));
  assert.equal(body.totals.count, 1305);
});
