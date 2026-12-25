import type { VercelRequest, VercelResponse } from '@vercel/node';
import { clampLimit, DEFAULT_FEATURE_LIMITS, parseLimits } from '../src/lib/featureLimits.js';
import { foldCronHealth } from '../src/lib/cronHeartbeat.js';
import { selectPaged } from '../src/lib/chunkedIn.js';
import { createClient } from '@supabase/supabase-js';
import jwt from 'jsonwebtoken';
// ESM이라 상대 경로 import에는 확장자가 필요하다. 빠지면 함수가 통째로 죽는다.
import { clearFeatureGateCache } from '../lib/feature-gate.js';
import { parseFooterLinks, validateFooterLinks } from '../src/lib/footerLinks.js';
import { toNodeHandler } from '../lib/mainplace/connector/adapters/vercel.js';
import { createMainplaceConnector, SiteValidationError } from '../lib/mainplace/manifest.js';
import type { MainplaceSources } from '../lib/mainplace/manifest.js';
import { adminAikim, adminRevenue, adminStats } from './billing.js';

// 관리자 통합 엔드포인트 — Vercel 함수 개수 제한 대응으로 4개 함수를 action으로 통합
//   action=users        (GET)      회원 목록 + 오늘 사용량
//   action=user-action  (POST)     승인/거절/일괄승인/사용량 리셋 (세부 동작은 body.action)
//   action=stats        (GET)      API 사용량 통계 (period=today|7d|30d|all)
//   action=config       (GET/POST) 이미지 모델/품질 설정
//   action=costs        (GET/POST) 원가 현황 / 고정비 저장
//   action=limits       (GET/POST) 기능별 일일 한도 조회·저장
//   action=mainplace    (GET/POST) Mainplace 허브 연결부 — /api/mainplace가 여기로 온다 (vercel.json rewrites)

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!
);

function verifyAdmin(req: VercelRequest): boolean {
  return verifyToken(req)?.isAdmin === true;
}

/** 로그인한 회원인지. 공지 읽기처럼 관리자가 아니어도 되는 곳에 쓴다 */
function verifyToken(req: VercelRequest): { userId?: string; isAdmin?: boolean } | null {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(auth.slice(7), process.env.JWT_SECRET!) as any;
  } catch {
    return null;
  }
}

// ─── 공지사항 ─────────────────────────────────────────────
//
// 업데이트·점검 안내. 운영자(화면)와 AI 도우미(직접 저장)가 쓰고 회원은 읽는다.
// 읽기는 로그인한 회원 누구나, 쓰기·지우기는 관리자만.
async function handleNotices(res: VercelResponse) {
  const { data, error } = await supabase
    .from('notices')
    .select('id, title, body, author, pinned, popup, published_at, updated_at')
    // 최신 글이 늘 맨 위다. 고정(pinned)은 핀 표시와 팝업 판단에만 쓰고 순서는 바꾸지 않는다 —
    // 고정 글이 위를 차지하면 새 공지가 그 아래에 묻힌다.
    .order('published_at', { ascending: false })
    .limit(50);
  if (error) return res.status(500).json({ error: '공지를 불러오지 못했습니다.' });
  return res.status(200).json({ notices: data ?? [] });
}

async function handleNoticeSave(req: VercelRequest, res: VercelResponse, userId: string | undefined) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const body: any = req.body ?? {};
  const title = String(body.title ?? '').trim().slice(0, 200);
  const text = String(body.body ?? '').trim().slice(0, 20000);
  if (!title || !text) return res.status(400).json({ error: '제목과 내용이 필요합니다.' });
  const row: Record<string, unknown> = { title, body: text, pinned: body.pinned === true, popup: body.popup === true, updated_at: new Date().toISOString() };
  const id = typeof body.id === 'string' && body.id ? body.id : null;
  if (id) {
    const { error } = await supabase.from('notices').update(row).eq('id', id);
    if (error) return res.status(500).json({ error: '수정하지 못했습니다.' });
    return res.status(200).json({ ok: true, id });
  }
  const { data, error } = await supabase
    .from('notices')
    .insert({ ...row, author: '운영자', created_by: userId ?? null })
    .select('id')
    .single();
  if (error) return res.status(500).json({ error: '올리지 못했습니다.' });
  return res.status(200).json({ ok: true, id: data?.id });
}

async function handleNoticeDelete(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const id = String(req.body?.id ?? '');
  if (!id) return res.status(400).json({ error: '어느 공지인지 지정해주세요.' });
  const { error } = await supabase.from('notices').delete().eq('id', id);
  if (error) return res.status(500).json({ error: '지우지 못했습니다.' });
  return res.status(200).json({ ok: true });
}

// ─── 서버 오류 ─────────────────────────────────────────────
//
// 중계 서버가 90분 죽어 있었는데 아무도 몰랐다. 로그는 Vercel에만 남고 운영자는
// 그걸 열어 볼 이유가 없기 때문이다. 여기서 바로 보이면 알아챌 수 있다.
/**
 * 결제 관련 메일 발송 기록.
 *
 * 약관에 "정기결제일 7일 전에 이메일로 고지한다"고 적어 두었으므로, 고객이
 * "고지 못 받았다"고 할 때 확인할 수 있어야 한다. 이메일로 찾는 것이 대부분이라
 * 검색을 이메일 기준으로 둔다.
 */
