import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIKIM_CREDIT_PACKS, aikimCanBuyCredits, aikimCreditRefundDecision, aikimGrantOutcome, aikimRevokeOutcome,
  type AikimCreditStatus, type AikimReply,
} from '../src/lib/aikim.ts';
import { signAikimNotice, signAikimTicket, verifyAikimNotice, verifyAikimTicket } from '../src/lib/aikimToken.ts';
import {
  deliverCreditOrder, payCreditOrder, refundCreditOrder, resumeCreditRefund, settleCreditCharge,
  type CreditCharge, type CreditDeps, type CreditOrder,
} from '../src/lib/aikimCreditFlow.ts';
import { withVat } from '../src/lib/vat.ts';

const SECRET = 'x'.repeat(40);
const WS = '0f6c1a2e-1111-4a5b-9c3d-222233334444';
const ORDER = 'hpc_1766400000000_a1b2c3d4e5f6';
const NOW = Date.parse('2026-12-22T03:00:00Z');
const DAY = 86_400_000;

// ── 금액·표·알림 ──────────────────────────────────────────

test('묶음: 부가세 별도 — 카드에는 100크레딧 9,790원, 300크레딧 25,190원', () => {
  assert.deepEqual(withVat(AIKIM_CREDIT_PACKS.c100.price), { supply: 8_900, vat: 890, total: 9_790 });
  assert.deepEqual(withVat(AIKIM_CREDIT_PACKS.c300.price), { supply: 22_900, vat: 2_290, total: 25_190 });
  assert.equal(AIKIM_CREDIT_PACKS.c100.credits, 100);
  assert.equal(AIKIM_CREDIT_PACKS.c300.credits, 300);
});

test('표: purpose "credits"는 묶음이 있어야 통과한다', async () => {
  const base = { ws: WS, plan: null, email: 'a@b.co', name: null };
  const ok = await verifyAikimTicket(await signAikimTicket({ ...base, purpose: 'credits', pack: 'c300' }, SECRET), SECRET);
  assert.equal(ok?.purpose, 'credits');
  assert.equal(ok?.pack, 'c300');
  assert.equal(ok?.plan, null);

  assert.equal(await verifyAikimTicket(await signAikimTicket({ ...base, purpose: 'credits' }, SECRET), SECRET), null);
  assert.equal(await verifyAikimTicket(await signAikimTicket({ ...base, purpose: 'credits', pack: 'c999' }, SECRET), SECRET), null);
  // 모르는 purpose는 여전히 거절
  assert.equal(await verifyAikimTicket(await signAikimTicket({ ...base, purpose: 'gift' as any, pack: 'c100' }, SECRET), SECRET), null);
});

test('표: 기존 checkout·manage는 그대로이고, 거기 실린 묶음은 무시한다', async () => {
  const manage = await verifyAikimTicket(await signAikimTicket({ ws: WS, purpose: 'manage', plan: null, email: 'a@b.co', name: null, pack: 'c100' }, SECRET), SECRET);
  assert.equal(manage?.purpose, 'manage');
  assert.equal(manage?.pack, null);
  const checkout = await verifyAikimTicket(await signAikimTicket({ ws: WS, purpose: 'checkout', plan: 'lite', email: 'a@b.co', name: null }, SECRET), SECRET);
  assert.equal(checkout?.plan, 'lite');
  assert.equal(checkout?.pack, null);
});

