/**
 * 결제 핸들러(api/billing.ts)를 진짜 그대로 돌리기 위한 가짜 바깥세상 — DB·토스·메일·AI 김선생.
 *
 * 결제 코드의 사고는 계산 함수가 아니라 핸들러의 순서에서 났다(해지에 들어간 환불 검사, 응답이 끊긴 결제를
 * 다시 청구). 그래서 판단 함수만이 아니라 핸들러를 통째로 부른다. 네트워크로는 아무것도 나가지 않는다 —
 * globalThis.fetch를 바꿔 끼우고, 모르는 주소로 가면 바로 실패한다.
 *
 * 토스는 문서대로 흉내 낸다: 같은 멱등키로 다시 오면 처리하지 않고 첫 답을 돌려준다(오류 답도 그렇다). 이미 승인된
 * 주문 번호는 다른 멱등키로 와도 거절한다. 그래서 toss.approved의 개수가 곧 '카드에서 빠진 횟수'다.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.BILLING_ENC_KEY = 'test-enc-key';
process.env.TOSS_SECRET_KEY = 'test_sk';
process.env.RESEND_API_KEY = 'test';
process.env.CRON_SECRET = 'cron-secret';
process.env.AIKIM_BILLING_SECRET = 'a'.repeat(48);
process.env.ADMIN_EMAIL = 'ops@example.com';
process.env.BRIGHTDATA_API_TOKEN = 'test';
delete process.env.SOLAPI_API_KEY; // 운영자 문자는 보내지 않는다

// 다시 묻기 전의 기다림(1.5초·4초)을 줄인다. 요청 시간 제한은 AbortSignal이라 영향받지 않는다
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: any, ms?: number, ...a: any[]) => realSetTimeout(fn, (ms ?? 0) >= 1000 ? 1 : ms, ...a)) as any;

let skewMs = 0;
const realNow = Date.now;
Date.now = () => realNow() + skewMs;

export type Row = Record<string, any>;
let db: Record<string, Row[]> = {};
export const table = (name: string): Row[] => (db[name] ??= []);

/** 이 표를 다음에 바꿀(PATCH) 때마다 한 글자씩 쓴다. x는 실패, 그 밖은 성공 — '..x'면 세 번째만 실패한다 (DB가 잠깐 흔들리는 상황) */
export const patchFate: Record<string, string> = {};

export const toss = {
  /**
   * up        정상
   * lose-once 요청은 처리됐는데 첫 응답만 끊긴다
   * lose-all  요청은 처리되는데 응답이 하나도 오지 않는다 (조회도 안 된다)
   * dead      토스에 닿지도 않는다
   * 카드 등록(issue)에는 걸리지 않는다 — 그쪽은 issueDown
   */
  net: 'up' as 'up' | 'lose-once' | 'lose-all' | 'dead',
  /** 토스가 500으로 답한다. before 처리하지 않고 · after 처리는 하고 */
  broken: null as null | 'before' | 'after',
  /** 청구·취소·카드 등록 요청이 올 때마다 부른다 — 그 사이에 다른 일이 생기는 상황 */
  onCharge: null as null | (() => void),
  onCancel: null as null | (() => void),
  onIssue: null as null | (() => Promise<void>),
  /** 토스에 물을 때마다 흐르는 시간 — 답하지 않고 매달려 있는 상황 */
  hangMs: 0,
  /** 멱등키 → 첫 답 */
  replies: new Map<string, { status: number; body: any }>(),
  /** 카드사가 거절할 이유. null이면 승인 */
  decline: null as string | null,
  issueError: null as string | null,
  issueDown: false,
  /** 주문 번호 → 승인된 결제 */
  approved: new Map<string, { paymentKey: string; amount: number; at: string; canceled: number }>(),
  /** 청구 요청이 온 주문 번호 (다시 보낸 것 포함) */
  asked: [] as string[],
  cancels: 0,
};
/** Bright Data에 온 검색어와, 그 검색어에 줄 답 (오류 코드). 화면은 늘 빈 글자다 — 쿠팡이 막은 상황 */
export const crawl = { asked: [] as string[], code: 'coupang_error403' };
export const mails: { to: string; subject: string; html: string }[] = [];
export const notices: Row[] = [];
/** AI 김선생의 답 */
export const aikim = { status: 200, body: { ok: true, result: 'ok' } as any };

