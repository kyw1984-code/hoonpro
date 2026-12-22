/**
 * AI 김선생 결제 화면 — 클라이언트.
 *
 * 이 화면은 훈프로 로그인 없이 열린다. AI 김선생이 서명한 표(ticket)가 곧 신원이다.
 * 표는 주소(?aikim=…)로 들어오면 바로 sessionStorage로 옮기고 주소에서 지운다 — 방문 기록이나
 * 화면 공유에 남지 않게. 토스 카드 등록 페이지를 다녀오는 동안에도 sessionStorage에서 꺼내 쓴다.
 */
import { loadTossSdk } from './billing';
import type { AikimCreditStatus, AikimPackId, AikimPlanId } from './aikim';

export const AIKIM_QUERY = 'aikim';
const RETURN_QUERY = 'aikim-billing';
const TICKET_KEY = 'aikim_ticket';
const PENDING_KEY = 'aikim_billing_pending';

/** 이 주소가 AI 김선생 결제 화면인가 (훈프로 로그인 화면보다 먼저 본다) */
export function isAikimBillingPage(): boolean {
  if (typeof window === 'undefined') return false;
  const q = new URLSearchParams(window.location.search);
  return q.has(AIKIM_QUERY) || q.has(RETURN_QUERY);
}

/** 주소의 표를 꺼내 보관하고 주소에서 지운다. 주소에 없으면 보관해 둔 것을 쓴다 */
export function takeTicket(): string | null {
  const u = new URL(window.location.href);
  const fromUrl = u.searchParams.get(AIKIM_QUERY);
  if (fromUrl && fromUrl.length > 20) {
    try { sessionStorage.setItem(TICKET_KEY, fromUrl); } catch { /* 저장이 막힌 브라우저 — 이번 화면에서만 쓴다 */ }
    u.searchParams.set(AIKIM_QUERY, '1');
    window.history.replaceState(null, '', u.toString());
    return fromUrl;
  }
  try { return sessionStorage.getItem(TICKET_KEY); } catch { return null; }
}

export interface AikimReturn {
  result: 'success' | 'fail';
  authKey?: string;
  customerKey?: string;
  errorMessage?: string;
  mode: 'subscribe' | 'change-card';
  plan: AikimPlanId | null;
}

/** 토스 카드 등록에서 돌아왔으면 그 결과. 주소는 정리한다 (새로고침해도 두 번 처리하지 않게) */
export function consumeAikimReturn(): AikimReturn | null {
  const params = new URLSearchParams(window.location.search);
  const result = params.get(RETURN_QUERY);
  if (result !== 'success' && result !== 'fail') return null;
  let pending: { mode: 'subscribe' | 'change-card'; plan: AikimPlanId | null } = { mode: 'subscribe', plan: null };
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    sessionStorage.removeItem(PENDING_KEY);
  } catch { /* 기본값 */ }
  window.history.replaceState(null, '', `${window.location.pathname}?${AIKIM_QUERY}=1`);
  return {
    result,
    authKey: params.get('authKey') ?? undefined,
    customerKey: params.get('customerKey') ?? undefined,
    errorMessage: params.get('message') ?? undefined,
    mode: pending.mode,
    plan: pending.plan,
  };
}

/** 토스 카드 등록 페이지로 간다. 돌아오면 consumeAikimReturn이 이어서 처리한다 */
export async function startAikimCard(mode: 'subscribe' | 'change-card', plan: AikimPlanId | null): Promise<void> {
  const clientKey = import.meta.env.VITE_TOSS_CLIENT_KEY;
  if (!clientKey) throw new Error('결제 설정이 완료되지 않았습니다.');
  await loadTossSdk();
  try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ mode, plan })); } catch { /* 돌아와서 기본값으로 처리 */ }
  const base = `${window.location.origin}${window.location.pathname}`;
  await window.TossPayments!(clientKey).requestBillingAuth('카드', {
    customerKey: crypto.randomUUID(),
    successUrl: `${base}?${RETURN_QUERY}=success`,
    failUrl: `${base}?${RETURN_QUERY}=fail`,
  });
}

export async function aikimCall<T>(action: string, ticket: string, body?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/billing?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...(body ?? {}), ticket }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? '요청에 실패했습니다.'), { data });
  return data as T;
}

export interface AikimInfo {
  ticket: { purpose: 'checkout' | 'manage' | 'credits'; plan: AikimPlanId | null; pack: AikimPackId | null; email: string; returnUrl: string };
  plans: { id: AikimPlanId; name: string; price: number; credits: number; chargedPrice: number; vat: number }[];
  packs: { id: AikimPackId; name: string; price: number; credits: number; chargedPrice: number; vat: number }[];
  /** 유료 요금제 이용 중(이용 중·결제 재시도 중)이라 추가 크레딧을 살 수 있는가 */
  canBuyCredits: boolean;
  creditOrders: AikimCreditOrderView[];
  subscription: {
    status: 'active' | 'past_due' | 'paused' | 'canceled';
    plan: AikimPlanId; nextPlan: AikimPlanId | null; cardSummary: string | null;
    currentPeriodEnd: string | null; nextBillingAt: string | null; cancelAtPeriodEnd: boolean; failCount: number;
  } | null;
  payments: { order_name: string; amount: number; status: string; fail_reason: string | null; receipt_url: string | null; approved_at: string | null; refunded_amount: number | null; created_at: string }[];
  tossReady: boolean;
}

export interface AikimCreditOrderView {
  order: string; pack: AikimPackId; name: string; credits: number; amount: number; status: AikimCreditStatus;
  paidAt: string | null; receiptUrl: string | null; createdAt: string; refundable: boolean;
}

/** 구매 확인 화면에 보여 줄 주문 — 주문 번호는 서버가 먼저 만든다. [결제]는 이 번호로만 한다 */
export interface AikimCreditQuote {
  order: string; pack: AikimPackId; name: string; credits: number;
  supply: number; vat: number; amount: number; cardSummary: string | null;
  validText: string; refundText: string;
}