async function handleEmailLog(req: VercelRequest, res: VercelResponse) {
  if (!supabase) return res.status(500).json({ error: '서버 저장소가 설정되지 않았습니다.' });

  const q = String(req.query.q || '').trim().toLowerCase();
  const kind = String(req.query.kind || '').trim();
  const failedOnly = String(req.query.failed || '') === 'true';

  let query = supabase
    .from('email_log')
    .select('id, to_email, kind, subject, ref, ok, error, sent_at, users(name)')
    .order('sent_at', { ascending: false })
    .limit(200);

  if (q) query = query.ilike('to_email', `%${q}%`);
  if (kind) query = query.eq('kind', kind);
  if (failedOnly) query = query.eq('ok', false);

  const { data, error } = await query;
  if (error) {
    if (error.code === '42P01') {
      return res.status(400).json({ error: 'email_log 테이블이 없습니다. supabase-schema.sql을 실행해주세요.' });
    }
    return res.status(500).json({ error: `발송 기록 조회 실패: ${error.message}` });
  }

  const rows = (data ?? []).map((r: any) => ({
    id: r.id,
    to: r.to_email,
    name: r.users?.name ?? null,
    kind: r.kind,
    subject: r.subject,
    ref: r.ref,
    ok: r.ok === true,
    error: r.error,
    sentAt: r.sent_at,
  }));

  // 최근 30일 실패 건수 — 목록을 안 봐도 문제가 있는지 알 수 있게
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const { count: failed30 } = await supabase
    .from('email_log')
    .select('id', { count: 'exact', head: true })
    .eq('ok', false)
    .gte('sent_at', since);

  return res.status(200).json({ rows, failed30: failed30 ?? 0 });
}

/**
 * 크론이 돌고 있는가.
 *
 * 이 서비스의 데이터는 대부분 크론이 채운다. 크론이 멈춰도 화면은 어제
 * 숫자를 그대로 보여 줘서 아무 일도 없어 보인다 — 자동결제가 사흘 멈춘 것을
 * 사흘 뒤에 아는 건 너무 늦다.
 */
async function handleCronHealth(res: VercelResponse) {
  if (!supabase) return res.status(500).json({ error: '서버 저장소가 설정되지 않았습니다.' });

  const { data, error } = await supabase
    .from('cron_runs')
    .select('job, run_at, ok, detail, duration_ms')
    .order('run_at', { ascending: false })
    .limit(300);

  if (error) {
    if (error.code === '42P01') {
      return res.status(400).json({ error: 'cron_runs 테이블이 없습니다. supabase-schema.sql을 실행해주세요.' });
    }
    return res.status(500).json({ error: `크론 기록 조회 실패: ${error.message}` });
  }

  const rows = data ?? [];
  return res.status(200).json({
    jobs: foldCronHealth(rows as any),
    // 최근 실패만 따로 — 어느 잡이 언제 왜 실패했는지 보려고
    recentFailures: rows.filter((r: any) => !r.ok).slice(0, 20).map((r: any) => ({
      job: r.job, runAt: r.run_at, detail: r.detail,
    })),
    checkedAt: new Date().toISOString(),
  });
}

async function handleErrors(req: VercelRequest, res: VercelResponse) {
  if (!supabase) return res.status(500).json({ error: '서버 저장소가 설정되지 않았습니다.' });
  const includeResolved = String(req.query.all || '') === 'true';

  let q = supabase
    .from('system_errors')
    .select('id, area, message, detail, severity, count, first_seen_at, last_seen_at, resolved_at, users(email, name)')
    .order('last_seen_at', { ascending: false })
    .limit(100);
  if (!includeResolved) q = q.is('resolved_at', null);

  const { data, error } = await q;
  if (error) {
    // 표가 아직 없으면 그렇게 말해 준다. '서버 오류'로 뭉뚱그리면 원인을 못 찾는다.
    if (error.code === '42P01') {
      return res.status(400).json({ error: 'system_errors 테이블이 없습니다. supabase-schema.sql의 41번 절을 실행해주세요.' });
    }
    return res.status(500).json({ error: `오류 목록 조회 실패: ${error.message}` });
  }

  const rows = (data ?? []).map((e: any) => ({
    id: e.id,
    area: e.area,
    message: e.message,
    detail: e.detail,
    severity: e.severity,
    count: e.count,
    firstSeenAt: e.first_seen_at,
    lastSeenAt: e.last_seen_at,
    resolvedAt: e.resolved_at,
    userEmail: e.users?.email ?? null,
  }));
  return res.status(200).json({
    errors: rows,
    openCount: rows.filter(r => !r.resolvedAt).length,
  });
}

async function handleErrorResolve(req: VercelRequest, res: VercelResponse) {
  if (!supabase) return res.status(500).json({ error: '서버 저장소가 설정되지 않았습니다.' });
  const id = String(req.query.id || '');
  const all = String(req.query.all || '') === 'true';
  if (!id && !all) return res.status(400).json({ error: '처리할 오류를 지정해주세요.' });

  const now = new Date().toISOString();
  const q = supabase.from('system_errors').update({ resolved_at: now });
  const { error } = all ? await q.is('resolved_at', null) : await q.eq('id', id);
  if (error) return res.status(500).json({ error: `처리 실패: ${error.message}` });
  return res.status(200).json({ ok: true });
}

// ─── Mainplace 허브 연결부 ─────────────────────────────────
//
// 허브(Mainplace)가 이 사이트의 상태·지표를 읽고 공통 값(사업자 정보, 바닥글
// 링크)을 보내는 창구. 함수 개수 한도 때문에 파일을 따로 두지 않고
// /api/mainplace → /api/admin?action=mainplace 로 돌린다 (vercel.json rewrites).
//
// 무엇을 내보내고 받을지는 lib/mainplace/manifest.ts가 정한다. 여기서는 관리자
// 화면이 쓰는 핸들러를 그대로 불러 응답만 가로챈다 — 같은 숫자를 두 군데서
// 따로 계산하면 언젠가 어긋난다.

/** 관리자 핸들러를 res 없이 부르고, 보내려던 JSON을 돌려받는다 */
async function captureJson<T = any>(run: (res: VercelResponse) => Promise<unknown>): Promise<T> {
  let status = 200;
  let body: any = null;
  const res: any = {
    status(code: number) { status = code; return res; },
    json(payload: unknown) { body = payload; return res; },
    setHeader() { return res; },
    end() { return res; },
  };
  await run(res as VercelResponse);
  const message = String(body?.error ?? `status ${status}`);
  if (status === 400) throw new SiteValidationError(message);
  if (status >= 400) throw new Error(message);
  return body as T;
}