test('알림: 지급·회수 알림이 약속한 모양으로 서명된다', async () => {
  const grant = await verifyAikimNotice(await signAikimNotice({ op: 'credits', ws: WS, pack: 'c100', credits: 100, order: ORDER, paidAt: '2026-12-22T03:00:00.000Z' }, SECRET), SECRET);
  assert.equal(grant?.op, 'credits');
  assert.equal(grant?.pack, 'c100');
  assert.equal(grant?.credits, 100);
  assert.equal(grant?.order, ORDER);
  assert.match(String(grant?.order), /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(grant?.iss, 'hoonpro');
  assert.equal(grant?.aud, 'aikim-billing');
  assert.equal(Number(grant?.exp) - Number(grant?.iat), 300);

  const revoke = await verifyAikimNotice(await signAikimNotice({ op: 'credits_revoke', ws: WS, order: ORDER }, SECRET), SECRET);
  assert.deepEqual([revoke?.op, revoke?.ws, revoke?.order], ['credits_revoke', WS, ORDER]);
});

test('유료 요금제 이용 중(이용 중·결제 재시도 중)에만 살 수 있다', () => {
  assert.equal(aikimCanBuyCredits({ status: 'active', plan: 'lite' }), true);
  assert.equal(aikimCanBuyCredits({ status: 'past_due', plan: 'pro' }), true);
  assert.equal(aikimCanBuyCredits({ status: 'paused', plan: 'pro' }), false);
  assert.equal(aikimCanBuyCredits({ status: 'canceled', plan: 'lite' }), false);
  assert.equal(aikimCanBuyCredits(null), false);
});

test('응답 해석: 지급은 ok·duplicate만 지급됨, 404·422는 거절, 나머지는 다시 보냄', () => {
  assert.equal(aikimGrantOutcome({ status: 200, body: { ok: true, result: 'ok' } }), 'granted');
  assert.equal(aikimGrantOutcome({ status: 200, body: { ok: true, result: 'duplicate' } }), 'granted');
  assert.equal(aikimGrantOutcome({ status: 404, body: { error: 'not_found' } }), 'rejected');
  assert.equal(aikimGrantOutcome({ status: 422, body: { error: 'invalid_pack' } }), 'rejected');
  assert.equal(aikimGrantOutcome({ status: 500, body: { error: 'db_error' } }), 'retry');
  assert.equal(aikimGrantOutcome({ status: 401, body: {} }), 'retry'); // AI 김선생이 아직 옛 버전
  assert.equal(aikimGrantOutcome({ status: 200, body: {} }), 'retry');
  assert.equal(aikimGrantOutcome(null), 'retry');
});

test('응답 해석: 회수는 revoked·already_revoked만 통과, used와 응답 없음은 환불하지 않는다', () => {
  assert.equal(aikimRevokeOutcome({ status: 200, body: { ok: true, result: 'revoked' } }, true), 'revoked');
  assert.equal(aikimRevokeOutcome({ status: 200, body: { ok: true, result: 'already_revoked' } }, true), 'revoked');
  assert.equal(aikimRevokeOutcome({ status: 409, body: { error: 'used' } }, true), 'used');
  assert.equal(aikimRevokeOutcome(null, true), 'unknown');
  assert.equal(aikimRevokeOutcome({ status: 500, body: {} }, true), 'unknown');
  // 없는 주문: 지급된 적 없는 주문이면 회수할 것이 없다. 지급됐다고 적힌 주문이면 기록이 어긋난 것 — 환불하지 않는다
  assert.equal(aikimRevokeOutcome({ status: 404, body: { error: 'not_found' } }, false), 'revoked');
  assert.equal(aikimRevokeOutcome({ status: 404, body: { error: 'not_found' } }, true), 'unknown');
});

test('환불 판단: 결제 후 7일 이내의 결제된 주문만', () => {
  const paidAt = new Date(NOW - 3 * DAY).toISOString();
  for (const status of ['paid', 'grant_pending', 'granted', 'grant_failed']) {
    assert.deepEqual(aikimCreditRefundDecision({ status, paidAt, now: NOW }), { refund: true });
  }
  assert.equal(aikimCreditRefundDecision({ status: 'granted', paidAt: new Date(NOW - 7 * DAY).toISOString(), now: NOW }).refund, true);
  assert.equal(aikimCreditRefundDecision({ status: 'granted', paidAt: new Date(NOW - 7 * DAY - 1000).toISOString(), now: NOW }).refund, false);
  for (const status of ['pending', 'charging', 'failed', 'refunding', 'refunded']) {
    assert.equal(aikimCreditRefundDecision({ status, paidAt, now: NOW }).refund, false);
  }
  assert.equal(aikimCreditRefundDecision({ status: 'granted', paidAt: null, now: NOW }).refund, false);
  // 회수까지 끝난 주문은 카드 취소만 남았다 — 날짜가 지나도 마저 환불한다
  assert.equal(aikimCreditRefundDecision({ status: 'revoked', paidAt: new Date(NOW - 30 * DAY).toISOString(), now: NOW }).refund, true);
});

// ── 주문 흐름 (가짜 토스·가짜 AI 김선생) ──────────────────

function fake(opts: {
  status?: AikimCreditStatus;
  paidAt?: string | null;
  charge?: () => Promise<CreditCharge>;
  grants?: AikimReply[];           // 지급 알림 응답 (순서대로, 다 쓰면 마지막 것 반복)
  revokes?: AikimReply[];
  cancel?: () => Promise<{ ok: boolean; message?: string }>;
  lookup?: CreditDeps['lookup'];
} = {}) {
  const row: CreditOrder = {
    order_id: ORDER, workspace_id: WS, pack: 'c100', credits: 100, amount: 9_790,
    status: opts.status ?? 'pending', payment_key: opts.status && opts.status !== 'pending' ? 'pay_1' : null,
    receipt_url: null, fail_reason: null, paid_at: opts.paidAt ?? (opts.status && opts.status !== 'pending' ? new Date(NOW - DAY).toISOString() : null),
    granted_at: null, grant_attempts: 0, grant_error: null, refund_from: null, revoked_at: null, refunded_at: null, refunded_amount: null,
  };
  const calls = { charge: 0, grant: 0, revoke: 0, cancel: 0, report: [] as string[], history: [row.status] as AikimCreditStatus[] };
  const next = (list: AikimReply[] | undefined, n: number, fallback: AikimReply) =>
    list && list.length ? list[Math.min(n, list.length - 1)] : fallback;
  const deps: CreditDeps = {
    get: async (id) => (id === ORDER ? { ...row } : null),
    move: async (id, from, fields) => {
      if (id !== ORDER || !from.includes(row.status)) return null;
      Object.assign(row, fields);
      if (fields.status) calls.history.push(fields.status);
      return { ...row };
    },
    charge: async () => {
      calls.charge++;
      return opts.charge ? await opts.charge() : { ok: true, paymentKey: 'pay_1', receiptUrl: 'https://r.example/1', approvedAt: '2026-12-22T12:00:00+09:00' };
    },
    lookup: opts.lookup ?? (async () => ({ state: 'unknown' })),
    grant: async () => next(opts.grants, calls.grant++, { status: 200, body: { ok: true, result: 'ok' } }),
    revoke: async () => next(opts.revokes, calls.revoke++, { status: 200, body: { ok: true, result: 'revoked' } }),
    cancel: async () => { calls.cancel++; return opts.cancel ? await opts.cancel() : { ok: true }; },
    now: () => NOW,
    sleep: async () => {},
    report: async (message) => { calls.report.push(message); },
  };
  return { deps, row, calls };
}

test('결제: 결제 → 지급됨. 지급 알림에는 주문 번호가 실린다', async () => {
  const f = fake();
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls.history, ['pending', 'charging', 'paid', 'granted']);
  assert.equal(f.row.payment_key, 'pay_1');
  assert.equal(f.row.paid_at, '2026-12-22T03:00:00.000Z');
  assert.deepEqual([f.calls.charge, f.calls.grant], [1, 1]);
});

