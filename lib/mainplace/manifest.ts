/**
 * Mainplace 매니페스트 — 허브(Mainplace)가 이 사이트에서 볼 수 있는 것과 바꿀 수 있는 것.
 *
 * 새 관리 항목이나 지표를 만들면 여기에도 추가한다. 여기에 없는 것은 허브가 쓸 수 없다.
 *
 * 이 파일은 계산을 하지 않는다. 관리자 화면이 이미 쓰는 집계(api/admin.ts,
 * api/billing.ts)를 `MainplaceSources`로 받아 허브 규격에 맞춰 옮겨 담기만 한다.
 * 실제 연결은 api/admin.ts(action=mainplace)에 있고, 테스트는 가짜 소스를 넣는다.
 *
 * 밖으로 나가는 것은 합계와 건수뿐이다. 회원 이름·이메일·전화, 결제 건별 내역은
 * 내보내지 않는다.
 */
import { createConnector, ConnectorFailure } from './connector/index.js';
import type {
  AttentionItem,
  ConnectorConfig,
  HealthCheck,
  HealthStatus,
  MainplaceConnector,
  MetricPeriod,
  MetricValue,
  RequestContext,
} from './connector/index.js';
import { CRON_JOBS, agoLabel } from '../../src/lib/cronHeartbeat.js';
import type { CronHealth } from '../../src/lib/cronHeartbeat.js';
import { validateFooterLinks } from '../../src/lib/footerLinks.js';
import type { FooterLink } from '../../src/lib/footerLinks.js';

export const SITE_URL = 'https://hoonproai.com';

// ── 사이트가 이미 가진 집계 (모양은 각 관리자 API의 응답 그대로) ──────────

/** api/billing.ts adminStats (action=admin-stats) 응답에서 쓰는 부분 */
export interface BillingStats {
  counts: Record<string, number>;
  totalSubscribers: number;
  mrr: number;
  cancelScheduled: number;
  revenue30d: number;
  payments30d: number;
  failed30d: number;
  canceled30d: number;
  today: { newSubs: number; canceled: number; paid: number; failed: number; revenue: number; needsAttention: number };
}

/** api/billing.ts adminRevenue (action=admin-revenue) 응답에서 쓰는 부분 */
export interface BillingRevenue {
  thisMonth: { month: string; net: number; payers: number };
  lastMonth: { month: string; net: number; payers: number } | null;
  arpu: number;
}

/** api/admin.ts handleStats (action=stats) 응답의 totals */
export interface AiUsageTotals {
  calls: number;
  costUsd: number;
}

export type AiUsagePeriod = 'today' | '7d' | '30d';

export interface MainplaceAuditEntry {
  actor: string;
  op: string;
  target: string;
  changeId: string | null;
  version: number | null;
  before: unknown;
  after: unknown;
}

export interface MainplaceSources {
  /** DB가 응답하는가. 실패하면 throw */
  dbPing(): Promise<void>;
  /** 크론 심장박동 (action=cron-health의 jobs) */
  cronHealth(): Promise<CronHealth[]>;
  /** 미해결 서버 오류 건수 (action=errors의 openCount) */
  openErrorCount(): Promise<number>;
  /** 최근 30일 메일 발송 실패 건수 (action=email-log의 failed30) */
  emailFailed30(): Promise<number>;
  /** 최근 30일 무료 이용권 부여 건수 (api/billing.ts admin-free-grants의 기록 표 free_grants를 센다) */
  freeGrants30(): Promise<number>;
  /** AI 김선생(aikim.app) 구독 합계 (api/billing.ts adminAikim 응답의 totals) */
  aikimTotals(): Promise<{ subscribers: number; revenue30d: number; creditRevenue30d?: number; creditGrantWaiting?: number }>;
  billingStats(): Promise<BillingStats>;
  billingRevenue(): Promise<BillingRevenue>;
  aiUsage(period: AiUsagePeriod): Promise<AiUsageTotals>;
  /** 회원 수 (action=users 목록을 세기만 한다 — 목록 자체는 내보내지 않는다) */
  memberCounts(): Promise<{ total: number; pending: number }>;

  /** app_config 한 줄 읽기 / 쓰기 (공통 값의 반영 버전 기억용) */
  getConfigValue(key: string): Promise<string | null>;
  setConfigValue(key: string, value: string): Promise<void>;
  /** 관리자 [사업자 정보] 저장과 같은 경로 (action=config POST {company}). 검사 실패는 메시지를 담아 throw */
  saveCompany(company: Record<string, string>): Promise<void>;
  /** action=config POST {footerLinks} */
  saveFooterLinks(links: FooterLink[]): Promise<void>;
  /** 허브가 요청한 변경 기록. 실패해도 throw하지 않는다 */
  audit(entry: MainplaceAuditEntry): Promise<void>;
}

