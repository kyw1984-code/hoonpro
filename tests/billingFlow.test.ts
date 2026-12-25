/**
 * 결제 핸들러를 통째로 돌리는 테스트 — 해지·환불·청구가 순서대로 맞게 움직이는가.
 *
 * 2026-12-25 점검에서 나온 사고들이다. 계산 함수 테스트 449개가 전부 통과하는 동안, 환불받은 적 있는 회원은
 * 해지를 못 하고 있었다. 검사가 엉뚱한 핸들러에 들어가 있었기 때문이다. 바깥세상은 tests/helpers/fakeBackend.ts.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMBER, aikim, billing, callHandler, day, daysAgo, kstMidnight, mails, mailsTo, memberToken, nightly, notices,
  patchFate, reset, sealedKey, table, toss, type Row,
} from './helpers/fakeBackend.ts';
import { signAikimTicket } from '../src/lib/aikimToken.ts';
import { UNSETTLED_REASON, paymentVsPeriod } from '../src/lib/billingSafety.ts';

const EMAIL = 'member@example.com';
beforeEach(() => {
  reset();
  table('users').push({ id: MEMBER, email: EMAIL, name: '회원', ci: null, status: 'approved', withdrawn_at: null, password_hash: null });
});

/** 구독 한 줄. 기본은 오늘이 결제일인 월간 구독 */
function subscription(fields: Row = {}): Row {
  const row = {
    id: 'sub', user_id: MEMBER, plan_id: 'standard', status: 'active', billing_key_enc: sealedKey(), customer_key: 'ck', card_summary: '신한 1234',
    coupon_id: null, coupon_remaining_cycles: 0, fail_count: 0, cancel_at_period_end: false, canceled_at: null,
    current_period_start: daysAgo(30), current_period_end: kstMidnight(day()), next_billing_at: day(), ...fields,
  };
  table('subscriptions').push(row);
  return row;
}
function payment(fields: Row = {}): Row {
  const n = table('payments').length;
  const row = {
    id: `pay${n}`, subscription_id: 'sub', user_id: MEMBER, order_id: `old_${n}`, order_name: '월간 구독', amount: 54_780, supply_amount: 49_800,
    vat_amount: 4_980, discount: 0, status: 'paid', fail_reason: null, payment_key: `pk_old_${n}`, approved_at: daysAgo(1), created_at: daysAgo(1), ...fields,
  };
  table('payments').push(row);
  if (row.status === 'paid') toss.approved.set(row.order_id, { paymentKey: row.payment_key, amount: row.amount, at: row.approved_at, canceled: 0 });
  return row;
}
const subscribe = (extra: Row = {}) => billing('subscribe', { authKey: 'a', customerKey: 'ck2', planId: 'standard', ...extra }, memberToken());
/** 카드에서 빠진 횟수 (환불한 것 포함) */
const charged = () => toss.approved.size;
const alerts = (): string[] => table('system_errors').map(e => e.message);
/** 토스가 처리는 하는데 답을 하나도 못 주는 동안 */
async function whileSilent(run: () => Promise<any>) {
  toss.net = 'lose-all';
  const r = await run();
  toss.net = 'up';
  return r;
}
/** 하루가 지났다 — 결제일이 오고, 어제 만든 결제 줄은 하루 묵는다 */
function nextDay(sub: Row, pays = 'payments') {
  if (sub.next_billing_at) sub.next_billing_at = day();
  for (const p of table(pays)) if (Date.now() - Date.parse(p.created_at) < 86_400_000) p.created_at = daysAgo(1);
}
const withdraw = async () => {
  const { default: login } = await import('../api/auth/login.ts');
  return await callHandler(login as any, { action: 'withdraw' }, { action: 'withdraw' }, memberToken());
};
/** 토스 관리자 화면에서 취소하고 웹훅이 온다 */
async function cancelAtToss(orderId: string) {
  const p = toss.approved.get(orderId)!;
  p.canceled = p.amount;
  return await billing('webhook', { eventType: 'PAYMENT_STATUS_CHANGED', data: { paymentKey: p.paymentKey, orderId, status: 'CANCELED' } });
}

// ── 해지와 환불 ───────────────────────────────────────────

test('환불받은 적 있는 회원도 언제든 해지할 수 있다', async () => {
  const sub = subscription({ next_billing_at: day(20) });
  payment({ status: 'refunded', refunded_amount: 54_780, created_at: daysAgo(90) });
  const r = await billing('cancel', { reason: 'price' }, memberToken());
  assert.equal(r.status, 200);
  assert.equal(sub.cancel_at_period_end, true);
});

test('환불은 계정당 한 번이다 — 두 번째는 거절하고 구독은 그대로 둔다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  payment({ status: 'refunded', refunded_amount: 54_780, created_at: daysAgo(90) });
  payment();
  const r = await billing('refund', {}, memberToken());
  assert.equal(r.status, 409);
  assert.equal(r.body.useCancel, true);
  assert.equal(sub.status, 'active');
  assert.equal(toss.cancels, 0);
});

test('첫 환불은 전액 돌려주고 구독을 끝낸다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  const pay = payment();
  const r = await billing('refund', {}, memberToken());
  assert.deepEqual([r.status, r.body.refunded], [200, 54_780]);
  assert.deepEqual([sub.status, pay.status, toss.cancels], ['canceled', 'refunded', 1]);
});

test('무료 이용 중이면 환불 이력이 있어도 바로 끝낼 수 있다 — 돌려줄 결제가 없다', async () => {
  const sub = subscription({ status: 'trial', next_billing_at: day(50) });
  payment({ status: 'refunded', refunded_amount: 54_780, created_at: daysAgo(90) });
  const r = await billing('refund', {}, memberToken());
  assert.deepEqual([r.status, sub.status], [200, 'canceled']);
});

test('환불하다 통신이 끊기면 구독이 그대로 남고, 다시 누르면 된다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  const pay = payment();
  toss.net = 'dead';
  const first = await billing('refund', {}, memberToken());
  assert.equal(first.status, 502);
  assert.deepEqual([sub.status, pay.status], ['active', 'paid']);
  toss.net = 'up';
  assert.equal((await billing('refund', {}, memberToken())).status, 200);
  assert.deepEqual([sub.status, pay.status, toss.cancels], ['canceled', 'refunded', 1]);
});

test('취소는 됐는데 응답만 끊겨도 한 번만 돌려주고 끝까지 처리한다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  payment();
  toss.net = 'lose-once';
  assert.equal((await billing('refund', {}, memberToken())).status, 200);
  assert.deepEqual([sub.status, toss.cancels], ['canceled', 1]);
});