test('결제: 같은 주문으로 두 번(동시에·나중에) 불러도 카드 결제는 한 번', async () => {
  const f = fake();
  const [a, b] = await Promise.all([payCreditOrder(f.deps, ORDER), payCreditOrder(f.deps, ORDER)]);
  assert.equal(f.calls.charge, 1);
  assert.equal([a, b].filter(r => r.ok).length >= 1, true);
  // 끝난 뒤 다시 누르면 이미 된 결과를 그대로 받는다
  const again = await payCreditOrder(f.deps, ORDER);
  assert.equal((again as any).already, true);
  assert.equal(f.calls.charge, 1);
  assert.equal(f.calls.grant, 1);
});

test('결제: 결제 중인 주문을 또 누르면 기다리라고 한다 (결제하지 않는다)', async () => {
  const f = fake({ status: 'charging' });
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'in_progress');
  assert.equal(f.calls.charge, 0);
});

test('결제: 카드가 거절되면 실패로 닫고 지급 알림을 보내지 않는다', async () => {
  const f = fake({ charge: async () => ({ ok: false, failReason: '한도 초과' }) });
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'failed');
  assert.equal(f.row.status, 'failed');
  assert.equal(f.calls.grant, 0);
  // 실패한 주문은 다시 결제되지 않는다 (새 주문 번호가 필요하다)
  await payCreditOrder(f.deps, ORDER);
  assert.equal(f.calls.charge, 1);
});

