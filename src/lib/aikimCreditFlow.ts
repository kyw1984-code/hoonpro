/**
 * AI 김선생 추가 크레딧 — 주문 한 건의 흐름 (결제 → 지급 알림 → 환불). 서버 전용.
 *
 * 토스·AI 김선생·DB 호출은 전부 밖에서 넣어 준다(CreditDeps). 여기에는 "어느 상태에서 무엇을 하고
 * 어느 상태로 가는가"만 있다 — 그래서 가짜 토스·가짜 AI 김선생으로 그대로 시험한다(tests/aikimCredits.test.ts).
 *
 * 상태를 바꿀 때는 늘 "지금 이 상태일 때만"(move) 바꾼다. 같은 단추를 두 번 누르거나 크론과 겹쳐도
 * 자리를 잡은 쪽 하나만 결제·환불한다.
 */
import { aikimCreditRefundDecision, aikimGrantOutcome, aikimRevokeOutcome, type AikimCreditStatus, type AikimPackId, type AikimReply } from './aikim.js';

export interface CreditOrder {
  order_id: string;
  workspace_id: string;
  pack: AikimPackId;
  credits: number;
  /** 카드에 청구하는 금액 (부가세 포함) */
  amount: number;
  status: AikimCreditStatus;
  payment_key: string | null;
  receipt_url: string | null;
  fail_reason: string | null;
  paid_at: string | null;
  granted_at: string | null;
  grant_attempts: number;
  grant_error: string | null;
  /** 환불을 시작하기 전 상태 — 환불하지 못하면 이 상태로 되돌린다 */
  refund_from: AikimCreditStatus | null;
  revoked_at: string | null;
  refunded_at: string | null;
  refunded_amount: number | null;
  /** 영수증·안내 메일 주소 (주문을 만든 표의 것) */
  email?: string | null;
  name?: string | null;
}

export interface CreditCharge {
  ok: boolean;
  /** 결제가 됐는지 알 수 없다(시간 초과·토스 5xx). 실패로 적지 않고 나중에 주문 번호로 확인한다 */
  uncertain?: boolean;
  paymentKey?: string;
  receiptUrl?: string;
  approvedAt?: string;
  failReason?: string;
}

export interface CreditDeps {
  get(orderId: string): Promise<CreditOrder | null>;
  /** 주문이 from 중 한 상태일 때만 바꾸고 바뀐 행을 돌려준다. 아니면 null */
  move(orderId: string, from: AikimCreditStatus[], fields: Partial<CreditOrder>): Promise<CreditOrder | null>;
  /** 카드 결제 (주문 번호가 멱등 키) */
  charge(order: CreditOrder): Promise<CreditCharge>;
  /** 주문 번호로 결제를 찾아본다 — 결제됨 / 그런 결제 없음 / 모름 */
  lookup(order: CreditOrder): Promise<{ state: 'done'; paymentKey: string; receiptUrl?: string; approvedAt?: string } | { state: 'none' } | { state: 'unknown' }>;
  /** AI 김선생에 지급 알림 */
  grant(order: CreditOrder): Promise<AikimReply>;
  /** AI 김선생에 회수 요청 */
  revoke(order: CreditOrder): Promise<AikimReply>;
  /** 카드 결제 취소 (전액) */
  cancel(order: CreditOrder): Promise<{ ok: boolean; message?: string }>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** 운영자가 봐야 할 일을 남긴다 (오류 기록) */
  report(message: string, detail?: string): Promise<void>;
}

/** 결제 직후 지급 알림을 다시 보내는 간격 (첫 시도 뒤) */
export const GRANT_RETRY_DELAYS_MS = [1_000, 3_000];

const PAID_STATES: AikimCreditStatus[] = ['paid', 'grant_pending', 'granted', 'grant_failed'];
const iso = (deps: CreditDeps) => new Date(deps.now()).toISOString();
const describe = (reply: AikimReply) =>
  reply ? `${reply.status} ${String(reply.body?.error ?? reply.body?.result ?? '').slice(0, 120)}`.trim() : '응답 없음';

export type PayResult =
  | { ok: true; order: CreditOrder; already: boolean }
  | { ok: false; code: 'not_found' | 'in_progress' | 'failed' | 'closed' | 'uncertain'; reason: string };

/**
 * 주문을 결제한다. 같은 주문으로 몇 번을 불러도 카드 결제는 한 번이다 —
 * pending → charging 자리를 잡은 요청만 토스를 부르고, 나머지는 이미 된 결과를 돌려받는다.
 */
