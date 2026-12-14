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