test('토스 오류로 못 한 환불도 다시 누르면 된다 — 멱등키가 같으면 토스가 그 오류를 보름 동안 되풀이한다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  payment();
  toss.broken = 'before';
  assert.equal((await billing('refund', {}, memberToken())).status, 502);
  assert.equal(sub.status, 'active');
  toss.broken = null;
  assert.equal((await billing('refund', {}, memberToken())).status, 200);
  assert.deepEqual([sub.status, toss.cancels], ['canceled', 1]);
});

test('연간 환불: 취소는 됐는데 토스가 오류로 답해도 남은 금액으로 확인해 한 번만 돌려준다', async () => {
  const sub = subscription({ plan_id: 'yearly', next_billing_at: day(300) });
  const pay = payment({ amount: 547_800, supply_amount: 498_000, vat_amount: 49_800, approved_at: daysAgo(65), created_at: daysAgo(65) });
  toss.broken = 'after';
  const r = await billing('refund', {}, memberToken());
  assert.equal(r.status, 200);
  assert.deepEqual([sub.status, pay.status, toss.cancels], ['canceled', 'partial_refund', 1]);
  assert.equal(toss.approved.get(pay.order_id)!.canceled, r.body.refunded);
});

test('연간 환불이 토스 오류로 안 됐으면 바로 다시 할 수 있고, 토스에 닿지 않으면 보내지 않는다', async () => {
  const sub = subscription({ plan_id: 'yearly', next_billing_at: day(300) });
  payment({ amount: 547_800, supply_amount: 498_000, vat_amount: 49_800, approved_at: daysAgo(65), created_at: daysAgo(65) });
  toss.broken = 'before';
  assert.equal((await billing('refund', {}, memberToken())).status, 502);
  Object.assign(toss, { broken: null, net: 'dead' });
  assert.equal((await billing('refund', {}, memberToken())).status, 502);
  assert.deepEqual([sub.status, toss.cancels], ['active', 0]);
  toss.net = 'up';
  assert.equal((await billing('refund', {}, memberToken())).status, 200);
  assert.deepEqual([sub.status, toss.cancels], ['canceled', 1]);
});

test('연간 환불이 처리됐는데 끝까지 답을 못 받았어도, 다시 누를 때 두 번 돌려주지 않는다', async () => {
  const sub = subscription({ plan_id: 'yearly', next_billing_at: day(165) });
  const pay = payment({ amount: 547_800, supply_amount: 498_000, vat_amount: 49_800, approved_at: daysAgo(200), created_at: daysAgo(200) });
  toss.onCancel = () => { toss.net = 'lose-all'; }; // 취소는 처리됐는데 그 뒤로 토스가 답하지 않는다
  assert.equal((await billing('refund', {}, memberToken())).status, 502);
  assert.equal(sub.status, 'active');
  Object.assign(toss, { net: 'up', onCancel: null });
  assert.equal((await billing('refund', {}, memberToken())).status, 200);
  assert.deepEqual([sub.status, pay.status, toss.cancels], ['canceled', 'partial_refund', 1]);
});

test('해지를 저장하지 못했으면 됐다고 하지 않는다', async () => {
  const sub = subscription({ next_billing_at: day(20) });
  patchFate.subscriptions = 'x';
  assert.equal((await billing('cancel', {}, memberToken())).status, 503);
  assert.equal(sub.cancel_at_period_end, false);
  assert.equal((await billing('cancel', {}, memberToken())).status, 200);
  assert.equal(sub.cancel_at_period_end, true);
});

test('해지를 예약한 회원은 탈퇴할 수 있고, 예약하지 않았으면 먼저 해지하게 한다', async () => {
  const sub = subscription({ next_billing_at: day(20) });
  assert.equal((await withdraw()).status, 409);
  assert.equal(table('users')[0].withdrawn_at, null);
  sub.cancel_at_period_end = true;
  assert.equal((await withdraw()).status, 200);
  assert.ok(table('users')[0].withdrawn_at);
  assert.deepEqual([sub.status, sub.next_billing_at], ['canceled', null]);
});

// ── 결과를 모르는 결제 ────────────────────────────────────

test('정기결제 응답이 한 번 끊겨도 그 자리에서 확인해 한 번만 결제한다', async () => {
  const sub = subscription();
  toss.net = 'lose-once';
  await nightly();
  assert.deepEqual([sub.status, charged(), new Set(toss.asked).size], ['active', 1, 1]);
  assert.deepEqual(table('payments').map(p => p.status), ['paid']);
});

test('결제됐는지 끝내 모르면 실패로 치지 않고, 다음 날 같은 주문을 확인한다 — 두 번 빠지지 않는다', async () => {
  const sub = subscription();
  toss.net = 'lose-all';
  await nightly();
  assert.equal(charged(), 1); // 실제로는 결제됐다
  assert.deepEqual([sub.status, sub.fail_count, sub.next_billing_at], ['active', 0, day(1)]);
  assert.equal(table('payments')[0].fail_reason, UNSETTLED_REASON);
  assert.deepEqual(mailsTo(EMAIL).filter(s => /실패|정지|완료/.test(s)), []);

  toss.net = 'up';
  sub.next_billing_at = day(); // 하루가 지났다
  await nightly();
  assert.equal(charged(), 1);
  assert.deepEqual([sub.status, table('payments').length, table('payments')[0].status], ['active', 1, 'paid']);
  assert.ok(sub.next_billing_at > day(26));
  assert.equal(mailsTo(EMAIL).filter(s => /결제 완료/.test(s)).length, 1);
});

for (const [why, fault] of [
  ['요청이 토스에 닿지 않았으면', { net: 'dead' }],
  ['토스가 오류로 답하고 결제하지 않았으면', { broken: 'before' }],
] as const) {
  test(`${why} 다음 날 새 주문으로 청구한다`, async () => {
    const sub = subscription();
    Object.assign(toss, fault);
    await nightly();
    assert.deepEqual([charged(), sub.status, sub.fail_count], [0, 'active', 0]);
    Object.assign(toss, { net: 'up', broken: null });
    sub.next_billing_at = day(); // 하루가 지났다
    table('payments')[0].created_at = daysAgo(1);
    await nightly();
    assert.deepEqual([charged(), sub.status, table('payments').map(p => p.status)], [1, 'active', ['failed', 'paid']]);
    assert.match(table('payments')[0].fail_reason, /이루어지지 않았습니다/);
  });
}

