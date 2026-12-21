/**
 * AI 김선생(aikim.app, 저장소 tubio) 구독 — 결제는 훈프로가 받는다.
 *
 * 같은 사업자(주식회사 오브원)지만 토스페이먼츠는 사이트마다 심사를 본다. AI 김선생 사이트를
 * 새로 심사받지 않으려고, 결제(카드 등록·결제창)는 이미 심사받은 hoonproai.com에서만 일어나게 한다.
 * AI 김선생은 서명된 표를 들려 이쪽 결제 화면으로 보내고, 이쪽은 결제 결과를 AI 김선생에 알린다.
 * 전체 설계는 docs/tubio-billing-plan.md.
 *
 * 이 파일은 화면과 서버가 같이 쓰는 값과 판단만 둔다 (서명은 서버 전용 aikimToken.ts).
 */

export const AIKIM_SITE = 'https://aikim.app';
export const AIKIM_NAME = 'AI 김선생';

export type AikimPlanId = 'lite' | 'pro';

/**
 * 요금 — 공급가(부가세 별도). 카드에는 withVat(price).total이 찍힌다.
 * AI 김선생 저장소의 src/lib/plans.ts와 같은 금액이어야 한다. 바꿀 때는 두 곳을 같이 바꾼다.
 * 금액은 이쪽 값만 믿는다 — 표에 실려 온 금액은 쓰지 않는다.
 */
export const AIKIM_PLANS: Record<AikimPlanId, { id: AikimPlanId; name: string; price: number; credits: number }> = {
  lite: { id: 'lite', name: '라이트', price: 14_900, credits: 200 },
  pro: { id: 'pro', name: '프로', price: 39_000, credits: 800 },
};

export function isAikimPlan(v: unknown): v is AikimPlanId {
  return v === 'lite' || v === 'pro';
}

/** 실패한 결제를 다시 시도하는 날 (실패 1회차 → +1일, 2회차 → +2일). 3회째 실패하면 정지 */
export const AIKIM_RETRY_DAYS = [1, 2];
export const AIKIM_MAX_FAIL = 3;

export type AikimStatus = 'active' | 'past_due' | 'paused' | 'canceled';

/**
 * AI 김선생에 알릴 이용 상태.
 *
 * AI 김선생은 status가 active이고 기간이 남았을 때만 유료 요금제로 동작한다. 훈프로는 결제 실패
 * 재시도 중(past_due)에도 이용을 열어 두므로, 그 동안은 다음 재시도일 다음 날까지를 기간으로 보낸다.
 * 정지·해지면 무료로 내린다.
 */
export function aikimAccess(sub: {
  status: string;
  plan: string;
  current_period_end?: string | null;
  next_billing_at?: string | null;
}): { status: 'active' | 'canceled'; plan: AikimPlanId | 'free'; periodEnd: string | null } {
  if ((sub.status === 'active' || sub.status === 'past_due') && isAikimPlan(sub.plan)) {
    let end = sub.current_period_end ?? null;
    if (sub.status === 'past_due' && sub.next_billing_at) {
      const retryEnd = `${addDaysKst(sub.next_billing_at, 1)}T00:00:00+09:00`;
      if (!end || Date.parse(retryEnd) > Date.parse(end)) end = retryEnd;
    }
    return { status: 'active', plan: sub.plan, periodEnd: end };
  }
  return { status: 'canceled', plan: 'free', periodEnd: null };
}

function addDaysKst(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * 환불 — 훈프로와 같은 규정 (월간).
 *  · 결제 후 7일 이내이고 그 결제 뒤로 한 번도 쓰지 않았으면 전액 환불하고 바로 끝낸다
 *  · 그 외에는 환불하지 않는다. 해지하면 결제한 기간까지 쓰고 다음 결제만 멈춘다
 *  · 환불은 워크스페이스당 한 번
 * 사용 여부를 확인하지 못했으면(usedCount null) 쓴 것으로 본다 — 전액 환불로 흘러가면 안 된다.
 */
export function aikimRefundDecision(input: {
  approvedAt: string | null;
  usedCount: number | null;
  alreadyRefunded: boolean;
  now?: number;
}): { refund: true } | { refund: false; reason: string; useCancel: boolean } {
  if (input.alreadyRefunded) {
    return { refund: false, useCancel: true, reason: '환불은 한 번만 가능합니다. [해지]를 누르면 결제한 기간까지 이용하고 다음 결제가 멈춥니다.' };
  }
  if (!input.approvedAt) return { refund: false, useCancel: true, reason: '환불할 결제가 없습니다.' };
  const now = input.now ?? Date.now();
  const within7 = now - Date.parse(input.approvedAt) <= 7 * 86_400_000;
  if (!within7) {
    return { refund: false, useCancel: true, reason: '결제 후 7일이 지나 환불되지 않습니다. [해지]를 누르면 결제한 기간까지 이용하고 다음 결제가 멈춥니다.' };
  }
  if (input.usedCount === null || input.usedCount > 0) {
    return { refund: false, useCancel: true, reason: '이미 이용하신 기간은 환불되지 않습니다. [해지]를 누르면 결제한 기간까지 이용하고 다음 결제가 멈춥니다.' };
  }
  return { refund: true };
}
