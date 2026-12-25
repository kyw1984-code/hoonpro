import { getToken } from './auth';

// 구독 결제 클라이언트 — /api/billing 호출 + 토스 카드등록 위젯 연동

export interface SubscriptionInfo {
  status: 'trial' | 'active' | 'past_due' | 'paused' | 'canceled';
  cardSummary: string | null;
  currentPeriodEnd: string | null;
  nextBillingAt: string | null;
  cancelAtPeriodEnd: boolean;
  failCount: number;
}

export interface PaymentRow {
  order_name: string;
  amount: number;          // 실제 청구액 (공급가액 + 부가세)
  supply_amount?: number | null;
  vat_amount?: number | null;
  discount: number;
  status: string;
  fail_reason: string | null;
  receipt_url: string | null;
  approved_at: string | null;
  created_at: string;
}

export interface Plan {
  id: string;
  name: string;
  price: number;         // 공급가액 (부가세 별도, 연간은 12개월치)
  interval: 'month' | 'year';
  /** 실제로 카드에 청구되는 금액 = 공급가액 + 부가세 */
  chargedPrice?: number;
  vat?: number;
}

export interface BillingStatus {
  /** 유료화가 켜져 있고 이 계정에 적용되는가. 테스트 계정에는 false로 온다 */
  billingEnforced: boolean;
  /** 한도·구독 면제 테스트 계정 (관리자 아님) */
  testAccount?: boolean;
  plans: Plan[];
  plan: Plan | null;   // 현재 구독 중인 플랜
  subscription: SubscriptionInfo | null;
  payments: PaymentRow[];
  /** 친구 추천으로 쌓인 미사용 보상 — 다음 결제에 한 건씩 적용된다 */
  referralRewards?: { pending: number };
  /** 기능별 하루 사용 한도 (0 = 내린 기능, 음수 = 무제한) */
  featureLimits?: Record<string, number>;
}

export interface CouponPreview {
  valid: boolean;
  type: 'free_period' | 'percent' | 'amount' | 'amount_monthly';
  value: number;
  /** 무료 이용 일수 (0이면 바로 결제) */
  trialDays?: number;
  firstAmount: number;
  discount: number;
  description: string;
}