const DEFAULTS: Record<string, Row> = {
  subscriptions: { fail_count: 0, cancel_at_period_end: false, billing_key_enc: null, card_summary: null, coupon_id: null, canceled_at: null },
  aikim_subscriptions: { fail_count: 0, cancel_at_period_end: false, next_plan: null, synced_at: null, sync_error: null, canceled_at: null },
  referral_rewards: { consumed_at: null, consumed_order_id: null },
  system_errors: { count: 1, resolved_at: null },
};
/** 유일 색인 — 겹치면 23505. [열들, 이 줄에만 적용] */
const UNIQUE: Record<string, [string[], ((r: Row) => boolean)?][]> = {
  payments: [[['order_id']]],
  aikim_payments: [[['order_id']]],
  subscriptions: [[['user_id']]],
  aikim_subscriptions: [[['workspace_id']]],
  coupon_redemptions: [[['coupon_id', 'user_id']]],
  referral_rewards: [[['referred_user_id']]],
  email_log: [[['user_id', 'kind', 'ref'], r => r.ok === true && r.ref != null && r.user_id != null]],
};
const JOIN: Record<string, Record<string, string>> = {
  subscriptions: { users: 'user_id', plans: 'plan_id', coupons: 'coupon_id' },
  payments: { users: 'user_id' },
};

const asTime = (v: any) => (/^\d{4}-\d{2}-\d{2}/.test(String(v)) ? Date.parse(String(v)) : NaN);
function compare(a: any, b: any): number {
  if (a == null || b == null) return NaN;
  const [x, y] = [asTime(a), asTime(b)];
  if (Number.isFinite(x) && Number.isFinite(y)) return x - y;
  return Number.isFinite(Number(a)) && Number.isFinite(Number(b)) ? Number(a) - Number(b) : String(a).localeCompare(String(b));
}
function passes(value: any, expr: string): boolean {
  if (expr.startsWith('not.')) return !passes(value, expr.slice(4));
  const dot = expr.indexOf('.');
  const [op, arg] = [expr.slice(0, dot), expr.slice(dot + 1)];
  const same = () => (Number.isFinite(asTime(value)) && String(arg).includes('T') ? compare(value, arg) === 0 : String(value) === arg);
  switch (op) {
    case 'eq': return value != null && same();
    case 'neq': return value != null && !same(); // SQL처럼 null은 걸리지 않는다
    case 'is': return arg === 'null' ? value == null : String(value) === arg;
    case 'in': return arg.slice(1, -1).split(',').map(s => s.replace(/^"|"$/g, '')).includes(String(value));
    case 'gt': return compare(value, arg) > 0;
    case 'gte': return compare(value, arg) >= 0;
    case 'lt': return compare(value, arg) < 0;
    case 'lte': return compare(value, arg) <= 0;
    case 'ilike': return String(value ?? '').toLowerCase() === arg.toLowerCase();
    default: throw new Error(`가짜 DB가 모르는 조건: ${expr}`);
  }
}
/** 같은 열쇠면 덮어쓰는 표 (upsert) */
const PRIMARY: Record<string, string> = { sourcing_cache: 'cache_key', app_config: 'key' };
/** PostgREST가 한 번에 주는 줄 수. 넘치면 말없이 자른다 */
const MAX_ROWS = 1000;
const NOT_FILTERS = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns']);

function reply(status: number, body: any, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function fakeDb(url: URL, method: string, headers: Headers, body: any): Response {
  const name = url.pathname.replace('/rest/v1/', '');
  if (name.startsWith('rpc/')) return reply(200, null);
  const q = url.searchParams;
  const matches = (r: Row) => [...q].every(([col, expr]) => NOT_FILTERS.has(col) || passes(r[col], expr));
  let hit: Row[];
  if (method === 'POST') {
    hit = (Array.isArray(body) ? body : [body]).map(r => ({
      id: crypto.randomUUID(), created_at: new Date().toISOString(), sent_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), ...DEFAULTS[name], ...r,
    }));
    for (const [cols, when] of UNIQUE[name] ?? []) {
      const clash = hit.some(h => (!when || when(h)) && table(name).some(r => (!when || when(r)) && cols.every(c => r[c] === h[c])));
      if (clash) return reply(409, { code: '23505', message: 'duplicate key' });
    }
    const pk = PRIMARY[name];
    if (pk && (headers.get('Prefer') ?? '').includes('merge-duplicates')) db[name] = table(name).filter(r => !hit.some(n => n[pk] === r[pk]));
    table(name).push(...hit);
  } else {
    hit = table(name).filter(matches);
    if (method === 'PATCH') {
      const fate = patchFate[name]?.[0];
      patchFate[name] = patchFate[name]?.slice(1) ?? '';
      if (fate === 'x') return reply(500, { message: 'db hiccup' });
      hit.forEach(r => Object.assign(r, body));
    }
    if (method === 'DELETE') db[name] = table(name).filter(r => !hit.includes(r));
  }
  for (const part of (q.get('order') ?? '').split(',').filter(Boolean).reverse()) {
    const [col, dir] = part.split('.');
    hit = [...hit].sort((a, b) => (compare(a[col], b[col]) || 0) * (dir === 'desc' ? -1 : 1));
  }
  const total = hit.length;
  const offset = Number(q.get('offset') ?? 0);
  hit = hit.slice(offset, offset + Math.min(Number(q.get('limit') ?? MAX_ROWS), MAX_ROWS));
  const range = { 'Content-Range': `0-${Math.max(0, hit.length - 1)}/${total}` };
  if (method === 'HEAD') return new Response(null, { status: 200, headers: range });
  if (method !== 'GET' && !(headers.get('Prefer') ?? '').includes('return=representation')) return new Response(null, { status: method === 'POST' ? 201 : 204, headers: range });
  const rows = hit.map(r => {
    const out = { ...r };
    for (const [other, fk] of Object.entries(JOIN[name] ?? {})) {
      if (new RegExp(`${other}(!\\w+)?\\(`).test(q.get('select') ?? '')) out[other] = table(other).find(o => o.id === r[fk]) ?? null;
    }
    return out;
  });
  if ((headers.get('Accept') ?? '').includes('vnd.pgrst.object')) {
    return rows.length === 1 ? reply(200, rows[0], range) : reply(406, { code: 'PGRST116', message: 'rows', details: `The result contains ${rows.length} rows` });
  }
  return reply(200, rows, range);
}