test('방금 보낸 청구를 아직 찾을 수 없으면 새로 청구하지 않고 기다린다', async () => {
  const sub = subscription({ status: 'past_due', fail_count: 1 });
  payment({ status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null, order_id: 'now', created_at: new Date().toISOString() });
  const r = await billing('change-card', { authKey: 'a', customerKey: 'ck2' }, memberToken());
  assert.equal(r.status, 502);
  assert.deepEqual([charged(), toss.asked.length, sub.status, sub.next_billing_at], [0, 0, 'past_due', day(1)]);
});

test('토스가 매달려 있는 밤에도 크론은 제한 시간 안에 끝난다 — 못 한 청구는 다음 날 먼저 한다', async () => {
  const today = day(); // 아래에서 시계가 몇 분 앞으로 간다. 자정 직전에 돌면 날짜가 바뀐다
  for (let i = 0; i < 5; i++) {
    table('users').push({ id: `u${i}`, email: `u${i}@example.com`, name: '회원' });
    subscription({ id: `s${i}`, user_id: `u${i}`, next_billing_at: day(-i) });
  }
  Object.assign(toss, { net: 'dead', hangMs: 25_000 });
  assert.equal((await nightly()).status, 200);
  assert.deepEqual(table('payments').map(p => p.subscription_id), ['s4', 's3']); // 밀린 지 오래된 것부터
  assert.deepEqual(table('subscriptions').filter(s => s.next_billing_at <= today).map(s => s.id), ['s0', 's1', 's2']);
  assert.ok(table('system_errors').some(e => /3건을 오늘 청구하지 못했습니다/.test(e.message)));
  assert.match(mailsTo('ops@example.com')[0], /확인 필요/);
});

test('토스가 요청마다 끝까지 답하지 않아도 새벽 작업은 함수 제한 시간 300초를 넘기지 않는다', async () => {
  for (let i = 0; i < 3; i++) {
    table('users').push({ id: `u${i}`, email: `u${i}@example.com`, name: '회원' });
    subscription({ id: `s${i}`, user_id: `u${i}` });
  }
  await kimSubscribe();
  kimDue();
  Object.assign(toss, { net: 'dead', hangMs: 60_000 });
  const startedAt = Date.now();
  await nightly();
  assert.ok(Date.now() - startedAt < 280_000, `${Date.now() - startedAt}ms`);
  assert.ok(table('system_errors').some(e => e.area === 'AI 김선생 결제' && /1건을 오늘 청구하지 못했습니다/.test(e.message)));
});

test('결과를 확인 중인 구독에는 결제 예정 안내를 보내지 않는다', async () => {
  subscription();
  toss.net = 'lose-all';
  await nightly(); // 결제일이 내일로 밀렸다
  mails.length = 0;
  await nightly();
  assert.deepEqual(mailsTo(EMAIL), []);
});

test('결제 직후 구독을 못 늘렸어도 다음 날 다시 청구하지 않는다', async () => {
  const sub = subscription();
  const nextDay = day(1);
  patchFate.subscriptions = '.xx'; // 선점은 되고, 결제 뒤의 갱신 두 번이 모두 실패한다
  await nightly();
  assert.deepEqual([charged(), sub.next_billing_at], [1, nextDay]);

  sub.next_billing_at = day();
  await nightly();
  assert.equal(charged(), 1);
  assert.ok(sub.next_billing_at > day(26));
});

test('카드사가 거절하면 예전처럼 다시 시도하다가 세 번째에 정지한다', async () => {
  const sub = subscription();
  toss.decline = '한도초과';
  for (const expected of [['past_due', 1], ['past_due', 2], ['paused', 3]]) {
    await nightly();
    assert.deepEqual([sub.status, sub.fail_count], expected);
    sub.next_billing_at = sub.status === 'paused' ? null : day();
  }
  assert.equal(new Set(table('payments').map(p => p.order_id)).size, 3);
  assert.deepEqual([...new Set(table('payments').map(p => p.fail_reason))], ['한도초과']);
});

test('첫 결제 결과를 모르면 구독을 열지 않고, 다시 신청하면 추가 결제 없이 연다', async () => {
  toss.net = 'lose-all';
  const first = await subscribe();
  assert.equal(first.status, 409);
  assert.match(first.body.error, /확인하는 중/);
  const sub = table('subscriptions')[0];
  assert.equal(sub.status, 'canceled');
  assert.equal((await subscribe()).status, 409); // 토스가 아직 답하지 않는다

  toss.net = 'up';
  const again = await subscribe();
  assert.deepEqual([again.status, again.body.recovered, sub.status, charged()], [200, true, 'active', 1]);
  assert.equal(mailsTo(EMAIL).filter(s => /구독 시작/.test(s)).length, 1);
});

test('다시 신청하러 오지 않아도 밤에 크론이 구독을 연다', async () => {
  toss.net = 'lose-all';
  await subscribe();
  toss.net = 'up';
  table('payments')[0].created_at = new Date(Date.now() - 20 * 60_000).toISOString();
  table('subscriptions')[0].current_period_start = new Date(Date.now() - 21 * 60_000).toISOString();
  await nightly();
  assert.deepEqual([table('subscriptions')[0].status, table('payments')[0].status, charged()], ['active', 'paid', 1]);
});

test('첫 결제가 정말 안 됐으면 잠시 뒤 새로 결제할 수 있다', async () => {
  toss.net = 'dead';
  assert.equal((await subscribe()).status, 409);
  toss.net = 'up';
  assert.equal((await subscribe()).status, 409); // 방금 보낸 청구가 아직 처리 중일 수 있다
  table('payments')[0].created_at = new Date(Date.now() - 5 * 60_000).toISOString();
  table('subscriptions')[0].current_period_start = new Date(Date.now() - 6 * 60_000).toISOString();
  assert.equal((await subscribe()).status, 200);
  assert.deepEqual([charged(), table('subscriptions')[0].status, table('payments').map(p => p.status)], [1, 'active', ['failed', 'paid']]);
});

test('첫 결제가 거절되면 이유를 알려 주고 구독을 열지 않는다', async () => {
  toss.decline = '잔액부족으로 결제에 실패했습니다.';
  const r = await subscribe();
  assert.equal(r.status, 402);
  assert.match(r.body.error, /잔액부족/);
  assert.equal(table('subscriptions')[0].status, 'canceled');
});

