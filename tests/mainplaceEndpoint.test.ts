/**
 * Mainplace 연결부 — 실제 주소(api/admin.ts action=mainplace)까지 이어서.
 *
 * 관리자 핸들러(크론 상태, 오류, 결제 집계, 설정 저장)를 진짜로 부른다. DB만
 * 가짜다 — Supabase 클라이언트가 쓰는 fetch를 메모리 표로 바꿔 끼운다.
 * 그래서 "관리자 화면과 같은 숫자가 나가는가", "저장이 같은 경로를 타는가"를
 * 여기서 확인할 수 있다.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, signHubRequest } from '../lib/mainplace/connector/sign.ts';

// ── 가짜 DB (PostgREST 흉내) ─────────────────────────────────
const DB_URL = 'http://supabase.test';
const now = Date.now();
const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
const DAY = 86400_000;

const tables: Record<string, any[]> = {
  app_config: [
    { key: 'company_info', value: JSON.stringify({ name: '옛 상호', effectiveDate: '2026년 9월 1일' }) },
  ],
  cron_runs: [
    { job: 'coupang-sync', run_at: iso(20 * 60000), ok: true, detail: 'users 3', duration_ms: 900 },
    { job: 'billing-charge', run_at: iso(5 * DAY), ok: true, detail: null, duration_ms: 500 },
  ],
  system_errors: [
    { id: 'e1', area: 'coupang-cron', message: '중계 서버 응답 없음', severity: 'error', count: 4, resolved_at: null },
  ],
  email_log: [],
  plans: [{ id: 'p-month', name: '월간', price: 49800, interval: 'month' }],
  subscriptions: [
    { status: 'active', plan_id: 'p-month', created_at: iso(40 * DAY), canceled_at: null, cancel_at_period_end: false },
    { status: 'past_due', plan_id: 'p-month', created_at: iso(40 * DAY), canceled_at: null, cancel_at_period_end: false },
    { status: 'trial', plan_id: 'p-month', created_at: iso(2 * DAY), canceled_at: null, cancel_at_period_end: true },
  ],
  payments: [
    { amount: 54780, discount: 0, status: 'paid', refunded_amount: 0, refunded_at: null, created_at: iso(3 * DAY), user_id: 'u1' },
    { amount: 54780, discount: 0, status: 'failed', refunded_amount: 0, refunded_at: null, created_at: iso(3 * DAY), user_id: 'u2' },
  ],
  users: [
    { id: 'u1', name: '김비밀', phone: '010-1234-5678', email: 'private-member@example.com', status: 'approved' },
    { id: 'u2', name: '이비밀', phone: '010-0000-0000', email: 'another-member@example.com', status: 'pending' },
  ],
  feature_usage: [],
  api_calls: [
    { user_id: 'u1', feature: 'product-name', model: 'gemini', input_tokens: 10, output_tokens: 20, cost_usd: 0.25, created_at: iso(60000) },
    { user_id: 'u1', feature: 'tag', model: 'gemini', input_tokens: 10, output_tokens: 20, cost_usd: 0.5, created_at: iso(60000) },
  ],
  mainplace_audit: [],
};
/** 표가 아직 없는 상태(마이그레이션 전)를 흉내 낼 때 넣는다 */
const missingTables = new Set<string>();