export async function payCreditOrder(deps: CreditDeps, orderId: string): Promise<PayResult> {
  const claimed = await deps.move(orderId, ['pending'], { status: 'charging' });
  if (!claimed) {
    const cur = await deps.get(orderId);
    if (!cur) return { ok: false, code: 'not_found', reason: '주문을 찾지 못했습니다. 화면을 다시 열어 주세요.' };
    if (PAID_STATES.includes(cur.status)) return { ok: true, order: cur, already: true };
    if (cur.status === 'charging') return { ok: false, code: 'in_progress', reason: '결제가 진행 중입니다. 잠시 후 결제 내역을 확인해 주세요.' };
    if (cur.status === 'failed') return { ok: false, code: 'failed', reason: `결제에 실패한 주문입니다${cur.fail_reason ? `: ${cur.fail_reason}` : '.'}` };
    return { ok: false, code: 'closed', reason: '이미 끝난 주문입니다.' };
  }

  let result: CreditCharge;
  try {
    result = await deps.charge(claimed);
  } catch (e: any) {
    result = { ok: false, uncertain: true, failReason: e?.message ?? String(e) };
  }
  if (!result.ok) {
    if (result.uncertain) {
      // charging으로 둔다 — 결제가 됐을 수도 있다. settleCreditCharge가 주문 번호로 확인해 정리한다
      await deps.report('추가 크레딧 결제 결과를 확인하지 못했습니다 — 주문 번호로 다시 확인합니다', `${orderId} ${result.failReason ?? ''}`);
      return { ok: false, code: 'uncertain', reason: '결제 결과를 확인하지 못했습니다. 다시 결제하지 마시고 잠시 후 결제 내역을 확인해 주세요.' };
    }
    await deps.move(orderId, ['charging'], { status: 'failed', fail_reason: (result.failReason ?? '사유 불명').slice(0, 300) });
    return { ok: false, code: 'failed', reason: `결제에 실패했습니다: ${result.failReason ?? '사유 불명'}` };
  }

  const paid = await deps.move(orderId, ['charging'], {
    status: 'paid', payment_key: result.paymentKey ?? null, receipt_url: result.receiptUrl ?? null,
    paid_at: result.approvedAt ? new Date(result.approvedAt).toISOString() : iso(deps),
  });
  // 자리를 잡은 뒤라 여기서 null이 나올 일은 없다. 나온다면 기록이 사라진 것 — 결제는 됐으니 알린다
  if (!paid) {
    await deps.report('추가 크레딧 결제는 됐는데 주문 기록을 바꾸지 못했습니다', orderId);
    return { ok: false, code: 'uncertain', reason: '결제는 됐지만 기록하지 못했습니다. 운영자가 확인합니다.' };
  }
  const order = await deliverCreditOrder(deps, paid, 1 + GRANT_RETRY_DELAYS_MS.length);
  return { ok: true, order, already: false };
}

/**
 * 결제 요청이 끝을 못 본 주문(charging에 멈춤)을 주문 번호로 확인해 정리한다.
 * 결제돼 있으면 지급까지 잇고, 그런 결제가 없으면 실패로 닫는다. 모르면 그대로 둔다.
 */
export async function settleCreditCharge(deps: CreditDeps, order: CreditOrder): Promise<CreditOrder> {
  if (order.status !== 'charging') return order;
  const found = await deps.lookup(order).catch(() => ({ state: 'unknown' as const }));
  if (found.state === 'done') {
    const paid = await deps.move(order.order_id, ['charging'], {
      status: 'paid', payment_key: found.paymentKey, receipt_url: found.receiptUrl ?? null,
      paid_at: found.approvedAt ? new Date(found.approvedAt).toISOString() : iso(deps),
    });
    return paid ? await deliverCreditOrder(deps, paid, 1) : (await deps.get(order.order_id)) ?? order;
  }
  if (found.state === 'none') {
    return (await deps.move(order.order_id, ['charging'], { status: 'failed', fail_reason: '결제가 이루어지지 않았습니다.' })) ?? order;
  }
  return order;
}

/**
 * 지급 알림을 보낸다. tries번까지(결제 직후 3번, 크론·운영자 재전송은 1번).
 * 지급이 확인되면 granted, 거절(404·422)이면 grant_failed, 그 밖에는 grant_pending으로 남겨 다시 보내게 한다.
 */
export async function deliverCreditOrder(deps: CreditDeps, order: CreditOrder, tries = 1): Promise<CreditOrder> {
  const id = order.order_id;
  const waiting: AikimCreditStatus[] = ['paid', 'grant_pending', 'grant_failed'];
  if (!waiting.includes(order.status)) return order;
  let lastError = '';
  for (let i = 0; i < tries; i++) {
    if (i > 0) await deps.sleep(GRANT_RETRY_DELAYS_MS[i - 1] ?? 3_000);
    const attempts = order.grant_attempts + i + 1;
    const reply = await deps.grant(order).catch(() => null);
    const outcome = aikimGrantOutcome(reply);
    if (outcome === 'granted') {
      return (await deps.move(id, waiting, { status: 'granted', granted_at: iso(deps), grant_error: null, grant_attempts: attempts }))
        ?? (await deps.get(id)) ?? order;
    }
    lastError = describe(reply);
    if (outcome === 'rejected') {
      await deps.report('AI 김선생이 추가 크레딧 지급을 거절했습니다 — 다시 보내지 않습니다. 확인이 필요합니다', `${id} ${lastError}`);
      return (await deps.move(id, waiting, { status: 'grant_failed', grant_error: lastError, grant_attempts: attempts }))
        ?? (await deps.get(id)) ?? order;
    }
  }
  // 거절돼 멈춘 주문(grant_failed)은 운영자가 다시 보냈을 때 지급이 확인돼야만 움직인다
  return (await deps.move(id, ['paid', 'grant_pending'], {
    status: 'grant_pending', grant_error: lastError, grant_attempts: order.grant_attempts + tries,
  })) ?? (await deps.get(id)) ?? order;
}