/** 저장 경로의 검사에 걸렸을 때 던진다 → 허브에는 validation(422)으로 나간다 */
export class SiteValidationError extends Error {}

// ── 매니페스트 ────────────────────────────────────────────────

export const MAINPLACE_MANIFEST = {
  site: {
    name: '훈프로 AI',
    adminUrl: SITE_URL,
    description: '쿠팡 판매자 도구 — 광고 성과 분석, 상품등록·태그 AI, 소싱, 순위 추적, 정산(윙 연동), 구독 결제',
  },
  metrics: [
    { key: 'subscribers', label: '구독자', unit: '명', primary: true, description: '무료 기간 + 이용 중 + 결제 재시도 중' },
    { key: 'mrr', label: '월 반복 매출(추정)', unit: 'KRW', primary: true, description: '이용 중 구독의 월 환산 공급가 합계' },
    { key: 'net_revenue_month', label: '이번 달 순매출', unit: 'KRW', primary: true, description: '결제액 − 환불액 (KST 월 기준). 비교값은 지난달' },
    { key: 'revenue_today', label: '오늘 결제액', unit: 'KRW' },
    { key: 'revenue_30d', label: '최근 30일 결제액', unit: 'KRW' },
    { key: 'new_subscriptions_today', label: '오늘 신규 구독', unit: '건' },
    { key: 'trial_subscriptions', label: '무료 기간 구독', unit: '명' },
    { key: 'cancel_scheduled', label: '해지 예약', unit: '건' },
    { key: 'canceled_30d', label: '최근 30일 해지', unit: '건' },
    { key: 'payment_failed_30d', label: '최근 30일 결제 실패', unit: '건' },
    { key: 'free_grants_30d', label: '최근 30일 무료 이용권 부여', unit: '건', description: '관리자가 카드 없이 준 이용권 (구독 관리 > 무료 이용권 부여)' },
    { key: 'aikim_subscribers', label: 'AI 김선생 구독자', unit: '명', description: '결제는 훈프로가 받는 AI 김선생(aikim.app) 유료 구독 — 이용 중 + 결제 재시도 중' },
    { key: 'aikim_revenue_30d', label: 'AI 김선생 최근 30일 결제액', unit: 'KRW', description: '부가세 포함, 환불 뺀 금액. 훈프로 매출과 따로 센다' },
    { key: 'aikim_credit_revenue_30d', label: 'AI 김선생 추가 크레딧 최근 30일 결제액', unit: 'KRW', description: '한 번 결제하는 추가 크레딧 묶음. 부가세 포함, 환불 뺀 금액. 구독 결제액과 따로 센다' },
    { key: 'aikim_credit_grant_waiting', label: 'AI 김선생 추가 크레딧 지급 안 됨', unit: '건', description: '결제는 됐는데 AI 김선생에 지급되지 않은 주문 (지급 대기 + 지급 거절). 0이 정상' },
    { key: 'members', label: '회원 수', unit: '명' },
    { key: 'ai_calls', label: 'AI·외부 API 호출', unit: '건', description: '요청한 기간(오늘 / 7일 / 30일)의 호출 수' },
    { key: 'ai_cost_usd', label: 'AI·외부 API 비용', unit: 'USD', description: '요청한 기간(오늘 / 7일 / 30일)의 변동비' },
  ],
  resources: [],
  actions: [],
  shared: ['business_info', 'footer_links'],
};

const AI_PERIOD: Record<MetricPeriod, AiUsagePeriod> = { day: 'today', week: '7d', month: '30d' };

const CRON_TO_HEALTH: Record<CronHealth['status'], HealthStatus> = {
  ok: 'ok',
  // 갓 배포한 크론은 아직 안 돈 게 정상일 수 있어 '멈춤'과 같은 등급으로 올리지 않는다
  never: 'warn',
  late: 'warn',
  failing: 'warn',
};

function cronMessage(job: CronHealth): string {
  if (job.status === 'never') return '실행 기록이 없습니다';
  const ago = agoLabel(job.minutesAgo);
  if (job.status === 'late') return `마지막 실행 ${ago} — ${job.impact}`;
  if (job.status === 'failing') return `최근 실패 ${job.recentFailures}회 (마지막 실행 ${ago})`;
  return `마지막 실행 ${ago}`;
}

async function settle<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    console.error('[mainplace] source failed:', err);
    return null;
  }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ── 공통 값 수신 ──────────────────────────────────────────────

