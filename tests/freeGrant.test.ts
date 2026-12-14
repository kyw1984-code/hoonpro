import test from 'node:test';
import assert from 'node:assert/strict';
import { planFreeGrant, grantDaysProblem, FREE_GRANT_MAX_DAYS } from '../src/lib/freeGrant.ts';

const TODAY = '2026-12-14';

test('구독이 없으면 오늘부터 N일짜리 무료 구독을 연다', () => {
  assert.deepEqual(planFreeGrant(null, 60, TODAY), { mode: 'create', endDate: '2027-02-12' });
});

test('해지·정지된 구독도 새로 연다 — 이용이 끊긴 상태라 늘릴 기간이 없다', () => {
  for (const status of ['canceled', 'paused']) {
    assert.deepEqual(planFreeGrant({ status, periodEndDate: '2026-11-01' }, 30, TODAY), { mode: 'create', endDate: '2027-01-13' }, status);
  }
});

test('구독 중이면 종료일과 결제일을 N일 미룬다', () => {
  assert.deepEqual(
    planFreeGrant({ status: 'active', periodEndDate: '2027-01-05', next_billing_at: '2027-01-05' }, 60, TODAY),
    { mode: 'extend', endDate: '2027-03-06', nextBillingAt: '2027-03-06', beforeEndDate: '2027-01-05' },
  );
});

test('종료일이 이미 지났으면 오늘부터 센다 — 지난 날부터 세면 받은 것보다 짧아진다', () => {
  const r = planFreeGrant({ status: 'trial', periodEndDate: '2026-12-10', next_billing_at: '2026-12-10' }, 10, TODAY);
  assert.deepEqual(r, { mode: 'extend', endDate: '2026-12-24', nextBillingAt: '2026-12-24', beforeEndDate: '2026-12-10' });
});

test('결제 실패 재시도 중인 구독은 받지 않는다', () => {
  assert.ok('problem' in planFreeGrant({ status: 'past_due', periodEndDate: '2027-01-01', next_billing_at: '2026-12-15' }, 60, TODAY));
});

test('일수 검사', () => {
  assert.equal(grantDaysProblem(60), null);
  assert.notEqual(grantDaysProblem(0), null);
  assert.notEqual(grantDaysProblem(1.5), null);
  assert.notEqual(grantDaysProblem('abc'), null);
  assert.notEqual(grantDaysProblem(FREE_GRANT_MAX_DAYS + 1), null);
  assert.ok('problem' in planFreeGrant(null, 0, TODAY));
});

// ── 삭제 (되돌리기) ──
import { planFreeGrantRevoke } from '../src/lib/freeGrant.ts';

const extendGrant = { days: 60, mode: 'extend', before_end: '2027-02-27', before_next_billing: '2027-02-27', after_end: '2027-04-28' };

test('삭제: 연장한 이용권은 종료일·결제일을 연장 전으로 되돌린다', () => {
  assert.deepEqual(
    planFreeGrantRevoke(extendGrant, { status: 'active', periodEndDate: '2027-04-28', next_billing_at: '2027-04-28' }, true),
    { mode: 'extend', endDate: '2027-02-27', nextBillingAt: '2027-02-27' },
  );
});

test('삭제: 연장 전 결제일 기록이 없는 옛 기록은 일수만큼 당긴다', () => {
  const { before_next_billing: _, ...old } = extendGrant;
  assert.deepEqual(
    planFreeGrantRevoke(old, { status: 'active', periodEndDate: '2027-04-28', next_billing_at: '2027-04-28' }, true),
    { mode: 'extend', endDate: '2027-02-27', nextBillingAt: '2027-02-27' },
  );
});

test('삭제: 최근 것이 아니거나 그 사이 종료일이 바뀌었으면 되돌리지 않는다', () => {
  const sub = { status: 'active', periodEndDate: '2027-04-28', next_billing_at: '2027-04-28' };
  assert.ok('problem' in planFreeGrantRevoke(extendGrant, sub, false));
  assert.ok('problem' in planFreeGrantRevoke(extendGrant, { ...sub, periodEndDate: '2027-05-28' }, true));
  assert.ok('problem' in planFreeGrantRevoke(extendGrant, { ...sub, status: 'canceled' }, true));
});

test('삭제: 새로 연 이용권은 구독을 끝낸다 — 단 카드를 등록했으면 끊지 않는다', () => {
  const grant = { days: 60, mode: 'create', after_end: '2027-02-12' };
  const sub = { status: 'trial', periodEndDate: '2027-02-12', next_billing_at: '2027-02-12' };
  assert.deepEqual(planFreeGrantRevoke(grant, sub, true), { mode: 'end' });
  assert.ok('problem' in planFreeGrantRevoke(grant, { ...sub, hasCard: true }, true));
});
