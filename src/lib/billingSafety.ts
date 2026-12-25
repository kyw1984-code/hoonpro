/**
 * 결제 서버의 판단 가운데 틀리면 돈이 잘못 나가는 것들 — 테스트하려고 파일을 따로 둔다.
 *
 * ── 결과를 모르는 결제 ──
 * 토스에 청구를 보냈는데 응답이 끊기거나 5xx가 오면 결제가 됐는지 알 수 없다. 예전에는 이것을 '실패'로
 * 적고 다음 날 새 주문 번호로 다시 청구했다. 첫 청구가 실제로는 됐다면 카드에서 두 번 빠진다.
 *
 * 그래서 청구하기 전에 결제 줄부터 만들고(결과 확인 중), 결과를 모르면 그대로 둔다. 다음에는 새로 청구하지
 * 않고 같은 주문 번호로 그때 결제됐는지부터 확인한다. 주문 번호가 토스의 멱등키라 같은 번호로는 두 번 빠지지 않는다.
 */

/**
 * 결과를 아직 모르는 결제 줄의 fail_reason.
 * payments.status에는 정해진 값만 넣을 수 있어(DB 제약) 'failed'로 두고 이 글자로 가린다. 화면도 이 글자로 가려
 * '실패'가 아니라 '확인 중'으로 보여 준다.
 */
export const UNSETTLED_REASON = '결제 결과 확인 중';

export interface PaymentRowLike {
  status: string;
  fail_reason?: string | null;
  created_at: string;
}

export function isUnsettled(row: { status: string; fail_reason?: string | null } | null | undefined): boolean {
  return row?.status === 'failed' && row.fail_reason === UNSETTLED_REASON;
}

/** 결제 뒤 다음 청구는 한 달 뒤다. 이 안에 또 청구할 차례가 왔다면 앞 결제가 구독에 반영되지 않은 것이다 */
const UNAPPLIED_DAYS = 7;

/**
 * 청구할 차례인 구독의 마지막 결제 줄을 보고, 새로 청구하기 전에 정리할 것이 있는지 정한다.
 *   unsettled  결과를 모른다 — 주문 번호로 먼저 확인한다
 *   paid       며칠 전에 결제됐는데 구독이 그대로다(결제 직후 함수가 끊겼다) — 그 결제를 반영하고 새로 청구하지 않는다
 *   null       없다 — 새로 청구한다
 */
export function pendingPayment(last: PaymentRowLike | null | undefined, now = Date.now()): 'unsettled' | 'paid' | null {
  if (!last) return null;
  if (isUnsettled(last)) return 'unsettled';
  if (last.status === 'paid' && now - Date.parse(last.created_at) <= UNAPPLIED_DAYS * 86_400_000) return 'paid';
  return null;
}

/**
 * 해지된 구독에 남은 '확인 중' 결제가 첫 결제인가 (정기 결제가 아니라).
 * 첫 결제는 이용 기간을 먼저 적고 청구하므로, 기간이 아직 남아 있고 결제 줄이 기간 시작 뒤에 생겼다.
 */
export function isFirstAttempt(
  sub: { status: string; current_period_start?: string | null; current_period_end?: string | null },
  row: { created_at: string },
  now = Date.now(),
): boolean {
  return sub.status === 'canceled'
    && Date.parse(sub.current_period_end ?? '') > now
    && Date.parse(row.created_at) >= Date.parse(sub.current_period_start ?? '');
}

/** 청구가 길면 3분 가까이 걸린다. 결제 줄은 청구 전에, 이용 기간은 청구 뒤에 적히므로 그만큼 어긋날 수 있다 */
const SAME_MOMENT_MS = 10 * 60_000;

/**
 * 이 결제가 지금 이용 기간과 어떤 사이인가.
 *   before  지난 기간의 결제다 — 환불해도 지금 구독과 상관없다
 *   opened  지금 이용 기간을 연 결제다
 *   after   지금 기간이 시작된 뒤에 한 결제인데 아직 기간에 반영되지 않았다
 */
export function paymentVsPeriod(
  sub: { current_period_start?: string | null }, row: { created_at: string },
): 'before' | 'opened' | 'after' {
  const gap = Date.parse(row.created_at) - Date.parse(sub.current_period_start ?? '');
  if (gap < -SAME_MOMENT_MS) return 'before';
  return gap > SAME_MOMENT_MS ? 'after' : 'opened';
}

/** 지금 이용 기간의 결제로 칠 수 있는 가장 이른 시각 (paymentVsPeriod의 'before'와 같은 경계) */
export function periodFloor(sub: { current_period_start?: string | null }): string {
  const start = Date.parse(sub.current_period_start ?? '');
  return new Date(Number.isFinite(start) ? start - SAME_MOMENT_MS : 0).toISOString();
}

// ── 결제 전 고지 ──────────────────────────────────────────

/** 결제일보다 이만큼 넘게 이르게 보낸 메일은 사전 고지로 치지 않는다 */
export const NOTICE_MAX_DAYS_BEFORE = 10;

/** 너무 일찍 보낸 메일이 이미 있을 때 다시 보내는 고지의 ref 꼬리표 (email_log의 유일 색인과 겹치지 않게) */
export const NOTICE_AGAIN = '#2';

/**
 * 이 메일을 결제일의 사전 고지로 볼 수 있는가.
 *
 * 무료 이용 시작 메일에도 첫 결제일과 금액이 적혀 있어 고지로 친다. 7일 무료라면 맞다. 하지만 60일 무료라면
 * 두 달 전 메일 한 통이 전부라, 결제 직전에는 아무 안내 없이 카드에서 돈이 빠진다.
 */
export function noticeStillCounts(sentAt: string, billDate: string): boolean {
  const days = (Date.parse(`${billDate}T00:00:00+09:00`) - Date.parse(sentAt)) / 86_400_000;
  return days <= NOTICE_MAX_DAYS_BEFORE;
}