/** 공통 값마다 마지막으로 반영한 허브 버전을 app_config 한 줄에 모아 둔다 */
export const SHARED_VERSIONS_KEY = 'mainplace_shared_versions';

async function readSharedVersions(src: MainplaceSources): Promise<Record<string, number>> {
  try {
    const parsed = JSON.parse((await src.getConfigValue(SHARED_VERSIONS_KEY)) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 같거나 낮은 버전은 아무것도 바꾸지 않고 성공으로 답한다 (규격 5.5).
 * 값을 먼저 저장하고 버전을 나중에 적는다 — 중간에 끊겨도 같은 전달이 다시 오면 같은 결과가 된다.
 */
async function applyShared(
  src: MainplaceSources,
  key: string,
  version: number,
  ctx: RequestContext,
  before: () => Promise<unknown>,
  after: unknown,
  save: () => Promise<void>,
): Promise<void> {
  const versions = await readSharedVersions(src);
  const applied = typeof versions[key] === 'number' ? versions[key] : -1;
  if (version <= applied) return;

  const previous = await settle(before);
  try {
    await save();
  } catch (err) {
    if (err instanceof SiteValidationError) throw new ConnectorFailure('validation', err.message);
    throw err;
  }
  await src.setConfigValue(SHARED_VERSIONS_KEY, JSON.stringify({ ...versions, [key]: version }));
  await src.audit({
    actor: ctx.auditActor,
    op: 'shared.apply',
    target: key,
    changeId: ctx.changeId ?? null,
    version,
    before: previous,
    after,
  });
}

/** 허브의 사업자 정보 항목 → 이 사이트 company_info 항목 (src/lib/company.ts CompanyInfo) */
const BUSINESS_FIELD_MAP: [hub: string, site: string, required: boolean][] = [
  ['name', 'name', true],
  ['ceo', 'ceo', true],
  ['regNo', 'bizNumber', true],
  ['address', 'address', true],
  ['mailOrderNo', 'mailOrderNumber', false],
  ['phone', 'phone', false],
  ['email', 'email', false],
  // privacyOfficer는 이 사이트에 받을 칸이 없다. effectiveDate·dbRegion은 사이트 전용이라 건드리지 않는다.
];

function toCompany(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConnectorFailure('validation', '사업자 정보가 객체가 아닙니다.');
  }
  const input = value as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const company: Record<string, string> = {};
  for (const [hub, site, required] of BUSINESS_FIELD_MAP) {
    const v = input[hub];
    if (v === undefined || v === null || v === '') {
      if (required) fields[hub] = '필수 항목입니다.';
      continue;
    }
    if (typeof v !== 'string') {
      fields[hub] = '문자열이어야 합니다.';
      continue;
    }
    company[site] = v;
  }
  if (Object.keys(fields).length > 0) throw new ConnectorFailure('validation', '사업자 정보가 올바르지 않습니다.', { fields });
  return company;
}

// ── 연결부 ────────────────────────────────────────────────────

export function createMainplaceConnector(src: MainplaceSources, config?: Partial<ConnectorConfig>): MainplaceConnector {
  return createConnector({
    manifest: MAINPLACE_MANIFEST,
    config: {
      onAuthFailure: (reason) => console.warn('[mainplace] auth failed:', reason),
      ...config,
    },

    health: async () => {
      const checks: HealthCheck[] = [];

      try {
        await src.dbPing();
        checks.push({ key: 'db', label: 'DB (Supabase)', status: 'ok' });
      } catch (err) {
        console.error('[mainplace] db ping failed:', err);
        checks.push({ key: 'db', label: 'DB (Supabase)', status: 'down', message: 'DB가 응답하지 않습니다' });
      }

      const jobs = await settle(src.cronHealth);
      if (jobs) {
        for (const job of jobs) {
          const check: HealthCheck = {
            key: `cron.${job.job}`,
            label: job.label,
            status: CRON_TO_HEALTH[job.status] ?? 'warn',
            message: cronMessage(job),
          };
          if (job.lastRunAt && job.lastOk) check.lastSuccessAt = job.lastRunAt;
          checks.push(check);
        }
      } else {
        checks.push({ key: 'cron', label: '예약 작업', status: 'warn', message: '실행 기록을 읽지 못했습니다' });
      }

      const openErrors = await settle(src.openErrorCount);
      checks.push(
        openErrors === null
          ? { key: 'errors', label: '서버 오류', status: 'warn', message: '오류 목록을 읽지 못했습니다' }
          : openErrors > 0
            ? { key: 'errors', label: '서버 오류', status: 'warn', message: `미해결 ${openErrors}건` }
            : { key: 'errors', label: '서버 오류', status: 'ok' },
      );

      const sha = process.env.VERCEL_GIT_COMMIT_SHA;
      return sha ? { version: sha.slice(0, 7), checks } : { checks };
    },

    metrics: async (period) => {
      const [stats, revenue, ai, members, jobs, openErrors, emailFailed, freeGrants, aikim] = await Promise.all([
        settle(src.billingStats),
        settle(src.billingRevenue),
        settle(() => src.aiUsage(AI_PERIOD[period])),
        settle(src.memberCounts),
        settle(src.cronHealth),
        settle(src.openErrorCount),
        settle(src.emailFailed30),
        settle(src.freeGrants30),
        settle(src.aikimTotals),
      ]);

      // 집계를 못 읽은 지표는 0이 아니라 null로 보낸다. 0은 '없다'이고 null은 '모른다'다.
      const values: MetricValue[] = [
        { key: 'subscribers', value: num(stats?.totalSubscribers) },
        { key: 'mrr', value: num(stats?.mrr) },
        { key: 'net_revenue_month', value: num(revenue?.thisMonth?.net), previous: revenue ? num(revenue.lastMonth?.net) : null },
        { key: 'revenue_today', value: num(stats?.today?.revenue) },
        { key: 'revenue_30d', value: num(stats?.revenue30d) },
        { key: 'new_subscriptions_today', value: num(stats?.today?.newSubs) },
        { key: 'trial_subscriptions', value: stats ? num(stats.counts?.trial ?? 0) : null },
        { key: 'cancel_scheduled', value: num(stats?.cancelScheduled) },
        { key: 'canceled_30d', value: num(stats?.canceled30d) },
        { key: 'payment_failed_30d', value: num(stats?.failed30d) },
        { key: 'free_grants_30d', value: num(freeGrants) },
        { key: 'aikim_subscribers', value: num(aikim?.subscribers) },
        { key: 'aikim_revenue_30d', value: num(aikim?.revenue30d) },
        { key: 'aikim_credit_revenue_30d', value: num(aikim?.creditRevenue30d) },
        { key: 'aikim_credit_grant_waiting', value: num(aikim?.creditGrantWaiting) },
        { key: 'members', value: num(members?.total) },
        { key: 'ai_calls', value: num(ai?.calls) },
        { key: 'ai_cost_usd', value: ai && num(ai.costUsd) !== null ? Math.round(ai.costUsd * 100) / 100 : null },
      ];

      const attention: AttentionItem[] = [];
      const add = (key: string, title: string, count: number | null | undefined, severity: AttentionItem['severity']) => {
        if (typeof count === 'number' && count > 0) attention.push({ key, title, count, severity, url: SITE_URL });
      };

      const stalled = (jobs ?? []).filter((j) => j.status === 'late' || j.status === 'failing');
      // 자동결제가 멈추면 구독이 갱신되지 않는다 — 가장 먼저 봐야 한다
      add('cron_stalled', `멈추거나 실패하는 예약 작업: ${stalled.map((j) => j.label).join(', ')}`, stalled.length,
        stalled.some((j) => j.job === 'billing-charge') ? 'urgent' : 'high');
      add('billing_needs_attention', '결제 실패 재시도 중이거나 정지된 구독', stats?.today?.needsAttention, 'high');
      add('payment_failed_today', '오늘 결제 실패', stats?.today?.failed, 'high');
      add('system_errors_open', '미해결 서버 오류', openErrors, 'normal');
      add('email_failed_30d', '최근 30일 메일 발송 실패', emailFailed, 'normal');
      add('signup_pending', '승인 대기 회원', members?.pending, 'normal');

      return { values, attention };
    },

    shared: {
      business_info: async (value, version, ctx) => {
        const company = toCompany(value);
        await applyShared(
          src, 'business_info', version, ctx,
          async () => JSON.parse((await src.getConfigValue('company_info')) || '{}'),
          company,
          () => src.saveCompany(company),
        );
      },

      footer_links: async (value, version, ctx) => {
        const checked = validateFooterLinks(value);
        if ('error' in checked) throw new ConnectorFailure('validation', checked.error);
        await applyShared(
          src, 'footer_links', version, ctx,
          async () => JSON.parse((await src.getConfigValue('footer_links')) || 'null'),
          checked.links,
          () => src.saveFooterLinks(checked.links),
        );
      },
    },
  });
}

/** vercel.json의 crons와 매니페스트의 점검 항목이 같은 목록을 보는지 테스트가 확인한다 */
export const HEALTH_CRON_KEYS = CRON_JOBS.map((j) => `cron.${j.job}`);