test('결제: 결과를 모르면(시간 초과) 실패로 적지 않고 주문 번호로 확인해 잇는다', async () => {
  const f = fake({
    charge: async () => { throw new Error('timeout'); },
    lookup: async () => ({ state: 'done', paymentKey: 'pay_9', approvedAt: '2026-12-22T12:00:00+09:00' }),
  });
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'uncertain');
  assert.equal(f.row.status, 'charging');
  const after = await settleCreditCharge(f.deps, { ...f.row });
  assert.equal(after.status, 'granted');
  assert.equal(f.row.payment_key, 'pay_9');

  // 토스에 그런 결제가 없으면 실패로 닫는다
  const g = fake({ status: 'charging', lookup: async () => ({ state: 'none' }) });
  assert.equal((await settleCreditCharge(g.deps, { ...g.row })).status, 'failed');
  // 모르면 그대로 둔다
  const h = fake({ status: 'charging' });
  assert.equal((await settleCreditCharge(h.deps, { ...h.row })).status, 'charging');
});

test('지급: 알림이 실패하면 결제 직후 3번까지 보내고, 그래도 안 되면 지급 대기 → 나중에 다시 보내 지급됨', async () => {
  const down: AikimReply = { status: 500, body: { error: 'db_error' } };
  const f = fake({ grants: [down, null, down, { status: 200, body: { ok: true, result: 'duplicate' } }] });
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal((r as any).order?.status, 'grant_pending'); // 결제는 됐다 — 되돌리지 않는다
  assert.equal(f.calls.grant, 3);
  assert.equal(f.row.grant_attempts, 3);
  assert.equal(f.row.grant_error, '500 db_error');

  // 크론이 다시 보낸다 — AI 김선생이 이미 받았더라도(duplicate) 지급됨으로 본다
  const after = await deliverCreditOrder(f.deps, { ...f.row }, 1);
  assert.equal(after.status, 'granted');
  assert.deepEqual(f.calls.history, ['pending', 'charging', 'paid', 'grant_pending', 'granted']);
  assert.equal(f.row.grant_error, null);
  assert.equal(f.calls.charge, 1);
});

test('지급: 두 번째 시도에 되면 바로 지급됨', async () => {
  const f = fake({ grants: [null, { status: 200, body: { ok: true, result: 'ok' } }] });
  const r = await payCreditOrder(f.deps, ORDER);
  assert.equal((r as any).order?.status, 'granted');
  assert.equal(f.calls.grant, 2);
});

test('지급: 422(묶음 불일치)·404(작업공간 없음)는 다시 보내지 않고 운영자가 보게 남긴다', async () => {
  for (const reply of [{ status: 422, body: { error: 'invalid_pack' } }, { status: 404, body: { error: 'not_found' } }]) {
    const f = fake({ grants: [reply] });
    const r = await payCreditOrder(f.deps, ORDER);
    assert.equal((r as any).order?.status, 'grant_failed');
    assert.equal(f.calls.grant, 1);
    assert.equal(f.calls.report.length, 1);
    // 운영자가 다시 보냈는데 여전히 안 되면 그대로, 되면 지급됨
    assert.equal((await deliverCreditOrder(f.deps, { ...f.row }, 1)).status, 'grant_failed');
  }
  const g = fake({ status: 'grant_failed' });
  assert.equal((await deliverCreditOrder(g.deps, { ...g.row }, 1)).status, 'granted');
});

test('지급: 지급됨·환불됨 주문에는 알림을 보내지 않는다', async () => {
  for (const status of ['granted', 'refunded', 'refunding', 'pending'] as AikimCreditStatus[]) {
    const f = fake({ status });
    await deliverCreditOrder(f.deps, { ...f.row }, 3);
    assert.equal(f.calls.grant, 0);
    assert.equal(f.row.status, status);
  }
});

test('환불: 회수 확인 → 카드 취소 → 환불됨 (already_revoked도 같다)', async () => {
  for (const result of ['revoked', 'already_revoked']) {
    const f = fake({ status: 'granted', revokes: [{ status: 200, body: { ok: true, result } }] });
    const r = await refundCreditOrder(f.deps, ORDER);
    assert.equal(r.ok, true);
    assert.deepEqual(f.calls.history, ['granted', 'refunding', 'refunded']);
    assert.deepEqual([f.calls.revoke, f.calls.cancel], [1, 1]);
    assert.equal(f.row.refunded_amount, 9_790);
    assert.equal(f.row.revoked_at, '2026-12-22T03:00:00.000Z');
  }
});

