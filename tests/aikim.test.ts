import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { AIKIM_PLANS, aikimAccess, aikimRefundDecision } from '../src/lib/aikim.ts';
import { safeReturnUrl, signAikimNotice, signAikimTicket, verifyAikimNotice, verifyAikimTicket } from '../src/lib/aikimToken.ts';
import { withVat } from '../src/lib/vat.ts';

const SECRET = 'x'.repeat(40);
const WS = '0f6c1a2e-1111-4a5b-9c3d-222233334444';

test('요금: 부가세 별도 — 카드에는 라이트 16,390원, 프로 42,900원', () => {
  assert.equal(withVat(AIKIM_PLANS.lite.price).total, 16_390);
  assert.equal(withVat(AIKIM_PLANS.pro.price).total, 42_900);
});

test('표: 서명한 그대로 읽힌다', async () => {
  const token = await signAikimTicket({ ws: WS, purpose: 'checkout', plan: 'pro', email: 'a@b.co', name: '김', ret: 'https://aikim.app/app/settings' }, SECRET);
  const t = await verifyAikimTicket(token, SECRET);
  assert.deepEqual(t, { ws: WS, purpose: 'checkout', plan: 'pro', pack: null, email: 'a@b.co', name: '김', ret: 'https://aikim.app/app/settings' });
});

test('표: 다른 비밀값·만료·반대 방향 서명은 통과하지 못한다', async () => {
  const token = await signAikimTicket({ ws: WS, purpose: 'manage', plan: null, email: 'a@b.co', name: null }, SECRET);
  assert.equal(await verifyAikimTicket(token, 'y'.repeat(40)), null);

  const expired = await signAikimTicket({ ws: WS, purpose: 'manage', plan: null, email: 'a@b.co', name: null }, SECRET, -10);
  assert.equal(await verifyAikimTicket(expired, SECRET), null);

  // 훈프로가 보내는 알림 서명을 표로 되돌려 써도 안 된다 (iss·aud가 다르다)
  const notice = await signAikimNotice({ op: 'usage', ws: WS, since: new Date().toISOString() }, SECRET);
  assert.equal(await verifyAikimTicket(notice, SECRET), null);
  // 그 반대도
  assert.equal(await verifyAikimNotice(token, SECRET), null);

  // 알고리즘을 바꿔 낀 서명도 받지 않는다
  const forged = await new SignJWT({ ws: WS, purpose: 'manage', email: 'a@b.co' })
    .setProtectedHeader({ alg: 'HS512' }).setIssuer('aikim').setAudience('hoonpro-billing').setExpirationTime('5m')
    .sign(new TextEncoder().encode(SECRET));
  assert.equal(await verifyAikimTicket(forged, SECRET), null);
});

test('표: 이상한 워크스페이스·이메일은 거절', async () => {
  const bad = await signAikimTicket({ ws: 'not-a-uuid', purpose: 'manage', plan: null, email: 'a@b.co', name: null }, SECRET);
  assert.equal(await verifyAikimTicket(bad, SECRET), null);
  const noMail = await signAikimTicket({ ws: WS, purpose: 'manage', plan: null, email: 'nope', name: null }, SECRET);
  assert.equal(await verifyAikimTicket(noMail, SECRET), null);
});

test('돌아갈 주소는 AI 김선생 안쪽만', () => {
  assert.equal(safeReturnUrl('https://aikim.app/app/studio'), 'https://aikim.app/app/studio');
  assert.equal(safeReturnUrl('https://www.aikim.app/x'), 'https://www.aikim.app/x');
  assert.equal(safeReturnUrl('/app/settings'), 'https://aikim.app/app/settings');
  assert.equal(safeReturnUrl('https://evil.example/aikim.app'), 'https://aikim.app/app/settings?section=account');
  assert.equal(safeReturnUrl('javascript:alert(1)'), 'https://aikim.app/app/settings?section=account');
});

test('알림: 이용 상태 — 구독 중은 결제 기간까지, 재시도 중은 재시도 다음 날까지, 정지·해지는 무료', () => {
  assert.deepEqual(
    aikimAccess({ status: 'active', plan: 'pro', current_period_end: '2027-01-21T00:00:00+09:00', next_billing_at: '2027-01-21' }),
    { status: 'active', plan: 'pro', periodEnd: '2027-01-21T00:00:00+09:00' },
  );
  assert.deepEqual(
    aikimAccess({ status: 'past_due', plan: 'lite', current_period_end: '2027-01-21T00:00:00+09:00', next_billing_at: '2027-01-23' }),
    { status: 'active', plan: 'lite', periodEnd: '2027-01-24T00:00:00+09:00' },
  );
  for (const status of ['paused', 'canceled']) {
    assert.deepEqual(aikimAccess({ status, plan: 'pro', current_period_end: null }), { status: 'canceled', plan: 'free', periodEnd: null });
  }
});

test('환불: 7일 이내 미사용만 전액, 확인 못 하면 쓴 것으로 본다, 한 번만', () => {
  const now = Date.parse('2026-12-21T00:00:00Z');
  const approvedAt = '2026-12-18T00:00:00Z';
  assert.deepEqual(aikimRefundDecision({ approvedAt, usedCount: 0, alreadyRefunded: false, now }), { refund: true });
  assert.equal(aikimRefundDecision({ approvedAt, usedCount: 3, alreadyRefunded: false, now }).refund, false);
  assert.equal(aikimRefundDecision({ approvedAt, usedCount: null, alreadyRefunded: false, now }).refund, false);
  assert.equal(aikimRefundDecision({ approvedAt: '2026-12-10T00:00:00Z', usedCount: 0, alreadyRefunded: false, now }).refund, false);
  assert.equal(aikimRefundDecision({ approvedAt, usedCount: 0, alreadyRefunded: true, now }).refund, false);
  assert.equal(aikimRefundDecision({ approvedAt: null, usedCount: 0, alreadyRefunded: false, now }).refund, false);
});