function filterRows(table: string, rows: any[], params: URLSearchParams): any[] {
  if (table !== 'app_config') return rows; // 다른 표는 조건을 보지 않는다 (씨앗 데이터를 조건에 맞게 넣었다)
  const key = params.get('key');
  if (!key) return rows;
  if (key.startsWith('eq.')) return rows.filter((r) => r.key === key.slice(3));
  if (key.startsWith('in.')) {
    const wanted = key.slice(4, -1).split(',').map((k) => k.replace(/^"|"$/g, ''));
    return rows.filter((r) => wanted.includes(r.key));
  }
  return rows;
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.origin !== DB_URL) return originalFetch(input, init);
  const table = url.pathname.replace('/rest/v1/', '');
  const method = String(init.method ?? 'GET').toUpperCase();
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  if (missingTables.has(table) || !tables[table]) {
    return json(404, { code: '42P01', message: `relation "public.${table}" does not exist` });
  }
  if (method === 'GET' || method === 'HEAD') {
    const rows = filterRows(table, tables[table], url.searchParams);
    return json(200, method === 'HEAD' ? null : rows, { 'content-range': `0-${Math.max(rows.length - 1, 0)}/${rows.length}` });
  }
  if (method === 'POST') {
    const incoming = JSON.parse(String(init.body));
    for (const row of Array.isArray(incoming) ? incoming : [incoming]) {
      const at = table === 'app_config' ? tables[table].findIndex((r) => r.key === row.key) : -1;
      if (at >= 0) tables[table][at] = { ...tables[table][at], ...row };
      else tables[table].push(row);
    }
    return json(201, null);
  }
  return json(405, { message: 'not supported in test' });
}) as typeof fetch;
// ── 실제 핸들러 ──────────────────────────────────────────────
process.env.SUPABASE_URL = DB_URL;
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.JWT_SECRET = 'test-jwt-secret';
delete process.env.MAINPLACE_SITE_ID;
delete process.env.MAINPLACE_PUBLIC_KEY;

const { default: adminHandler } = await import('../api/admin.ts');

const SITE_ID = 'hoonproai';
const keys = await generateKeyPair();
const configure = () => { process.env.MAINPLACE_SITE_ID = SITE_ID; process.env.MAINPLACE_PUBLIC_KEY = keys.publicKey; };
const unconfigure = () => { delete process.env.MAINPLACE_SITE_ID; delete process.env.MAINPLACE_PUBLIC_KEY; };

/** Vercel이 붙여 주는 req.query / res.status / res.json만 얹은 진짜 HTTP 서버 */
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://local');
  // vercel.json의 rewrites와 같은 일을 한다
  if (url.pathname === '/api/mainplace') url.searchParams.set('action', 'mainplace');
  (req as any).query = Object.fromEntries(url.searchParams);
  (res as any).status = (code: number) => { res.statusCode = code; return res; };
  (res as any).json = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); return res; };
  void adminHandler(req as any, res as any);
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

async function call(body: Record<string, unknown>) {
  const signed = await signHubRequest({ privateKey: keys.privateKey, siteId: SITE_ID, operator: 'owner@example.com', body });
  const send = () => originalFetch(`${base}/api/mainplace`, {
    method: 'POST',
    headers: { authorization: `Bearer ${signed.token}`, 'content-type': 'application/json' },
    body: signed.body,
  });
  const res = await send();
  return { status: res.status, json: await res.json() as any, resend: send };
}

test('환경변수가 없으면: GET은 연결부가 있다는 것만, POST는 전부 503', async () => {
  unconfigure();
  const get = await originalFetch(`${base}/api/mainplace`);
  assert.equal(get.status, 200);
  assert.ok(get.headers.get('x-mainplace-connector'));
  assert.deepEqual(await get.json(), { mainplace: true, protocol: '1.0.0', connector: '1.0.0', configured: false });

  const post = await call({ op: 'manifest' });
  assert.equal(post.status, 503);
  assert.equal(post.json.error.code, 'not_configured');

  // 서명 없는 요청도 같은 답이다 — 설정 전에는 아무것도 실행되지 않는다
  const bare = await originalFetch(`${base}/api/mainplace`, { method: 'POST', body: '{"op":"health"}' });
  assert.equal(bare.status, 503);
});