export type RefundResult =
  | { ok: true; order: CreditOrder }
  | { ok: false; code: 'not_found' | 'not_refundable' | 'in_progress' | 'used' | 'unknown' | 'cancel_failed'; reason: string };

/**
 * 주문 한 건을 환불한다. 순서가 중요하다:
 *   1) 7일 이내인지 본다 (이쪽 결제 시각)
 *   2) AI 김선생에서 크레딧을 회수한다 — 회수됐다는 답을 받은 뒤에만
 *   3) 카드 결제를 취소한다
 * 하나라도 썼거나(409) 답을 받지 못하면 환불하지 않고 원래 상태로 되돌린다.
 */
export async function refundCreditOrder(deps: CreditDeps, orderId: string): Promise<RefundResult> {
  const order = await deps.get(orderId);
  if (!order) return { ok: false, code: 'not_found', reason: '주문을 찾지 못했습니다.' };
  const decision = aikimCreditRefundDecision({ status: order.status, paidAt: order.paid_at, now: deps.now() });
  if ('reason' in decision) {
    return { ok: false, code: order.status === 'refunding' ? 'in_progress' : 'not_refundable', reason: decision.reason };
  }
  return await resumeCreditRefund(deps, order);
}

/** 환불 자리를 잡고 회수 → 카드 취소를 한다. 중간에 멈춘 환불(refunding·revoked)을 잇는 데도 쓴다 */
export async function resumeCreditRefund(deps: CreditDeps, order: CreditOrder): Promise<RefundResult> {
  const id = order.order_id;
  const from: AikimCreditStatus = order.status === 'refunding' || order.status === 'revoked' ? (order.refund_from ?? 'granted') : order.status;
  const claimed = await deps.move(id, [order.status], { status: 'refunding', refund_from: from });
  if (!claimed) return { ok: false, code: 'in_progress', reason: '환불 처리가 이미 진행 중입니다.' };

  const reply = await deps.revoke(claimed).catch(() => null);
  const outcome = aikimRevokeOutcome(reply, from === 'granted');
  if (outcome !== 'revoked') {
    if (claimed.revoked_at) {
      // 전에 이미 회수한 주문이다 — 되돌리면 안 된다. 카드 취소 대기로 두고 다음에 다시 한다
      await deps.move(id, ['refunding'], { status: 'revoked' });
      return { ok: false, code: 'cancel_failed', reason: '환불을 마치지 못했습니다. 자동으로 다시 시도합니다.' };
    }
    await deps.move(id, ['refunding'], { status: from, refund_from: null });
    if (outcome === 'used') return { ok: false, code: 'used', reason: '이미 사용한 크레딧이 있어 환불되지 않습니다.' };
    if (reply?.status === 404) await deps.report('지급됐다고 기록된 추가 크레딧 주문을 AI 김선생이 모릅니다 — 환불하지 않았습니다. 확인이 필요합니다', id);
    return { ok: false, code: 'unknown', reason: '크레딧 사용 여부를 확인하지 못해 환불하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }

  const marked = (await deps.move(id, ['refunding'], { revoked_at: claimed.revoked_at ?? iso(deps) })) ?? claimed;
  let cancel: { ok: boolean; message?: string };
  try {
    cancel = marked.payment_key ? await deps.cancel(marked) : { ok: false, message: '결제 키가 없습니다.' };
  } catch (e: any) {
    cancel = { ok: false, message: e?.message ?? String(e) };
  }
  if (!cancel.ok) {
    await deps.move(id, ['refunding'], { status: 'revoked' });
    await deps.report('추가 크레딧은 회수했는데 카드 취소가 실패했습니다 — 크론이 다시 시도합니다', `${id} ${cancel.message ?? ''}`);
    return { ok: false, code: 'cancel_failed', reason: '크레딧은 회수했지만 카드 취소를 마치지 못했습니다. 자동으로 다시 시도하니 잠시 후 확인해 주세요.' };
  }
  const done = await deps.move(id, ['refunding'], { status: 'refunded', refunded_at: iso(deps), refunded_amount: marked.amount });
  return { ok: true, order: done ?? { ...marked, status: 'refunded', refunded_amount: marked.amount } };
}