test('카드 등록이 거절되면 서버 오류가 아니라 카드사 문구를 보여 준다', async () => {
  toss.issueError = '유효기간이 지난 카드입니다.';
  const r = await subscribe();
  assert.deepEqual([r.status, r.body.error], [400, '유효기간이 지난 카드입니다.']);
  Object.assign(toss, { issueError: null, issueDown: true });
  assert.match((await subscribe()).body.error, /결제되지 않았으니/);
  assert.equal(table('subscriptions').length, 0);
});

test('끝난 구독에서 결제가 확인되면 멋대로 열지 않고 운영자에게 알린다', async () => {
  const sub = subscription({ status: 'canceled', next_billing_at: null, current_period_end: daysAgo(1) });
  payment({ status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null, order_id: 'renewal' });
  toss.approved.set('renewal', { paymentKey: 'pk_r', amount: 54_780, at: daysAgo(1), canceled: 0 });
  await nightly();
  assert.deepEqual([sub.status, table('payments')[0].status], ['canceled', 'paid']);
  assert.ok(table('system_errors').some(e => /환불할지/.test(e.message)));
});

test('이용 중인 구독에 남은 확인 중 결제도 밤에 맞춘다 — 돈과 이용이 어긋날 때만 알린다', async () => {
  const sub = subscription({ next_billing_at: day(29), current_period_start: daysAgo(1) });
  const row = payment({ status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null, order_id: 'first' });

  toss.approved.set('first', { paymentKey: 'pk_f', amount: 54_780, at: daysAgo(1), canceled: 0 });
  await nightly();
  assert.deepEqual([sub.status, row.status, alerts()], ['active', 'paid', []]);

  toss.approved.clear(); // 결제되지 않았는데 이용 중이다
  Object.assign(row, { status: 'failed', fail_reason: UNSETTLED_REASON });
  await nightly();
  assert.match(alerts().at(-1)!, /결제되지 않았는데 이용 중/);

  toss.approved.set('first', { paymentKey: 'pk_f', amount: 54_780, at: daysAgo(1), canceled: 0 });
  Object.assign(row, { status: 'failed', fail_reason: UNSETTLED_REASON });
  sub.current_period_start = daysAgo(20); // 지금 기간은 다른 결제로 열렸다
  await nightly();
  assert.match(alerts().at(-1)!, /환불할지.*first/);
});

test('확인이 필요한 결제는 하나씩 따로 알리고 운영 메일에도 적는다', async () => {
  table('users').push({ id: 'u2', email: 'u2@example.com', name: '다른회원' });
  for (const [id, user_id, order_id] of [['s1', MEMBER, 'order-A'], ['s2', 'u2', 'order-B']]) {
    subscription({ id, user_id, status: 'canceled', next_billing_at: null, current_period_end: daysAgo(1) });
    payment({ subscription_id: id, user_id, order_id, status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null });
    toss.approved.set(order_id, { paymentKey: `pk_${order_id}`, amount: 54_780, at: daysAgo(1), canceled: 0 });
  }
  await nightly();
  assert.deepEqual(table('system_errors').map(e => [e.message.match(/order-./)[0], e.user_id]), [['order-A', MEMBER], ['order-B', 'u2']]);
  const report = mails.filter(m => m.to === 'ops@example.com').at(-1)!;
  assert.match(report.subject, /확인 필요/);
  assert.match(report.html, /2건/);
});

test('토스가 계속 오류를 내면 확인된 실패를 세어 세 번째에 정지한다. 그 전에 먼저 알린다', async () => {
  const sub = subscription();
  toss.broken = 'before';
  const seen: any[] = [];
  for (let night = 0; night < 4; night++) {
    mails.length = 0;
    await nightly();
    seen.push([sub.status, mailsTo(EMAIL).filter(s => /늦어지고|정지/.test(s)).map(s => s.slice(6))]);
    nextDay(sub);
  }
  assert.deepEqual(seen, [
    ['active', []], ['past_due', ['결제가 늦어지고 있습니다']], ['past_due', ['결제가 늦어지고 있습니다']], ['paused', ['구독이 정지됐습니다']],
  ]);
  assert.equal(charged(), 0);
  assert.match(mails.at(-2)!.html, /사유: 결제사 응답을 받지 못했습니다/);
  await nightly(); // 정지된 뒤 남은 확인 중 결제도 닫는다
  assert.deepEqual([...new Set(table('payments').map(p => p.fail_reason))], ['결제가 이루어지지 않았습니다.']);
});

test('토스가 사흘 멈췄다 살아나면 정지하지 않고 결제한다', async () => {
  const sub = subscription();
  for (let night = 0; night < 4; night++) {
    toss.broken = night < 3 ? 'before' : null;
    await nightly();
    if (night < 3) nextDay(sub);
  }
  assert.deepEqual([charged(), sub.status, sub.fail_count], [1, 'active', 0]);
});

test('해지를 예약하고 확인 중이던 결제가 토스에서 취소됐으면, 다시 시도한다는 말 없이 끝낸다', async () => {
  const sub = subscription();
  await whileSilent(nightly);
  await billing('cancel', {}, memberToken());
  const paid = [...toss.approved.values()][0];
  paid.canceled = paid.amount; // 토스에서 취소했는데 웹훅이 오지 않았다
  nextDay(sub);
  mails.length = 0;
  await nightly();
  assert.deepEqual([sub.status, charged(), mailsTo(EMAIL)], ['canceled', 1, []]);
});

test('결과를 확인하는 사이에 해지해도, 결제됐으면 그 한 달은 쓰게 하고 결제되지 않았으면 그대로 끝낸다', async () => {
  const sub = subscription();
  await whileSilent(nightly);
  assert.equal((await billing('cancel', {}, memberToken())).status, 200);
  nextDay(sub);
  await nightly();
  assert.deepEqual([charged(), sub.status, sub.cancel_at_period_end], [1, 'active', true]);
  assert.ok(sub.next_billing_at > day(26));
  assert.match(mails.filter(m => /결제 완료/.test(m.subject))[0].html, /더 결제되지 않습니다/);
  nextDay(sub); // 그 한 달이 끝났다
  table('payments')[0].created_at = daysAgo(30);
  await nightly();
  assert.deepEqual([charged(), sub.status], [1, 'canceled']);

  Object.assign(sub, { status: 'active', cancel_at_period_end: false, next_billing_at: day(), current_period_start: daysAgo(30) });
  toss.net = 'dead';
  await nightly();
  toss.net = 'up';
  await billing('cancel', {}, memberToken());
  nextDay(sub);
  await nightly();
  assert.deepEqual([charged(), sub.status], [1, 'canceled']);
});

