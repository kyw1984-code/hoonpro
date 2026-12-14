/**
 * 관리자가 주는 무료 이용권 — 카드 없이 N일 동안 쓰게 한다.
 *
 * 이용 여부는 구독 상태 하나로 정해진다(src/lib/accessGate.ts: trial·active·past_due면 이용).
 * 그래서 이용권은 구독 행을 만들거나 늘리는 일이다. 판단을 여기 한 곳에 두고 테스트한다.
 *
 *   구독이 없음 · 해지 · 정지 → 무료 이용(trial) 구독을 새로 연다. 끝나는 날 해지되게 예약해 둔다
 *                              (cancel_at_period_end). 카드가 없으니 결제할 것이 없고, 결제 예정 메일도
 *                              나가지 않는다. 회원이 그 사이 카드를 등록하고 [해지 취소]를 누르면 이어서 유료로 간다.
 *   무료 이용 · 구독 중        → 이용 종료일과 다음 결제일을 N일 뒤로 민다. 해지 예약 여부는 그대로 둔다.
 *   결제 실패 재시도 중        → 받지 않는다. 결제일이 재시도 날짜라 미루면 실패가 덮인다. 카드부터 고치게 한다.
 */

export const FREE_GRANT_MAX_DAYS = 365;

export interface GrantSubLike {
  status?: string | null;
  /** 이용 종료일 (KST 날짜 'YYYY-MM-DD') */
  periodEndDate?: string | null;
  next_billing_at?: string | null;
}

export type FreeGrantPlan =
  | { problem: string }
  | {
      mode: 'create';
      /** 새 이용 종료일 = 결제(해지)일 */
      endDate: string;
    }
  | {
      mode: 'extend';
      endDate: string;
      /** 미룬 다음 결제일 (원래 없으면 null) */
      nextBillingAt: string | null;
      beforeEndDate: string | null;
    };

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 일수가 올바른지. 올바르면 null, 아니면 사유 */
export function grantDaysProblem(days: unknown): string | null {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1) return '일수는 1 이상의 정수로 입력해주세요.';
  if (n > FREE_GRANT_MAX_DAYS) return `한 번에 최대 ${FREE_GRANT_MAX_DAYS}일까지 줄 수 있습니다.`;
  return null;
}

/**
 * 이 구독에 N일 이용권을 어떻게 반영할지.
 * today는 KST 날짜. 이미 지난 종료일에서 늘리면 받은 날보다 짧아지므로 오늘과 종료일 중 늦은 날부터 센다.
 */
export function planFreeGrant(sub: GrantSubLike | null | undefined, days: number, today: string): FreeGrantPlan {
  const dayProblem = grantDaysProblem(days);
  if (dayProblem) return { problem: dayProblem };
  const status = String(sub?.status ?? '');

  if (!sub || status === '' || status === 'canceled' || status === 'paused') {
    return { mode: 'create', endDate: addDays(today, days) };
  }
  if (status === 'past_due') {
    return { problem: '결제 실패로 재시도 중인 구독입니다. 회원이 카드를 변경해 결제를 먼저 정리한 뒤 다시 시도해주세요.' };
  }
  if (status !== 'trial' && status !== 'active') {
    return { problem: `알 수 없는 구독 상태입니다 (${status}).` };
  }

  const before = sub.periodEndDate ?? null;
  const base = before && before > today ? before : today;
  const nextBefore = sub.next_billing_at ?? null;
  const nextBase = nextBefore && nextBefore > today ? nextBefore : today;
  return {
    mode: 'extend',
    endDate: addDays(base, days),
    nextBillingAt: nextBefore ? addDays(nextBase, days) : null,
    beforeEndDate: before,
  };
}

// ── 이용권 삭제 (되돌리기) ─────────────────────────────────
//
// 기록만 지우면 늘어난 기간은 그대로 남는다. 삭제는 그 이용권이 바꾼 것을 되돌리는 일이다.
// 되돌릴 수 있는 것은 '그 뒤로 아무것도 바뀌지 않은' 경우뿐이다:
//   · 그 회원의 가장 최근 이용권이어야 한다 — 이용권은 쌓이므로 중간 것을 빼면 뒤의 날짜가 어긋난다
//   · 구독의 이용 종료일이 아직 그 이용권이 만든 날짜여야 한다 — 그 사이 결제·쿠폰·다른 연장이 있었으면
//     어디로 돌려야 할지 알 수 없다
// 되돌릴 수 없으면 사유를 돌려주고, 화면이 '기록만 지우기'를 따로 묻는다.

export interface GrantRecordLike {
  days: number;
  mode: string;
  /** 연장 전 이용 종료일 */
  before_end?: string | null;
  /** 연장 전 다음 결제일 (이 칸이 생기기 전 기록은 없다) */
  before_next_billing?: string | null;
  /** 부여 후 이용 종료일 */
  after_end: string;
}

export interface RevokeSubLike extends GrantSubLike {
  hasCard?: boolean;
}

export type FreeGrantRevokePlan =
  | { problem: string }
  | { mode: 'extend'; endDate: string; nextBillingAt: string | null }
  | { mode: 'end' };

export function planFreeGrantRevoke(
  grant: GrantRecordLike,
  sub: RevokeSubLike | null | undefined,
  isLatest: boolean,
): FreeGrantRevokePlan {
  if (!isLatest) return { problem: '이 회원에게 더 나중에 준 이용권이 있습니다. 최근 것부터 삭제해주세요.' };
  const status = String(sub?.status ?? '');
  if (!sub || (status !== 'trial' && status !== 'active')) {
    return { problem: '구독 상태가 바뀌어(해지·정지·결제 실패 등) 기간을 자동으로 되돌릴 수 없습니다.' };
  }
  if (sub.periodEndDate !== grant.after_end) {
    return { problem: `이용 종료일이 이용권이 만든 날짜(${grant.after_end})가 아닙니다 (지금 ${sub.periodEndDate ?? '-'}). 그 사이 결제나 다른 연장이 있었습니다.` };
  }
  if (grant.mode === 'create') {
    // 카드를 등록했으면 회원이 이어서 유료로 쓰려는 것이다. 끊으면 안 된다
    if (sub.hasCard) return { problem: '회원이 그 사이 카드를 등록했습니다. 구독을 끊지 않으려면 기간을 직접 조정해주세요.' };
    return { mode: 'end' };
  }
  if (!grant.before_end) return { problem: '연장 전 종료일 기록이 없어 되돌릴 수 없습니다.' };
  const next = sub.next_billing_at ?? null;
  return {
    mode: 'extend',
    endDate: grant.before_end,
    nextBillingAt: grant.before_next_billing ?? (next ? addDays(next, -grant.days) : null),
  };
}