async function call<T>(action: string, body?: Record<string, unknown>): Promise<T> {
  const token = getToken();
  if (!token) throw new Error('로그인이 필요합니다.');
  const res = await fetch(`/api/billing?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json();
  // 오류 본문에 안내용 부가 정보(소진 쿠폰의 대체 코드 등)가 실려 올 수 있다
  if (!res.ok) throw Object.assign(new Error(data.error ?? '요청에 실패했습니다.'), { data });
  return data as T;
}

/** 소진된 쿠폰 대신 안내할 쿠폰 — coupon-validate 오류 본문에 실린다 */
export interface CouponFallback {
  code: string;
  benefit: string;
}

export function couponFallbackOf(e: unknown): CouponFallback | null {
  const fb = (e as any)?.data?.fallback;
  return fb && typeof fb.code === 'string' ? { code: fb.code, benefit: String(fb.benefit ?? '') } : null;
}

export const fetchBillingStatus = () => call<BillingStatus>('status');
export const validateCoupon = (code: string, planId: string) => call<CouponPreview>('coupon-validate', { code, planId });
/** 이미 구독 중인 사람의 쿠폰 등록 결과 (dryRun이면 미리보기) */
export interface CouponRedeemResult {
  ok: boolean;
  dryRun?: boolean;
  /** 무엇이 달라지는지 한 줄 설명 */
  description: string;
  /** 늘어나는 이용 일수 */
  extendDays: number;
  nextBillingAt: string | null;
  currentPeriodEnd: string | null;
  /** 다음 결제에서 깎이는 공급가 (할인을 붙이지 않으면 0) */
  discount: number;
  /** 다음 결제 예정액 (부가세 포함) */
  nextAmount: number;
}
export const redeemCoupon = (code: string, dryRun = false) =>
  call<CouponRedeemResult>('coupon-redeem', { code, dryRun });
export const subscribeWithCard = (authKey: string, customerKey: string, planId: string, couponCode?: string) =>
  call<{ ok: boolean; status: string; nextBillingAt: string; /** 앞서 한 결제가 확인되어 추가 결제 없이 시작했다 */ recovered?: boolean }>('subscribe', { authKey, customerKey, planId, couponCode });
export const cancelSubscription = (reason?: string, reasonDetail?: string) =>
  call<{ ok: boolean; canceledNow: boolean; usableUntil?: string }>('cancel', { reason, reasonDetail });
export const resumeSubscription = () => call<{ ok: boolean }>('resume');
export const changeCard = (authKey: string, customerKey: string) =>
  call<{ ok: boolean; reactivated: boolean; cardSummary: string }>('change-card', { authKey, customerKey });
export const requestRefund = () => call<{ ok: boolean; refunded: number; message: string }>('refund');

// ── 토스 카드 등록 (리다이렉트 방식) ──────────────────────
// requestBillingAuth는 토스 카드 등록 페이지로 이동했다가 successUrl로 돌아온다.
// 돌아온 뒤 처리할 정보(모드·쿠폰)는 sessionStorage에 보관한다.

declare global {
  interface Window {
    TossPayments?: (clientKey: string) => {
      requestBillingAuth: (method: '카드', params: Record<string, string>) => Promise<void>;
    };
  }
}

const TOSS_SDK_URL = 'https://js.tosspayments.com/v1/payment';
const PENDING_KEY = 'hoonpro_billing_pending';

let tossSdkPromise: Promise<void> | null = null;

export function loadTossSdk(): Promise<void> {
  if (window.TossPayments) return Promise.resolve();
  if (!tossSdkPromise) {
    tossSdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = TOSS_SDK_URL;
      script.onload = () => resolve();
      script.onerror = () => { tossSdkPromise = null; reject(new Error('결제 모듈을 불러오지 못했습니다.')); };
      document.head.appendChild(script);
    });
  }
  return tossSdkPromise;
}

export function tossConfigured(): boolean {
  return Boolean(import.meta.env.VITE_TOSS_CLIENT_KEY);
}

export async function startCardRegistration(mode: 'subscribe' | 'change-card', planId?: string, couponCode?: string): Promise<void> {
  const clientKey = import.meta.env.VITE_TOSS_CLIENT_KEY;
  if (!clientKey) throw new Error('결제 설정이 완료되지 않았습니다. 관리자에게 문의하세요.');

  await loadTossSdk();
  const customerKey = crypto.randomUUID();
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ mode, planId: planId || null, couponCode: couponCode || null }));
  } catch {
    // sessionStorage를 못 쓰는 환경이면 기본(subscribe, 쿠폰 없음)으로 처리됨
  }

  const base = `${window.location.origin}${window.location.pathname}`;
  await window.TossPayments!(clientKey).requestBillingAuth('카드', {
    customerKey,
    successUrl: `${base}?billingAuth=success`,
    failUrl: `${base}?billingAuth=fail`,
  });
}

export interface BillingReturn {
  result: 'success' | 'fail' | null;
  authKey?: string;
  customerKey?: string;
  errorMessage?: string;
  mode: 'subscribe' | 'change-card';
  planId: string | null;
  couponCode: string | null;
}

// 토스에서 돌아온 URL 파라미터를 읽고 주소창을 정리한다 (새로고침 시 중복 처리 방지)
export function consumeBillingReturn(): BillingReturn | null {
  const params = new URLSearchParams(window.location.search);
  const result = params.get('billingAuth');
  if (result !== 'success' && result !== 'fail') return null;

  let pending: { mode: 'subscribe' | 'change-card'; planId: string | null; couponCode: string | null } =
    { mode: 'subscribe', planId: null, couponCode: null };
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // 기본값 사용
  }

  const ret: BillingReturn = {
    result,
    authKey: params.get('authKey') ?? undefined,
    customerKey: params.get('customerKey') ?? undefined,
    errorMessage: params.get('message') ?? undefined,
    mode: pending.mode,
    planId: pending.planId,
    couponCode: pending.couponCode,
  };

  window.history.replaceState(null, '', window.location.pathname);
  return ret;
}