function fakeToss(url: URL, headers: Headers, body: any): Response {
  const lost = () => new Error('socket hang up');
  const path = url.pathname;
  skewMs += toss.hangMs;
  if (path.endsWith('/authorizations/issue')) {
    if (toss.issueDown) throw lost();
    if (toss.issueError) return reply(400, { code: 'INVALID_CARD', message: toss.issueError });
    return reply(200, { billingKey: 'bk_new', cardCompany: '신한', cardNumber: '12345678****1234' });
  }
  if (toss.net === 'dead') throw lost();

  // 청구와 취소는 멱등키로 가린다. 조회는 늘 지금 상태를 준다
  const posting = path.startsWith('/v1/billing/') || path.endsWith('/cancel');
  if (path.startsWith('/v1/billing/')) { toss.asked.push(body.orderId); toss.onCharge?.(); }
  if (path.endsWith('/cancel')) toss.onCancel?.();
  const key = posting ? headers.get('Idempotency-Key') : null;
  const answer = (key && toss.replies.get(key)) || tossAnswer(path, body);
  if (key) toss.replies.set(key, answer);
  if (toss.net === 'lose-all') throw lost();
  if (toss.net === 'lose-once' && posting) { toss.net = 'up'; throw lost(); }
  return reply(answer.status, answer.body);
}

function tossAnswer(path: string, body: any): { status: number; body: any } {
  const error = (status: number, code: string, message: string) => ({ status, body: { code, message } });
  const down = () => error(500, 'FAILED_INTERNAL_SYSTEM_PROCESSING', '내부 시스템 처리 작업이 실패했습니다. 잠시 후 다시 시도해주세요.');
  if (path.startsWith('/v1/billing/')) {
    if (toss.broken === 'before') return down();
    if (toss.approved.has(body.orderId)) return error(400, 'DUPLICATED_ORDER_ID', '이미 승인 및 취소가 진행된 중복된 주문번호 입니다.');
    if (toss.decline) return error(400, 'REJECT_CARD_PAYMENT', toss.decline);
    const paid = { paymentKey: `pk_${body.orderId}`, amount: body.amount, at: new Date().toISOString(), canceled: 0 };
    toss.approved.set(body.orderId, paid);
    if (toss.broken === 'after') return down();
    return { status: 200, body: { paymentKey: paid.paymentKey, approvedAt: paid.at, receipt: { url: 'https://receipt' } } };
  }
  if (path.endsWith('/cancel')) {
    if (toss.broken === 'before') return down();
    const id = decodeURIComponent(path.split('/')[3]);
    const paid = [...toss.approved.values()].find(p => p.paymentKey === id);
    if (!paid) return error(404, 'NOT_FOUND_PAYMENT', '존재하지 않는 결제 정보 입니다.');
    if (paid.canceled >= paid.amount) return error(400, 'ALREADY_CANCELED_PAYMENT', '이미 취소된 결제 입니다.');
    const amount = body.cancelAmount ?? paid.amount - paid.canceled;
    if (paid.canceled + amount > paid.amount) return error(403, 'NOT_CANCELABLE_AMOUNT', '취소 할 수 없는 금액 입니다.');
    paid.canceled += amount;
    toss.cancels++;
    return toss.broken === 'after' ? down() : { status: 200, body: {} };
  }
  // 조회 — 주문 번호 또는 결제 키
  const id = decodeURIComponent(path.split('/').pop()!);
  const found = [...toss.approved].find(([order, p]) => order === id || p.paymentKey === id);
  if (!found) return error(404, 'NOT_FOUND_PAYMENT', '존재하지 않는 결제 정보 입니다.');
  const [orderId, p] = found;
  return { status: 200, body: {
    orderId, paymentKey: p.paymentKey, approvedAt: p.at, receipt: { url: 'https://receipt' }, totalAmount: p.amount, balanceAmount: p.amount - p.canceled,
    status: p.canceled === 0 ? 'DONE' : p.canceled >= p.amount ? 'CANCELED' : 'PARTIAL_CANCELED',
  } };
}

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const method = String(init.method ?? 'GET').toUpperCase();
  const body = init.body ? JSON.parse(String(init.body)) : null;
  if (url.host === 'db.test') return fakeDb(url, method, new Headers(init.headers ?? {}), body);
  if (url.host === 'api.tosspayments.com') {
    if (url.pathname.endsWith('/authorizations/issue')) await toss.onIssue?.();
    return fakeToss(url, new Headers(init.headers ?? {}), body);
  }
  if (url.host === 'api.resend.com') { mails.push({ to: body.to[0], subject: body.subject, html: body.html }); return reply(200, { id: 'mail' }); }
  if (url.host === 'api.brightdata.com') {
    crawl.asked.push(new URL(body.url).searchParams.get('q')!);
    return new Response('', { status: 200, headers: { 'x-brd-error-code': crawl.code } });
  }
  if (url.host === 'aikim.app') {
    notices.push(JSON.parse(Buffer.from(String(body.token).split('.')[1], 'base64url').toString()));
    return reply(aikim.status, aikim.body);
  }
  throw new Error(`테스트에서 막힌 주소: ${url.host}`);
}) as any;