test('환불: 7일이 지났으면 AI 김선생에 묻지도 않는다', async () => {
  const f = fake({ status: 'granted', paidAt: new Date(NOW - 8 * DAY).toISOString() });
  const r = await refundCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'not_refundable');
  assert.deepEqual([f.calls.revoke, f.calls.cancel], [0, 0]);
  assert.equal(f.row.status, 'granted');
});

test('환불: 하나라도 썼으면(409 used) 카드를 취소하지 않고 이유를 돌려준다', async () => {
  const f = fake({ status: 'granted', revokes: [{ status: 409, body: { error: 'used' } }] });
  const r = await refundCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'used');
  assert.match(String((r as any).reason), /사용한 크레딧/);
  assert.equal(f.calls.cancel, 0);
  assert.equal(f.row.status, 'granted');
  assert.equal(f.row.refund_from, null);
});

test('환불: AI 김선생 응답을 받지 못하면 환불하지 않는다 (쓴 것으로 본다)', async () => {
  for (const reply of [null, { status: 500, body: {} }, { status: 401, body: {} }, { status: 404, body: { error: 'not_found' } }] as AikimReply[]) {
    const f = fake({ status: 'granted', revokes: [reply] });
    const r = await refundCreditOrder(f.deps, ORDER);
    assert.equal((r as any).code, 'unknown');
    assert.equal(f.calls.cancel, 0);
    assert.equal(f.row.status, 'granted');
  }
});

test('환불: 지급된 적 없는 주문(지급 대기·거절)은 회수할 것이 없어도 환불한다', async () => {
  for (const status of ['grant_pending', 'grant_failed'] as AikimCreditStatus[]) {
    const f = fake({ status, revokes: [{ status: 404, body: { error: 'not_found' } }] });
    const r = await refundCreditOrder(f.deps, ORDER);
    assert.equal(r.ok, true);
    assert.equal(f.row.status, 'refunded');
    // 환불된 주문에는 지급 알림이 다시 나가지 않는다
    await deliverCreditOrder(f.deps, { ...f.row }, 1);
    assert.equal(f.calls.grant, 0);
  }
});

test('환불: 두 번 눌러도 카드 취소는 한 번', async () => {
  const f = fake({ status: 'granted' });
  const [a, b] = await Promise.all([refundCreditOrder(f.deps, ORDER), refundCreditOrder(f.deps, ORDER)]);
  assert.equal([a, b].filter(r => r.ok).length, 1);
  assert.equal(f.calls.cancel, 1);
  const again = await refundCreditOrder(f.deps, ORDER);
  assert.equal((again as any).code, 'not_refundable');
  assert.equal(f.calls.cancel, 1);
});

test('환불: 회수는 됐는데 카드 취소가 실패하면 되돌리지 않고 남겼다가 마저 취소한다', async () => {
  let fail = true;
  const f = fake({
    status: 'granted',
    revokes: [{ status: 200, body: { ok: true, result: 'revoked' } }, { status: 200, body: { ok: true, result: 'already_revoked' } }],
    cancel: async () => (fail ? { ok: false, message: '토스 오류' } : { ok: true }),
  });
  const r = await refundCreditOrder(f.deps, ORDER);
  assert.equal((r as any).code, 'cancel_failed');
  assert.equal(f.row.status, 'revoked');
  assert.equal(f.calls.report.length, 1);
  // 회수된 주문에는 지급 알림을 다시 보내지 않는다
  await deliverCreditOrder(f.deps, { ...f.row }, 1);
  assert.equal(f.calls.grant, 0);

  // 크론(또는 회원이 다시 누름)이 잇는다 — 8일째여도 마저 환불한다
  fail = false;
  const resumed = await resumeCreditRefund(f.deps, { ...f.row });
  assert.equal(resumed.ok, true);
  assert.deepEqual(f.calls.history, ['granted', 'refunding', 'revoked', 'refunding', 'refunded']);
});

test('환불: 회수해 둔 주문은 AI 김선생이 답하지 않아도 지급 상태로 되돌아가지 않는다', async () => {
  const f = fake({ status: 'granted', cancel: async () => ({ ok: false }) , revokes: [{ status: 200, body: { ok: true, result: 'revoked' } }, null] });
  await refundCreditOrder(f.deps, ORDER);
  assert.equal(f.row.status, 'revoked');
  const r = await resumeCreditRefund(f.deps, { ...f.row });
  assert.equal(r.ok, false);
  assert.equal(f.row.status, 'revoked');
});