test('앞사람을 청구하는 사이에 해지를 예약하면 청구하지 않는다', async () => {
  subscription({ id: 's1', next_billing_at: day(-1) });
  table('users').push({ id: 'u2', email: 'u2@example.com', name: '다른회원' });
  const second = subscription({ id: 's2', user_id: 'u2' });
  toss.onCharge = () => { second.cancel_at_period_end = true; };
  await nightly();
  assert.deepEqual([charged(), second.status], [1, 'active']);
  await nightly();
  assert.deepEqual([charged(), second.status], [1, 'canceled']);
});

test('해지 예약 칸이 비어 있는 구독도 청구한다', async () => {
  const sub = subscription({ cancel_at_period_end: null });
  await nightly();
  assert.deepEqual([charged(), sub.status], [1, 'active']);
});

test('결제 결과를 확인하는 동안에는 이용권·쿠폰·환불을 막는다 — 그 결제가 갈 곳을 잃는다', async () => {
  subscription();
  table('coupons').push({ id: 'c1', code: 'HALF', type: 'percent', value: 50, trial_days: 0, duration_cycles: 1, max_redemptions: null, redeemed_count: 0, expires_at: null, active: true, note: null });
  await whileSilent(nightly);
  for (const [action, body, token] of [
    ['admin-free-grant', { email: EMAIL, days: 30 }, memberToken(true)], ['coupon-redeem', { code: 'HALF' }, memberToken()], ['refund', {}, memberToken()],
  ] as const) {
    const r = await billing(action, body, token);
    assert.deepEqual([action, r.status], [action, 409]);
    assert.match(r.body.error, /확인하는 중/);
  }
});

test('이용이 중지된 회원은 청구하지 않고 끝낸다', async () => {
  const sub = subscription();
  table('users')[0].status = 'rejected';
  await nightly();
  assert.deepEqual([charged(), sub.status, mailsTo(EMAIL)], [0, 'canceled', []]);
});

test('정지된 구독을 새 카드로 결제했는데 기록이 끊겨도 밤에 이어받는다', async () => {
  const sub = subscription({ status: 'paused', fail_count: 3, next_billing_at: null });
  patchFate.subscriptions = '..xx'; // 카드 저장과 선점은 되고, 결제 뒤의 갱신이 실패한다
  assert.equal((await billing('change-card', { authKey: 'a', customerKey: 'ck2' }, memberToken())).status, 200);
  assert.deepEqual([charged(), sub.status], [1, 'past_due']);
  nextDay(sub);
  await nightly();
  assert.deepEqual([charged(), sub.status, sub.fail_count], [1, 'active', 0]);
});

test('정지된 구독의 새 카드가 거절되면 정지 그대로다', async () => {
  const sub = subscription({ status: 'paused', fail_count: 3, next_billing_at: null });
  toss.decline = '한도초과';
  assert.equal((await billing('change-card', { authKey: 'a', customerKey: 'ck2' }, memberToken())).status, 402);
  assert.deepEqual([sub.status, sub.next_billing_at], ['paused', null]);
});

// ── 첫 결제를 확인하는 사이에 생기는 일 ───────────────────

test('첫 결제를 확인하는 사이 탈퇴한 회원의 구독은 열지 않고, 환불하라고 알린다', async () => {
  await whileSilent(subscribe);
  assert.equal((await withdraw()).status, 200);
  table('payments')[0].created_at = new Date(Date.now() - 20 * 60_000).toISOString();
  table('subscriptions')[0].current_period_start = new Date(Date.now() - 21 * 60_000).toISOString();
  await nightly();
  assert.deepEqual([table('subscriptions')[0].status, table('payments')[0].status], ['canceled', 'paid']);
  assert.ok(alerts().some(m => /환불해 주세요/.test(m)));
  assert.match(mails.filter(m => m.to === 'ops@example.com').at(-1)!.html, /처리할 오류/);
});

test('결제를 확인했는데 구독을 못 열었으면, 다시 신청해도 또 결제하지 않는다', async () => {
  await whileSilent(subscribe);
  patchFate.subscriptions = 'x';
  assert.equal((await subscribe()).status, 409);
  const r = await subscribe();
  assert.deepEqual([r.status, r.body.recovered, charged(), table('payments').map(p => p.status)], [200, true, 1, ['paid']]);
});

test('거절된 첫 결제 뒤에 구독을 닫지 못하면 알린다', async () => {
  toss.decline = '한도초과';
  patchFate.subscriptions = 'xx';
  assert.equal((await subscribe()).status, 402);
  assert.match(alerts()[0], /닫지 못했습니다/);
});

test('창을 둘 열고 신청해도 한 번만 결제된다', async () => {
  subscription({ status: 'canceled', next_billing_at: null, current_period_end: daysAgo(60), updated_at: daysAgo(60) });
  // 두 요청이 모두 '끝난 구독'이라고 읽은 뒤에 카드 등록으로 넘어가게 한다
  let arrived = 0, open = () => {};
  const bothRead = new Promise<void>(r => { open = r; });
  toss.onIssue = async () => { if (++arrived === 2) open(); await bothRead; };
  const both = await Promise.all([subscribe(), subscribe()]);
  assert.deepEqual([both.map(r => r.status).sort(), charged()], [[200, 409], 1]);
});

// ── 토스 관리자 화면에서 한 환불 ──────────────────────────

test('이번 달 결제를 토스에서 환불하면 구독도 끝난다. 지난 기간의 결제면 지금 구독은 그대로다', async () => {
  const sub = subscription({ next_billing_at: day(29), current_period_start: daysAgo(1) });
  const old = payment({ order_id: 'old', payment_key: 'pk_o', created_at: daysAgo(31), approved_at: daysAgo(31) });
  const current = payment({ order_id: 'now', payment_key: 'pk_n' });
  await cancelAtToss('old');
  assert.deepEqual([sub.status, old.status, current.status], ['active', 'refunded', 'paid']);
  await cancelAtToss('now');
  assert.deepEqual([sub.status, sub.next_billing_at, current.status], ['canceled', null, 'refunded']);

  Object.assign(sub, { status: 'trial', next_billing_at: day(7), current_period_start: new Date().toISOString() }); // 무료로 다시 시작했다
  await cancelAtToss('now'); // 토스가 같은 웹훅을 또 보냈다
  assert.equal(sub.status, 'trial');
});

