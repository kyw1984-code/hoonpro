/**
 * Mainplace 연결부 — 매니페스트와 옮겨 담기.
 *
 * 허브가 실제로 보내는 것과 같은 서명 요청을 만들어(vendored signHubRequest)
 * 핸들러에 넣는다. 집계는 가짜 소스로 대신한다. 실제 관리자 핸들러까지 잇는
 * 검사는 mainplaceEndpoint.test.ts에 있다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, signHubRequest } from '../lib/mainplace/connector/sign.ts';
import { toNodeHandler } from '../lib/mainplace/connector/adapters/vercel.ts';
import {
  createMainplaceConnector, HEALTH_CRON_KEYS, MAINPLACE_MANIFEST, SHARED_VERSIONS_KEY, SiteValidationError,
} from '../lib/mainplace/manifest.ts';
import type { MainplaceAuditEntry, MainplaceSources } from '../lib/mainplace/manifest.ts';
import { foldCronHealth } from '../src/lib/cronHeartbeat.ts';

const SITE_ID = 'hoonproai-test';
const keys = await generateKeyPair();

function fakeSources(over: Partial<MainplaceSources> = {}) {
  const config = new Map<string, string>([
    ['company_info', JSON.stringify({ name: '옛 상호', effectiveDate: '2026년 9월 1일' })],
  ]);
  const audits: MainplaceAuditEntry[] = [];
  const saved: { company: Record<string, string>[]; footerLinks: unknown[] } = { company: [], footerLinks: [] };
  const now = Date.now();
  const sources: MainplaceSources = {
    dbPing: async () => {},
    cronHealth: async () => foldCronHealth([
      { job: 'coupang-sync', run_at: new Date(now - 20 * 60000).toISOString(), ok: true },
      { job: 'coupang-daily', run_at: new Date(now - 60 * 60000).toISOString(), ok: true },
      { job: 'coupang-brief', run_at: new Date(now - 60 * 60000).toISOString(), ok: true },
      { job: 'coupang-weekly', run_at: new Date(now - 60 * 60000).toISOString(), ok: true },
      { job: 'sourcing-cron', run_at: new Date(now - 60 * 60000).toISOString(), ok: true },
      // 자동결제가 사흘째 안 돌았다
      { job: 'billing-charge', run_at: new Date(now - 3 * 24 * 60 * 60000).toISOString(), ok: true },
    ], now),
    openErrorCount: async () => 2,
    emailFailed30: async () => 0,
    freeGrants30: async () => 1,
    aikimTotals: async () => ({ subscribers: 2, revenue30d: 59290 }),
    billingStats: async () => ({
      counts: { trial: 4, active: 10, past_due: 1, paused: 1, canceled: 3 },
      totalSubscribers: 15, mrr: 547800, cancelScheduled: 2,
      revenue30d: 602580, payments30d: 11, failed30d: 3, canceled30d: 1,
      today: { newSubs: 1, canceled: 0, paid: 2, failed: 1, revenue: 109560, needsAttention: 2 },
    }),
    billingRevenue: async () => ({
      thisMonth: { month: '2026-12', net: 328680, payers: 6 },
      lastMonth: { month: '2026-11', net: 273900, payers: 5 },
      arpu: 54780,
    }),
    aiUsage: async (period) => ({ calls: period === 'today' ? 12 : 300, costUsd: period === 'today' ? 0.4567 : 9.999 }),
    memberCounts: async () => ({ total: 40, pending: 0 }),
    getConfigValue: async (key) => config.get(key) ?? null,
    setConfigValue: async (key, value) => { config.set(key, value); },
    saveCompany: async (company) => {
      if (Object.values(company).some((v) => v.length > 200)) throw new SiteValidationError('사업자 정보 항목이 올바르지 않습니다.');
      saved.company.push(company);
      config.set('company_info', JSON.stringify({ ...JSON.parse(config.get('company_info') || '{}'), ...company }));
    },
    saveFooterLinks: async (links) => { saved.footerLinks.push(links); config.set('footer_links', JSON.stringify(links)); },
    audit: async (entry) => { audits.push(entry); },
    ...over,
  };
  return { sources, config, audits, saved };
}

async function serve(sources: MainplaceSources, t: { after: (fn: () => void) => void }) {
  const handler = toNodeHandler(createMainplaceConnector(sources, { siteId: SITE_ID, publicKeys: [keys.publicKey] }));
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mainplace`;

  return async function call(body: Record<string, unknown>, opts: { siteId?: string; token?: string } = {}) {
    const signed = await signHubRequest({
      privateKey: keys.privateKey, siteId: opts.siteId ?? SITE_ID, operator: 'owner@example.com', body,
    });
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token ?? signed.token}`, 'content-type': 'application/json' },
      body: signed.body,
    });
    return { status: res.status, json: await res.json() as any };
  };
}

test('매니페스트: 수정 항목은 열지 않고 공통 값 두 개만 받는다', async (t) => {
  const call = await serve(fakeSources().sources, t);
  const { status, json } = await call({ op: 'manifest' });
  assert.equal(status, 200);
  assert.equal(json.data.site.name, '훈프로 AI');
  assert.deepEqual(json.data.resources, []);
  assert.deepEqual(json.data.actions, []);
  assert.deepEqual(json.data.shared, ['business_info', 'footer_links']);
  // 홈 카드에 올라가는 지표는 셋까지
  assert.equal(json.data.metrics.filter((m: any) => m.primary).length, 3);
  assert.equal(new Set(MAINPLACE_MANIFEST.metrics.map((m) => m.key)).size, MAINPLACE_MANIFEST.metrics.length);
});

test('상태 점검: DB·크론 여섯 개·서버 오류를 보고하고, 멈춘 크론은 경고다', async (t) => {
  const call = await serve(fakeSources().sources, t);
  const { status, json } = await call({ op: 'health' });
  assert.equal(status, 200);
  const byKey = Object.fromEntries(json.data.checks.map((c: any) => [c.key, c]));
  assert.equal(byKey.db.status, 'ok');
  for (const key of HEALTH_CRON_KEYS) assert.ok(byKey[key], `${key} 점검이 있어야 한다`);
  assert.equal(byKey['cron.coupang-sync'].status, 'ok');
  assert.ok(byKey['cron.coupang-sync'].lastSuccessAt);
  assert.equal(byKey['cron.billing-charge'].status, 'warn');
  assert.match(byKey['cron.billing-charge'].message, /3일 전/);
  assert.equal(byKey.errors.status, 'warn');
  assert.equal(json.data.status, 'warn');
});

test('상태 점검: DB가 죽으면 down이고, 나머지 점검이 실패해도 응답은 나간다', async (t) => {
  const boom = async () => { throw new Error('connection refused: secret-host'); };
  const call = await serve(fakeSources({ dbPing: boom, cronHealth: boom, openErrorCount: boom }).sources, t);
  const { status, json } = await call({ op: 'health' });
  assert.equal(status, 200);
  assert.equal(json.data.status, 'down');
  // 내부 오류 문구는 밖으로 나가지 않는다
  assert.ok(!JSON.stringify(json).includes('secret-host'));
});

test('지표: 관리자 집계를 그대로 옮기고 기간은 AI 사용량에만 적용된다', async (t) => {
  const call = await serve(fakeSources().sources, t);
  const day = await call({ op: 'metrics', period: 'day' });
  assert.equal(day.status, 200);
  const v = Object.fromEntries(day.json.data.values.map((m: any) => [m.key, m]));
  assert.equal(v.subscribers.value, 15);
  assert.equal(v.mrr.value, 547800);
  assert.equal(v.net_revenue_month.value, 328680);
  assert.equal(v.net_revenue_month.previous, 273900);
  assert.equal(v.revenue_today.value, 109560);
  assert.equal(v.trial_subscriptions.value, 4);
  assert.equal(v.members.value, 40);
  assert.equal(v.ai_calls.value, 12);
  assert.equal(v.ai_cost_usd.value, 0.46);
  assert.equal(v.free_grants_30d.value, 1);
  assert.equal(v.aikim_subscribers.value, 2);
  assert.equal(v.aikim_revenue_30d.value, 59290);
  // 선언한 지표와 보낸 지표가 같아야 허브 화면에 빈칸이 안 생긴다
  assert.deepEqual(Object.keys(v).sort(), MAINPLACE_MANIFEST.metrics.map((m) => m.key).sort());

  const month = await call({ op: 'metrics', period: 'month' });
  assert.equal(month.json.data.values.find((m: any) => m.key === 'ai_calls').value, 300);
});

test('처리할 일: 건수가 있는 것만 나가고, 자동결제 크론이 멈추면 긴급이다', async (t) => {
  const call = await serve(fakeSources().sources, t);
  const { json } = await call({ op: 'metrics' });
  const a = Object.fromEntries(json.data.attention.map((x: any) => [x.key, x]));
  assert.equal(a.cron_stalled.count, 1);
  assert.equal(a.cron_stalled.severity, 'urgent');
  assert.match(a.cron_stalled.title, /자동결제/);
  assert.equal(a.billing_needs_attention.count, 2);
  assert.equal(a.payment_failed_today.count, 1);
  assert.equal(a.system_errors_open.count, 2);
  assert.equal(a.email_failed_30d, undefined);
  assert.equal(a.signup_pending, undefined);
});

test('지표: 집계를 못 읽으면 0이 아니라 null로 보낸다', async (t) => {
  const boom = async () => { throw new Error('db down'); };
  const call = await serve(fakeSources({ billingStats: boom, billingRevenue: boom, aiUsage: boom }).sources, t);
  const { status, json } = await call({ op: 'metrics' });
  assert.equal(status, 200);
  const v = Object.fromEntries(json.data.values.map((m: any) => [m.key, m.value]));
  assert.equal(v.subscribers, null);
  assert.equal(v.net_revenue_month, null);
  assert.equal(v.ai_cost_usd, null);
  assert.equal(v.members, 40);
});

test('사업자 정보 수신: 사이트 항목 이름으로 바꿔 저장하고 감사 기록을 남긴다', async (t) => {
  const fake = fakeSources();
  const call = await serve(fake.sources, t);
  const value = {
    name: '주식회사 오브원', ceo: '홍길동', regNo: '123-45-67890', address: '서울시 어딘가 1',
    mailOrderNo: '제2026-서울-0001호', email: 'help@example.com', privacyOfficer: '홍길동',
  };
  const { status, json } = await call({ op: 'shared.apply', key: 'business_info', value, version: 7, changeId: 'chg_1' });
  assert.equal(status, 200);
  assert.deepEqual(json.data, { key: 'business_info', appliedVersion: 7 });
  assert.deepEqual(fake.saved.company, [{
    name: '주식회사 오브원', ceo: '홍길동', bizNumber: '123-45-67890', address: '서울시 어딘가 1',
    mailOrderNumber: '제2026-서울-0001호', email: 'help@example.com',
  }]);
  // 사이트 전용 항목(약관 시행일)은 그대로 남는다
  assert.equal(JSON.parse(fake.config.get('company_info')!).effectiveDate, '2026년 9월 1일');
  assert.deepEqual(JSON.parse(fake.config.get(SHARED_VERSIONS_KEY)!), { business_info: 7 });
  assert.equal(fake.audits.length, 1);
  assert.equal(fake.audits[0].actor, 'mainplace:owner@example.com');
  assert.equal(fake.audits[0].changeId, 'chg_1');
  assert.equal((fake.audits[0].before as any).name, '옛 상호');
});

test('사업자 정보 수신: 같거나 낮은 버전은 아무것도 바꾸지 않고 성공으로 답한다', async (t) => {
  const fake = fakeSources();
  const call = await serve(fake.sources, t);
  const base = { ceo: '홍길동', regNo: '123-45-67890', address: '서울시 어딘가 1' };
  await call({ op: 'shared.apply', key: 'business_info', value: { ...base, name: '새 상호' }, version: 7, changeId: 'chg_1' });
  for (const version of [7, 6]) {
    const stale = await call({ op: 'shared.apply', key: 'business_info', value: { ...base, name: '뒤늦게 온 옛 값' }, version, changeId: 'chg_0' });
    assert.equal(stale.status, 200);
  }
  assert.equal(fake.saved.company.length, 1);
  assert.equal(JSON.parse(fake.config.get('company_info')!).name, '새 상호');
  assert.equal(fake.audits.length, 1);

  // 더 높은 버전은 다시 반영된다. 다른 공통 값의 버전은 건드리지 않는다.
  await call({ op: 'shared.apply', key: 'footer_links', value: [{ label: '유튜브', url: 'https://youtube.com/@x' }], version: 2, changeId: 'chg_2' });
  await call({ op: 'shared.apply', key: 'business_info', value: { ...base, name: '더 새 상호' }, version: 8, changeId: 'chg_3' });
  assert.deepEqual(JSON.parse(fake.config.get(SHARED_VERSIONS_KEY)!), { business_info: 8, footer_links: 2 });
  assert.equal(JSON.parse(fake.config.get('company_info')!).name, '더 새 상호');
});

test('공통 값 수신: 잘못된 값은 validation으로 거절하고 아무것도 저장하지 않는다', async (t) => {
  const fake = fakeSources();
  const call = await serve(fake.sources, t);

  const missing = await call({ op: 'shared.apply', key: 'business_info', value: { name: '상호만' }, version: 1, changeId: 'c' });
  assert.equal(missing.status, 422);
  assert.equal(missing.json.error.code, 'validation');
  assert.ok(missing.json.error.details.fields.regNo);

  // 사이트 저장 경로의 검사(200자)에 걸린 경우
  const tooLong = await call({
    op: 'shared.apply', key: 'business_info', version: 1, changeId: 'c',
    value: { name: '가'.repeat(201), ceo: '홍', regNo: '1', address: '주소' },
  });
  assert.equal(tooLong.status, 422);

  const badLink = await call({ op: 'shared.apply', key: 'footer_links', value: [{ label: '나쁜 링크', url: 'javascript:alert(1)' }], version: 1, changeId: 'c' });
  assert.equal(badLink.status, 422);

  assert.equal(fake.saved.company.length, 0);
  assert.equal(fake.saved.footerLinks.length, 0);
  assert.equal(fake.audits.length, 0);
  assert.equal(fake.config.get(SHARED_VERSIONS_KEY), undefined);
});

test('매니페스트에 없는 것은 쓸 수 없다', async (t) => {
  const call = await serve(fakeSources().sources, t);
  const notice = await call({ op: 'shared.apply', key: 'global_notice', value: { enabled: true, message: 'x', level: 'info' }, version: 1, changeId: 'c' });
  assert.equal(notice.status, 403);
  const resource = await call({ op: 'resource.list', resource: 'users' });
  assert.equal(resource.status, 403);
  const action = await call({ op: 'action.run', action: 'charge-due', changeId: 'c' });
  assert.equal(action.status, 403);
});

test('인증: 서명이 틀리거나 다른 사이트용 토큰이면 401', async (t) => {
  const call = await serve(fakeSources().sources, t);
  assert.equal((await call({ op: 'health' }, { token: 'not-a-token' })).status, 401);
  assert.equal((await call({ op: 'health' }, { siteId: 'another-site' })).status, 401);

  const other = await generateKeyPair();
  const forged = await signHubRequest({ privateKey: other.privateKey, siteId: SITE_ID, operator: 'x@example.com', body: { op: 'health' } });
  assert.equal((await call({ op: 'health' }, { token: forged.token })).status, 401);

  // 본문이 바뀌면 토큰이 맞지 않는다 (metrics 토큰으로 health 본문)
  const metricsToken = await signHubRequest({ privateKey: keys.privateKey, siteId: SITE_ID, operator: 'x@example.com', body: { op: 'metrics' } });
  assert.equal((await call({ op: 'health' }, { token: metricsToken.token })).status, 401);
});