const internalReq = (over: { method?: string; query?: Record<string, string>; body?: unknown } = {}): VercelRequest =>
  ({ method: 'GET', query: {}, headers: {}, body: undefined, ...over }) as unknown as VercelRequest;

const mainplaceSources: MainplaceSources = {
  dbPing: async () => {
    const { error } = await supabase.from('app_config').select('key').limit(1);
    if (error) throw new Error(error.message);
  },
  cronHealth: async () => (await captureJson((res) => handleCronHealth(res))).jobs,
  openErrorCount: async () => (await captureJson((res) => handleErrors(internalReq(), res))).openCount,
  emailFailed30: async () => (await captureJson((res) => handleEmailLog(internalReq(), res))).failed30,
  // 건수만 센다 — 누가 받았는지는 내보내지 않는다
  freeGrants30: async () => {
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const { count, error } = await supabase
      .from('free_grants').select('id', { count: 'exact', head: true }).gte('created_at', since);
    if (error) throw new Error(error.message);
    return count ?? 0;
  },
  billingStats: () => captureJson((res) => adminStats(res)),
  billingRevenue: () => captureJson((res) => adminRevenue(res)),
  aikimTotals: async () => (await captureJson<{ totals: { subscribers: number; revenue30d: number; creditRevenue30d: number; creditGrantWaiting: number } }>((res) => adminAikim(res))).totals,
  aiUsage: async (period) => (await captureJson((res) => handleStats(internalReq({ query: { period } }), res))).totals,
  // 회원 목록은 이 함수 밖으로 나가지 않는다. 세기만 한다.
  memberCounts: async () => {
    const { users } = await captureJson<{ users: { status: string }[] }>((res) => handleUsers(internalReq(), res));
    return { total: users.length, pending: users.filter((u) => u.status === 'pending').length };
  },
  getConfigValue: async (key) => {
    const { data, error } = await supabase.from('app_config').select('value').eq('key', key).maybeSingle();
    if (error) throw new Error(error.message);
    return data?.value ?? null;
  },
  setConfigValue: async (key, value) => {
    const { error } = await supabase
      .from('app_config')
      .upsert([{ key, value, updated_at: new Date().toISOString() }], { onConflict: 'key' });
    if (error) throw new Error(error.message);
  },
  // 저장은 관리자 화면과 같은 경로를 탄다 — 검사(길이·형식)도 같은 것이 걸린다
  saveCompany: async (company) => {
    await captureJson((res) => handleConfig(internalReq({ method: 'POST', body: { company } }), res, true));
  },
  saveFooterLinks: async (footerLinks) => {
    await captureJson((res) => handleConfig(internalReq({ method: 'POST', body: { footerLinks } }), res, true));
  },
  // 허브가 요청한 변경을 남긴다. 표가 아직 없으면(supabase-schema.sql 미적용) 로그로라도 남긴다.
  audit: async (entry) => {
    try {
      const { error } = await supabase.from('mainplace_audit').insert({
        actor: entry.actor, op: entry.op, target: entry.target,
        change_id: entry.changeId, version: entry.version,
        before: entry.before ?? null, after: entry.after ?? null,
      });
      if (error) throw new Error(error.message);
    } catch (e: any) {
      console.warn('[mainplace-audit]', JSON.stringify({ ...entry, at: new Date().toISOString(), saveError: String(e?.message ?? e) }));
    }
  },
};

const mainplaceHandler = toNodeHandler(createMainplaceConnector(mainplaceSources));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // 허브 연결부는 로그인 토큰이 아니라 허브 서명으로 인증한다. 관리자 검사보다 먼저 넘긴다.
  // 환경변수(MAINPLACE_SITE_ID, MAINPLACE_PUBLIC_KEY)가 없으면 POST는 전부 503으로 거절된다.
  if (String(req.query.action || '') === 'mainplace') return await mainplaceHandler(req, res);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const isAdmin = verifyAdmin(req);
  const action = String(req.query.action || '');

  try {
    // config 조회는 탭 순서(tab_order)를 모든 사용자 화면에서 쓰므로 비관리자에게도 그 값만 공개
    if (action === 'config') return await handleConfig(req, res, isAdmin);
    // 공지 읽기는 로그인한 회원 누구나
    if (action === 'notices') {
      if (!verifyToken(req)) return res.status(401).json({ error: '로그인이 필요합니다.' });
      return await handleNotices(res);
    }

    if (!isAdmin) return res.status(403).json({ error: '관리자 권한이 필요합니다.' });
    if (action === 'notice-save') return await handleNoticeSave(req, res, verifyToken(req)?.userId);
    if (action === 'notice-delete') return await handleNoticeDelete(req, res);
    if (action === 'users') return await handleUsers(req, res);
    if (action === 'user-action') return await handleUserAction(req, res);
    if (action === 'stats') return await handleStats(req, res);
    if (action === 'costs') return await handleCosts(req, res);
    if (action === 'limits') return await handleLimits(req, res);
    if (action === 'errors') return await handleErrors(req, res);
    if (action === 'cron-health') return await handleCronHealth(res);
    if (action === 'email-log') return await handleEmailLog(req, res);
    if (action === 'error-resolve') return await handleErrorResolve(req, res);
    return res.status(400).json({ error: '알 수 없는 action입니다.' });
  } catch (e) {
    console.error('[admin]', action, e);
    return res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 한도는 KST 자정에 초기화된다. api/usage.ts·api/qa.ts와 같은 기준을 써야
// 관리자 화면이 실제 사용량과 맞는다.
function kstToday(): string {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
}

// ── 회원 목록 ─────────────────────────────────────────────

async function handleUsers(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  // 한도는 KST 자정에 초기화되고 feature_usage에 그 날짜로 쌓인다. 여기서
  // UTC 날짜를 쓰면 한국시간 0시부터 9시까지는 어제 행을 읽어, 관리자가 보는
  // 사용량이 실제와 하루 어긋난다.
  const today = kstToday();

  const { data: users, error } = await supabase
    .from('users')
    .select('id, name, phone, email, status, created_at')
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: '서버 오류' });

  // api_usage가 아니라 feature_usage를 읽는다. api_usage에는 쓰는 코드가
  // 하나도 없어 늘 비어 있었고, 회원마다 사용량이 항상 0으로 보였다.
  const [{ data: usages }, cfg] = await Promise.all([
    supabase.from('feature_usage').select('user_id, feature, call_count').eq('date', today),
    supabase.from('app_config').select('value').eq('key', 'feature_limits').maybeSingle(),
  ]);

  // 한도는 기능마다 다르고 관리자가 바꿀 수도 있다. 화면에 숫자를 박아 두면
  // 한도를 바꾼 날부터 거짓말이 된다. 지금 설정값을 함께 내려보낸다.
  const limits = parseLimits(cfg?.data?.value);

  const totalMap: Record<string, number> = {};
  const byFeature: Record<string, Record<string, number>> = {};
  for (const u of usages ?? []) {
    const n = Number(u.call_count) || 0;
    totalMap[u.user_id] = (totalMap[u.user_id] ?? 0) + n;
    (byFeature[u.user_id] ??= {})[String(u.feature)] = n;
  }

  const result = (users ?? []).map((u: any) => ({
    ...u,
    today_calls: totalMap[u.id] ?? 0,
    // 기능별로 따로 세므로 합계만으로는 한도에 걸렸는지 알 수 없다.
    // 소싱 60회를 다 쓴 사람과 여덟 기능을 골고루 쓴 사람의 합계가 같을 수 있다.
    today_by_feature: byFeature[u.id] ?? {},
  }));

  return res.status(200).json({ users: result, limits });
}