test('몇 분 사이에 두 번 결제된 것 가운데 하나를 환불하면, 구독은 남은 결제로 이어진다', async () => {
  const sub = subscription({ next_billing_at: day(29), current_period_start: daysAgo(1) });
  const soon = new Date(Date.parse(daysAgo(1)) - 5 * 60_000).toISOString();
  payment({ order_id: 'twice', payment_key: 'pk_2', created_at: soon, approved_at: soon });
  const kept = payment({ order_id: 'kept', payment_key: 'pk_k' });
  await cancelAtToss('twice');
  assert.deepEqual([sub.status, kept.status], ['active', 'paid']);
  await cancelAtToss('kept');
  assert.equal(sub.status, 'canceled');
});

test('이미 결제한 기간에 겹친 확인 중 결제가 결제된 것으로 밝혀지면 알린다', async () => {
  const sub = subscription({ next_billing_at: day(29), current_period_start: daysAgo(1) });
  payment({ order_id: 'kept', payment_key: 'pk_k' });
  payment({ status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null, order_id: 'twice' });
  toss.approved.set('twice', { paymentKey: 'pk_2', amount: 54_780, at: daysAgo(1), canceled: 0 });
  await nightly();
  assert.equal(sub.status, 'active');
  assert.match(alerts()[0], /환불할지.*twice/);
});

test('정기결제를 확인하는 사이에 토스에서 취소하면 구독도 끝난다 — 다음 날 또 청구하지 않는다', async () => {
  const sub = subscription();
  await whileSilent(nightly);
  await cancelAtToss(table('payments')[0].order_id);
  assert.deepEqual([sub.status, table('payments')[0].status], ['canceled', 'refunded']);
});

test('환불 웹훅을 다 반영하지 못했으면 토스에 다시 보내 달라고 한다', async () => {
  const sub = subscription({ next_billing_at: day(29), current_period_start: daysAgo(1) });
  const pay = payment();
  toss.net = 'dead';
  await assert.doesNotReject(async () => assert.equal((await cancelAtToss('old_0')).status, 500));
  toss.net = 'up';
  for (const which of ['payments', 'subscriptions']) {
    patchFate[which] = 'x';
    assert.equal((await cancelAtToss('old_0')).status, 500);
    assert.equal(sub.status, 'active');
  }
  assert.equal((await cancelAtToss('old_0')).status, 200);
  assert.deepEqual([sub.status, pay.status], ['canceled', 'refunded']);
});

test('실패로 적은 결제가 토스에서 결제됐다고 오면 운영자에게 알린다. 확인 중인 결제는 건드리지 않는다', async () => {
  subscription({ next_billing_at: day(1) });
  const row = payment({ status: 'failed', fail_reason: UNSETTLED_REASON, payment_key: null, order_id: 'x' });
  toss.approved.set('x', { paymentKey: 'pk_x', amount: 54_780, at: daysAgo(1), canceled: 0 });
  const done = () => billing('webhook', { data: { paymentKey: 'pk_x', orderId: 'x', status: 'DONE' } });
  await done();
  assert.deepEqual([row.status, alerts()], ['failed', []]);
  row.fail_reason = '한도초과';
  await done();
  assert.equal(row.status, 'paid');
  assert.match(alerts()[0], /실패로 적은 결제.*주문 x/);
});

test('환불에 실패하고 구독도 되돌리지 못하면 알린다', async () => {
  const sub = subscription({ next_billing_at: day(29) });
  payment();
  toss.net = 'dead';
  patchFate.subscriptions = '.xx'; // 자리 잡기는 되고, 되돌리기가 실패한다
  assert.equal((await billing('refund', {}, memberToken())).status, 502);
  assert.equal(sub.status, 'canceled');
  assert.match(alerts()[0], /되돌려 주세요/);
});

test('결제와 이용 기간의 앞뒤를 시각으로 가린다', () => {
  const sub = { current_period_start: '2026-12-20T04:00:00+09:00' };
  const at = (created_at: string) => paymentVsPeriod(sub, { created_at });
  assert.equal(at('2026-11-20T04:00:00+09:00'), 'before');
  assert.equal(at('2026-12-20T03:57:30+09:00'), 'opened'); // 청구가 2분 반 걸렸다
  assert.equal(at('2026-12-20T04:00:05+09:00'), 'opened');
  assert.equal(at('2026-12-25T04:00:00+09:00'), 'after');
});

// ── 결제 전 고지와 메일 ───────────────────────────────────

test('무료 시작 메일에는 할인액이 아니라 무료 일수를 적는다', async () => {
  table('coupons').push({ id: 'c7', code: 'T7', type: 'amount_monthly', value: 10_000, trial_days: 7, duration_cycles: null, max_redemptions: null, redeemed_count: 0, expires_at: null, active: true, note: null });
  const r = await subscribe({ couponCode: 'T7' });
  assert.equal(r.body.status, 'trial');
  assert.deepEqual(mailsTo(EMAIL), ['[훈프로] 무료 이용 시작 (7일)']);
  assert.equal(table('coupon_redemptions').length, 1);
});

test('60일 무료로 시작한 사람에게도 첫 결제 전에 한 번 알린다', async () => {
  subscription({ status: 'trial', plan_id: 'yearly', next_billing_at: day(6) });
  // 가입하던 날 보낸 시작 메일 — 결제일과 금액이 적혀 있어 같은 열쇠로 기록돼 있다
  table('email_log').push({ user_id: MEMBER, kind: 'billing-notice', ref: day(6), ok: true, sent_at: daysAgo(54) });
  await nightly();
  await nightly(); // 다음 날 또 돌아도 한 번만
  const sent = mails.filter(m => m.to === EMAIL);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /무료 이용 종료 · 첫 결제 예정/);
  assert.match(sent[0].html, /547,800원/);
});

test('7일 무료는 시작 메일이 곧 고지다 — 다시 보내지 않는다', async () => {
  subscription({ status: 'trial', next_billing_at: day(6) });
  table('email_log').push({ user_id: MEMBER, kind: 'billing-notice', ref: day(6), ok: true, sent_at: daysAgo(1) });
  await nightly();
  assert.deepEqual(mailsTo(EMAIL), []);
});

test('정기결제 고지는 예전처럼 한 번 나간다', async () => {
  subscription({ next_billing_at: day(7) });
  await nightly();
  await nightly();
  assert.deepEqual(mailsTo(EMAIL), [`[훈프로] ${day(7)} 정기결제 예정 안내`]);
});