test('설정 후: GET은 사이트 식별값을 알려 주고, 서명 없는 POST는 401', async () => {
  configure();
  const get = await originalFetch(`${base}/api/mainplace`);
  assert.deepEqual(await get.json(), { mainplace: true, protocol: '1.0.0', connector: '1.0.0', configured: true, siteId: SITE_ID });

  const bare = await originalFetch(`${base}/api/mainplace`, { method: 'POST', body: '{"op":"health"}' });
  assert.equal(bare.status, 401);
  // 관리자 로그인 토큰 검사(403 '관리자 권한이 필요합니다')를 타지 않는다
  assert.equal((await bare.json()).error.code, 'unauthorized');

  // 같은 토큰을 다시 보내면 거절
  const first = await call({ op: 'manifest' });
  assert.equal(first.status, 200);
  const again = await first.resend();
  assert.equal(again.status, 401);
  assert.equal((await again.json()).error.code, 'replay');
});

test('상태 점검: 관리자 [크론 상태]·[오류 관리]와 같은 판정이 나간다', async () => {
  configure();
  const { status, json } = await call({ op: 'health' });
  assert.equal(status, 200);
  const byKey = Object.fromEntries(json.data.checks.map((c: any) => [c.key, c]));
  assert.equal(byKey.db.status, 'ok');
  assert.equal(byKey['cron.coupang-sync'].status, 'ok');
  assert.equal(byKey['cron.billing-charge'].status, 'warn'); // 5일 전 — 늦었다
  assert.equal(byKey['cron.sourcing-cron'].message, '실행 기록이 없습니다');
  assert.equal(byKey.errors.message, '미해결 1건');
  assert.equal(json.data.status, 'warn');
});

test('지표: 결제·회원·AI 집계가 나가고 개인정보는 나가지 않는다', async () => {
  configure();
  const { status, json } = await call({ op: 'metrics', period: 'day' });
  assert.equal(status, 200);
  const v = Object.fromEntries(json.data.values.map((m: any) => [m.key, m.value]));
  assert.equal(v.subscribers, 3);          // trial + active + past_due
  assert.equal(v.mrr, 99600);              // active + past_due × 49,800
  assert.equal(v.revenue_30d, 54780);
  assert.equal(v.payment_failed_30d, 1);
  assert.equal(v.trial_subscriptions, 1);
  assert.equal(v.cancel_scheduled, 1);
  assert.equal(v.members, 2);
  assert.equal(v.ai_calls, 2);
  assert.equal(v.ai_cost_usd, 0.75);

  const a = Object.fromEntries(json.data.attention.map((x: any) => [x.key, x]));
  assert.equal(a.cron_stalled.severity, 'urgent');
  assert.equal(a.billing_needs_attention.count, 1);
  assert.equal(a.system_errors_open.count, 1);
  assert.equal(a.signup_pending.count, 1);

  const raw = JSON.stringify(json);
  for (const secret of ['private-member@example.com', '김비밀', '010-1234-5678', 'another-member@example.com']) {
    assert.ok(!raw.includes(secret), `${secret}이 응답에 들어 있으면 안 된다`);
  }
});

test('사업자 정보 수신: 관리자 저장 경로로 app_config에 들어가고 푸터가 읽는 응답에 반영된다', async () => {
  configure();
  const value = { name: '주식회사 오브원', ceo: '홍길동', regNo: '123-45-67890', address: '서울시 어딘가 1', phone: '02-000-0000' };
  const { status, json } = await call({ op: 'shared.apply', key: 'business_info', value, version: 3, changeId: 'chg_biz_3' });
  assert.equal(status, 200);
  assert.deepEqual(json.data, { key: 'business_info', appliedVersion: 3 });

  // 푸터·약관이 읽는 공개 설정 (로그인 없이)
  const pub = await (await originalFetch(`${base}/api/admin?action=config`)).json() as any;
  assert.deepEqual(pub.company, {
    name: '주식회사 오브원', ceo: '홍길동', bizNumber: '123-45-67890', address: '서울시 어딘가 1',
    phone: '02-000-0000', effectiveDate: '2026년 9월 1일',
  });

  const audit = tables.mainplace_audit.at(-1);
  assert.equal(audit.actor, 'mainplace:owner@example.com');
  assert.equal(audit.op, 'shared.apply');
  assert.equal(audit.target, 'business_info');
  assert.equal(audit.change_id, 'chg_biz_3');
  assert.equal(audit.before.name, '옛 상호');
  assert.equal(audit.after.bizNumber, '123-45-67890');
});