// ── 회원 관리 액션 (승인/거절/일괄승인/리셋) ───────────────

async function handleUserAction(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { userId, action } = req.body ?? {};

  if (action === 'approve' || action === 'reject') {
    if (!userId) return res.status(400).json({ error: '잘못된 요청입니다.' });
    const status = action === 'approve' ? 'approved' : 'rejected';
    const { error } = await supabase.from('users').update({ status }).eq('id', userId);
    if (error) return res.status(500).json({ error: '서버 오류' });
    return res.status(200).json({ message: action === 'approve' ? '승인됐습니다.' : '거절됐습니다.' });
  }

  if (action === 'bulk-approve') {
    const { data, error } = await supabase
      .from('users')
      .update({ status: 'approved' })
      .eq('status', 'pending')
      .select('id');
    if (error) return res.status(500).json({ error: '서버 오류' });
    const count = data?.length ?? 0;
    return res.status(200).json({
      message: count > 0 ? `${count}명이 일괄 승인됐습니다.` : '승인 대기 중인 회원이 없습니다.',
      count,
    });
  }

  if (action === 'reset') {
    if (!userId) return res.status(400).json({ error: '잘못된 요청입니다.' });
    // 회원 목록과 같은 테이블·같은 날짜를 봐야 한다. 예전에는 비어 있는
    // api_usage를 UTC 날짜로 갱신하고 "리셋됐습니다"라고 답했다. 실제로는
    // 아무것도 바뀌지 않았고, 한도에 걸린 회원을 풀어 줄 방법이 없었다.
    const today = kstToday();
    const { data: reset, error } = await supabase
      .from('feature_usage')
      .update({ call_count: 0 })
      .eq('user_id', userId)
      .eq('date', today)
      .select('feature');
    if (error) return res.status(500).json({ error: '서버 오류' });
    const n = reset?.length ?? 0;
    return res.status(200).json({
      message: n > 0 ? `${n}개 기능의 사용 횟수를 리셋했습니다.` : '오늘 사용한 기록이 없습니다.',
      reset: n,
    });
  }

  return res.status(400).json({ error: '잘못된 요청입니다.' });
}

// ── 사용량 통계 ───────────────────────────────────────────

interface CallRow {
  user_id: string;
  feature: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  created_at: string;
}

function startOfPeriod(period: string): string | null {
  const now = new Date();
  if (period === 'today') {
    const d = new Date(now);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }
  if (period === '7d') {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - 6);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }
  if (period === '30d') {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - 29);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }
  return null;
}