// ── 무료 이용권 ───────────────────────────────────────────

test('옛 카드가 남은 회원에게 준 이용권도 삭제할 수 있다', async () => {
  const sub = subscription({ status: 'canceled', next_billing_at: null, current_period_end: daysAgo(60) });
  assert.equal((await billing('admin-free-grant', { email: EMAIL, days: 30 }, memberToken(true))).status, 200);
  assert.deepEqual([sub.status, sub.billing_key_enc], ['trial', null]);
  const r = await billing('admin-free-grant-delete', { id: table('free_grants')[0].id }, memberToken(true));
  assert.deepEqual([r.status, r.body.reverted, sub.status], [200, true, 'canceled']);
});

test('카드 없이 쓰는 사람은 카드를 등록해야 해지를 취소할 수 있다', async () => {
  const sub = subscription({ status: 'trial', billing_key_enc: null, cancel_at_period_end: true, next_billing_at: day(20) });
  const r = await billing('resume', {}, memberToken());
  assert.equal(r.status, 400);
  assert.match(r.body.error, /카드/);
  sub.billing_key_enc = sealedKey();
  assert.equal((await billing('resume', {}, memberToken())).status, 200);
  assert.equal(sub.cancel_at_period_end, false);
});

// ── AI 김선생 ─────────────────────────────────────────────

const WS = '22222222-2222-4222-8222-222222222222';
const TEACHER = 'teacher@example.com';
async function kim(action: string, body: Row = {}, purpose: 'checkout' | 'manage' = 'manage') {
  const ticket = await signAikimTicket({ ws: WS, purpose, plan: 'pro', email: TEACHER, name: null }, process.env.AIKIM_BILLING_SECRET!);
  return await billing(`aikim-${action}`, { ticket, ...body });
}
const kimSubscribe = () => kim('subscribe', { authKey: 'a', customerKey: 'c', plan: 'pro' }, 'checkout');
const kimSub = () => table('aikim_subscriptions')[0];
const applied = () => notices.filter(n => n.op === 'apply').map(n => `${n.plan}/${n.event}`);
/** 결제일이 된 구독으로 만든다 */
function kimDue() {
  Object.assign(kimSub(), { next_billing_at: day(), current_period_start: daysAgo(30), current_period_end: kstMidnight(day()) });
  for (const p of table('aikim_payments')) p.created_at = daysAgo(30);
}

test('AI 김선생: 결제하면 요금제를 켜라고 알린다', async () => {
  const r = await kimSubscribe();
  assert.deepEqual([r.status, r.body.synced, kimSub().status, charged()], [200, true, 'active', 1]);
  assert.deepEqual(applied(), ['pro/subscribe']);
  await nightly();
  assert.equal(notices.length, 1); // 이미 아는 것을 또 보내지 않는다
});

test('AI 김선생: 첫 결제가 거절되면 아무것도 알리지 않는다 — 운영자가 준 요금제를 건드리지 않게', async () => {
  toss.decline = '한도초과';
  assert.equal((await kimSubscribe()).status, 402);
  await nightly();
  assert.deepEqual(applied(), []);
});

test('AI 김선생: 첫 결제 결과를 모르면 막아 두고, 다시 오면 추가 결제 없이 연다', async () => {
  toss.net = 'lose-all';
  assert.equal((await kimSubscribe()).status, 409);
  toss.net = 'up';
  const r = await kimSubscribe();
  assert.deepEqual([r.status, r.body.recovered, kimSub().status, charged()], [200, true, 'active', 1]);
  assert.equal(kimSub().next_billing_at, String(kimSub().current_period_end).slice(0, 10));
  assert.deepEqual(applied(), ['pro/subscribe']);
});

test('AI 김선생: 정기결제 결과를 모르면 다음 날 같은 주문을 확인한다', async () => {
  await kimSubscribe();
  kimDue();
  toss.net = 'lose-all';
  await nightly();
  assert.deepEqual([charged(), kimSub().status, kimSub().fail_count], [2, 'active', 0]);
  mails.length = 0;
  await nightly(); // 결제일이 내일로 밀렸다. 확인 중이므로 '결제 예정'이라고 하지 않는다
  assert.deepEqual(mailsTo(TEACHER), []);
  toss.net = 'up';
  kimSub().next_billing_at = day();
  await nightly();
  assert.deepEqual([charged(), kimSub().status], [2, 'active']);
  assert.ok(kimSub().next_billing_at > day(26));
  assert.equal(applied().at(-1), 'pro/renew');
});

test('AI 김선생: 결제를 확인했는데 구독을 못 열었으면, 다시 신청해도 또 결제하지 않는다', async () => {
  await whileSilent(kimSubscribe);
  patchFate.aikim_subscriptions = 'x';
  assert.equal((await kimSubscribe()).status, 409);
  const r = await kimSubscribe();
  assert.deepEqual([r.status, r.body.recovered, charged(), table('aikim_payments').map(p => p.status)], [200, true, 1, ['paid']]);
});

test('AI 김선생: 첫 결제를 확인하는 사이 작업공간이 사라졌으면 열지 않고 환불하라고 알린다', async () => {
  await whileSilent(kimSubscribe);
  Object.assign(aikim, { status: 404, body: { error: 'not_found' } });
  table('aikim_payments')[0].created_at = new Date(Date.now() - 20 * 60_000).toISOString();
  kimSub().current_period_start = new Date(Date.now() - 21 * 60_000).toISOString();
  await nightly();
  assert.deepEqual([kimSub().status, table('aikim_payments')[0].status], ['canceled', 'paid']);
  assert.ok(alerts().some(m => /사라진 작업공간.*환불해 주세요/.test(m)));
});

test('AI 김선생: 환불해야 하는 결제가 있는데 다시 신청하면 또 결제하지 않는다', async () => {
  await whileSilent(kimSubscribe);
  Object.assign(aikim, { status: 404, body: { error: 'not_found' } });
  const r = await kimSubscribe();
  assert.equal(r.status, 409);
  assert.match(r.body.error, /환불/);
  assert.equal(charged(), 1);
});

test('AI 김선생: 배포 사고로 404가 나온 것이면 작업공간이 사라졌다고 보지 않는다', async () => {
  await whileSilent(kimSubscribe);
  Object.assign(aikim, { status: 404, body: {} });
  assert.deepEqual([(await kimSubscribe()).body.recovered, charged(), kimSub().status], [true, 1, 'active']);
});