/** 표·토스·메일을 비우고 요금제만 넣는다 */
export function reset(): void {
  db = {};
  for (const k of Object.keys(patchFate)) delete patchFate[k];
  skewMs = 0;
  Object.assign(toss, { net: 'up', broken: null, onCharge: null, onCancel: null, onIssue: null, hangMs: 0, decline: null, issueError: null, issueDown: false, asked: [], cancels: 0 });
  toss.approved.clear(); toss.replies.clear();
  mails.length = 0; notices.length = 0;
  Object.assign(crawl, { asked: [], code: 'coupang_error403' });
  Object.assign(aikim, { status: 200, body: { ok: true, result: 'ok' } });
  table('plans').push(
    { id: 'standard', name: '월간', price: 49_800, interval: 'month', active: true },
    { id: 'yearly', name: '연간', price: 498_000, interval: 'year', active: true },
  );
}

/** KST 날짜 (오늘에서 days일 뒤) */
export const day = (days = 0): string => new Date(Date.now() + 9 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
export const kstMidnight = (d: string): string => `${d}T00:00:00+09:00`;
export const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString();

/** 저장된 결제키 (api/billing.ts encryptBillingKey와 같은 모양) */
export function sealedKey(plain = 'bk_old'): string {
  const key = crypto.createHash('sha256').update(process.env.BILLING_ENC_KEY!).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('hex')).join(':');
}

export const MEMBER = '11111111-1111-4111-8111-111111111111';
export const memberToken = (isAdmin = false): string =>
  jwt.sign({ userId: isAdmin ? 'admin' : MEMBER, email: 'member@example.com', name: '회원', isAdmin }, process.env.JWT_SECRET!);

export interface Reply { status: number; body: any }

/** Vercel 함수를 한 번 부른다 */
export async function callHandler(
  handler: (req: any, res: any) => any, query: Row, body: Row = {}, token?: string, method: 'GET' | 'POST' = 'POST',
): Promise<Reply> {
  const out: Reply = { status: 200, body: null };
  const res: any = {
    statusCode: 200,
    setHeader: () => res, end: () => res,
    status: (c: number) => { res.statusCode = c; out.status = c; return res; },
    json: (b: any) => { out.body = b; return res; },
  };
  const quiet = [console.error, console.warn, console.log];
  console.error = console.warn = console.log = () => {};
  try {
    await handler({ method, query, body, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
  } finally {
    [console.error, console.warn, console.log] = quiet;
  }
  return out;
}

export async function billing(action: string, body: Row = {}, token?: string): Promise<Reply> {
  const { default: handler } = await import('../../api/billing.ts');
  return await callHandler(handler as any, { action }, body, token);
}
/** 새벽 4시 크론 한 번 */
export const nightly = (): Promise<Reply> => billing('charge-due', {}, 'cron-secret');
export const mailsTo = (to: string): string[] => mails.filter(m => m.to === to).map(m => m.subject);