async function handleStats(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const period = String(req.query.period ?? '30d');
  const since = startOfPeriod(period);

  const { rows, error } = await selectPaged<CallRow>((from, to) => {
    const query = supabase
      .from('api_calls')
      .select('user_id, feature, model, input_tokens, output_tokens, cost_usd, created_at')
      .order('id').range(from, to);
    return since ? query.gte('created_at', since) : query;
  });
  if (error) return res.status(500).json({ error: '서버 오류' });

  // 사용자 이름 매핑
  const userIds = Array.from(new Set(rows.map(r => r.user_id).filter(Boolean)));
  const userMap: Record<string, { name: string; email: string }> = {};
  if (userIds.length > 0) {
    const { data: users } = await supabase
      .from('users')
      .select('id, name, email')
      .in('id', userIds);
    for (const u of users ?? []) {
      userMap[(u as any).id] = { name: (u as any).name, email: (u as any).email };
    }
  }

  const totals = rows.reduce(
    (acc, r) => ({
      calls: acc.calls + 1,
      inputTokens: acc.inputTokens + (r.input_tokens || 0),
      outputTokens: acc.outputTokens + (r.output_tokens || 0),
      costUsd: acc.costUsd + Number(r.cost_usd || 0),
    }),
    { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
  );

  type Agg = { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  const groupBy = <K extends string>(keyFn: (r: CallRow) => K) => {
    const map: Record<string, Agg> = {};
    for (const r of rows) {
      const k = keyFn(r);
      if (!map[k]) map[k] = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      map[k].calls += 1;
      map[k].inputTokens += r.input_tokens || 0;
      map[k].outputTokens += r.output_tokens || 0;
      map[k].costUsd += Number(r.cost_usd || 0);
    }
    return map;
  };

  const byUser = groupBy(r => r.user_id || 'unknown');
  const byFeature = groupBy(r => r.feature);
  const byModel = groupBy(r => r.model);

  const userBreakdown = Object.entries(byUser).map(([userId, agg]) => ({
    userId,
    name: userMap[userId]?.name ?? '(알 수 없음)',
    email: userMap[userId]?.email ?? '',
    ...agg,
  })).sort((a, b) => b.costUsd - a.costUsd);

  const featureBreakdown = Object.entries(byFeature).map(([feature, agg]) => ({
    feature,
    ...agg,
  })).sort((a, b) => b.calls - a.calls);

  const modelBreakdown = Object.entries(byModel).map(([model, agg]) => ({
    model,
    ...agg,
  })).sort((a, b) => b.costUsd - a.costUsd);

  // 일자별 시계열 (UTC 기준 YYYY-MM-DD)
  const byDay: Record<string, Agg> = {};
  for (const r of rows) {
    const d = new Date(r.created_at).toISOString().slice(0, 10);
    if (!byDay[d]) byDay[d] = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    byDay[d].calls += 1;
    byDay[d].inputTokens += r.input_tokens || 0;
    byDay[d].outputTokens += r.output_tokens || 0;
    byDay[d].costUsd += Number(r.cost_usd || 0);
  }
  const timeline = Object.entries(byDay)
    .map(([date, agg]) => ({ date, ...agg }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return res.status(200).json({
    period,
    totals,
    userBreakdown,
    featureBreakdown,
    modelBreakdown,
    timeline,
  });
}

// ── 이미지 모델/품질 설정 ─────────────────────────────────

const ALLOWED_MODELS = [
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-1.5',
  'gpt-image-1-mini',
  'gpt-image-1',
  'chatgpt-image-latest',
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
  'gemini-2.5-flash-image-preview',
];
const ALLOWED_QUALITY = ['low', 'medium', 'high'];
const DEFAULTS = { imageModel: 'gpt-image-2', imageQuality: 'high', aiIntegratedTextEnabled: false };
// 탭 순서 설정에 허용되는 탭 id (App.tsx TABS와 일치해야 함)
// App.tsx의 TABS, lib/feature-gate.ts의 FeatureTab과 같은 목록이어야 한다.
// (coupang이 빠져 있어 쿠팡 탭은 순서를 바꿀 수 없었다 — 추가했다)
const TAB_IDS = ['home', 'thumbnail', 'detail', 'listing', 'tag', 'sourcing', 'ranktracker', 'review', 'analyzer', 'coupang', 'qa', 'works'];
// 탭 안의 기능·홈 카드 — 숨김만 되고 순서는 없다 (lib/feature-gate.ts FEATURE_IDS와 같아야 한다)
const FEATURE_IDS = ['coupang.health', 'coupang.hours', 'home.movers', 'home.goals', 'ranktracker.changes', 'coupang.experiments', 'coupang.purchases'];
const HIDEABLE_IDS = [...TAB_IDS, ...FEATURE_IDS];

// 사업자 정보 항목 (프론트 src/lib/company.ts CompanyInfo와 일치)
const COMPANY_KEYS = ['name', 'ceo', 'bizNumber', 'mailOrderNumber', 'address', 'email', 'phone', 'effectiveDate', 'dbRegion'];

function parseCompany(raw: string | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const k of COMPANY_KEYS) if (typeof parsed[k] === 'string') out[k] = parsed[k];
    return out;
  } catch {
    return {};
  }
}

// app_config 테이블 미존재 오류 판별
function isMissingTable(error: any): boolean {
  return error?.code === '42P01' || /app_config/.test(error?.message || '');
}

async function handleConfig(req: VercelRequest, res: VercelResponse, isAdmin: boolean) {
  // 현재 설정 조회 — 탭 순서(tab_order)는 민감 정보가 아니고 모든 사용자 화면에
  // 필요하므로 비관리자에게도 그 값만 공개한다. 나머지는 관리자 전용.
  if (req.method === 'GET') {
    const { data, error } = await supabase
      .from('app_config')
      .select('key, value')
      .in('key', ['image_model', 'image_quality', 'ai_integrated_text_enabled', 'tab_order', 'hidden_tabs', 'company_info', 'feature_limits', 'footer_links']);

    if (error) {
      if (isMissingTable(error)) {
        return res.status(200).json(isAdmin
          ? { ...DEFAULTS, tabOrder: null, hiddenTabs: [], company: {}, imageEnabled: false, migrated: false }
          : { tabOrder: null, hiddenTabs: [], company: {}, imageEnabled: false });
      }
      return res.status(500).json({ error: '서버 오류' });
    }

    const map = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
    let tabOrder: string[] | null = null;
    try {
      const parsed = JSON.parse(map.tab_order || 'null');
      if (Array.isArray(parsed)) tabOrder = parsed.filter((t) => TAB_IDS.includes(t));
    } catch { /* 잘못 저장된 값은 기본 순서로 */ }

    // 숨긴 탭 — 순서와 마찬가지로 모든 사용자 화면이 알아야 하므로 함께 내려준다
    let hiddenTabs: string[] = [];
    try {
      const parsed = JSON.parse(map.hidden_tabs || '[]');
      if (Array.isArray(parsed)) hiddenTabs = parsed.filter((t) => HIDEABLE_IDS.includes(t));
    } catch { /* 잘못 저장된 값은 아무것도 숨기지 않은 것으로 본다 */ }

    // 사업자 정보는 법적으로 공개 표기 의무가 있는 값이라 비관리자(푸터·약관 페이지)에도 공개
    const company = parseCompany(map.company_info);
    // 바닥글 바로가기 링크 — 저장된 값이 없으면 null (화면이 기본 링크를 쓴다)
    const footerLinks = parseFooterLinks(map.footer_links);

    /**
     * 썸네일·상세페이지 제작을 지금 쓸 수 있는가.
     *
     * 스위치를 하나로 둔다. [한도 설정]의 '이미지 생성' 값이 0이면 서버가
     * 생성을 막고 화면에서도 두 탭이 사라진다. 0보다 크면 둘 다 열린다.
     *
     * 탭 숨김과 한도를 따로 두면 스위치가 둘이 된다. 한쪽만 켜면 탭은
     * 보이는데 누르면 "제공하지 않습니다"가 뜨거나, 반대로 쓸 수는 있는데
     * 들어갈 길이 없다. 실제로 그 상태였다.
     */
    const imageEnabled = parseLimits(map.feature_limits).image !== 0;

    if (!isAdmin) return res.status(200).json({ tabOrder, hiddenTabs, company, footerLinks, imageEnabled });

    return res.status(200).json({
      company,
      footerLinks,
      imageModel: ALLOWED_MODELS.includes(map.image_model) ? map.image_model : DEFAULTS.imageModel,
      imageQuality: ALLOWED_QUALITY.includes(map.image_quality) ? map.image_quality : DEFAULTS.imageQuality,
      aiIntegratedTextEnabled: map.ai_integrated_text_enabled === 'true',
      tabOrder,
      hiddenTabs,
      imageEnabled,
      migrated: true,
    });
  }

  if (!isAdmin) return res.status(403).json({ error: '관리자 권한이 필요합니다.' });

  // 설정 변경 — 이미지 설정과 탭 순서를 각각 부분 저장할 수 있다
  if (req.method === 'POST') {
    const { imageModel, imageQuality, aiIntegratedTextEnabled, tabOrder, hiddenTabs, company, footerLinks } = req.body ?? {};
    const now = new Date().toISOString();
    const rows: { key: string; value: string; updated_at: string }[] = [];

    if (imageModel !== undefined || imageQuality !== undefined) {
      if (!ALLOWED_MODELS.includes(imageModel) || !ALLOWED_QUALITY.includes(imageQuality)) {
        return res.status(400).json({ error: '허용되지 않은 모델 또는 품질입니다.' });
      }
      rows.push(
        { key: 'image_model', value: imageModel, updated_at: now },
        { key: 'image_quality', value: imageQuality, updated_at: now },
        { key: 'ai_integrated_text_enabled', value: aiIntegratedTextEnabled === true ? 'true' : 'false', updated_at: now },
      );
    }

    if (tabOrder !== undefined) {
      if (
        !Array.isArray(tabOrder) ||
        tabOrder.some((t) => !TAB_IDS.includes(t)) ||
        new Set(tabOrder).size !== tabOrder.length
      ) {
        return res.status(400).json({ error: '올바르지 않은 탭 순서입니다.' });
      }
      rows.push({ key: 'tab_order', value: JSON.stringify(tabOrder), updated_at: now });
    }

    if (hiddenTabs !== undefined) {
      if (!Array.isArray(hiddenTabs) || hiddenTabs.some((t) => !HIDEABLE_IDS.includes(t))) {
        return res.status(400).json({ error: '올바르지 않은 탭 목록입니다.' });
      }
      // 홈은 끌 수 없다. 첫 화면이 사라지면 로그인 직후 빈 화면이 뜬다.
      if (hiddenTabs.includes('home')) {
        return res.status(400).json({ error: '홈은 숨길 수 없습니다.' });
      }
      rows.push({ key: 'hidden_tabs', value: JSON.stringify([...new Set(hiddenTabs)]), updated_at: now });
      // 서버 게이트가 60초 캐시를 쓰므로, 저장 즉시 반영되도록 비운다
      clearFeatureGateCache();
    }

    if (company !== undefined) {
      if (!company || typeof company !== 'object' || Array.isArray(company)) {
        return res.status(400).json({ error: '올바르지 않은 사업자 정보입니다.' });
      }
      const { data: prev } = await supabase.from('app_config').select('value').eq('key', 'company_info').maybeSingle();
      const merged = parseCompany(prev?.value);
      for (const k of COMPANY_KEYS) {
        if (company[k] === undefined) continue;
        if (typeof company[k] !== 'string' || company[k].length > 200) {
          return res.status(400).json({ error: `사업자 정보 항목(${k})이 올바르지 않습니다.` });
        }
        merged[k] = company[k].trim();
      }
      rows.push({ key: 'company_info', value: JSON.stringify(merged), updated_at: now });
    }

    // 바닥글 바로가기 링크 (Mainplace 허브의 공통 값 footer_links가 이 경로로 저장된다)
    if (footerLinks !== undefined) {
      const checked = validateFooterLinks(footerLinks);
      if ('error' in checked) return res.status(400).json({ error: checked.error });
      rows.push({ key: 'footer_links', value: JSON.stringify(checked.links), updated_at: now });
    }

    if (rows.length === 0) return res.status(400).json({ error: '변경할 설정이 없습니다.' });

    const { error } = await supabase.from('app_config').upsert(rows, { onConflict: 'key' });

    if (error) {
      if (isMissingTable(error)) {
        return res.status(400).json({ error: 'app_config 테이블이 없습니다. supabase-schema.sql 마이그레이션을 먼저 실행하세요.' });
      }
      return res.status(500).json({ error: '서버 오류' });
    }

    return res.status(200).json({ message: '저장됐습니다.' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}


// ─── 원가 현황 ────────────────────────────────────────────────
// api_calls에 쌓인 외부 유료 호출을 기간별로 집계한다.
// 변동비(AI·크롤링·메일)는 실측, 고정비는 관리자가 입력한 값을 쓴다.
async function handleCosts(req: VercelRequest, res: VercelResponse) {
  // 고정비 저장 (서버·API 구독료처럼 사용량과 무관한 비용)
  if (req.method === 'POST') {
    const items = Array.isArray(req.body?.fixedCosts) ? req.body.fixedCosts : null;
    if (!items) return res.status(400).json({ error: '고정비 목록이 필요합니다.' });
    const cleaned = items.slice(0, 30).map((it: any) => ({
      label: String(it?.label ?? '').slice(0, 60),
      monthlyKrw: Math.max(0, Math.round(Number(it?.monthlyKrw) || 0)),
    })).filter((it: any) => it.label);
    const { error } = await supabase.from('app_config').upsert({
      key: 'fixed_costs', value: JSON.stringify(cleaned), updated_at: new Date().toISOString(),
    });
    if (error) return res.status(500).json({ error: '저장에 실패했습니다.' });
    return res.status(200).json({ ok: true, fixedCosts: cleaned });
  }

  const usdKrw = Math.max(1, Number(req.query.usdKrw) || Number(process.env.USD_KRW) || 1380);

  // KST 기준 경계
  const now = Date.now();
  const kstNow = new Date(now + 9 * 3600_000);
  const dayStart = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()) - 9 * 3600_000;
  const monthStart = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), 1) - 9 * 3600_000;
  const prevMonthStart = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth() - 1, 1) - 9 * 3600_000;

  const [{ rows, error: rowsError }, { data: cfg }, { count: subCount }] = await Promise.all([
    selectPaged<{ feature: string; model: string; cost_usd: number; created_at: string; user_id: string | null }>((from, to) => supabase
      .from('api_calls')
      .select('feature, model, cost_usd, created_at, user_id')
      .gte('created_at', new Date(prevMonthStart).toISOString())
      .order('id').range(from, to)),
    supabase.from('app_config').select('value').eq('key', 'fixed_costs').maybeSingle(),
    supabase.from('subscriptions').select('id', { count: 'exact', head: true })
      .in('status', ['trial', 'active', 'past_due']),
  ]);

  // 일부만 읽고 합계를 내면 원가가 적게 나온다. 틀린 숫자보다 오류가 낫다
  if (rowsError) return res.status(500).json({ error: '비용 기록을 불러오지 못했습니다.' });

  const bucket = () => ({ usd: 0, calls: 0, byFeature: {} as Record<string, { usd: number; calls: number }> });
  const today = bucket(), month = bucket(), prevMonth = bucket();
  const byModel: Record<string, { usd: number; calls: number }> = {};
  const byUser: Record<string, number> = {};

  for (const r of rows) {
    const t = new Date(r.created_at).getTime();
    const usd = Number(r.cost_usd || 0);
    const feature = r.feature || '(미분류)';

    const add = (b: ReturnType<typeof bucket>) => {
      b.usd += usd; b.calls += 1;
      const f = b.byFeature[feature] ?? { usd: 0, calls: 0 };
      f.usd += usd; f.calls += 1; b.byFeature[feature] = f;
    };

    if (t >= prevMonthStart && t < monthStart) { add(prevMonth); continue; }
    if (t >= monthStart) {
      add(month);
      if (t >= dayStart) add(today);
      const m = byModel[r.model || '(미상)'] ?? { usd: 0, calls: 0 };
      m.usd += usd; m.calls += 1; byModel[r.model || '(미상)'] = m;
      if (r.user_id) byUser[r.user_id] = (byUser[r.user_id] || 0) + usd;
    }
  }

  // 이번 달 원가 상위 사용자 — 한도를 정하려면 헤비유저의 실제 원가를 봐야 한다
  const topIds = Object.entries(byUser).sort((a, b) => b[1] - a[1]).slice(0, 10);
  let topUsers: any[] = [];
  if (topIds.length > 0) {
    const { data: users } = await supabase
      .from('users').select('id, name, email').in('id', topIds.map(([id]) => id));
    const nameMap = new Map((users ?? []).map(u => [u.id, u]));
    topUsers = topIds.map(([id, usd]) => ({
      id,
      name: nameMap.get(id)?.name ?? '(삭제된 회원)',
      email: nameMap.get(id)?.email ?? '',
      usd,
      krw: Math.round(usd * usdKrw),
    }));
  }

  let fixedCosts: { label: string; monthlyKrw: number }[] = [];
  try { fixedCosts = JSON.parse(cfg?.value || '[]'); } catch { fixedCosts = []; }
  const fixedTotalKrw = fixedCosts.reduce((sum, f) => sum + (Number(f.monthlyKrw) || 0), 0);

  const subscribers = subCount ?? 0;
  const monthVariableKrw = Math.round(month.usd * usdKrw);

  const shape = (b: ReturnType<typeof bucket>) => ({
    usd: b.usd,
    krw: Math.round(b.usd * usdKrw),
    calls: b.calls,
    byFeature: Object.entries(b.byFeature)
      .map(([feature, v]) => ({ feature, usd: v.usd, krw: Math.round(v.usd * usdKrw), calls: v.calls }))
      .sort((a, b2) => b2.usd - a.usd),
  });

  return res.status(200).json({
    usdKrw,
    today: shape(today),
    month: shape(month),
    prevMonth: shape(prevMonth),
    byModel: Object.entries(byModel)
      .map(([model, v]) => ({ model, usd: v.usd, krw: Math.round(v.usd * usdKrw), calls: v.calls }))
      .sort((a, b2) => b2.usd - a.usd),
    topUsers,
    fixedCosts,
    fixedTotalKrw,
    subscribers,
    // 구독자 1명당 이번 달 변동비 — 49,800원(공급가)과 비교할 기준선
    perSubscriberKrw: subscribers > 0 ? Math.round(monthVariableKrw / subscribers) : 0,
    totalMonthKrw: monthVariableKrw + fixedTotalKrw,
  });
}

// ── 기능별 일일 한도 ──────────────────────────────────────
// 한도 값 자체는 app_config.feature_limits에 저장하고, api/usage.ts와
// api/sourcing.ts가 60초 캐시로 읽어 간다. (키는 세 곳이 동일해야 한다)
//
// 이 화면의 목적은 "한도 × 실측 단가 = 최악의 경우 월 원가"를 요금(49,800원)과
// 나란히 보여주는 것이다. 단가는 추정이 아니라 api_calls 30일치 실측으로 뽑는다.

const PRICE_KRW = 49800;

const LIMIT_META: {
  key: string; label: string; hint: string; fallbackKrw: number; calls: string[];
}[] = [
  { key: 'image', label: '이미지 생성', hint: '썸네일·상세페이지 이미지 1장 (내린 기능 — 0이면 사용 중지)', fallbackKrw: 7,
    calls: ['thumbnail-image', 'detail-image'] },
  { key: 'qa', label: '훈프로 코칭AI', hint: '질문 1건', fallbackKrw: 5,
    calls: ['qa-ask'] },
  { key: 'sourcing', label: '소싱AI 상품 수집', hint: '키워드 수집 1회', fallbackKrw: 3,
    calls: ['sourcing-products', 'sourcing-cron'] },
  { key: 'reviews', label: '리뷰 수집·요약', hint: '상품 1개', fallbackKrw: 12,
    calls: ['sourcing-reviews', 'sourcing-review-summary'] },
  // 깊은 조회는 검색 페이지를 넘길 때마다 1회씩 센다. 한 번 확인에 최대 5회.
  { key: 'rank', label: '순위 확인', hint: '검색 페이지 1장 (깊은 조회는 1번에 최대 5장)', fallbackKrw: 3,
    calls: ['rank-check', 'rank-check-deep'] },
  { key: 'analyze', label: '경쟁상품 분석', hint: '분석 1회', fallbackKrw: 3,
    calls: ['competitor-analyze', 'competitor-estimate'] },
  { key: 'inquiry', label: '고객문의 답변 초안', hint: '문의 1건', fallbackKrw: 2,
    calls: ['coupang-inquiry-draft'] },
  // 나머지 호출(기획·문구 생성, 이미지 검수 등)은 전부 여기로 모인다
  { key: 'general', label: '기타 AI 작업', hint: '기획·문구·이미지 검수 등', fallbackKrw: 1, calls: [] },
];

// 0 = 사용 중지, 음수 = 무제한 (기본값은 src/lib/featureLimits.ts 한 곳에 있다)
const LIMIT_DEFAULTS = DEFAULT_FEATURE_LIMITS;

/** api_calls.feature → 한도 키 (매핑이 없으면 general) */
function limitKeyOfCall(feature: string): string {
  for (const m of LIMIT_META) {
    if (m.calls.includes(feature)) return m.key;
  }
  return 'general';
}

async function handleLimits(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'POST') {
    const input = req.body?.limits;
    if (!input || typeof input !== 'object') {
      return res.status(400).json({ error: '한도 값이 필요합니다.' });
    }
    const saved: Record<string, number> = {};
    for (const m of LIMIT_META) {
      // 빈 값은 숫자로 치지 않고 기본값으로 돌린다 — Number(null)은 0이라
      // 값을 안 보낸 항목이 '사용 중지'로 저장돼 기능이 통째로 꺼진다.
      saved[m.key] = clampLimit((input as any)[m.key], LIMIT_DEFAULTS[m.key]);
    }
    const { error } = await supabase.from('app_config').upsert({
      key: 'feature_limits', value: JSON.stringify(saved), updated_at: new Date().toISOString(),
    });
    if (error) return res.status(500).json({ error: '저장에 실패했습니다.' });
    return res.status(200).json({ ok: true, limits: saved });
  }

  const usdKrw = Math.max(1, Number(req.query.usdKrw) || Number(process.env.USD_KRW) || 1380);
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const sinceDate = new Date(Date.now() - 30 * 86400_000 + 9 * 3600_000).toISOString().slice(0, 10);

  const [{ data: cfg }, { rows: calls }, { rows: usage }] = await Promise.all([
    supabase.from('app_config').select('value').eq('key', 'feature_limits').maybeSingle(),
    selectPaged<{ feature: string; cost_usd: number }>((from, to) =>
      supabase.from('api_calls').select('feature, cost_usd').gte('created_at', since).order('id').range(from, to)),
    selectPaged<{ feature: string; call_count: number }>((from, to) =>
      supabase.from('feature_usage').select('feature, call_count').gte('date', sinceDate).order('date').order('user_id').order('feature').range(from, to)),
  ]);

  let stored: Record<string, any> = {};
  try { stored = JSON.parse(cfg?.value || '{}'); } catch { stored = {}; }

  // 실측 단가 = (해당 기능이 30일간 쓴 비용) ÷ (같은 기간 소모한 한도 횟수)
  const costUsd: Record<string, number> = {};
  for (const c of calls) {
    const k = limitKeyOfCall(c.feature || '');
    costUsd[k] = (costUsd[k] || 0) + Number(c.cost_usd || 0);
  }
  const units: Record<string, number> = {};
  for (const u of usage) {
    units[u.feature] = (units[u.feature] || 0) + (Number(u.call_count) || 0);
  }

  const features = LIMIT_META.map((m) => {
    const limit = clampLimit(stored[m.key], LIMIT_DEFAULTS[m.key]);
    const unit = units[m.key] || 0;
    const krw30d = (costUsd[m.key] || 0) * usdKrw;
    // 표본이 너무 적으면 실측을 믿지 않고 초기 추정치를 쓴다
    const measured = unit >= 20;
    const unitKrw = measured ? krw30d / unit : m.fallbackKrw;
    return {
      key: m.key,
      label: m.label,
      hint: m.hint,
      limit,
      defaultLimit: LIMIT_DEFAULTS[m.key],
      unitKrw: Math.round(unitKrw * 10) / 10,
      measured,
      units30d: unit,
      cost30dKrw: Math.round(krw30d),
      // 한 사람이 한도를 매일 다 쓴다고 가정한 월 원가
      // 사용 중지(0)는 원가가 0이고, 무제한(음수)은 상한 자체가 없다.
      // 음수를 그대로 곱하면 원가가 마이너스로 나와 합계를 깎아 먹는다.
      worstCaseKrw: limit > 0 ? Math.round(limit * 30 * unitKrw) : 0,
    };
  });

  const worstCaseTotalKrw = features.reduce((s, f) => s + f.worstCaseKrw, 0);

  return res.status(200).json({
    usdKrw,
    priceKrw: PRICE_KRW,
    resetLabel: '매일 0시 (KST)',
    features,
    worstCaseTotalKrw,
    worstCasePct: Math.round((worstCaseTotalKrw / PRICE_KRW) * 100),
  });
}