test('AI 김선생: 결과를 확인하는 사이에 해지해도 결제된 한 달은 쓰게 하고, 해지 예약이라고 알린다', async () => {
  await kimSubscribe();
  kimDue();
  await whileSilent(nightly);
  assert.equal((await kim('cancel')).status, 200);
  nextDay(kimSub(), 'aikim_payments');
  await nightly();
  assert.deepEqual([charged(), kimSub().status, kimSub().cancel_at_period_end], [2, 'active', true]);
  assert.ok(kimSub().next_billing_at > day(26));
  assert.equal(applied().at(-1), 'pro/cancel-scheduled');
});

test('AI 김선생: 결과를 확인하는 사이에 요금제를 되돌리면 다음 결제부터 되돌린 요금제다', async () => {
  await kimSubscribe();
  await kim('change-plan', { plan: 'lite' });
  kimDue();
  await whileSilent(nightly); // 라이트로 결제됐다
  await kim('change-plan', { plan: 'pro' });
  nextDay(kimSub(), 'aikim_payments');
  await nightly();
  assert.deepEqual([charged(), kimSub().plan, kimSub().next_plan], [2, 'lite', 'pro']);
});

test('AI 김선생: 토스가 계속 오류를 내면 세 번째에 정지하고 무료로 내리라고 알린다', async () => {
  await kimSubscribe();
  kimDue();
  toss.broken = 'before';
  for (let night = 0; night < 4; night++) { await nightly(); nextDay(kimSub(), 'aikim_payments'); }
  assert.deepEqual([charged(), kimSub().status, applied().at(-1)], [1, 'paused', 'free/paused']);
});

test('AI 김선생: 환불하다 통신이 끊겨도 구독이 남고 다시 할 수 있다', async () => {
  await kimSubscribe();
  aikim.body = { count: 0 };
  toss.net = 'dead';
  assert.equal((await kim('refund')).status, 502);
  assert.equal(kimSub().status, 'active');
  toss.net = 'up';
  assert.equal((await kim('refund')).status, 200);
  assert.deepEqual([kimSub().status, toss.cancels], ['canceled', 1]);
});

test('AI 김선생: 토스 관리자 화면에서 취소하면 구독도 끝나고 다음 달에 청구되지 않는다', async () => {
  await kimSubscribe();
  await cancelAtToss(table('aikim_payments')[0].order_id);
  assert.deepEqual([table('aikim_payments')[0].status, kimSub().status, kimSub().next_billing_at], ['refunded', 'canceled', null]);
  assert.equal(applied().at(-1), 'free/refund');
});

test('AI 김선생: 지난달 결제를 취소하면 지금 구독은 그대로다', async () => {
  await kimSubscribe();
  const first = table('aikim_payments')[0].order_id;
  kimDue();
  await nightly();
  assert.equal(charged(), 2);
  await cancelAtToss(first);
  assert.deepEqual([table('aikim_payments')[0].status, kimSub().status], ['refunded', 'active']);
});

test('AI 김선생: 몇 분 사이에 두 번 결제된 것 가운데 하나를 환불하면, 구독은 남은 결제로 이어진다', async () => {
  await kimSubscribe();
  const kept = table('aikim_payments')[0];
  table('aikim_payments').push({ ...kept, id: 'dup', order_id: 'dup', payment_key: 'pk_dup', created_at: new Date(Date.parse(kept.created_at) - 5 * 60_000).toISOString() });
  toss.approved.set('dup', { paymentKey: 'pk_dup', amount: kept.amount, at: kept.created_at, canceled: 0 });
  await cancelAtToss('dup');
  assert.deepEqual([kimSub().status, kept.status, applied()], ['active', 'paid', ['pro/subscribe']]);
});

test('AI 김선생: 토스에서 추가 크레딧을 취소하면 크레딧을 회수하고 환불로 적는다', async () => {
  await kimSubscribe();
  const order = { id: 'co', order_id: 'hpc_1', workspace_id: WS, pack: 'c100', credits: 100, amount: 9_790, status: 'granted', payment_key: 'pk_c', paid_at: daysAgo(1), grant_attempts: 1, revoked_at: null, refund_from: null, email: TEACHER, updated_at: daysAgo(1) };
  table('aikim_credit_orders').push(order);
  toss.approved.set('hpc_1', { paymentKey: 'pk_c', amount: 9_790, at: daysAgo(1), canceled: 0 });
  aikim.body = { ok: true, result: 'revoked' };
  assert.equal((await cancelAtToss('hpc_1')).status, 200);
  assert.deepEqual([order.status, notices.at(-1)!.op], ['refunded', 'credits_revoke']);

  // 이미 쓴 크레딧이면 회수는 못 하지만 돈은 돌려줬으므로 환불로 적고 운영자에게 알린다
  Object.assign(order, { status: 'granted', revoked_at: null });
  Object.assign(aikim, { status: 409, body: { error: 'used' } });
  assert.equal((await cancelAtToss('hpc_1')).status, 200);
  assert.equal(order.status, 'refunded');
  assert.ok(table('system_errors').some(e => /회수하지 못했습니다/.test(e.message)));

  // AI 김선생이 답하지 않으면 토스에 웹훅을 다시 보내 달라고 한다
  Object.assign(order, { status: 'granted', revoked_at: null });
  Object.assign(aikim, { status: 500, body: {} });
  assert.equal((await cancelAtToss('hpc_1')).status, 500);
  assert.equal(order.status, 'granted');
});

test('AI 김선생: 알리기 전에 함수가 끊긴 상태도 밤에 다시 알린다 — 해지 예약은 해지 예약이라고', async () => {
  await kimSubscribe();
  Object.assign(kimSub(), { cancel_at_period_end: true, updated_at: new Date(Date.now() + 1000).toISOString() });
  await nightly();
  assert.equal(applied().at(-1), 'pro/cancel-scheduled');
});

test('AI 김선생: 요금제만 바꾸면 알릴 것이 없다', async () => {
  await kimSubscribe();
  assert.equal((await kim('change-plan', { plan: 'lite' })).status, 200);
  await nightly();
  assert.deepEqual(applied(), ['pro/subscribe']);
});

test('AI 김선생 결제가 실패한 날은 운영 메일에 확인 필요라고 나간다', async () => {
  await kimSubscribe();
  kimDue();
  toss.decline = '한도초과';
  await nightly();
  const report = mails.filter(m => m.to === 'ops@example.com').at(-1)!;
  assert.match(report.subject, /확인 필요/);
  assert.match(report.html, /AI 김선생/);
});