test('사업자 정보 수신: 낮은 버전이 뒤늦게 와도 값이 되돌아가지 않는다', async () => {
  configure();
  const audits = tables.mainplace_audit.length;
  const stale = await call({
    op: 'shared.apply', key: 'business_info', version: 2, changeId: 'chg_biz_2',
    value: { name: '뒤늦게 온 옛 값', ceo: '홍길동', regNo: '123-45-67890', address: '서울시 어딘가 1' },
  });
  assert.equal(stale.status, 200);
  const pub = await (await originalFetch(`${base}/api/admin?action=config`)).json() as any;
  assert.equal(pub.company.name, '주식회사 오브원');
  assert.equal(tables.mainplace_audit.length, audits);
});

test('사업자 정보 수신: 사이트 저장 검사(항목당 200자)에 걸리면 validation이고 버전도 그대로다', async () => {
  configure();
  const { status, json } = await call({
    op: 'shared.apply', key: 'business_info', version: 9, changeId: 'chg_biz_9',
    value: { name: '가'.repeat(201), ceo: '홍길동', regNo: '123-45-67890', address: '서울시 어딘가 1' },
  });
  assert.equal(status, 422);
  assert.equal(json.error.code, 'validation');
  const versions = JSON.parse(tables.app_config.find((r) => r.key === 'mainplace_shared_versions').value);
  assert.equal(versions.business_info, 3);
});

test('바닥글 링크 수신: 저장 전에는 null(화면 기본값), 받은 뒤에는 그 목록이 나간다', async () => {
  configure();
  const before = await (await originalFetch(`${base}/api/admin?action=config`)).json() as any;
  assert.equal(before.footerLinks, null);

  const links = [{ label: '유튜브', url: 'https://www.youtube.com/@saupsin89' }, { label: '훈프로 강의', url: 'https://hoonpro.com' }];
  const { status } = await call({ op: 'shared.apply', key: 'footer_links', value: links, version: 1, changeId: 'chg_ft_1' });
  assert.equal(status, 200);
  const after = await (await originalFetch(`${base}/api/admin?action=config`)).json() as any;
  assert.deepEqual(after.footerLinks, links);
});

test('감사 표가 아직 없어도 변경은 반영된다 (기록은 서버 로그로)', async () => {
  configure();
  missingTables.add('mainplace_audit');
  try {
    const links = [{ label: '유튜브', url: 'https://www.youtube.com/@saupsin89' }];
    const { status } = await call({ op: 'shared.apply', key: 'footer_links', value: links, version: 2, changeId: 'chg_ft_2' });
    assert.equal(status, 200);
    const after = await (await originalFetch(`${base}/api/admin?action=config`)).json() as any;
    assert.deepEqual(after.footerLinks, links);
  } finally {
    missingTables.delete('mainplace_audit');
  }
});

test('기존 관리자 주소는 그대로다: 토큰 없이 부르면 403', async () => {
  const res = await originalFetch(`${base}/api/admin?action=users`);
  assert.equal(res.status, 403);
});

test('배포 설정: /api/mainplace는 기존 함수로 돌리고 함수 개수는 늘지 않는다', () => {
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.deepEqual(vercel.rewrites, [{ source: '/api/mainplace', destination: '/api/admin?action=mainplace' }]);

  // Vercel은 api/ 아래 파일 하나를 함수 하나로 센다. 한도는 12개다.
  const apiDir = new URL('../api/', import.meta.url).pathname;
  const count = (dir: string): number => readdirSync(dir).reduce((n, name) => {
    const full = join(dir, name);
    return n + (statSync(full).isDirectory() ? count(full) : /\.(ts|js)$/.test(name) ? 1 : 0);
  }, 0);
  assert.equal(count(apiDir), 10);
});
