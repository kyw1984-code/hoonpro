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

// ── 추가 크레딧 (한 번 결제하는 묶음) ─────────────────────────────────
//
// 구독과 같은 길로 판다: AI 김선생이 표(purpose "credits")를 들려 보내고, 이쪽이 구독에 등록된 카드로
// 한 번 결제한 뒤 AI 김선생에 지급을 알린다(op "credits"). 설계·약속: docs/tubio-billing-plan.md.

export type AikimPackId = 'c100' | 'c300';

/**
 * 묶음 — 공급가(부가세 별도). 카드에는 withVat(price).total이 찍힌다.
 * AI 김선생 저장소의 값과 같아야 한다. 결제 금액은 이쪽 값만 믿고, 지급할 크레딧 수는 AI 김선생이
 * 자기 값만 믿는다(알림에 실린 숫자가 다르면 AI 김선생이 422로 거절한다).
 */
export const AIKIM_CREDIT_PACKS: Record<AikimPackId, { id: AikimPackId; name: string; price: number; credits: number }> = {
  c100: { id: 'c100', name: '추가 크레딧 100', price: 8_900, credits: 100 },
  c300: { id: 'c300', name: '추가 크레딧 300', price: 22_900, credits: 300 },
};

export function isAikimPack(v: unknown): v is AikimPackId {
  return v === 'c100' || v === 'c300';
}

/** 산 크레딧은 결제한 날부터 1년 (기간 계산은 AI 김선생이 한다 — 여기는 안내 문구용) */
export const AIKIM_CREDIT_VALID_TEXT = '결제일부터 1년';
export const AIKIM_CREDIT_REFUND_DAYS = 7;
export const AIKIM_CREDIT_REFUND_TEXT = '결제 후 7일 이내이고 이 묶음을 하나도 쓰지 않았으면 전액 환불됩니다. 그 외에는 환불되지 않습니다.';
export const AIKIM_CREDIT_NEED_PLAN = '유료 요금제 이용 중에만 살 수 있습니다.';

/** 유료 요금제를 쓰는 중(이용 중·결제 재시도 중)인 작업공간만 살 수 있다 */
export function aikimCanBuyCredits(sub: { status: string; plan: string } | null | undefined): boolean {
  return Boolean(sub) && (sub!.status === 'active' || sub!.status === 'past_due') && isAikimPlan(sub!.plan);
}

/**
 * 주문 상태.
 *   pending       주문 번호만 만든 상태 (결제 전)
 *   charging      카드 결제 요청 중 — 이 자리를 잡은 요청 하나만 결제한다
 *   failed        결제 실패
 *   paid          결제됨 (지급 알림을 아직 보내지 못함)
 *   grant_pending 지급 대기 — 알림이 실패해 다시 보낼 것
 *   granted       지급됨
 *   grant_failed  AI 김선생이 지급을 거절(작업공간 없음·묶음 불일치) — 다시 보내지 않고 운영자가 본다
 *   refunding     환불 진행 중 (회수 → 카드 취소)
 *   revoked       크레딧은 회수했는데 카드 취소가 아직 안 끝남 — 다시 시도한다
 *   refunded      환불됨
 */
export type AikimCreditStatus =
  | 'pending' | 'charging' | 'failed' | 'paid' | 'grant_pending' | 'granted' | 'grant_failed'
  | 'refunding' | 'revoked' | 'refunded';

export const AIKIM_CREDIT_STATUS_TEXT: Record<AikimCreditStatus, string> = {
  pending: '결제 전', charging: '결제 확인 중', failed: '결제 실패', paid: '결제됨',
  grant_pending: '지급 대기', granted: '지급됨', grant_failed: '지급 실패(확인 필요)',
  refunding: '환불 진행 중', revoked: '환불 진행 중', refunded: '환불됨',
};

/** AI 김선생의 응답 한 건. 응답을 받지 못했으면(시간 초과·연결 실패) null */
export type AikimReply = { status: number; body: any } | null;

/**
 * 지급 알림(op "credits")의 결과.
 *   granted  새로 지급했거나("ok") 같은 주문을 이미 지급했다("duplicate")
 *   rejected 404(작업공간 없음)·422(묶음 불일치) — 다시 보내도 같다
 *   retry    그 밖(500, 401, 응답 없음) — 다시 보낸다. 401은 AI 김선생이 아직 이 알림을 모르는 버전일 때다
 */
export function aikimGrantOutcome(reply: AikimReply): 'granted' | 'rejected' | 'retry' {
  if (!reply) return 'retry';
  if (reply.status === 200 && reply.body?.ok === true && (reply.body?.result === 'ok' || reply.body?.result === 'duplicate')) return 'granted';
  if (reply.status === 404 || reply.status === 422) return 'rejected';
  return 'retry';
}

/**
 * 환불 전 회수(op "credits_revoke")의 결과.
 *   revoked 회수됐다("revoked"·"already_revoked") — 이때만 카드 결제를 취소한다
 *   used    하나라도 썼다(409) — 환불하지 않는다
 *   unknown 확인하지 못했다 — 쓴 것으로 보고 환불하지 않는다
 * 404(그런 주문 없음)는 지급된 적이 없는 주문일 때만 회수된 것으로 본다. 지급됐다고 기록된 주문이
 * 없다고 나오면 두 쪽 기록이 어긋난 것이라 환불하지 않고 사람이 본다.
 */
export function aikimRevokeOutcome(reply: AikimReply, wasGranted: boolean): 'revoked' | 'used' | 'unknown' {
  if (!reply) return 'unknown';
  if (reply.status === 200 && reply.body?.ok === true && (reply.body?.result === 'revoked' || reply.body?.result === 'already_revoked')) return 'revoked';
  if (reply.status === 409) return 'used';
  if (reply.status === 404 && !wasGranted) return 'revoked';
  return 'unknown';
}

/** 환불을 시작할 수 있는 주문인가 — 결제된 주문이고 결제 후 7일 이내. 사용 여부는 그 다음에 AI 김선생에 묻는다 */
export function aikimCreditRefundDecision(input: {
  status: string;
  paidAt: string | null;
  now?: number;
}): { refund: true } | { refund: false; reason: string } {
  // 회수까지 끝난 주문은 카드 취소만 남았다 — 날짜를 다시 따지지 않는다
  if (input.status === 'revoked') return { refund: true };
  if (input.status === 'refunded') return { refund: false, reason: '이미 환불된 주문입니다.' };
  if (input.status === 'refunding') return { refund: false, reason: '환불 처리가 이미 진행 중입니다.' };
  if (!['paid', 'grant_pending', 'granted', 'grant_failed'].includes(input.status) || !input.paidAt) {
    return { refund: false, reason: '환불할 결제가 없습니다.' };
  }
  const now = input.now ?? Date.now();
  if (now - Date.parse(input.paidAt) > AIKIM_CREDIT_REFUND_DAYS * 86_400_000) {
    return { refund: false, reason: '결제 후 7일이 지나 환불되지 않습니다.' };
  }
  return { refund: true };
}
