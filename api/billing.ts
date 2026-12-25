import { readPublicKey } from '../src/lib/extReadSign.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import { isOwnReferral, referralNote, referrerIdFromNote } from '../src/lib/referral.js';
import { applyDiscounts, trialDaysOf, referralRewardAmount, stillDiscounted, LIVE_COUPON_STATUSES, planExistingRedeem, couponBenefitLabel } from '../src/lib/coupon.js';
import { parseLimits } from '../src/lib/featureLimits.js';
import { planFreeGrant, planFreeGrantRevoke } from '../src/lib/freeGrant.js';
import {
  AIKIM_PLANS, AIKIM_SITE, AIKIM_RETRY_DAYS, AIKIM_MAX_FAIL, aikimAccess, aikimRefundDecision, isAikimPlan,
  AIKIM_CREDIT_PACKS, AIKIM_CREDIT_NEED_PLAN, AIKIM_CREDIT_REFUND_TEXT, AIKIM_CREDIT_VALID_TEXT,
  aikimCanBuyCredits, aikimCreditRefundDecision, isAikimPack, type AikimPackId, type AikimReply,
} from '../src/lib/aikim.js';
import { verifyAikimTicket, signAikimNotice, type AikimNotice, type AikimTicket } from '../src/lib/aikimToken.js';
import {
  deliverCreditOrder, payCreditOrder, refundCreditOrder, resumeCreditRefund, settleCreditCharge,
  type CreditDeps, type CreditOrder,
} from '../src/lib/aikimCreditFlow.js';
import {
  UNSETTLED_REASON, NOTICE_AGAIN, isFirstAttempt, isUnsettled, noticeStillCounts, paymentVsPeriod, pendingPayment,
  periodFloor,
} from '../src/lib/billingSafety.js';
import { selectPaged } from '../src/lib/chunkedIn.js';
import { withVat } from '../src/lib/vat.js';
import { runCron } from '../src/lib/cronHeartbeat.js';
import { emailFrom } from '../src/lib/emailFrom.js';
import { wrapEmail as wrapEmailBase, type EmailBrand } from '../src/lib/emailTemplate.js';
import { sendAdminSms, paymentSmsText, adminSmsRecipients } from '../src/lib/adminSms.js';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';

// 결제 메일은 문의처가 다르다 — 틀은 공용, 바닥글만 바꾼다
const wrapEmail = (heading: string, bodyHtml: string) =>
  wrapEmailBase(heading, bodyHtml, '본 메일은 발신 전용입니다. 결제 관련 문의는 서비스 내 [구독 관리]에서 확인해주세요.');

// 구독 결제 통합 엔드포인트 (서버리스 함수 1개로 통합 — Vercel 함수 한도 대응)
//   subscribe        카드 등록(빌링키 발급) + 첫 결제 → 구독 활성화
//   plans            공개 요금표 (로그인 전 랜딩용)
//   status           내 구독 상태 + 결제 이력
//   coupon-validate  쿠폰 코드 검증 (CI 기준 1인 1회)
//   coupon-redeem    이미 구독 중인 사람의 쿠폰 등록 — 기간 연장 / 다음 결제부터 할인
//   cancel / resume  기간 만료 해지 예약 / 예약 취소
//   change-card      카드 변경 (정지 상태면 즉시 재결제 시도)
//   refund           환불 — 7일 이내 미사용 전액, 그 외 잔여 기간 일할
//   webhook          토스 결제 상태 변경 수신 (paymentKey 재조회로 검증)
//   charge-due       크론 — 결제일 청구 + D+1/D+3 재시도 + 7일 전 사전 고지
//   aikim-*          AI 김선생(aikim.app) 구독 — 결제 화면은 훈프로, 이용권은 AI 김선생 (로그인 대신 서명된 표)
//   aikim-credits-*  AI 김선생 추가 크레딧 — 주문 만들기(order) / 등록 카드로 한 번 결제(pay) / 주문별 환불(refund)
//   admin-*          관리자 — 쿠폰 관리 · 적용 내역 / 무료 이용권 부여 / 구독 현황

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_KEY!
);

const TOSS_API = 'https://api.tosspayments.com';
const DEFAULT_PLAN_ID = 'yearly'; // 쿠폰 미리보기 기본값 — 연간 결제 유도
const RETRY_SCHEDULE_DAYS = [1, 2]; // 실패 1회차 → D+1, 2회차 → 추가 2일(D+3)
const MAX_FAIL = 3;

// 해지 사유 — 프론트 선택지와 동일한 값만 저장한다 (자유 입력은 reasonDetail로 분리)
const CANCEL_REASONS = ['price', 'not-using', 'missing-feature', 'quality', 'temporary', 'other'];

// 청구 주기 — 월간 1개월 / 연간 12개월, 일할 환불 기준일도 주기에 따름
/** 친구 추천 보상 — 추천인이 다음 결제에서 받는 할인율 (친구가 받는 것과 같다) */
const REFERRAL_REWARD_PERCENT = 10;

function planMonths(plan: { interval?: string }): number {
  return plan?.interval === 'year' ? 12 : 1;
}

// ── 공통 유틸 ─────────────────────────────────────────────

function tossHeaders(): Record<string, string> {
  const secret = process.env.TOSS_SECRET_KEY || '';
  return {
    Authorization: `Basic ${Buffer.from(`${secret}:`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
}

// 빌링키 암호화 (AES-256-GCM) — 카드번호는 토스가 보관하고 서버에는 빌링키만 암호화 저장
//
// 주의: 이 값이 바뀌면 이미 저장된 결제키를 하나도 못 읽는다. 복구할 방법이
// 없고 구독자가 카드를 다시 등록해야 한다. 실제 결제가 시작된 뒤로는 절대
// 바꾸지 않는다. BILLING_ENC_KEY를 안 정해 두면 JWT_SECRET으로 떨어지는데,
// 그 상태에서 JWT_SECRET을 돌리면 같은 사고가 난다. 결제를 열기 전에
// BILLING_ENC_KEY를 따로 정해 두는 편이 안전하다.
function encKey(): Buffer {
  const secret = process.env.BILLING_ENC_KEY || process.env.JWT_SECRET!;
  return crypto.createHash('sha256').update(secret).digest();
}

function encryptBillingKey(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data.toString('hex')}`;
}

function decryptBillingKey(enc: string): string {
  // 형식부터 본다. 예전 평문이 섞여 있으면 split 결과가 모자라 Buffer.from이
  // 알아보기 어려운 TypeError를 던진다. 로그에 그 메시지만 남으면 원인을
  // 찾는 데 한참 걸리므로, 무엇이 잘못됐는지 한국어로 밝힌다.
  // 값 자체는 절대 로그에 남기지 않는다 — 이걸로 결제가 일어난다.
  const parts = String(enc ?? '').split(':');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('저장된 결제키의 형식이 올바르지 않습니다. 카드를 다시 등록해야 합니다.');
  }
  const [ivHex, tagHex, dataHex] = parts;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    // 인증 태그가 안 맞는다 = 암호화 키가 바뀌었거나 값이 손상됐다
    throw new Error('저장된 결제키를 읽지 못했습니다. 암호화 키가 바뀌었을 수 있습니다.');
  }
}

// 결제일 계산은 한국 시간 기준
function kstNow(): Date {
  return new Date(Date.now() + 9 * 3600 * 1000);
}

function kstToday(): string {
  return kstNow().toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// +N개월 (말일 보정: 1/31 → 2/28)
function addMonths(dateStr: string, months: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString().slice(0, 10);
}

function newOrderId(): string {
  return `hp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function verifyAuth(req: VercelRequest): { userId: string; email: string; name: string; isAdmin: boolean } | null {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(auth.slice(7), process.env.JWT_SECRET!) as any;
  } catch {
    return null;
  }
}

// 브랜드 이메일 템플릿 (api/auth/login.ts · api/auth/signup.ts와 동일 디자인)

// 본문 안에서 쓰는 버튼 (구독 관리로 유도)
function emailButton(label: string, href = 'https://hoonproai.com'): string {
  return `<div style="margin:20px 0 4px;"><a href="${href}" style="display:inline-block;padding:11px 20px;border-radius:10px;background:linear-gradient(135deg,#7cf5ff,#8b7bff);color:#0a0f1f;font-weight:700;font-size:13.5px;text-decoration:none;">${label}</a></div>`;
}

// 이메일 발송 (Resend) — 키가 없으면 조용히 스킵 (개발 환경)
/** 발송 기록 한 줄. 실패해도 본래 작업을 막지 않는다 */
async function recordEmail(
  row: { userId?: string | null; to: string; kind: string; subject: string; ref?: string | null; ok: boolean; error?: string | null; providerId?: string | null },
): Promise<void> {
  try {
    await supabase.from('email_log').insert({
      user_id: row.userId ?? null,
      to_email: row.to,
      kind: row.kind,
      subject: row.subject.slice(0, 300),
      ref: row.ref ?? null,
      ok: row.ok,
      error: row.error ? String(row.error).slice(0, 500) : null,
      provider_id: row.providerId ?? null,
    });
  } catch { /* 기록 실패가 결제 흐름을 막지 않도록 */ }
}

/**
 * 메일 발송.
 *
 * 예전에는 응답을 보지 않았다. fetch는 400이나 500을 받아도 예외를 던지지
 * 않으므로, 메일 발송사가 거부해도 성공처럼 지나갔다. 게다가 catch가 비어
 * 있어 예외까지 삼켰다. 약관에 "이메일로 고지한다"고 적어 둔 이상 보냈는지
 * 못 보냈는지는 알아야 한다.
 *
 * 보낸 결과를 email_log에 남긴다. 고객이 "고지 못 받았다"고 할 때 확인할
 * 근거이자, 놓친 고지를 다시 보낼 때 중복을 막는 열쇠다.
 */
async function sendEmail(
  to: string,
  subject: string,
  html: string,
  log?: { userId?: string | null; kind?: string; ref?: string | null },
): Promise<boolean> {
  const kind = log?.kind ?? 'etc';
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) {
    const why = !key ? 'RESEND_API_KEY가 없습니다' : '받는 주소가 없습니다';
    await recordEmail({ userId: log?.userId, to: to || '(없음)', kind, subject, ref: log?.ref, ok: false, error: why });
    if (!key) await logSystemError('메일', `메일을 보내지 못했습니다: ${why}`, { severity: 'error' });
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: emailFrom(),
        to: [to],
        subject,
        html,
      }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const why = `${res.status} ${body?.message ?? body?.name ?? ''}`.trim();
      await recordEmail({ userId: log?.userId, to, kind, subject, ref: log?.ref, ok: false, error: why });
      await logSystemError('메일', `메일 발송이 거부됐습니다 (${kind}): ${why}`, { userId: log?.userId ?? null, severity: 'error' });
      return false;
    }
    await recordEmail({ userId: log?.userId, to, kind, subject, ref: log?.ref, ok: true, providerId: body?.id ?? null });
    return true;
  } catch (e: any) {
    await recordEmail({ userId: log?.userId, to, kind, subject, ref: log?.ref, ok: false, error: e?.message ?? String(e) });
    await logSystemError('메일', `메일 발송 중 오류 (${kind}): ${e?.message ?? e}`, { userId: log?.userId ?? null, severity: 'error' });
    return false;
  }
}

function won(n: number): string {
  return `${n.toLocaleString('ko-KR')}원`;
}

// ── 쿠폰 ─────────────────────────────────────────────────

interface CouponRow {
  id: string;
  code: string;
  type: 'free_period' | 'percent' | 'amount';
  value: number;
  duration_cycles: number | null;
  /** 무료 이용 일수 (0 = 없음). 할인과 함께 줄 수 있다 */
  trial_days?: number | null;
  max_redemptions: number | null;
  redeemed_count: number;
  expires_at: string | null;
  active: boolean;
  /** 추천 코드는 'referral:{발행자 userId}'가 들어 있다. 본인 사용을 막는 데 쓴다 */
  note?: string | null;
  /** 한도가 다 찬 뒤 입력하면 대신 안내할 쿠폰 코드 */
  fallback_code?: string | null;
}

const SOLD_OUT_MESSAGE = '쿠폰 사용 한도가 모두 소진됐습니다.';

/** 소진된 쿠폰에 대체 코드가 붙어 있으면 그 코드의 할인 한 줄을 만든다 */
async function fallbackNotice(coupon: CouponRow | null, problem: string | null) {
  if (!coupon || problem !== SOLD_OUT_MESSAGE || !coupon.fallback_code) return null;
  const { data } = await supabase.from('coupons').select('*').eq('code', coupon.fallback_code).maybeSingle();
  const fb = data as CouponRow | null;
  if (!fb || !fb.active) return null;
  if (fb.expires_at && new Date(fb.expires_at) < new Date()) return null;
  if (fb.max_redemptions !== null && fb.redeemed_count >= fb.max_redemptions) return null;
  const benefit = fb.type === 'percent' ? `${fb.value}% 할인`
    : fb.type === 'free_period' ? `${fb.value}일 무료`
    : `${won(fb.value)} 할인`;
  return { code: fb.code, benefit };
}

// 쿠폰 유효성 검사 — 통과 시 null, 실패 시 사용자에게 보여줄 사유 반환
async function checkCoupon(coupon: CouponRow | null, userId: string, ci: string | null): Promise<string | null> {
  if (!coupon) return '존재하지 않는 쿠폰 코드입니다.';
  // 자기 추천 코드는 자기가 못 쓴다. 추천 코드는 [구독 관리] 화면에 늘 떠 있고
  // 바로 아래가 쿠폰 입력칸이라, 막지 않으면 복사해서 붙여넣는 것으로 끝난다.
  // 연간 결제 기준 1인당 39,336원이고, 매출이 아니라 판촉비로 잡혀 안 보인다.
  if (isOwnReferral(coupon.note, userId)) {
    return '자기 추천 코드는 사용할 수 없습니다. 다른 분께 공유해주세요.';
  }
  if (!coupon.active) return '사용이 중지된 쿠폰입니다.';
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) return '유효기간이 지난 쿠폰입니다.';
  if (coupon.max_redemptions !== null && coupon.redeemed_count >= coupon.max_redemptions) {
    return SOLD_OUT_MESSAGE;
  }
  // 1인 1회: 같은 계정 또는 같은 CI(본인인증)로 이미 사용했으면 거부
  const { data: byUser } = await supabase
    .from('coupon_redemptions').select('id').eq('coupon_id', coupon.id).eq('user_id', userId).limit(1);
  if (byUser && byUser.length > 0) return '이미 사용한 쿠폰입니다.';
  if (ci) {
    const { data: byCi } = await supabase
      .from('coupon_redemptions').select('id').eq('coupon_id', coupon.id).eq('ci', ci).limit(1);
    if (byCi && byCi.length > 0) return '이미 사용한 쿠폰입니다.';
  }
  return null;
}

/**
 * 쿠폰 사용 기록을 남긴다. kind·detail은 관리자 화면의 '쿠폰 적용 내역'용이다.
 *
 * 두 칸은 나중에 붙인 칸이라 마이그레이션 전 DB에는 없다. 그때는 칸 없이
 * 다시 넣는다 — 내역 한 줄 때문에 쿠폰 사용 자체가 막히면 안 된다.
 */
async function insertRedemption(row: {
  coupon_id: string; user_id: string; ci: string | null; subscription_id: string;
  kind: 'subscribe' | 'existing'; detail: string;
}) {
  const first = await supabase.from('coupon_redemptions').insert(row);
  if (!first.error || first.error.code === '23505') return first;
  if (first.error.code === '42703' || first.error.code === 'PGRST204') {
    const { kind: _k, detail: _d, ...base } = row;
    return await supabase.from('coupon_redemptions').insert(base);
  }
  return first;
}

/** 월간 플랜 정가 (공급가). 추천 보상액의 기준이다 */
async function monthlyListPrice(): Promise<number> {
  const { data } = await supabase
    .from('plans').select('price').eq('interval', 'month').eq('active', true)
    .order('price', { ascending: true }).limit(1);
  return data && data.length > 0 ? Number(data[0].price) : 0;
}

/** 이 사람에게 쌓여 있는 추천 보상 중 가장 오래된 것 하나 */
async function pendingReferralReward(userId: string): Promise<{ id: string; amount: number } | null> {
  const { data } = await supabase
    .from('referral_rewards')
    .select('id, amount')
    .eq('referrer_id', userId)
    .is('consumed_at', null)
    .order('granted_at', { ascending: true })
    .limit(1);
  return data && data.length > 0 ? { id: data[0].id, amount: Number(data[0].amount) || 0 } : null;
}

/**
 * 친구가 추천 코드로 결제를 마쳤다 — 추천인에게도 같은 비율의 할인을 얹어 둔다.
 *
 * 여기서 실패해도 친구의 결제를 되돌리지 않는다. 돈은 이미 정상적으로
 * 받았고, 보상을 못 준 것은 사람이 나중에 채워 줄 수 있는 문제다.
 * 대신 조용히 넘어가지 않고 관리자 화면에 남긴다.
 */
async function grantReferralReward(coupon: CouponRow | null, referredUserId: string): Promise<void> {
  const referrerId = referrerIdFromNote(coupon?.note);
  if (!referrerId || !coupon) return;
  if (referrerId === referredUserId) return; // 자기 코드는 checkCoupon이 이미 막지만 한 번 더

  // 보상액은 추천인이 어떤 플랜이든 같다 — 월간 정가의 10%로 고정한다.
  // 비율로 두면 연간 추천인에게 35,760원이 나가고, 같은 '10%'라는 말로
  // 월간 추천인(3,980원)과 열 배가 갈린다.
  const amount = referralRewardAmount(await monthlyListPrice(), REFERRAL_REWARD_PERCENT);
  if (amount <= 0) {
    await logSystemError('친구추천', '월간 플랜 정가를 읽지 못해 추천 보상을 적립하지 못했습니다.', {
      userId: referrerId, severity: 'warn',
    });
    return;
  }

  // unique(referred_user_id)가 재구독으로 보상이 반복 지급되는 것을 막는다
  const { error } = await supabase.from('referral_rewards').insert({
    referrer_id: referrerId,
    referred_user_id: referredUserId,
    amount,
  });
  if (error) {
    if (error.code === '23505') return; // 이미 지급됨
    await logSystemError('친구추천', `추천 보상 적립에 실패했습니다: ${error.message}`, {
      userId: referrerId, severity: 'warn',
    });
    return;
  }

  const { data: referrer } = await supabase
    .from('users').select('email, name').eq('id', referrerId).maybeSingle();
  if (!referrer?.email) return;
  const saving = withVat(amount).total;
  await sendEmail(referrer.email, `[훈프로] 친구 추천 보상이 적립됐습니다`, wrapEmail(
    '추천 보상이 적립됐습니다',
    `<p>${referrer.name ?? ''}님이 공유하신 추천 코드로 새 구독자가 등록했습니다. 감사합니다.</p>` +
    `<p>다음 결제에서 <b style="color:#e8ecf5;">${won(saving)}</b>이 자동으로 할인됩니다. (부가세 포함)</p>` +
    `<p style="color:#b9c2d8;font-size:13px;">여러 명을 추천하셨다면 결제할 때마다 한 건씩 차례로 적용됩니다.</p>` +
    emailButton('구독 관리 열기')),
    { userId: referrerId, kind: 'referral-reward', ref: referredUserId });
}

/** 보상을 썼다고 표시한다. 이미 쓴 줄은 건드리지 않는다 (같은 보상의 중복 사용 방지) */
async function consumeReferralReward(rewardId: string, orderId: string): Promise<void> {
  // 결제 반영을 다음 날 다시 할 때가 있다. 이 주문으로 이미 쓴 보상이 있으면 다음 보상까지 쓰지 않는다
  const { data: used } = await supabase.from('referral_rewards').select('id').eq('consumed_order_id', orderId).limit(1);
  if (used && used.length > 0) return;
  await supabase
    .from('referral_rewards')
    .update({ consumed_at: new Date().toISOString(), consumed_order_id: orderId })
    .eq('id', rewardId)
    .is('consumed_at', null);
}

// ── 시스템 오류 로그 ──────────────────────────────────────

/**
 * 서버 오류를 관리자 화면에 남긴다.
 *
 * Vercel 로그에만 남기면 운영자는 볼 이유가 없어 알아채지 못한다. 실제로 중계
 * 서버가 90분 죽어 있는 동안 아무도 몰랐다. 같은 오류가 반복되면 행을 늘리지
 * 않고 횟수만 올린다 — 같은 줄 100개는 목록을 못 쓰게 만든다.
 *
 * 기록 자체가 실패해도 본래 작업을 막지 않는다. 오류를 남기려다 오류를 내는 건
 * 최악이다.
 */
async function logSystemError(
  area: string,
  message: string,
  opts: { detail?: string; userId?: string | null; severity?: 'error' | 'warn' } = {},
): Promise<void> {
  if (!supabase) return;
  try {
    const msg = String(message).slice(0, 500);
    const { data: existing } = await supabase
      .from('system_errors')
      .select('id, count')
      .eq('area', area)
      .eq('message', msg)
      .is('resolved_at', null)
      .maybeSingle();

    if (existing) {
      await supabase
        .from('system_errors')
        .update({ count: (existing.count ?? 1) + 1, last_seen_at: new Date().toISOString(), detail: opts.detail?.slice(0, 2000) ?? null })
        .eq('id', existing.id);
      return;
    }
    await supabase.from('system_errors').insert({
      area,
      message: msg,
      detail: opts.detail?.slice(0, 2000) ?? null,
      user_id: opts.userId ?? null,
      severity: opts.severity ?? 'error',
    });
  } catch {
    /* 기록 실패는 삼킨다 */
  }
}

// ── 토스 API ──────────────────────────────────────────────

/** 회원에게 문구를 그대로 보여 줘도 되는 오류. handler가 잡아 status와 함께 돌려준다 */
class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/**
 * 토스가 이만큼 답이 없으면 끊는다. 상한이 없으면 함수가 통째로 시간 초과로 죽어 기록도 못 남긴다.
 * 자동결제 승인은 60초까지 걸릴 수 있다고 토스가 안내한다. 그보다 먼저 끊으면 되던 결제가 '모름'이 된다.
 */
const TOSS_TIMEOUT_MS = 60_000;
/** 조회는 오래 걸릴 일이 없다. 답이 없으면 '모름'으로 두고 나중에 다시 묻는다 */
const TOSS_LOOKUP_TIMEOUT_MS = 20_000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function tossIssueBillingKey(authKey: string, customerKey: string) {
  let res: Response;
  let data: any;
  try {
    res = await fetch(`${TOSS_API}/v1/billing/authorizations/issue`, {
      method: 'POST',
      headers: tossHeaders(),
      body: JSON.stringify({ authKey, customerKey }),
      signal: AbortSignal.timeout(TOSS_TIMEOUT_MS),
    });
    data = await res.json();
  } catch (e: any) {
    console.error('[토스] 카드 등록 통신 실패', { detail: e?.message });
    throw new UserError('카드 등록을 확인하지 못했습니다. 결제되지 않았으니 잠시 후 다시 시도해주세요.', 502);
  }
  // 카드사가 왜 거절했는지는 토스가 준 문구에만 있다. 예전에는 '서버 오류'로 뭉뚱그려져 회원이 무엇을 고칠지 몰랐다
  if (!res.ok) throw new UserError(data?.message || '카드 등록에 실패했습니다.');
  const company = data.cardCompany ?? data.card?.company ?? '';
  const number = data.cardNumber ?? data.card?.number ?? '';
  return {
    billingKey: data.billingKey as string,
    cardSummary: `${company} ${number.slice(-8)}`.trim(),
  };
}

interface ChargeResult {
  ok: boolean;
  /** 결제가 됐는지 알 수 없다 (연결 실패·토스 5xx). 실패로 적거나 새 주문 번호로 다시 청구하면 안 된다 */
  uncertain?: boolean;
  /** 토스 오류 코드 */
  code?: string;
  paymentKey?: string;
  receiptUrl?: string;
  approvedAt?: string;
  failReason?: string;
}

async function tossChargeOnce(
  billingKey: string,
  customerKey: string,
  orderId: string,
  amount: number,
  orderName: string,
  customerEmail: string,
  customerName: string
): Promise<ChargeResult> {
  try {
    const res = await fetch(`${TOSS_API}/v1/billing/${encodeURIComponent(billingKey)}`, {
      method: 'POST',
      headers: { ...tossHeaders(), 'Idempotency-Key': orderId },
      // 이름이 없는 회원(AI 김선생)이 있다. 빈 글자를 보내지 않고 칸을 뺀다
      body: JSON.stringify({ customerKey, amount, orderId, orderName, customerEmail, customerName: customerName || undefined, taxFreeAmount: 0 }),
      signal: AbortSignal.timeout(TOSS_TIMEOUT_MS),
    });
    const data: any = await res.json();
    if (!res.ok) {
      return {
        ok: false, code: data?.code,
        uncertain: res.status >= 500 || data?.code === 'IDEMPOTENT_REQUEST_PROCESSING',
        failReason: data?.message || `결제 실패 (${data?.code || res.status})`,
      };
    }
    return {
      ok: true,
      paymentKey: data.paymentKey,
      receiptUrl: data.receipt?.url,
      approvedAt: data.approvedAt,
    };
  } catch (e: any) {
    return { ok: false, uncertain: true, failReason: e?.message || '결제 요청 중 오류가 발생했습니다.' };
  }
}

type TossLookup =
  | { state: 'done'; paymentKey: string; receiptUrl?: string; approvedAt?: string }
  /** none 그런 결제 없음(또는 승인되지 않고 끝남) · canceled 전액 취소됨 · unknown 모름 */
  | { state: 'none' | 'canceled' | 'unknown' };

/** 주문 번호로 토스 결제를 찾는다 — 결과를 받지 못한 결제를 정리할 때 쓴다 */
async function tossLookupOrder(orderId: string): Promise<TossLookup> {
  try {
    const r = await fetch(`${TOSS_API}/v1/payments/orders/${encodeURIComponent(orderId)}`, {
      headers: tossHeaders(), signal: AbortSignal.timeout(TOSS_LOOKUP_TIMEOUT_MS),
    });
    if (r.status === 404) return { state: 'none' };
    if (!r.ok) return { state: 'unknown' };
    const p: any = await r.json();
    if (p.status === 'DONE' && p.paymentKey) {
      return { state: 'done', paymentKey: String(p.paymentKey), receiptUrl: p.receipt?.url, approvedAt: p.approvedAt };
    }
    if (p.status === 'ABORTED' || p.status === 'EXPIRED') return { state: 'none' };
    if (p.status === 'CANCELED') return { state: 'canceled' };
    return { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
}

/** 응답을 받지 못했을 때 같은 요청을 다시 보내는 간격. 첫 요청부터 이만큼 지났으면 더 보내지 않는다 — 한 건이 2분 반을 넘지 않게 */
const TOSS_RETRY_MS = [1_500, 4_000];
const TOSS_RETRY_UNTIL_MS = 70_000;
/**
 * 청구를 시작한 지 이만큼 지나기 전에는 '그런 결제 없음'이라는 답을 믿지 않는다.
 * 토스가 아직 처리 중일 수 있다 (tossCharge의 마지막 요청은 시작한 지 2분 15초 뒤에야 끝날 수 있다).
 */
const IN_FLIGHT_MS = 180_000;

/**
 * 카드에 청구한다. 응답을 받지 못했으면 같은 주문 번호로 다시 묻는다.
 *
 * 주문 번호가 멱등키라 같은 요청을 다시 보내도 카드에서 두 번 빠지지 않는다 — 앞 요청이 이미 처리됐으면
 * 토스는 그 결과를 그대로 돌려준다. 그래도 모르면 주문 번호로 조회해 보고, 끝내 모르면 uncertain으로 돌려준다.
 */
async function tossCharge(...args: Parameters<typeof tossChargeOnce>): Promise<ChargeResult> {
  const startedAt = Date.now();
  let r = await tossChargeOnce(...args);
  for (const wait of TOSS_RETRY_MS) {
    if (r.ok || !r.uncertain || Date.now() - startedAt > TOSS_RETRY_UNTIL_MS) break;
    await sleep(wait);
    r = await tossChargeOnce(...args);
  }
  if (r.ok || (!r.uncertain && r.code !== 'DUPLICATED_ORDER_ID')) return r;
  const found = await tossLookupOrder(args[2]);
  if (found.state === 'done') return { ok: true, paymentKey: found.paymentKey, receiptUrl: found.receiptUrl, approvedAt: found.approvedAt };
  return { ...r, uncertain: true };
}

/** 이 결제에서 취소된 금액과 남은 금액. 확인하지 못하면 null */
async function tossBalance(paymentKey: string): Promise<{ canceled: number; left: number } | null> {
  try {
    const r = await fetch(`${TOSS_API}/v1/payments/${encodeURIComponent(paymentKey)}`, {
      headers: tossHeaders(), signal: AbortSignal.timeout(TOSS_LOOKUP_TIMEOUT_MS),
    });
    const p: any = await r.json();
    const total = Number(p.totalAmount), left = Number(p.balanceAmount);
    return r.ok && Number.isFinite(total) && Number.isFinite(left) ? { canceled: total - left, left } : null;
  } catch {
    return null;
  }
}

const TOSS_UNREACHABLE = '결제사와 통신이 끊겼습니다. 잠시 후 다시 시도해주세요.';

/**
 * 결제를 취소(환불)한다. 통신이 끊겨도 예외를 던지지 않는다 — 부르는 쪽이 구독을 먼저 닫아 두고 부르므로,
 * 여기서 던지면 구독은 끊기고 돈은 안 돌아간 채로 멈춘다.
 *
 * 멱등키는 부를 때마다 새로 만든다. 같은 키로 다시 보내면 토스는 처리하지 않고 첫 답을 돌려주는데, 오류 답도
 * 15일 동안 그렇다 — 한 번 거절됐다고 보름 동안 환불을 못 하면 안 된다. 대신 두 번 돌려주는 일은 이렇게 막는다.
 *   전액 취소  두 번 닿아도 두 번째는 '이미 취소된 결제'다
 *   부분 취소  남은 금액이 있는 한 토스가 거듭 받아 준다. 그래서 보내기 전에 이미 취소됐는지 먼저 확인하고,
 *              확인하지 못하면 보내지 않는다
 */
async function tossCancelPayment(
  paymentKey: string, reason: string, cancelAmount: number | undefined, idempotencyKey: string,
): Promise<{ ok: boolean; message?: string }> {
  const isDone = (b: { canceled: number; left: number } | null) => b !== null && (cancelAmount ? b.canceled >= cancelAmount : b.left === 0);
  if (cancelAmount) {
    const before = await tossBalance(paymentKey);
    if (!before) return { ok: false, message: TOSS_UNREACHABLE };
    if (isDone(before)) return { ok: true };
  }
  const startedAt = Date.now();
  const key = `${idempotencyKey}:${startedAt}`;
  let message = '환불 처리에 실패했습니다.';
  for (const wait of [0, ...TOSS_RETRY_MS]) {
    if (Date.now() - startedAt > TOSS_RETRY_UNTIL_MS) break;
    if (wait) await sleep(wait);
    try {
      const res = await fetch(`${TOSS_API}/v1/payments/${encodeURIComponent(paymentKey)}/cancel`, {
        method: 'POST',
        headers: { ...tossHeaders(), 'Idempotency-Key': key },
        body: JSON.stringify(cancelAmount ? { cancelReason: reason, cancelAmount } : { cancelReason: reason }),
        signal: AbortSignal.timeout(TOSS_TIMEOUT_MS),
      });
      const data: any = await res.json();
      // 이미 취소된 결제면 할 일이 끝난 것이다 (앞 요청이 처리됐거나 토스 관리자 화면에서 취소했다)
      if (res.ok || data?.code === 'ALREADY_CANCELED_PAYMENT') return { ok: true };
      message = data?.message || message;
      if (res.status < 500 && data?.code !== 'IDEMPOTENT_REQUEST_PROCESSING') return { ok: false, message };
    } catch (e: any) {
      console.error('[토스] 취소 통신 실패', { detail: e?.message });
      message = TOSS_UNREACHABLE;
    }
  }
  // 끝내 답을 모른다. 취소는 됐는데 답만 못 받았을 수 있다
  return isDone(await tossBalance(paymentKey)) ? { ok: true } : { ok: false, message };
}

// ── 결제 기록 ─────────────────────────────────────────────

type PayTable = 'payments' | 'aikim_payments';

interface ChargeOrder {
  order_id: string;
  order_name: string;
  amount: number;
  supply_amount: number;
  vat_amount: number;
  [column: string]: unknown;
}

/**
 * 청구하기 전에 결제 줄부터 만든다 (결과 확인 중). 청구 뒤에 만들면, 결제는 됐는데 함수가 끊겼을 때
 * 결제했다는 흔적이 우리에게 하나도 없어 다음 날 또 청구한다. 만들지 못하면 청구하지 않는다.
 */
async function openPayment(table: PayTable, row: ChargeOrder): Promise<boolean> {
  const { error } = await supabase.from(table).insert({
    ...row, status: 'failed', fail_reason: UNSETTLED_REASON, created_at: new Date().toISOString(),
  });
  if (error) console.error('[결제 기록] 만들지 못함', { table, orderId: row.order_id, code: error.code });
  return !error;
}

/** 청구 결과를 결제 줄에 적는다. 결과를 모르면 '확인 중'으로 그대로 둔다 */
async function closePayment(table: PayTable, orderId: string, r: ChargeResult): Promise<void> {
  if (r.uncertain) return;
  const fields = {
    status: r.ok ? 'paid' : 'failed',
    payment_key: r.paymentKey ?? null,
    fail_reason: r.ok ? null : (r.failReason ?? '사유 불명'),
    receipt_url: r.receiptUrl ?? null,
    approved_at: r.approvedAt ?? null,
  };
  let { error } = await supabase.from(table).update(fields).eq('order_id', orderId);
  if (error) ({ error } = await supabase.from(table).update(fields).eq('order_id', orderId));
  if (error) {
    await logSystemError('결제 기록', `결제 결과를 기록하지 못했습니다 (${r.ok ? '결제됨' : '실패'} · 주문 ${orderId})`, { detail: `${table} ${error.message}` });
  }
}

/** 결과를 모르는 결제 줄을 토스에 확인한다. 방금 보낸 청구는 아직 처리 중일 수 있어 '그런 결제 없음'을 '모름'으로 본다 */
async function lookupAttempt(row: { order_id: string; created_at: string }): Promise<TossLookup> {
  const found = await tossLookupOrder(row.order_id);
  return found.state === 'none' && Date.now() - Date.parse(row.created_at) < IN_FLIGHT_MS ? { state: 'unknown' } : found;
}

/** 이 구독에 결과를 아직 모르는 결제가 있는가 */
async function hasUnsettled(table: PayTable, subId: string): Promise<boolean> {
  const { data } = await supabase.from(table).select('id')
    .eq('subscription_id', subId).eq('status', 'failed').eq('fail_reason', UNSETTLED_REASON).limit(1);
  return (data?.length ?? 0) > 0;
}

/** 결제 결과를 확인하는 동안 이용 기간·할인을 바꾸면 그 결제가 갈 곳을 잃는다. 확인될 때까지 막을 때의 안내 */
const UNSETTLED_WAIT = '방금 결제한 결과를 확인하는 중입니다. 내일 새벽에 확인되니 그 뒤에 다시 시도해주세요.';

/** 이 구독의 마지막 결제 줄. 읽지 못하면 error */
async function lastPayment(table: PayTable, subId: string): Promise<{ row: any | null; error: boolean }> {
  const { data, error } = await supabase.from(table).select('*')
    .eq('subscription_id', subId).order('created_at', { ascending: false }).limit(1);
  return { row: data?.[0] ?? null, error: Boolean(error) };
}

/**
 * 이 결제 말고도 지금 이용 기간을 받쳐 주는 결제가 있는가. 몇 분 사이에 두 번 결제된 경우가 그렇다 —
 * 하나를 환불해도 구독은 남은 결제로 이어져야 한다. 읽지 못하면 null
 */
async function paidByAnother(table: PayTable, sub: any, rowId: string): Promise<boolean | null> {
  const { data, error } = await supabase.from(table).select('id')
    .eq('subscription_id', sub.id).eq('status', 'paid').gte('created_at', periodFloor(sub)).neq('id', rowId).limit(1);
  return error ? null : (data?.length ?? 0) > 0;
}

/** 결과를 모르는 결제를 주문 번호로 확인한 답 */
function chargeResultOf(found: TossLookup): ChargeResult {
  if (found.state === 'done') return { ok: true, paymentKey: found.paymentKey, receiptUrl: found.receiptUrl, approvedAt: found.approvedAt };
  if (found.state === 'canceled') return { ok: false, failReason: '토스에서 취소된 결제입니다.' };
  if (found.state === 'none') return { ok: false, failReason: '결제가 이루어지지 않았습니다.' };
  return { ok: false, uncertain: true, failReason: UNSETTLED_REASON };
}

/** 회원에게 보여 줄 실패 사유. 답을 못 받은 것이면 통신 오류 문구(socket hang up 따위)를 그대로 내보내지 않는다 */
const failReasonFor = (r: ChargeResult): string =>
  (r.uncertain ? '결제사 응답을 받지 못했습니다.' : r.failReason ?? '사유 불명');

/** 끝내기 전에 확인할 결제가 없는가. 읽지 못했으면 있을 수 있는 것으로 본다 */
async function nothingPending(table: PayTable, subId: string): Promise<boolean> {
  const { row, error } = await lastPayment(table, subId);
  return !error && pendingPayment(row) === null;
}

interface Attempt {
  order: ChargeOrder;
  result: ChargeResult;
  /** 앞서 보낸 청구를 이번 것으로 친 것이다 */
  resumed: boolean;
  /** 이번 청구에 앞서 실패한 횟수. 확인 중이던 청구가 결제되지 않았으면 하나 더해져 있다 */
  fails: number;
}

/**
 * 정기 청구 한 건을 기록과 함께 한다. 훈프로(payments)와 AI 김선생(aikim_payments)이 같이 쓴다.
 *
 * 앞서 보낸 청구의 결과를 모르면 그것부터 확인한다. 그때 결제됐으면 그 결제를 이번 것으로 치고(resumed),
 * 결제되지 않은 것이 확실할 때만 새 주문으로 청구한다. 판단은 src/lib/billingSafety.ts pendingPayment.
 *
 * 해지를 예약한 구독은 앞서 보낸 청구만 확인하고 새로 청구하지 않는다 — 결제된 것이 없으면 null (끝내면 된다).
 */
async function chargeRecorded(
  table: PayTable, sub: any, fresh: ChargeOrder, charge: (o: ChargeOrder) => Promise<ChargeResult>,
): Promise<Attempt | null> {
  let fails: number = sub.fail_count ?? 0;
  const unread = (failReason: string): Attempt => ({ order: fresh, resumed: false, fails, result: { ok: false, uncertain: true, failReason } });
  const { row: last, error } = await lastPayment(table, sub.id);
  if (error) return unread('결제 기록을 읽지 못해 청구하지 않았습니다');
  const pending = pendingPayment(last);

  if (pending === 'paid') {
    return { order: last, resumed: true, fails, result: { ok: true, paymentKey: last.payment_key, receiptUrl: last.receipt_url, approvedAt: last.approved_at } };
  }
  if (pending === 'unsettled') {
    const found = await lookupAttempt(last);
    const result = chargeResultOf(found);
    await closePayment(table, last.order_id, result);
    if (result.ok || result.uncertain) return { order: last, result, resumed: result.ok, fails };
    if (sub.cancel_at_period_end) return null;
    if (found.state !== 'none') return { order: last, result, resumed: false, fails };
    // 결제되지 않은 것이 확실하다. 실패 한 번으로 센다 — 세지 않으면 토스가 계속 오류를 낼 때 안내도 정지도 없이 공짜로 쓴다.
    // 아래에서 새 주문으로 청구한다. 같은 주문 번호로 다시 보내면 안 된다: 오류로 끝난 요청이면 토스가 15일 동안
    // 그 오류만 되풀이한다 (멱등키)
    fails++;
  }
  if (sub.cancel_at_period_end) return null;
  if (!(await openPayment(table, fresh))) return unread('결제 기록을 만들지 못해 청구하지 않았습니다');
  const result = await charge(fresh);
  await closePayment(table, fresh.order_id, result);
  return { order: fresh, result, resumed: false, fails };
}

/**
 * 읽은 뒤로 해지 예약이 바뀌지 않았을 때만 자리를 잡는다. 크론은 구독을 처음에 한꺼번에 읽으므로,
 * 앞사람을 청구하는 사이에 해지를 예약한 사람까지 청구할 수 있다. 빈 값은 예약하지 않은 것이다.
 */
function sameReservation(claim: any, sub: any): any {
  return sub.cancel_at_period_end ? claim.eq('cancel_at_period_end', true) : claim.not('cancel_at_period_end', 'is', true);
}

// 정기 청구 1건 실행 — payments 기록 + 구독 상태 갱신까지 담당
//   uncertain  결제가 됐는지 모른다. 구독은 그대로 두고, 내일 크론이 그 주문 번호로 확인한다
//   skipped    청구하지 않았다 (다른 실행이 가져갔거나, 읽은 뒤에 회원이 해지를 예약했다)
//   ended      해지를 예약한 구독이고 확인할 결제도 없어 끝냈다
interface ChargeOutcome { ok: boolean; uncertain?: boolean; skipped?: boolean; ended?: boolean; failReason?: string }

async function chargeSubscription(sub: any, plan: any, user: any): Promise<ChargeOutcome> {
  // 쿠폰 할인 잔여 회차가 있으면 계속 반영
  let coupon: CouponRow | null = null;
  if (sub.coupon_id && (sub.coupon_remaining_cycles === null || sub.coupon_remaining_cycles > 0)) {
    const { data } = await supabase.from('coupons').select('*').eq('id', sub.coupon_id).maybeSingle();
    if (data && data.type !== 'free_period') coupon = data as CouponRow;
  }
  // 쌓여 있는 친구 추천 보상이 있으면 이번 결제에 한 건 쓴다. 여러 명을
  // 추천했으면 한 번에 몰아 깎지 않고 결제할 때마다 하나씩 쓴다 — 10%를
  // 세 번 받는 쪽이 30%를 한 번 받는 것보다 오래 남는다.
  const reward = await pendingReferralReward(sub.user_id);
  const { amount: supplyAmount, discount } = applyDiscounts(
    plan.price, coupon, planMonths(plan), reward?.amount ?? 0,
  );
  // 요금표 가격은 공급가액이다. 실제로 카드에 청구되는 금액은 세액을 더한 값이다.
  const charged = withVat(supplyAmount);

  // 청구 전 선점 — 결제 성공 후 갱신 전에 함수가 중단돼도 다음 실행이 다시 청구하지 않도록
  // next_billing_at을 먼저 미뤄 둔다. (실패 시 아래에서 재시도 일자로 다시 조정)
  const claimDate = addDays(kstToday(), 1);
  const { data: claimed } = await sameReservation(supabase
    .from('subscriptions')
    .update({ next_billing_at: claimDate, updated_at: new Date().toISOString() })
    .eq('id', sub.id)
    .lte('next_billing_at', kstToday()), sub)
    .select('id');
  if (!claimed || claimed.length === 0) return { ok: false, skipped: true, failReason: '이미 다른 곳에서 처리하고 있습니다.' };

  const billingKey = decryptBillingKey(sub.billing_key_enc);
  const attempt = await chargeRecorded('payments', sub, {
    subscription_id: sub.id,
    user_id: sub.user_id,
    order_id: newOrderId(),
    order_name: `${plan.name} 구독`,
    amount: charged.total,
    supply_amount: charged.supply,
    vat_amount: charged.vat,
    discount,
  }, o => tossCharge(billingKey, sub.customer_key, o.order_id, o.amount, o.order_name, user.email, user.name));
  if (!attempt) {
    await endSubscription(sub.id);
    return { ok: false, ended: true };
  }
  const { order, result, resumed, fails } = attempt;
  const { order_id: orderId, order_name: orderName, amount, supply_amount: supply, vat_amount: vat } = order;

  // 확인된 실패만 세 번째면 더 기다리지 않고 아래에서 정지시킨다. 이번 청구가 됐던 것이면 밤에 운영자에게 알려진다 (sweepUnsettled)
  const missed = fails > (sub.fail_count ?? 0);
  if (result.uncertain && !(missed && fails >= MAX_FAIL)) {
    // 이번 것은 실패로 적지 않는다 — 결제가 됐을 수 있다. 확인 중이던 앞 청구가 결제되지 않은 것으로 밝혀졌으면 그 실패만 센다
    if (missed) {
      await saveSubscription(sub.id, { status: 'past_due', fail_count: fails });
      await sendEmail(user.email, '[훈프로] 결제가 늦어지고 있습니다', wrapEmail(
        '결제가 늦어지고 있습니다',
        `<p>${user.name}님, 결제사 응답이 늦어 ${orderName} 결제를 아직 마치지 못했습니다.</p>` +
        `<p>지난번에 요청한 결제는 이루어지지 않았고, 오늘 다시 요청한 결제는 결과를 확인하고 있습니다. 내일 새벽에 다시 확인하며, 그때까지 그대로 이용하실 수 있습니다.</p>` +
        `<p style="color:#8a92a6;">결제가 ${MAX_FAIL}회 이루어지지 않으면 구독이 정지됩니다. 다른 카드로 결제하시려면 카드를 변경해주세요.</p>` +
        emailButton('구독 관리 열기')),
        { userId: sub.user_id, kind: 'payment-fail', ref: orderId });
    }
    await logSystemError('자동결제', '정기결제 결과를 확인하지 못했습니다 — 내일 크론이 주문 번호로 확인합니다', {
      detail: `${orderId} ${result.failReason ?? ''}`, userId: sub.user_id,
    });
    return { ok: false, uncertain: true, failReason: result.failReason };
  }
  const why = failReasonFor(result);
  if (!result.ok) {
    // 자동결제 실패는 그대로 두면 구독이 조용히 끊긴다. 운영자가 먼저 알아야 한다.
    await logSystemError('자동결제', `정기결제가 실패했습니다: ${why}`, {
      userId: sub.user_id, severity: 'warn',
    });
  }

  const today = kstToday();
  if (result.ok) {
    // 결제가 된 뒤에 소진한다. 먼저 지우면 결제가 실패했을 때 보상만 사라진다.
    // (앞서 보낸 주문을 확인한 것이면, 그 주문에 보상 할인이 들어 있을 때만)
    if (reward && Number(order.discount ?? 0) >= discount) await consumeReferralReward(reward.id, orderId);
    // 어제 결제된 것을 오늘 확인했으면 어제부터 센다
    const paidOn = (resumed && kstDateOf(result.approvedAt)) || today;
    const nextBilling = addMonths(paidOn, planMonths(plan));
    const renewed = {
      status: 'active',
      fail_count: 0,
      current_period_start: (resumed && result.approvedAt) || new Date().toISOString(),
      current_period_end: `${nextBilling}T00:00:00+09:00`,
      next_billing_at: nextBilling,
      coupon_remaining_cycles: coupon && sub.coupon_remaining_cycles !== null
        ? Math.max(0, sub.coupon_remaining_cycles - 1)
        : sub.coupon_remaining_cycles,
      updated_at: new Date().toISOString(),
    };
    let { error: renewError } = await supabase.from('subscriptions').update(renewed).eq('id', sub.id);
    if (renewError) ({ error: renewError } = await supabase.from('subscriptions').update(renewed).eq('id', sub.id));
    if (renewError) {
      // 내일 크론이 이 결제를 찾아 반영한다 (pendingPayment 'paid') — 다시 청구하지 않는다
      await logSystemError('자동결제', `결제는 됐는데 구독 기간을 늘리지 못했습니다 — 내일 크론이 다시 반영합니다 (주문 ${orderId})`, {
        detail: renewError.message, userId: sub.user_id,
      });
      return { ok: true };
    }

    await sendEmail(user.email, `[훈프로] 결제 완료 — ${won(amount)}`, wrapEmail(
      `결제가 완료됐습니다`,
      `<p>${user.name}님, ${orderName} <b style="color:#e8ecf5;">${won(amount)}</b> 결제가 완료됐습니다.</p>` +
      `<p style="color:#b9c2d8;font-size:13px;">공급가액 ${won(supply)} + 부가세 ${won(vat)}<br>` +
      `신용카드 매출전표가 부가가치세법상 적격증빙입니다 — 매입세액 공제에 그대로 쓰실 수 있습니다.</p>` +
      (sub.cancel_at_period_end
        ? `<p>해지를 예약하셨으므로 <b style="color:#e8ecf5;">${nextBilling}</b>까지 이용하시고 끝납니다. 더 결제되지 않습니다.</p>`
        : `<p>다음 결제 예정일: <b style="color:#e8ecf5;">${nextBilling}</b></p>`) +
      (result.receiptUrl ? emailButton('영수증 보기', result.receiptUrl) : emailButton('구독 관리 열기'))),
      { userId: sub.user_id, kind: 'payment-ok', ref: orderId });
    if (amount > 0) await sendAdminSms(paymentSmsText('정기', user.name ?? '', amount, plan.name));
    return { ok: true };
  }

  // 실패: D+1 → D+3 재시도, 3회 누적 시 정지 (데이터는 보존)
  const failCount = fails + 1;
  if (failCount >= MAX_FAIL) {
    await supabase.from('subscriptions').update({
      status: 'paused', fail_count: failCount, next_billing_at: null, updated_at: new Date().toISOString(),
    }).eq('id', sub.id);
    await sendEmail(user.email, '[훈프로] 구독이 정지됐습니다', wrapEmail(
      '구독이 정지됐습니다',
      `<p>${user.name}님, 결제가 3회 실패해 구독이 정지됐습니다.</p>` +
      `<p style="color:#8a92a6;">사유: ${why}</p>` +
      `<p>관심 키워드·순위 추적 이력 등 데이터는 그대로 보존됩니다. 카드를 다시 등록하면 즉시 복구됩니다.</p>` +
      emailButton('카드 다시 등록하기')));
  } else {
    const retryDate = addDays(today, RETRY_SCHEDULE_DAYS[failCount - 1] ?? 2);
    await supabase.from('subscriptions').update({
      status: 'past_due', fail_count: failCount, next_billing_at: retryDate, updated_at: new Date().toISOString(),
    }).eq('id', sub.id);
    await sendEmail(user.email, '[훈프로] 결제 실패 안내', wrapEmail(
      '결제가 실패했습니다',
      `<p>${user.name}님, ${orderName} 결제가 실패했습니다.</p>` +
      `<p style="color:#8a92a6;">사유: ${why}</p>` +
      `<p><b style="color:#e8ecf5;">${retryDate}</b>에 다시 시도합니다. 카드 한도·유효기간을 확인하시거나 카드를 변경해주세요.</p>` +
      emailButton('카드 변경하기')),
      { userId: sub.user_id, kind: 'payment-fail', ref: orderId });
  }
  return { ok: false, failReason: why };
}

/** 탈퇴했거나 운영자가 이용을 중지한 회원. 로그인할 수 없으므로 청구하면 안 된다 */
const isBarred = (u: any): boolean => Boolean(u) && (Boolean(u.withdrawn_at) || u.status === 'rejected');

/** 지금 이용할 수 있는 구독인가 */
const isLive = (sub: any): boolean => Boolean(sub) && ['trial', 'active', 'past_due'].includes(sub.status);

/** 구독을 청구 없이 끝낸다. 못 끝냈으면 결제일이 그대로 남아 다음 날 크론이 다시 한다 */
async function endSubscription(id: string): Promise<void> {
  await supabase.from('subscriptions')
    .update({ status: 'canceled', next_billing_at: null, updated_at: new Date().toISOString() }).eq('id', id);
}

// ── 핸들러 ────────────────────────────────────────────────

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const action = (req.query.action as string) || req.body?.action || '';

  try {
    // ── 크론 (CRON_SECRET 자체 인증) ──
    // 실행 기록을 남긴다. 자동결제가 사흘 멈춘 것을 사흘 뒤에 아는 건 너무 늦다.
    if (action === 'charge-due') return await runCron(supabase, 'billing-charge', res, () => chargeDue(req, res));

    // ── 토스 웹훅 (서명 없음 → paymentKey 재조회로 검증) ──
    if (action === 'webhook') return await tossWebhook(req, res);

    // ── 확장프로그램 범용 읽기의 공개 키 (비밀이 아니다 — 확장프로그램에 넣는 값을 확인하는 용도) ──
    if (action === 'ext-read-pub') {
      return res.status(200).json({ key: readPublicKey(process.env.EXT_READ_SIGN_SEED || process.env.BILLING_ENC_KEY || process.env.JWT_SECRET!) });
    }

    // ── 공개 요금표 (로그인 전 랜딩에서 가격을 보여주기 위해 인증 없이 제공) ──
    if (action === 'plans') {
      const { data } = await supabase
        .from('plans').select('id, name, price, interval')
        .eq('active', true).order('price', { ascending: false });
      return res.status(200).json({
        // price는 공급가액, chargedPrice는 실제 카드에 찍히는 금액이다.
        // 화면에서 둘을 함께 보여줘야 "부가세 별도"가 숫자로 확인된다.
        plans: (data ?? []).map(p => ({
          ...p,
          interval: p.interval ?? 'month',
          chargedPrice: withVat(p.price).total,
          vat: withVat(p.price).vat,
        })),
        vatSeparate: true,
      });
    }

    // ── AI 김선생 구독 (훈프로 로그인이 아니라 AI 김선생이 서명한 표로 확인한다) ──
    if (action.startsWith('aikim-')) {
      if (action === 'aikim-info') return await aikimInfo(req, res);
      if (action === 'aikim-subscribe') return await aikimSubscribe(req, res);
      if (action === 'aikim-cancel') return await aikimCancel(req, res);
      if (action === 'aikim-resume') return await aikimResume(req, res);
      if (action === 'aikim-change-plan') return await aikimChangePlan(req, res);
      if (action === 'aikim-change-card') return await aikimChangeCard(req, res);
      if (action === 'aikim-refund') return await aikimRefund(req, res);
      if (action === 'aikim-credits-order') return await aikimCreditsOrder(req, res);
      if (action === 'aikim-credits-pay') return await aikimCreditsPay(req, res);
      if (action === 'aikim-credits-refund') return await aikimCreditsRefund(req, res);
      return res.status(400).json({ error: '잘못된 요청입니다.' });
    }

    // 이하 전부 로그인 필요
    const user = verifyAuth(req);
    if (!user) return res.status(401).json({ error: '로그인이 필요합니다.' });

    if (action === 'status') return await getStatus(user, res);
    if (action === 'referral') return await getReferralCode(user, res);
    if (action === 'email-pref') return await emailPref(user, req, res);
    if (action === 'coupon-validate') return await couponValidate(user, req, res);
    if (action === 'coupon-redeem') return await couponRedeem(user, req, res);
    if (action === 'subscribe') return await subscribe(user, req, res);
    if (action === 'cancel') return await cancelSubscription(user, req, res);
    if (action === 'resume') return await resumeSubscription(user, res);
    if (action === 'change-card') return await changeCard(user, req, res);
    if (action === 'refund') return await refund(user, res);

    // ── 관리자 ──
    if (action.startsWith('admin-')) {
      if (!user.isAdmin) return res.status(403).json({ error: '관리자 권한이 필요합니다.' });
      if (action === 'admin-stats') return await adminStats(res);
      if (action === 'admin-revenue') return await adminRevenue(res);
      if (action === 'admin-coupons') return await adminCoupons(res);
      if (action === 'admin-coupon-redemptions') return await adminCouponRedemptions(req, res);
      if (action === 'admin-free-grant') return await adminFreeGrant(user, req, res);
      if (action === 'admin-free-grants') return await adminFreeGrants(res);
      if (action === 'admin-aikim') return await adminAikim(res);
      if (action === 'admin-aikim-credit-resend') return await adminAikimCreditResend(req, res);
      if (action === 'admin-free-grant-delete') return await adminFreeGrantDelete(req, res);
      if (action === 'admin-coupon-create') return await adminCouponCreate(req, res);
      if (action === 'admin-coupon-update') return await adminCouponUpdate(req, res);
      if (action === 'admin-coupon-delete') return await adminCouponDelete(req, res);
      if (action === 'admin-subscriptions') return await adminSubscriptions(req, res);
      if (action === 'admin-payments') return await adminPayments(req, res);
      if (action === 'admin-config') return await adminBillingConfig(req, res);
      if (action === 'admin-sms-test') {
        // 결제 문자 설정 확인 — 실제 결제 없이 운영자 번호로 한 통 보낸다
        const r = await sendAdminSms(paymentSmsText('신규', '테스트', 54780, '월간'));
        return res.status(200).json({ ...r, to: adminSmsRecipients().map(n => n.replace(/(\d{3})(\d{4})(\d{4})/, '$1-$2-$3')) });
      }
    }

    return res.status(400).json({ error: '잘못된 요청입니다.' });
  } catch (e: any) {
    if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
    console.error('[billing]', action, e);
    return res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// ── 사용자 액션 ───────────────────────────────────────────

async function getStatus(user: any, res: VercelResponse) {
  const [{ data: sub }, { data: planRows }, { data: cfg }, { data: limitCfg }, { data: userRow }] = await Promise.all([
    supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle(),
    supabase.from('plans').select('*').eq('active', true).order('price', { ascending: false }),
    supabase.from('app_config').select('value').eq('key', 'billing_enforced').maybeSingle(),
    // 기능 비교표의 '하루 N회'는 실제 한도를 그대로 보여준다. 화면에 숫자를
    // 따로 적어 두면 관리자가 한도를 바꿔도 안내만 옛날 값으로 남는다.
    supabase.from('app_config').select('value').eq('key', 'feature_limits').maybeSingle(),
    // 테스트 계정은 서버 게이트(accessGate)가 이미 구독 없이 통과시킨다. 화면도
    // 같은 답을 들어야 한다 — 여기서 '유료화 켜짐'이라고 하면 앱이 화면을 잠근다.
    supabase.from('users').select('test_account').eq('id', user.userId).maybeSingle(),
  ]);
  const testAccount = userRow?.test_account === true;
  const plans = (planRows ?? []).map(p => ({
    id: p.id, name: p.name, price: p.price, interval: p.interval ?? 'month',
    chargedPrice: withVat(p.price).total, vat: withVat(p.price).vat,
  }));
  const plan = plans.find(p => p.id === sub?.plan_id) ?? null;

  const { count: rewardCount } = await supabase
    .from('referral_rewards')
    .select('id', { count: 'exact', head: true })
    .eq('referrer_id', user.userId)
    .is('consumed_at', null);

  let payments: any[] = [];
  if (sub) {
    const { data } = await supabase
      .from('payments')
      .select('order_name, amount, supply_amount, vat_amount, discount, status, fail_reason, receipt_url, approved_at, created_at')
      .eq('user_id', user.userId)
      .order('created_at', { ascending: false })
      .limit(12);
    payments = data ?? [];
  }

  return res.status(200).json({
    billingEnforced: cfg?.value === 'true' && !testAccount,
    testAccount,
    plans,
    plan,
    subscription: sub ? {
      status: sub.status,
      cardSummary: sub.card_summary,
      currentPeriodEnd: sub.current_period_end,
      nextBillingAt: sub.next_billing_at,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      failCount: sub.fail_count,
    } : null,
    payments,
    referralRewards: { pending: rewardCount ?? 0 },
    featureLimits: parseLimits(limitCfg?.value),
  });
}

async function couponValidate(user: any, req: VercelRequest, res: VercelResponse) {
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: '쿠폰 코드를 입력해주세요.' });
  const planId = String(req.body?.planId || DEFAULT_PLAN_ID);

  const [{ data: coupon }, { data: userRow }, { data: plan }] = await Promise.all([
    supabase.from('coupons').select('*').eq('code', code).maybeSingle(),
    supabase.from('users').select('ci').eq('id', user.userId).maybeSingle(),
    supabase.from('plans').select('price, interval').eq('id', planId).eq('active', true).maybeSingle(),
  ]);
  if (!plan) return res.status(400).json({ error: '플랜을 찾을 수 없습니다.' });

  const problem = await checkCoupon(coupon as CouponRow | null, user.userId, userRow?.ci ?? null);
  if (problem) {
    // 소진된 쿠폰에 대체 코드가 있으면 화면이 팝업으로 안내한다
    const fallback = await fallbackNotice(coupon as CouponRow | null, problem);
    if (fallback) {
      return res.status(400).json({
        error: `쿠폰이 모두 소진되었습니다. 대신 ${fallback.code}을 입력하면 ${fallback.benefit}이 적용됩니다.`,
        soldOut: true,
        fallback,
      });
    }
    return res.status(400).json({ error: problem });
  }

  const c = coupon as CouponRow;
  const intervalLabel = plan.interval === 'year' ? '연' : '월';
  const months = plan.interval === 'year' ? 12 : 1;
  const trialDays = trialDaysOf(c);
  const { amount: supplyAmount, discount } = applyDiscounts(plan.price, c, months);
  const charged = withVat(supplyAmount);
  const planCharged = withVat(plan.price);

  // 무료 기간과 할인이 함께 있는 쿠폰이 있다. 한쪽만 적으면 사용자는
  // 무료가 끝난 뒤 정가가 빠지는 줄 알고, 실제로는 할인된 금액이 빠진다.
  const afterTrial = discount > 0
    ? `${won(charged.total)}/${intervalLabel}${c.duration_cycles === null ? '' : ` (첫 ${c.duration_cycles}회)`}`
    : `${won(planCharged.total)}/${intervalLabel}`;
  const description = trialDays > 0
    ? `${trialDays}일 무료 이용 후 ${afterTrial} 자동결제 (부가세 포함)`
    : `${c.duration_cycles === null ? '매' : `첫 ${c.duration_cycles}회`} 결제 ${won(charged.total)} (${won(discount)} 할인 · 부가세 포함)`;

  return res.status(200).json({
    valid: true,
    type: c.type,
    value: c.value,
    durationCycles: c.duration_cycles,
    trialDays,
    // 화면에 보이는 숫자는 실제로 카드에 찍히는 금액이어야 한다
    firstAmount: trialDays > 0 ? 0 : charged.total,
    discount,
    description,
  });
}

/**
 * 이미 구독 중인 사람이 쿠폰을 넣는다.
 *
 * 신규 구독(subscribe)은 결제와 함께 쿠폰을 처리하지만, 구독 중인 사람은
 * 결제를 새로 하지 않는다. 그래서 쿠폰의 혜택을 이렇게 옮겨 준다.
 *   무료 일수 → 다음 결제일과 이용 종료일을 그만큼 뒤로 민다
 *   할인      → 다음 정기결제부터 쿠폰 회차만큼 할인 (chargeSubscription이 읽는다)
 * 판단은 src/lib/coupon.ts의 planExistingRedeem 한 곳에 둔다.
 *
 * dryRun이면 아무것도 바꾸지 않고 무엇이 달라지는지만 돌려준다. 화면은
 * 이걸 먼저 보여 주고 확인을 받은 뒤 진짜로 부른다.
 */
async function couponRedeem(user: any, req: VercelRequest, res: VercelResponse) {
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: '쿠폰 코드를 입력해주세요.' });
  const dryRun = req.body?.dryRun === true;

  const [{ data: coupon }, { data: userRow }, { data: sub }] = await Promise.all([
    supabase.from('coupons').select('*').eq('code', code).maybeSingle(),
    supabase.from('users').select('ci, email, name').eq('id', user.userId).maybeSingle(),
    supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle(),
  ]);

  const problem = await checkCoupon(coupon as CouponRow | null, user.userId, userRow?.ci ?? null);
  if (problem) return res.status(400).json({ error: problem });
  const c = coupon as CouponRow;

  // 추천 코드는 '처음 구독하는 친구'를 데려온 대가로 추천인에게 보상이 간다.
  // 이미 구독 중인 사람이 넣으면 새로 데려온 사람이 없는데 보상만 나간다.
  if (referrerIdFromNote(c.note)) {
    return res.status(400).json({ error: '추천 코드는 처음 구독할 때만 사용할 수 있습니다.' });
  }

  const planned = planExistingRedeem(c, sub);
  if ('problem' in planned) return res.status(400).json({ error: planned.problem });
  if (await hasUnsettled('payments', sub.id)) return res.status(409).json({ error: UNSETTLED_WAIT });

  const { data: plan } = await supabase.from('plans').select('*').eq('id', sub.plan_id).maybeSingle();
  if (!plan) return res.status(400).json({ error: '플랜 정보를 찾을 수 없습니다.' });

  const { extendDays } = planned;
  const attachDiscount = planned.discountCycles !== undefined;
  const oldNext: string | null = sub.next_billing_at ?? null;
  const oldEndDate: string | null = sub.current_period_end
    ? new Date(new Date(sub.current_period_end).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
    : null;
  const newNext = oldNext && extendDays > 0 ? addDays(oldNext, extendDays) : oldNext;
  const newEndDate = oldEndDate && extendDays > 0 ? addDays(oldEndDate, extendDays) : oldEndDate;

  // 다음 결제에서 실제로 빠질 금액 — 할인을 붙이면 그 할인으로 계산한다
  const { amount: nextSupply, discount: nextDiscount } = applyDiscounts(
    plan.price, attachDiscount ? c : null, planMonths(plan),
  );
  const nextCharged = withVat(nextSupply);
  const intervalLabel = plan.interval === 'year' ? '연' : '월';

  const lines: string[] = [];
  if (extendDays > 0) {
    lines.push(`이용 기간이 ${extendDays}일 연장됩니다${newNext ? ` (다음 결제일 ${oldNext} → ${newNext})` : ''}`);
  }
  if (attachDiscount) {
    const cycles = planned.discountCycles;
    lines.push(
      `${cycles === null ? '다음 결제부터 계속' : `다음 결제부터 ${cycles}회`} ${couponBenefitLabel({ ...c, trial_days: 0 })} ` +
      `— ${won(nextCharged.total)}/${intervalLabel} (부가세 포함)`,
    );
  }
  const description = lines.join(' · ');

  if (dryRun) {
    return res.status(200).json({
      ok: true, dryRun: true, description,
      extendDays, nextBillingAt: newNext, currentPeriodEnd: newEndDate,
      discount: attachDiscount ? nextDiscount : 0,
      nextAmount: nextCharged.total,
    });
  }

  // 사용 기록을 먼저 남겨 자리를 잡는다. unique(coupon_id, user_id / ci)가
  // 동시에 두 번 누른 요청 중 하나를 막는다 — 기간이 두 번 늘어나면 안 된다.
  const { error: redeemError } = await insertRedemption({
    coupon_id: c.id,
    user_id: user.userId,
    ci: userRow?.ci ?? null,
    subscription_id: sub.id,
    kind: 'existing',
    detail: description,
  });
  if (redeemError) {
    if (redeemError.code === '23505') return res.status(409).json({ error: '이미 사용한 쿠폰입니다.' });
    return res.status(500).json({ error: '쿠폰을 등록하지 못했습니다.' });
  }

  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (extendDays > 0) {
    if (newNext) update.next_billing_at = newNext;
    if (newEndDate) update.current_period_end = `${newEndDate}T00:00:00+09:00`;
  }
  if (attachDiscount) {
    update.coupon_id = c.id;
    update.coupon_remaining_cycles = planned.discountCycles;
  }

  // 읽은 뒤에 결제일·상태가 바뀌었으면(그 사이 크론이 청구했거나 해지·환불)
  // 옛 값 기준으로 미루면 안 된다. 읽은 값 그대로일 때만 바꾼다.
  let q = supabase.from('subscriptions').update(update).eq('id', sub.id).eq('status', sub.status);
  q = oldNext ? q.eq('next_billing_at', oldNext) : q.is('next_billing_at', null);
  const { data: changed, error: updError } = await q.select('id');
  if (updError || !changed || changed.length === 0) {
    // 구독을 못 바꿨으면 쿠폰도 쓰지 않은 것으로 되돌린다
    await supabase.from('coupon_redemptions').delete().eq('coupon_id', c.id).eq('user_id', user.userId);
    return res.status(409).json({ error: '구독 정보가 방금 바뀌었습니다. 새로고침 후 다시 시도해주세요.' });
  }

  await supabase.rpc('increment_coupon_redeemed', { p_coupon_id: c.id })
    .then(async ({ error }) => {
      if (error) await supabase.from('coupons').update({ redeemed_count: c.redeemed_count + 1 }).eq('id', c.id);
    });

  await sendEmail(userRow?.email ?? user.email, `[훈프로] 쿠폰 ${c.code} 적용 완료`, wrapEmail(
    '쿠폰이 적용됐습니다',
    `<p>${userRow?.name ?? user.name}님, 쿠폰 <b style="color:#e8ecf5;">${c.code}</b>이 구독에 적용됐습니다.</p>` +
    `<p>${lines.join('<br>')}</p>` +
    emailButton('구독 관리 열기')),
    { userId: user.userId, kind: 'coupon-redeem', ref: c.id });

  return res.status(200).json({
    ok: true, description, extendDays,
    nextBillingAt: newNext, currentPeriodEnd: newEndDate,
    discount: attachDiscount ? nextDiscount : 0,
    nextAmount: nextCharged.total,
  });
}

async function subscribe(user: any, req: VercelRequest, res: VercelResponse) {
  const { authKey, customerKey, couponCode } = req.body ?? {};
  const planId = String(req.body?.planId || DEFAULT_PLAN_ID);
  if (!authKey || !customerKey) return res.status(400).json({ error: '카드 등록 정보가 없습니다.' });
  if (!process.env.TOSS_SECRET_KEY) return res.status(500).json({ error: '결제 설정이 완료되지 않았습니다. 관리자에게 문의하세요.' });

  const [{ data: existing }, { data: userRow }, { data: plan }] = await Promise.all([
    supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle(),
    supabase.from('users').select('ci, email, name, status, withdrawn_at').eq('id', user.userId).maybeSingle(),
    supabase.from('plans').select('*').eq('id', planId).eq('active', true).maybeSingle(),
  ]);
  if (!plan) return res.status(400).json({ error: '플랜 정보를 찾을 수 없습니다.' });
  if (isBarred(userRow)) return res.status(403).json({ error: '이용할 수 없는 계정입니다. 고객센터에 문의해주세요.' });
  if (existing && ['trial', 'active', 'past_due'].includes(existing.status)) {
    return res.status(409).json({ error: '이미 구독 중입니다. 카드 변경은 마이페이지에서 해주세요.' });
  }
  if (existing) {
    // 조금 전 결제의 응답을 못 받고 다시 온 사람이다. 됐을지도 모르는 결제 위에 또 결제하지 않는다
    const before = await settleFirstPayment(existing);
    if (before === 'opened') {
      return res.status(200).json({ ok: true, status: 'active', nextBillingAt: existing.next_billing_at, recovered: true });
    }
    if (before === 'waiting') return res.status(409).json({ error: FIRST_PAYMENT_WAITING });
    if (before === 'refund') return res.status(409).json({ error: REFUND_FIRST });
  }

  // 쿠폰 검증
  let coupon: CouponRow | null = null;
  if (couponCode) {
    const { data } = await supabase.from('coupons').select('*').eq('code', String(couponCode).trim().toUpperCase()).maybeSingle();
    const problem = await checkCoupon(data as CouponRow | null, user.userId, userRow?.ci ?? null);
    if (problem) return res.status(400).json({ error: problem });
    coupon = data as CouponRow;
  }

  // 빌링키 발급 (카드번호는 토스 보관, 우리는 암호화된 빌링키만 저장)
  const { billingKey, cardSummary } = await tossIssueBillingKey(authKey, customerKey);
  const billingKeyEnc = encryptBillingKey(billingKey);

  const today = kstToday();
  const months = planMonths(plan);
  // 무료 기간은 이제 유형이 아니라 칸이다 — "30일 무료 + 이후 매달 할인"이
  // 한 장의 쿠폰으로 가능하다. 옛 free_period 쿠폰도 같은 함수가 읽는다.
  const trialDays = trialDaysOf(coupon);
  const isTrial = trialDays > 0;
  const periodEnd = isTrial ? addDays(today, trialDays) : addMonths(today, months);

  // 구독 전에 친구를 추천해 둔 사람도 있다. 첫 결제부터 보상을 쓴다.
  const reward = isTrial ? null : await pendingReferralReward(user.userId);
  const { amount: supplyAmount, discount } = applyDiscounts(plan.price, coupon, months, reward?.amount ?? 0);
  const { supply, vat, total: amount } = withVat(supplyAmount);

  const subFields = {
    user_id: user.userId,
    plan_id: plan.id,
    status: isTrial ? 'trial' : 'active',
    billing_key_enc: billingKeyEnc,
    customer_key: customerKey,
    card_summary: cardSummary,
    coupon_id: coupon?.id ?? null,
    // 할인 쿠폰은 결제 1회를 쓴 만큼 회차를 깎는다. 무료 기간으로 시작하면
    // 결제가 없었으므로 깎지 않는다 — 깎으면 "30일 무료 + 3개월 할인" 쿠폰이
    // 무료 기간만으로 한 회차를 잃는다. 할인이 없는 쿠폰은 0으로 둔다.
    coupon_remaining_cycles: coupon && coupon.type !== 'free_period'
      ? (coupon.duration_cycles === null ? null : Math.max(0, coupon.duration_cycles - (isTrial ? 0 : 1)))
      : 0,
    current_period_start: new Date().toISOString(),
    current_period_end: `${periodEnd}T00:00:00+09:00`,
    next_billing_at: periodEnd,
    fail_count: 0,
    cancel_at_period_end: false,
    canceled_at: null,
    updated_at: new Date().toISOString(),
  };

  let subId: string;
  if (existing) {
    // 읽은 그대로일 때만 바꾼다. 창을 둘 열고 신청해도 한 번만 결제되게
    let q = supabase.from('subscriptions').update(subFields).eq('id', existing.id).eq('status', existing.status);
    q = existing.updated_at ? q.eq('updated_at', existing.updated_at) : q.is('updated_at', null);
    const { data: taken, error } = await q.select('id');
    if (error) return res.status(500).json({ error: '구독 정보를 저장하지 못했습니다.' });
    if (!taken || taken.length === 0) return res.status(409).json({ error: '신청이 이미 진행 중입니다. 잠시 후 [구독 관리]에서 확인해주세요.' });
    subId = existing.id;
  } else {
    const { data, error } = await supabase.from('subscriptions').insert(subFields).select('id').single();
    if (error || !data) return res.status(500).json({ error: '구독 정보를 저장하지 못했습니다.' });
    subId = data.id;
  }

  const contact = { email: userRow?.email ?? user.email, name: userRow?.name ?? user.name ?? '' };

  // 무료 기간 쿠폰이면 0원 — 결제 없이 시작
  if (isTrial) {
    await sendEmail(contact.email, `[훈프로] 무료 이용 시작 (${trialDays}일)`, wrapEmail(
      '무료 이용이 시작됐습니다',
      `<p>${contact.name}님, 지금부터 모든 AI 도구를 무료로 이용할 수 있습니다.</p>` +
      `<p>무료 기간 종료일 <b style="color:#e8ecf5;">${periodEnd}</b>부터 ${won(withVat(supplyAmount).total)}/${plan.interval === 'year' ? '연' : '월'}이 등록하신 카드로 자동결제됩니다.` +
      (discount > 0 ? ` (쿠폰 할인 ${won(withVat(discount).total)} 적용가 · 부가세 포함)` : ' (부가세 포함)') +
      `<br>그 전에 언제든 해지하실 수 있고, 해지하면 결제되지 않습니다.</p>` +
      emailButton('훈프로 열기')),
      // 무료 기간이 짧으면 이 메일이 곧 사전 고지다. 종료일과 금액을 함께 적었으므로, 크론이 같은 결제일로
      // 또 보내지 않게 같은 열쇠를 쓴다. 기간이 길면 크론이 결제 7일 전에 다시 알린다 (noticeStillCounts)
      { userId: user.userId, kind: 'billing-notice', ref: periodEnd });
    if (coupon) {
      await recordCouponUse(coupon, { userId: user.userId, ci: userRow?.ci ?? null, subId }, `${trialDays}일 무료로 시작 (첫 결제일 ${periodEnd})`);
    }
    return res.status(200).json({ ok: true, status: 'trial', nextBillingAt: periodEnd });
  }

  // 첫 결제
  const order: ChargeOrder = {
    subscription_id: subId,
    user_id: user.userId,
    order_id: newOrderId(),
    order_name: `${plan.name} 구독`,
    amount,
    supply_amount: supply,
    vat_amount: vat,
    discount,
  };
  const closeSub = async () => {
    const fields = { status: 'canceled', canceled_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    let { error } = await supabase.from('subscriptions').update(fields).eq('id', subId);
    if (error) ({ error } = await supabase.from('subscriptions').update(fields).eq('id', subId));
    if (error) await logSystemError('첫 결제', `결제되지 않은 구독을 닫지 못했습니다 — 결제 없이 이용할 수 있으니 확인해 주세요 (주문 ${order.order_id})`, { detail: error.message, userId: user.userId });
  };
  if (!(await openPayment('payments', order))) {
    await closeSub();
    return res.status(500).json({ error: '결제 기록을 만들지 못해 결제하지 않았습니다. 잠시 후 다시 시도해주세요.' });
  }
  const result = await tossCharge(billingKey, customerKey, order.order_id, amount, order.order_name, contact.email, contact.name);
  await closePayment('payments', order.order_id, result);
  if (!result.ok) {
    // 첫 결제 실패 → 구독을 시작하지 않음
    await closeSub();
    if (result.uncertain) {
      await logSystemError('첫 결제', '첫 결제 결과를 확인하지 못했습니다 — 다시 신청할 때와 매일 크론이 주문 번호로 확인합니다', {
        detail: `${order.order_id} ${result.failReason ?? ''}`, userId: user.userId,
      });
      return res.status(409).json({ error: FIRST_PAYMENT_WAITING });
    }
    return res.status(402).json({ error: `결제에 실패했습니다: ${result.failReason}` });
  }

  await finishFirstPayment({
    userId: user.userId, ci: userRow?.ci ?? null, contact, subId, plan, coupon,
    rewardId: reward?.id ?? null, order, receiptUrl: result.receiptUrl, nextBillingAt: periodEnd,
  });
  return res.status(200).json({ ok: true, status: 'active', nextBillingAt: periodEnd });
}

const FIRST_PAYMENT_WAITING =
  '결제 결과를 확인하는 중입니다. 두 번 결제되지 않도록 잠시 막아 두었습니다. 3분쯤 뒤 다시 신청해주세요 — 이미 결제됐다면 추가 결제 없이 바로 시작됩니다.';

const REFUND_FIRST = '앞서 하신 결제가 확인됐지만 구독을 열 수 없어 환불해 드릴 예정입니다. 다시 결제하지 마시고 고객센터에 문의해 주세요.';

/** 쿠폰 사용 기록 (CI 기준 1인 1회 어뷰징 차단) */
async function recordCouponUse(
  coupon: CouponRow, who: { userId: string; ci: string | null; subId: string }, detail: string,
): Promise<void> {
  // unique 제약(coupon_id+user_id, coupon_id+ci)이 동시 요청의 중복 사용을 막는다.
  // 삽입이 실패하면 이미 사용한 쿠폰이므로 사용 횟수를 올리지 않는다.
  const { error: redeemError } = await insertRedemption({
    coupon_id: coupon.id,
    user_id: who.userId,
    ci: who.ci,
    subscription_id: who.subId,
    kind: 'subscribe',
    detail,
  });
  if (redeemError) {
    console.warn('[billing] coupon redemption already recorded', coupon.id, who.userId);
    return;
  }
  const { error } = await supabase.rpc('increment_coupon_redeemed', { p_coupon_id: coupon.id });
  // RPC가 없는 환경(마이그레이션 전)에서는 기존 방식으로 보정
  if (error) await supabase.from('coupons').update({ redeemed_count: coupon.redeemed_count + 1 }).eq('id', coupon.id);
}

/** 첫 결제가 끝난 뒤의 일 — 추천 보상, 시작 메일, 운영자 문자, 쿠폰 사용 기록 */
async function finishFirstPayment(o: {
  userId: string; ci: string | null; contact: { email: string; name: string }; subId: string;
  plan: any; coupon: CouponRow | null; rewardId: string | null;
  order: ChargeOrder; receiptUrl?: string; nextBillingAt: string;
}): Promise<void> {
  const { order, contact } = o;
  const discount = Number(order.discount ?? 0);
  if (o.rewardId) await consumeReferralReward(o.rewardId, order.order_id);
  await grantReferralReward(o.coupon, o.userId);

  await sendEmail(contact.email, `[훈프로] 구독 시작 — ${won(order.amount)} 결제 완료`, wrapEmail(
    '구독이 시작됐습니다',
    `<p>${contact.name}님, ${order.order_name} 구독이 시작됐습니다. 이제 모든 AI 도구를 이용할 수 있습니다.</p>` +
    `<p>결제 금액: <b style="color:#e8ecf5;">${won(order.amount)}</b>${discount > 0 ? ` (쿠폰 할인 ${won(discount)})` : ''}<br>다음 결제일: <b style="color:#e8ecf5;">${o.nextBillingAt}</b></p>` +
    (o.receiptUrl ? emailButton('영수증 보기', o.receiptUrl) : emailButton('훈프로 열기'))),
    { userId: o.userId, kind: 'subscribe-ok', ref: order.order_id });
  if (order.amount > 0) await sendAdminSms(paymentSmsText('신규', contact.name, order.amount, o.plan.name));

  if (o.coupon) {
    await recordCouponUse(o.coupon, { userId: o.userId, ci: o.ci, subId: o.subId },
      `첫 결제 ${won(order.amount)}${discount > 0 ? ` (할인 ${won(withVat(discount).total)} · 부가세 포함)` : ''}`);
  }
}

/**
 * 결과를 받지 못한 첫 결제를 정리한다. 다시 신청할 때와 매일 크론이 부른다.
 *   opened   그때 결제가 됐었다 — 구독을 열고 시작 메일까지 보냈다
 *   closed   결제되지 않았다 — 실패로 닫았다 (새로 결제해도 된다)
 *   waiting  아직 모른다 — 새로 결제하면 안 된다
 *   none     확인할 첫 결제가 없다
 *   refund   결제됐는데 열어 줄 사람이 없다 (탈퇴·이용 중지) — 운영자에게 환불하라고 알렸다
 */
type Settled = 'opened' | 'closed' | 'waiting' | 'none' | 'refund';
async function settleFirstPayment(sub: any): Promise<Settled> {
  const { data: rows, error } = await supabase.from('payments').select('*')
    .eq('subscription_id', sub.id).order('created_at', { ascending: false }).limit(1);
  if (error) return 'waiting';
  const last: any = rows?.[0];
  if (!isUnsettled(last) || !isFirstAttempt(sub, last)) return 'none';

  const found = await lookupAttempt(last);
  if (found.state === 'unknown') return 'waiting';
  const result = chargeResultOf(found);
  if (!result.ok) {
    await closePayment('payments', last.order_id, result);
    return 'closed';
  }

  const [{ data: plan }, { data: userRow, error: userError }, { data: coupon }, reward] = await Promise.all([
    supabase.from('plans').select('*').eq('id', sub.plan_id).maybeSingle(),
    supabase.from('users').select('ci, email, name, status, withdrawn_at').eq('id', sub.user_id).maybeSingle(),
    sub.coupon_id
      ? supabase.from('coupons').select('*').eq('id', sub.coupon_id).maybeSingle()
      : Promise.resolve({ data: null }),
    pendingReferralReward(sub.user_id),
  ]);
  if (userError) return 'waiting';
  if (isBarred(userRow)) {
    // 그 사이 탈퇴했거나 이용이 중지된 회원이다. 열면 로그인도 못 하는 사람에게 매달 청구된다
    await closePayment('payments', last.order_id, result);
    await logSystemError('첫 결제', `탈퇴했거나 이용이 중지된 회원의 결제가 확인됐습니다 — 환불해 주세요 (주문 ${last.order_id})`, { userId: sub.user_id });
    return 'refund';
  }

  // 구독부터 연다. 결제 줄을 먼저 '결제됨'으로 적으면, 구독을 못 열었을 때 다음 신청이 또 결제한다.
  // 못 열었으면 결제 줄은 '확인 중' 그대로다 — 다시 신청하거나 밤에 크론이 돌 때 다시 연다
  const { data: opened } = await supabase.from('subscriptions')
    .update({ status: 'active', canceled_at: null, updated_at: new Date().toISOString() })
    .eq('id', sub.id).eq('status', 'canceled').select('id');
  if (!opened || opened.length === 0) {
    await logSystemError('첫 결제', `첫 결제가 확인됐는데 구독을 열지 못했습니다 — 밤에 다시 엽니다 (주문 ${last.order_id})`, { userId: sub.user_id });
    return 'waiting';
  }
  await closePayment('payments', last.order_id, result);
  // 그 주문에 추천 보상 할인이 들어 있었나 — 쿠폰만으로 깎인 것보다 많이 깎였으면 그렇다
  const fromCoupon = plan ? applyDiscounts(plan.price, coupon as CouponRow | null, planMonths(plan)).discount : 0;
  await finishFirstPayment({
    userId: sub.user_id, ci: userRow?.ci ?? null, contact: { email: userRow?.email ?? '', name: userRow?.name ?? '' },
    subId: sub.id, plan: plan ?? { name: last.order_name }, coupon: coupon as CouponRow | null,
    rewardId: Number(last.discount ?? 0) > fromCoupon ? reward?.id ?? null : null,
    order: last, receiptUrl: result.receiptUrl, nextBillingAt: String(sub.next_billing_at),
  });
  return 'opened';
}

async function cancelSubscription(user: any, req: VercelRequest, res: VercelResponse) {
  const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle();
  if (!sub || sub.status === 'canceled') return res.status(404).json({ error: '진행 중인 구독이 없습니다.' });

  // 해지 사유 — 선택 입력. 개선 지점을 찾기 위한 수집이므로 없어도 해지는 진행한다.
  const reason = CANCEL_REASONS.includes(String(req.body?.reason)) ? String(req.body.reason) : null;
  const reasonDetail = String(req.body?.reasonDetail || '').trim().slice(0, 500) || null;

  // 정지 상태는 즉시 종료, 그 외에는 남은 기간까지 이용 후 종료 (자동결제만 중단)
  const now = new Date().toISOString();
  const canceledNow = sub.status === 'paused';
  const saved = await saveSubscription(sub.id, {
    ...(canceledNow ? { status: 'canceled', next_billing_at: null } : { cancel_at_period_end: true }),
    canceled_at: now, cancel_reason: reason, cancel_reason_detail: reasonDetail,
  });
  // 저장되지 않았는데 '해지됐다'고 하면 다음 달에 결제된다
  if (!saved) return res.status(503).json({ error: '해지를 저장하지 못했습니다. 잠시 후 다시 눌러주세요.' });
  return res.status(200).json(canceledNow ? { ok: true, canceledNow } : { ok: true, canceledNow, usableUntil: sub.current_period_end });
}

/** 구독을 바꾸고 정말 저장됐는지 돌려준다 */
async function saveSubscription(id: string, fields: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await supabase.from('subscriptions')
    .update({ ...fields, updated_at: new Date().toISOString() }).eq('id', id).select('id');
  return !error && (data?.length ?? 0) > 0;
}

async function resumeSubscription(user: any, res: VercelResponse) {
  const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle();
  if (!sub || !sub.cancel_at_period_end || sub.status === 'canceled') {
    return res.status(400).json({ error: '해지 예약 상태가 아닙니다.' });
  }
  // 무료 이용권으로 쓰는 사람은 카드가 없다. 그대로 되살리면 끝나는 날 아무 안내 없이 정지된다
  if (!sub.billing_key_enc) {
    return res.status(400).json({ error: '등록된 카드가 없습니다. [카드 변경]으로 카드를 먼저 등록해주세요. 등록해도 이용 기간이 끝날 때까지는 결제되지 않습니다.' });
  }
  if (!(await saveSubscription(sub.id, { cancel_at_period_end: false, canceled_at: null }))) {
    return res.status(503).json({ error: '저장하지 못했습니다. 잠시 후 다시 눌러주세요.' });
  }
  return res.status(200).json({ ok: true });
}

async function changeCard(user: any, req: VercelRequest, res: VercelResponse) {
  const { authKey, customerKey } = req.body ?? {};
  if (!authKey || !customerKey) return res.status(400).json({ error: '카드 등록 정보가 없습니다.' });

  const [{ data: sub }, { data: userRow }] = await Promise.all([
    supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle(),
    supabase.from('users').select('email, name').eq('id', user.userId).maybeSingle(),
  ]);
  if (!sub || sub.status === 'canceled') return res.status(404).json({ error: '진행 중인 구독이 없습니다.' });
  const { data: plan } = await supabase.from('plans').select('*').eq('id', sub.plan_id).maybeSingle();

  const { billingKey, cardSummary } = await tossIssueBillingKey(authKey, customerKey);
  const card = { billing_key_enc: encryptBillingKey(billingKey), customer_key: customerKey, card_summary: cardSummary };
  // 결제 실패로 밀려 있거나 정지 상태면 새 카드로 바로 다시 결제한다 → 성공하면 바로 복구된다.
  // 정지 상태도 '재시도 중'으로 바꿔 두고 청구한다. 결제된 뒤 기록이 끊겨도 밤에 크론이 이어받게 (크론은 정지 상태를 보지 않는다).
  // fail_count는 그대로 둔다 — 실패하면 chargeSubscription이 횟수를 보고 다시 정지시킨다. 리셋하면 카드 변경만 반복해
  // 무료로 쓸 수 있다. 해지를 예약했으면 청구하지 않는다.
  const chargeNow = (sub.status === 'past_due' || sub.status === 'paused') && !sub.cancel_at_period_end;
  const fields = { ...card, ...(chargeNow ? { status: 'past_due', next_billing_at: kstToday() } : {}) };
  if (!(await saveSubscription(sub.id, fields))) return res.status(503).json({ error: '카드를 저장하지 못했습니다. 잠시 후 다시 시도해주세요.' });
  if (!chargeNow) return res.status(200).json({ ok: true, reactivated: false, cardSummary });

  const result = await chargeSubscription({ ...sub, ...fields }, plan, userRow ?? user);
  if (result.ok) return res.status(200).json({ ok: true, reactivated: true, cardSummary });
  if (result.uncertain) {
    return res.status(502).json({ error: '카드는 변경됐지만 결제 결과를 확인하지 못했습니다. 다시 결제하지 마시고 기다려주세요. 내일 새벽에 자동으로 확인합니다.' });
  }
  if (result.skipped) return res.status(409).json({ error: '카드는 변경됐습니다. 결제가 이미 진행 중이니 잠시 후 [구독 관리]에서 확인해주세요.' });
  return res.status(402).json({ error: `카드는 변경됐지만 결제에 실패했습니다: ${result.failReason}` });
}

// 환불(확정 정책): 결제 후 7일 이내 + 사용 이력 없음 → 전액 / 그 외 → 잔여 기간 일할 (월요금÷30, 원단위 절사)
async function refund(user: any, res: VercelResponse) {
  const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', user.userId).maybeSingle();
  if (!sub || sub.status === 'canceled') return res.status(404).json({ error: '진행 중인 구독이 없습니다.' });
  // 방금 청구한 결과를 모르는 채로 환불하면, 결제된 돈은 그대로 두고 구독만 끝낼 수 있다
  if (await hasUnsettled('payments', sub.id)) return res.status(409).json({ error: UNSETTLED_WAIT });

  // 자리를 먼저 잡는다. 예전에는 토스에 환불을 부른 뒤에야 상태를 바꿔서,
  // 같은 순간 두 번 누르면 둘 다 검사를 통과하고 둘 다 승인됐다. 토스는
  // 남은 금액이 있는 한 부분 취소를 거듭 받아 주므로, 반달치 환불 요청
  // 두 번이면 한 달치가 통째로 빠져나갔다. 게다가 결제 기록은 마지막에
  // 덮어써져 한 번만 환불한 것으로 남아 장부에서도 보이지 않았다.
  //
  // status가 아직 그대로일 때만 바꾼다. 진 쪽은 0행이 바뀌어 여기서 멈춘다.
  // 환불은 어차피 구독을 끝내므로 'canceled'로 먼저 옮겨 자리를 잡는다.
  // 두 번째 요청은 위의 `sub.status === 'canceled'` 검사에 걸려 멈춘다.
  // 토스 호출이 실패하면 원래 상태로 되돌린다 — 돈은 안 돌려주고 구독만
  // 끊긴 채로 두면 안 된다.
  const prevStatus = sub.status;
  const claim = await supabase
    .from('subscriptions')
    .update({ status: 'canceled', updated_at: new Date().toISOString() })
    .eq('id', sub.id)
    .eq('status', prevStatus)
    .select('id');
  if (claim.error || (claim.data?.length ?? 0) === 0) {
    return res.status(409).json({ error: '환불 처리가 이미 진행 중입니다. 잠시 후 [구독 관리]에서 확인해주세요.' });
  }
  const releaseClaim = async () => {
    if (await saveSubscription(sub.id, { status: prevStatus }) || await saveSubscription(sub.id, { status: prevStatus })) return;
    await logSystemError('환불', `환불하지 않았는데 구독이 끝난 채로 남았습니다 — ${prevStatus}로 되돌려 주세요 (구독 ${sub.id})`, { userId: user.userId });
  };

  const endNow = {
    status: 'canceled',
    canceled_at: new Date().toISOString(),
    current_period_end: new Date().toISOString(),
    next_billing_at: null,
    cancel_at_period_end: false,
    updated_at: new Date().toISOString(),
  };

  // 무료 기간 중이거나 결제 이력이 없으면 환불 금액 없이 즉시 종료
  const { data: payment } = await supabase
    .from('payments')
    .select('*')
    .eq('subscription_id', sub.id)
    .eq('status', 'paid')
    .gt('amount', 0)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (sub.status === 'trial' || !payment?.payment_key) {
    await supabase.from('subscriptions').update(endNow).eq('id', sub.id);
    return res.status(200).json({ ok: true, refunded: 0, message: '결제 이력이 없어 즉시 해지 처리됐습니다.' });
  }

  // 환불은 계정당 한 번이다 (약관 7조 3항). 해지는 횟수와 상관없이 늘 된다.
  //
  // 막지 않으면 구독 → 며칠 몰아 쓰기 → 환불 → 재구독을 무한히 돌릴 수 있다.
  // 한도가 하루 단위라 그렇게 쓰면 우리가 무는 돈이 받은 돈보다 커지고, 그
  // 부담은 성실하게 쓰는 다른 구독자에게 간다. 마음이 바뀐 사람에게 한 번은
  // 충분하고, 그 뒤로도 해지는 언제든 된다 — 이미 낸 기간은 그대로 쓴다.
  const { data: pastRefund, error: pastErr } = await supabase
    .from('payments')
    .select('id')
    .eq('user_id', user.userId)
    .in('status', ['refunded', 'partial_refund'])
    .limit(1);
  if (pastErr) {
    console.error('[환불] 이전 환불 조회 실패', { code: pastErr.code, detail: pastErr.message });
    await releaseClaim();
    return res.status(503).json({ error: '잠시 후 다시 시도해주세요.', retryable: true });
  }
  if ((pastRefund?.length ?? 0) > 0) {
    await releaseClaim();
    return res.status(409).json({
      error: '환불은 계정당 한 번만 가능합니다. [해지]를 누르면 이미 결제한 기간까지 이용하고 자동결제가 멈춥니다.',
      useCancel: true,
    });
  }

  const approvedAt = new Date(payment.approved_at ?? payment.created_at);
  const within7Days = Date.now() - approvedAt.getTime() <= 7 * 86400000;

  // 사용 이력 판정 — 과금되는 모든 기능을 포함해야 한다.
  //  · api_calls     : 모델 호출 로깅 (원가가 남는 모든 호출)
  //  · feature_usage : 소싱AI·리뷰 분석·순위 추적 등 한도를 세는 기능.
  //                    모델을 안 부르는 것도 있어 api_calls에는 안 남는다.
  //                    여기를 빠뜨리면 원가가 큰 소싱 기능만 일주일 쓰고
  //                    전액 환불받는 우회가 가능하다.
  //
  // 예전에는 api_usage를 봤는데 그 테이블에 쓰는 코드가 하나도 없어 늘 비어
  // 있었다. 두 갈래 중 한쪽이 조용히 죽어 있었던 셈이다.
  //
  // 조회가 실패하면 "사용함"으로 간주해 전액 환불로 흘러가지 않게 한다.
  const usedFrom = approvedAt.toISOString();
  const usedFromDate = usedFrom.slice(0, 10);
  const [callsRes, usageRes] = await Promise.all([
    supabase.from('api_calls')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.userId)
      .gte('created_at', usedFrom),
    supabase.from('feature_usage')
      .select('call_count')
      .eq('user_id', user.userId)
      .gte('date', usedFromDate)
      .gt('call_count', 0)
      .limit(1),
  ]);
  const unusedConfirmed =
    !callsRes.error && (callsRes.count ?? 0) === 0 &&
    !usageRes.error && (usageRes.data?.length ?? 0) === 0;

  let refundAmount: number;
  let reason: string;
  if (within7Days && unusedConfirmed) {
    refundAmount = payment.amount;
    reason = '7일 이내 미사용 전액 환불';
  } else {
    const { data: subPlan } = await supabase.from('plans').select('interval').eq('id', sub.plan_id).maybeSingle();

    // 월간은 쓰기 시작했으면 환불하지 않는다. 결제한 달 끝까지 그대로 쓰고
    // 다음 결제만 멈춘다 — 넷플릭스·쿠팡와우를 비롯한 구독 서비스의 일반적인
    // 방식이고, 결제한 기간의 서비스를 다 제공하므로 '공급되지 않은 부분'이
    // 없다. 일할 환불을 없애면 구독→몰아쓰기→환불→재구독 경로도 함께 막힌다.
    //
    // 연간은 다르다. 열 달치를 안 돌려주면 계속거래로 다툼의 여지가 있고,
    // 한국의 연간 구독 상품들도 대개 정가 월 환산으로 재정산해 돌려준다.
    if (subPlan?.interval !== 'year') {
      // 자리를 잡아 둔 것을 되돌리고, 기간 만료 해지로 안내한다
      await releaseClaim();
      return res.status(409).json({
        error: '이미 이용하신 기간은 환불되지 않습니다. [해지]를 누르면 결제한 기간까지 그대로 이용하고 다음 결제가 멈춥니다.',
        useCancel: true,
      });
    }

    {
      // 연간 해지: 할인 없는 월간 요금으로 사용 기간을 재정산한 뒤 차액 환불
      // 환불액 = 연간 결제액 − (월간 요금 ÷ 30 × 사용일수, 사용일은 올림)
      const { data: monthlyPlan } = await supabase
        .from('plans').select('price').eq('interval', 'month').eq('active', true).maybeSingle();
      // 결제액(payment.amount)이 세액 포함이므로 차감할 월간 요금도 같은 기준으로 맞춘다.
      // 공급가액으로 빼면 사용료를 실제보다 적게 떼어 환불이 과다해진다.
      const monthlyPrice = withVat(monthlyPlan?.price ?? 49800).total;
      const usedDays = Math.max(1, Math.ceil((Date.now() - approvedAt.getTime()) / 86400000));
      const usedCharge = Math.floor((monthlyPrice / 30) * usedDays);
      refundAmount = Math.max(0, payment.amount - usedCharge);
      reason = `연간 해지 재정산 (사용 ${usedDays}일 × 월간 요금 일할 ${won(usedCharge)} 차감)`;
    }
  }

  if (refundAmount > 0) {
    const cancel = await tossCancelPayment(
      payment.payment_key,
      reason,
      refundAmount === payment.amount ? undefined : refundAmount,
      // 이 결제를 이 금액으로 취소하는 일은 한 번뿐이다
      `refund:${payment.id}:${refundAmount}`,
    );
    if (!cancel.ok) {
      await releaseClaim();
      return res.status(502).json({ error: `환불 처리에 실패했습니다: ${cancel.message}` });
    }
    await supabase.from('payments').update({
      status: refundAmount === payment.amount ? 'refunded' : 'partial_refund',
      refunded_amount: refundAmount,
      refunded_at: new Date().toISOString(),
    }).eq('id', payment.id);
  }

  await supabase.from('subscriptions').update(endNow).eq('id', sub.id);
  await sendEmail(user.email, '[훈프로] 환불 및 해지 완료', wrapEmail(
    '환불 및 해지가 완료됐습니다',
    `<p>${user.name}님, 구독이 해지됐습니다.</p>` +
    `<p>환불 금액: <b style="color:#e8ecf5;">${won(refundAmount)}</b><br><span style="color:#8a92a6;">${reason}</span></p>` +
    `<p style="color:#8a92a6;">카드사 사정에 따라 환불 반영까지 3~7영업일이 소요될 수 있습니다.</p>`),
    { userId: user.userId, kind: 'refund-ok', ref: payment.order_id });
  return res.status(200).json({ ok: true, refunded: refundAmount, message: reason });
}

// ── 웹훅 ─────────────────────────────────────────────────

// 토스 웹훅에는 서명이 없으므로 수신값을 믿지 않고 paymentKey로 결제를 재조회해 반영
async function tossWebhook(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const paymentKey = req.body?.data?.paymentKey || req.body?.paymentKey;

  // 웹훅이 실제로 도착하는지 로그로 남긴다. 주소가 살아 있는 것과 토스가
  // 진짜 보내는 것은 다르고, 이 핸들러는 성공해도 눈에 보이는 흔적이 없어
  // 첫 실거래 때 도착 여부를 확인할 방법이 없었다.
  // 키 값은 남기지 않는다 — 이벤트 종류와 우리 주문번호만 남긴다.
  console.log('[토스 웹훅] 수신', {
    eventType: req.body?.eventType ?? null,
    orderId: req.body?.data?.orderId ?? req.body?.orderId ?? null,
    status: req.body?.data?.status ?? null,
    hasPaymentKey: Boolean(paymentKey),
  });

  if (!paymentKey || !process.env.TOSS_SECRET_KEY) return res.status(200).json({ ok: true });

  // 200이 아니면 토스가 나중에 다시 보낸다. 반영하지 못했는데 200을 주면, 환불받은 사람이 계속 쓰고 다음 달에 또 청구된다
  const retryLater = () => res.status(500).json({ error: 'retry' });

  const lookup = await fetch(`${TOSS_API}/v1/payments/${encodeURIComponent(paymentKey)}`, {
    headers: tossHeaders(), signal: AbortSignal.timeout(TOSS_LOOKUP_TIMEOUT_MS),
  });
  if (!lookup.ok) {
    console.error('[토스 웹훅] 결제 조회 실패', { status: lookup.status });
    // 우리 결제가 아니면(없는 결제 키) 다시 받아도 같다
    return lookup.status === 400 || lookup.status === 404 ? res.status(200).json({ ok: true }) : retryLater();
  }
  const payment: any = await lookup.json();

  const statusMap: Record<string, string> = {
    DONE: 'paid',
    CANCELED: 'refunded',
    PARTIAL_CANCELED: 'partial_refund',
    ABORTED: 'failed',
    EXPIRED: 'failed',
  };
  const mapped = statusMap[payment.status];
  if (!mapped || !payment.orderId) return res.status(200).json({ ok: true });
  // 토스 관리자 화면에서 취소하면 앱을 거치지 않으므로 환불액이 남지 않는다.
  // 총액 − 잔액으로 역산해 기록해야 순매출 집계가 맞는다.
  const refundedAmount = Math.max(0, Number(payment.totalAmount ?? 0) - Number(payment.balanceAmount ?? 0));
  const isRefund = mapped === 'refunded' || mapped === 'partial_refund';
  const now = new Date().toISOString();

  const { data: row, error } = await supabase.from('payments').select('*').eq('order_id', payment.orderId).maybeSingle();
  if (error) return retryLater();
  if (!row) {
    // 훈프로 결제가 아니다 — AI 김선생 구독이나 추가 크레딧이다. 취소만 반영하면 된다
    return isRefund && !(await aikimTossRefund(payment.orderId, mapped, refundedAmount)) ? retryLater() : res.status(200).json({ ok: true });
  }
  if (mapped === 'paid' && row.status === 'failed') {
    // 결과를 확인 중인 줄은 여기서 '결제됨'으로 바꾸지 않는다. 구독까지 함께 여는 쪽(settleFirstPayment·크론)이 정리한다
    if (isUnsettled(row)) return res.status(200).json({ ok: true });
    // 있을 수 없는 일이지만, 있다면 회원은 돈만 내고 못 쓰거나 다시 청구된다
    await logSystemError('자동결제', `실패로 적은 결제가 토스에서는 결제됐습니다 — 환불할지 확인해 주세요 (주문 ${payment.orderId})`, { userId: row.user_id ?? null });
  }

  const { error: saveError } = await supabase.from('payments').update({
    status: mapped,
    payment_key: payment.paymentKey,
    receipt_url: payment.receipt?.url ?? null,
    approved_at: payment.approvedAt ?? null,
    ...(isRefund ? { refunded_amount: refundedAmount, refunded_at: row.refunded_at ?? now } : {}),
  }).eq('id', row.id);
  if (saveError) return retryLater();
  console.log('[토스 웹훅] 반영', { orderId: payment.orderId, status: mapped });

  // 앱이 아닌 토스 관리자 화면에서 전액 취소했거나 카드사 이의제기가 들어온 경우.
  // 결제만 되돌리고 구독을 그대로 두면 환불받은 사용자가 계속 이용하고
  // 다음 달 크론이 또 청구한다. 구독도 함께 종료한다.
  // 단, 지난 기간의 결제를 환불한 것이면 지금 구독은 그대로 둔다 — 이번 달은 따로 결제했다.
  if (mapped === 'refunded' && row.user_id) {
    const { data: sub, error: subError } = await supabase.from('subscriptions').select('*').eq('user_id', row.user_id).maybeSingle();
    if (subError) return retryLater();
    if (sub && sub.status !== 'canceled' && paymentVsPeriod(sub, row) !== 'before') {
      const another = await paidByAnother('payments', sub, row.id);
      if (another === null) return retryLater();
      if (another) return res.status(200).json({ ok: true });
      const ended = await saveSubscription(sub.id, {
        status: 'canceled', canceled_at: now, current_period_end: now, next_billing_at: null, cancel_reason: 'toss-refund',
      });
      if (!ended) return retryLater();
    }
  }
  return res.status(200).json({ ok: true });
}

// ── 크론: 결제일 청구 + 사전 고지 ─────────────────────────

/**
 * 크론이 이만큼 돌았으면 토스에 묻는 일을 새로 시작하지 않는다. 토스가 아예 답하지 않으면 한 건에 2분 반까지 걸려
 * (tossCharge), 몇 건만 겹쳐도 함수 제한 시간 300초를 넘긴다 — 그러면 AI 김선생 청구도, 운영 요약 메일도,
 * 실행 기록도 없이 죽는다. 못 한 청구는 결제일이 그대로 남아 다음 날 맨 먼저 한다.
 */
const CRON_TOSS_BUDGET_MS = 120_000;

async function reportPostponed(source: string, count: number): Promise<void> {
  if (count > 0) await logSystemError(source, `토스 응답이 늦어 구독 ${count}건을 오늘 청구하지 못했습니다 — 내일 먼저 청구합니다`);
}

async function chargeDue(req: VercelRequest, res: VercelResponse) {
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const bearer = req.headers.authorization;
  const admin = verifyAuth(req);
  if (!(cronSecret && bearer === `Bearer ${cronSecret}`) && !admin?.isAdmin) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const startedAt = Date.now();
  const hasTime = () => Date.now() - startedAt < CRON_TOSS_BUDGET_MS;
  const today = kstToday();
  const summary = { charged: 0, failed: 0, canceled: 0, notified: 0 };

  // 1) 결제 7일 전 사전 고지 — 놓친 것까지 따라잡는다
  //
  // 예전에는 결제일이 '정확히 7일 뒤'인 구독만 찾았다. 크론이 하루 실패하면
  // 그날 대상자는 영영 고지를 못 받고, 그 사실조차 아무도 몰랐다. 약관에
  // 적어 둔 의무를 하루치 장애로 어기게 된다.
  //
  // 이제 '7일 안에 결제될 구독' 전부를 보고, 그중 아직 안 보낸 것만 보낸다.
  // 중복은 email_log의 (사용자, 종류, 결제일) 유일 색인이 막는다.
  const noticeHorizon = addDays(today, 7);
  const { data: upcoming } = await supabase
    .from('subscriptions')
    .select('*, users(email, name, status, withdrawn_at), plans(name, price, interval)')
    .in('status', ['trial', 'active'])
    .gte('next_billing_at', today)
    .lte('next_billing_at', noticeHorizon)
    .eq('cancel_at_period_end', false);

  const pending = upcoming ?? [];
  const alreadySent = new Set<string>();
  /** 무료 이용 시작 메일처럼 너무 일찍 보낸 것만 있는 사람 — 다시 알린다 */
  const sentTooEarly = new Set<string>();
  if (pending.length > 0) {
    const dates = [...new Set(pending.map(s => String(s.next_billing_at)))];
    const { data: sentRows } = await supabase
      .from('email_log')
      .select('user_id, ref, sent_at')
      .eq('kind', 'billing-notice')
      .eq('ok', true)
      .in('ref', dates.flatMap(d => [d, d + NOTICE_AGAIN]));
    for (const r of sentRows ?? []) {
      const date = String(r.ref).slice(0, 10);
      const counts = r.ref !== date || noticeStillCounts(r.sent_at, date);
      (counts ? alreadySent : sentTooEarly).add(`${r.user_id}|${date}`);
    }
  }

  for (const sub of pending) {
    const u = (sub as any).users, p = (sub as any).plans;
    if (!u?.email || !p || isBarred(u)) continue;
    const billDate = String(sub.next_billing_at);
    if (alreadySent.has(`${sub.user_id}|${billDate}`)) continue;
    // 어제 청구한 결과를 확인하는 중이다. 이미 결제됐을 수 있는데 '결제 예정'이라고 하면 두 번 빠지는 줄 안다
    if (await hasUnsettled('payments', sub.id)) continue;

    // 고지 금액은 실제로 빠질 금액이어야 한다. 요금표 가격은 공급가액이고,
    // 쿠폰과 추천 보상이 붙으면 더 내려간다. 정가를 적어 보내면 카드에
    // 찍히는 금액과 달라져 고지가 제 역할을 못 한다.
    let coupon: CouponRow | null = null;
    if (sub.coupon_id && (sub.coupon_remaining_cycles === null || sub.coupon_remaining_cycles > 0)) {
      const { data } = await supabase.from('coupons').select('*').eq('id', sub.coupon_id).maybeSingle();
      if (data && data.type !== 'free_period') coupon = data as CouponRow;
    }
    const reward = await pendingReferralReward(sub.user_id);
    const { amount: supplyAmount, discount } = applyDiscounts(p.price, coupon, planMonths(p), reward?.amount ?? 0);
    const charged = withVat(supplyAmount);
    const again = sentTooEarly.has(`${sub.user_id}|${billDate}`);
    // 무료로 쓰던 사람에게는 '첫 결제'라고 말한다. 무료가 끝난다는 말 없이 정기결제라고만 하면 알아보지 못한다
    const title = sub.status === 'trial' ? '무료 이용 종료 · 첫 결제 예정 안내' : '정기결제 예정 안내';

    await sendEmail(u.email, `[훈프로] ${billDate} ${title}`, wrapEmail(
      title,
      (sub.status === 'trial' ? `<p>무료 이용 기간이 <b style="color:#e8ecf5;">${billDate}</b>에 끝나고 유료 구독으로 바뀝니다.</p>` : '') +
      `<p>${u.name}님, <b style="color:#e8ecf5;">${billDate}</b>에 ${p.name} 구독 요금 ` +
      `<b style="color:#e8ecf5;">${won(charged.total)}</b>이 등록하신 카드(${sub.card_summary ?? ''})로 자동결제될 예정입니다.</p>` +
      `<p style="color:#b9c2d8;font-size:13px;">공급가액 ${won(charged.supply)} + 부가세 ${won(charged.vat)}` +
      (discount > 0 ? ` · 할인 ${won(withVat(discount).total)} 반영된 금액입니다` : '') + `</p>` +
      `<p>결제를 원치 않으시면 그 전에 해지해주세요. 해지해도 남은 기간까지는 그대로 이용할 수 있습니다.</p>` +
      emailButton('구독 관리 열기')),
      { userId: sub.user_id, kind: 'billing-notice', ref: again ? billDate + NOTICE_AGAIN : billDate });
    summary.notified++;
  }

  // 2) 오늘이 결제일인 구독 청구
  const { data: due } = await supabase
    .from('subscriptions')
    .select('*, users(email, name, status, withdrawn_at), plans!inner(id, name, price, interval)')
    .in('status', ['trial', 'active', 'past_due'])
    .lte('next_billing_at', today)
    .order('next_billing_at');

  let postponed = 0;
  for (const sub of due ?? []) {
    const u = (sub as any).users, p = (sub as any).plans;

    // 해지 예약된 구독은 기간 종료와 함께 종료 (청구 없음). 어제 청구한 결과를 아직 모르면 그것부터 확인한다 —
    // 결제됐다면 그 한 달은 쓰게 해야 한다. 로그인할 수 없는 회원도 청구하지 않고 끝낸다
    if (isBarred(u) || (sub.cancel_at_period_end && await nothingPending('payments', sub.id))) {
      await endSubscription(sub.id);
      summary.canceled++;
      continue;
    }
    if (!sub.billing_key_enc) {
      await supabase.from('subscriptions').update({ status: 'paused', next_billing_at: null }).eq('id', sub.id);
      continue;
    }
    if (!hasTime()) { postponed++; continue; }
    // 한 구독의 실패가 나머지를 멈추면 안 된다. 예전에는 복호화가 안 되는
    // 결제키 하나가 예외를 던져 그 뒤 구독자가 아무도 청구되지 않았고,
    // 오래된 행 정리와 일일 운영 보고 메일까지 함께 건너뛰었다. 다음 날도
    // 같은 자리에서 멈춰 스스로 낫지 않는 종류의 고장이었다.
    try {
      const result = await chargeSubscription(sub, p, u ?? { email: '', name: '' });
      if (result.ok) summary.charged++;
      else if (result.ended) summary.canceled++;
      else if (!result.skipped) summary.failed++;
    } catch (e: any) {
      summary.failed++;
      // 결제키를 못 읽는 구독은 다시 시도해도 같다. 멈춰 두고 사람이 보게 한다.
      // 카드를 다시 등록하면 새 키가 저장되어 풀린다.
      await supabase.from('subscriptions')
        .update({ status: 'paused', next_billing_at: null, updated_at: new Date().toISOString() })
        .eq('id', sub.id);
      await logSystemError('정기결제', '구독 청구 중 예외가 발생해 이 구독을 멈췄습니다', {
        detail: e?.message ?? String(e),
        userId: sub.user_id,
      });
    }
  }

  summary.failed += postponed;
  await reportPostponed('정기결제', postponed);

  // 결과를 받지 못한 결제 정리 — 다시 신청하러 오지 않은 사람 몫
  try {
    await sweepUnsettled('payments', 'subscriptions', settleFirstPayment, hasTime);
  } catch (e: any) {
    await logSystemError('첫 결제', '결과를 모르는 결제를 정리하는 중 오류', { detail: e?.message ?? String(e) });
  }

  // AI 김선생 구독도 같은 크론에서 청구한다. 여기서 무엇이 터져도 훈프로 쪽은 이미 끝났다.
  let aikim: Record<string, number> | { error: string } = {};
  try {
    aikim = await chargeAikimDue(today, hasTime);
  } catch (e: any) {
    aikim = { error: e?.message ?? String(e) };
    await logSystemError('AI 김선생 결제', 'AI 김선생 정기결제 처리 중 오류', { detail: e?.message ?? String(e) });
  }

  const cleaned = await cleanupOldRows();
  await sendDailyOpsReport(today, summary, aikim);

  return res.status(200).json({ ok: true, date: today, ...summary, aikim, cleaned });
}

/**
 * 결과를 모르는 채 남은 결제를 하루 한 번 정리한다.
 *   내일 청구할 구독  건너뛴다 — 청구 차례에 chargeRecorded가 먼저 확인한다
 *   첫 결제           됐으면 구독을 열고, 아니면 실패로 닫는다 (settle)
 *   그 밖             기록을 맞추고, 돈과 이용이 어긋나면 사람이 정하게 오류 기록에 남긴다.
 *                     끝난 구독인데 결제됐거나(환불할지) 이용 중인데 결제되지 않은 경우다
 */
async function sweepUnsettled(
  table: PayTable, subs: 'subscriptions' | 'aikim_subscriptions', settle: (sub: any) => Promise<Settled>, hasTime: () => boolean,
): Promise<void> {
  const { data: rows } = await supabase.from(table).select('*')
    .eq('status', 'failed').eq('fail_reason', UNSETTLED_REASON)
    .lt('created_at', new Date(Date.now() - 10 * 60_000).toISOString()).limit(50);
  for (const row of rows ?? []) {
    if (!hasTime()) break;
    const { data: sub } = row.subscription_id
      ? await supabase.from(subs).select('*').eq('id', row.subscription_id).maybeSingle()
      : { data: null };
    if (isLive(sub) && String(sub.next_billing_at) <= addDays(kstToday(), 1)) continue;
    if (sub && isFirstAttempt(sub, row)) { await settle(sub); continue; }

    const result = chargeResultOf(await lookupAttempt(row));
    await closePayment(table, row.order_id, result);
    if (result.uncertain) continue;
    const inUse = isLive(sub) && sub.status !== 'trial' && paymentVsPeriod(sub, row) === 'opened' && !(await paidByAnother(table, sub, row.id));
    if (result.ok === inUse) continue;
    // 주문 번호를 문구에 넣는다. 같은 문구는 한 줄로 합쳐져 앞사람의 주문 번호가 지워진다 (logSystemError)
    await logSystemError(table === 'payments' ? '자동결제' : 'AI 김선생 결제', (result.ok
      ? '구독에 쓰이지 않은 결제가 확인됐습니다 — 환불할지 확인해 주세요'
      : '결제되지 않았는데 이용 중인 구독이 있습니다 — 확인해 주세요') + ` (주문 ${row.order_id})`, { userId: row.user_id ?? null });
  }
}

// ── 오래된 로그 정리 ───────────────────────────────────────
// api_calls는 호출 1건당 1행이라 그대로 두면 무한정 쌓인다.
// 환불 '미사용' 판정이 이 테이블을 보므로 90일치는 반드시 남긴다.
const LOG_RETENTION_DAYS = 90;

async function cleanupOldRows(): Promise<{ apiCalls: number; verifications: number }> {
  const result = { apiCalls: 0, verifications: 0 };
  const cutoff = new Date(Date.now() - LOG_RETENTION_DAYS * 86400_000).toISOString();

  // count만 받는다. select로 행을 끌어오면 첫 실행에서 대량 전송이 발생한다.
  const { count: calls } = await supabase
    .from('api_calls').delete({ count: 'exact' }).lt('created_at', cutoff);
  result.apiCalls = calls ?? 0;

  // 만료된 인증코드 — 가입을 끝내지 않은 행이 남는다. 하루 지난 것부터 정리.
  const { count: v } = await supabase
    .from('email_verifications').delete({ count: 'exact' })
    .lt('expires_at', new Date(Date.now() - 86400_000).toISOString());
  result.verifications = v ?? 0;

  return result;
}

// ── 운영 일일 요약 메일 ────────────────────────────────────
// 결제가 실패해도 관리자가 알 방법이 없어, 크론이 돈 결과를 매일 보낸다.
async function sendDailyOpsReport(date: string, summary: Record<string, number>, aikim: Record<string, any> = {}) {
  const to = (process.env.ADMIN_EMAIL || '').trim();
  if (!to) return;

  const stats = await collectTodayStats();
  // 환불할지 정해야 하는 결제, 저장하지 못한 해지 같은 것은 낮에 웹훅·화면에서도 생긴다. 어디서 났든 오류 기록에 남으므로 거기서 센다
  const { count } = await supabase.from('system_errors').select('id', { count: 'exact', head: true })
    .is('resolved_at', null).eq('severity', 'error').gte('last_seen_at', new Date(Date.now() - 86_400_000).toISOString());
  const errors = count ?? 0;
  const row = (label: string, value: string | number, warn = false) =>
    `<tr>
       <td style="padding:8px 0;color:#b9c2d8;font-size:14px;">${label}</td>
       <td style="padding:8px 0;text-align:right;font-weight:700;font-size:15px;color:${warn ? '#ff6b6b' : '#f5f8ff'};">${value}</td>
     </tr>`;

  // AI 김선생 결제도 이 크론이 청구한다. 예전에는 실패해도 이 메일에 '특이사항 없습니다'라고 나갔다
  const aikimFailed = Number(aikim.failed ?? 0), aikimWaiting = Number(aikim.creditsWaiting ?? 0);
  const aikimProblem = aikimFailed > 0 || aikimWaiting > 0 || Boolean(aikim.error);
  const aikimBusy = aikimProblem || Number(aikim.charged ?? 0) > 0 || Number(aikim.ended ?? 0) > 0;
  const hasProblem = summary.failed > 0 || stats.pastDue > 0 || stats.paused > 0 || aikimProblem || errors > 0;

  await sendEmail(to, `[훈프로] ${date} 운영 요약${hasProblem ? ' — 확인 필요' : ''}`, wrapEmail(
    `${date} 운영 요약`,
    `<p>자동결제 크론이 방금 실행됐습니다.</p>
     <table style="width:100%;border-collapse:collapse;margin:16px 0;">
       ${row('결제 성공', `${summary.charged}건`)}
       ${row('결제 실패', `${summary.failed}건`, summary.failed > 0)}
       ${row('기간 종료 해지', `${summary.canceled}건`)}
       ${row('사전 고지 발송', `${summary.notified}건`)}
       ${errors > 0 ? row('처리할 오류 (지난 하루)', `${errors}건 — 관리자 [오류]에서 확인`, true) : ''}
     </table>
     ${aikimBusy ? `<p style="margin-top:24px;font-weight:700;">AI 김선생</p>
     <table style="width:100%;border-collapse:collapse;margin:16px 0;">
       ${row('결제 성공', `${Number(aikim.charged ?? 0)}건`)}
       ${row('결제 실패', `${aikimFailed}건`, aikimFailed > 0)}
       ${row('기간 종료 해지', `${Number(aikim.ended ?? 0)}건`)}
       ${aikimWaiting > 0 ? row('지급 못 한 추가 크레딧', `${aikimWaiting}건`, true) : ''}
       ${aikim.error ? row('처리 중 오류', '관리자 [오류]에서 확인', true) : ''}
     </table>` : ''}
     <p style="margin-top:24px;font-weight:700;">현재 구독 현황</p>
     <table style="width:100%;border-collapse:collapse;margin:16px 0;">
       ${row('이용 중', `${stats.active}명`)}
       ${row('무료 기간', `${stats.trial}명`)}
       ${row('결제 실패 재시도 중', `${stats.pastDue}명`, stats.pastDue > 0)}
       ${row('정지', `${stats.paused}명`, stats.paused > 0)}
       ${row('오늘 신규 구독', `${stats.newToday}명`)}
       ${row('오늘 해지 신청', `${stats.canceledToday}명`)}
     </table>
     ${hasProblem
       ? '<p style="color:#ffb454;">결제 실패, 정지 계정, 처리할 오류 가운데 하나가 있습니다. 관리자 화면에서 확인해주세요.</p>'
       : '<p style="color:#98a3bf;">특이사항 없습니다.</p>'}`
  ));
}

// 오늘/현재 기준 구독 지표 — 요약 메일과 관리자 화면이 함께 쓴다
async function collectTodayStats() {
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const since = new Date(startOfDay.getTime() - 9 * 3600_000).toISOString(); // KST 자정

  const { data: subs } = await supabase
    .from('subscriptions').select('status, created_at, canceled_at, cancel_at_period_end');

  const stats = {
    active: 0, trial: 0, pastDue: 0, paused: 0, canceled: 0,
    newToday: 0, canceledToday: 0, cancelScheduled: 0,
  };
  for (const s of subs ?? []) {
    if (s.status === 'active') stats.active++;
    else if (s.status === 'trial') stats.trial++;
    else if (s.status === 'past_due') stats.pastDue++;
    else if (s.status === 'paused') stats.paused++;
    else if (s.status === 'canceled') stats.canceled++;

    if (s.created_at && s.created_at >= since) stats.newToday++;
    if (s.canceled_at && s.canceled_at >= since) stats.canceledToday++;
    if (s.cancel_at_period_end && s.status !== 'canceled') stats.cancelScheduled++;
  }
  return stats;
}

// ── 관리자 ────────────────────────────────────────────────

// 알림 이메일 수신 설정 — 순위·주간 리포트 메일에만 적용 (결제 메일은 항상 발송)
async function emailPref(user: { userId: string }, req: VercelRequest, res: VercelResponse) {
  if (req.method === 'POST') {
    const optOut = req.body?.optOut === true;
    const { error } = await supabase.from('users').update({ email_opt_out: optOut }).eq('id', user.userId);
    if (error) return res.status(500).json({ error: '설정 저장에 실패했습니다. (users 테이블에 email_opt_out 컬럼이 있는지 확인)' });
    return res.status(200).json({ optOut });
  }
  const { data } = await supabase.from('users').select('email_opt_out').eq('id', user.userId).maybeSingle();
  return res.status(200).json({ optOut: data?.email_opt_out === true });
}

// 친구 추천 — 사용자마다 개인 추천 코드(첫 결제 10% 할인 쿠폰)를 만들어준다.
// 쿠폰 시스템을 그대로 재활용: note='referral:{userId}'로 소유자를 식별하고,
// 사용 횟수는 coupons.redeemed_count로 확인한다 (추천 보상은 관리자가 쿠폰으로 지급).
async function getReferralCode(user: { userId: string }, res: VercelResponse) {
  const note = referralNote(user.userId);

  // 이 화면은 열 때마다 들어온다. '없으면 만든다'가 조용히 어긋나면 열 때마다
  // 새 코드가 생긴다.
  //
  // maybeSingle()은 행이 둘 이상이면 오류(PGRST116)를 내고 data를 null로 준다.
  // 예전에는 error를 버리고 data만 봐서, 어쩌다 둘이 생긴 사용자는 그 뒤로
  // 화면을 열 때마다 코드가 하나씩 더 쌓이게 돼 있었다. 그래서 오류는 오류로
  // 다루고, 둘이 생기는 것 자체를 DB 유니크 인덱스로 막았다
  // (coupons_referral_note_uniq — note가 'referral:%'인 행에만 걸린다).
  const first = await supabase.from('coupons').select('*').eq('note', note).maybeSingle();
  if (first.error) {
    console.error('[billing] 추천 코드 조회 실패', { userId: user.userId, code: first.error.code });
    return res.status(500).json({ error: '추천 코드를 불러오지 못했습니다.' });
  }
  let existing = first.data;

  if (!existing) {
    for (let attempt = 0; attempt < 3 && !existing; attempt++) {
      const code = 'HOON-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      const { data, error } = await supabase.from('coupons').insert({
        code,
        type: 'percent',
        value: 10,
        duration_cycles: 1,
        max_redemptions: null,
        expires_at: null,
        note,
      }).select('*').single();
      if (!error) {
        existing = data;
        break;
      }
      if (error.code !== '23505') return res.status(500).json({ error: '추천 코드 생성에 실패했습니다.' });
      // 23505는 두 가지다. 코드가 겹쳤으면 다시 뽑으면 되고, note가 겹쳤으면
      // 다른 요청이 방금 만든 것이므로 그것을 읽어 쓴다. 다시 뽑아 봐야 같은
      // 벽에 부딪힌다.
      const again = await supabase.from('coupons').select('*').eq('note', note).maybeSingle();
      if (again.data) {
        existing = again.data;
        break;
      }
    }
    if (!existing) return res.status(500).json({ error: '추천 코드 생성에 실패했습니다.' });
  }
  const [{ count: pending }, monthly] = await Promise.all([
    supabase.from('referral_rewards')
      .select('id', { count: 'exact', head: true })
      .eq('referrer_id', user.userId)
      .is('consumed_at', null),
    monthlyListPrice(),
  ]);

  return res.status(200).json({
    code: existing.code,
    type: existing.type,
    value: existing.value,
    redeemedCount: existing.redeemed_count ?? 0,
    active: existing.active !== false,
    // 보상은 플랜과 무관하게 같은 금액이다 — 화면에도 금액으로 보여준다
    rewardAmount: withVat(referralRewardAmount(monthly, REFERRAL_REWARD_PERCENT)).total,
    rewardPending: pending ?? 0,
  });
}

// 수익 요약 — 구독자 수(상태별)·MRR 추정·최근 30일 결제액·해지 수
// ── 매출 집계 ──────────────────────────────────────────────
// 순매출 = 결제액 − 환불액. 환불은 결제가 일어난 달이 아니라
// 환불이 일어난 달에서 빼야 그 달의 실제 입금액과 맞는다.
// export — Mainplace 연결부(api/admin.ts action=mainplace)가 같은 집계를 그대로 쓴다
export async function adminRevenue(res: VercelResponse) {
  const MONTHS = 12;
  const from = new Date();
  from.setUTCMonth(from.getUTCMonth() - (MONTHS - 1), 1);
  from.setUTCHours(0, 0, 0, 0);

  const [{ rows: pays, error: paysError }, { data: planRows }] = await Promise.all([
    selectPaged<any>((first, last) => supabase
      .from('payments')
      .select('amount, discount, status, refunded_amount, refunded_at, created_at, user_id, subscriptions(plan_id)')
      .in('status', ['paid', 'refunded', 'partial_refund'])
      .order('id').range(first, last)),
    supabase.from('plans').select('id, name, interval'),
  ]);
  if (paysError) return res.status(500).json({ error: '결제 기록을 불러오지 못했습니다.' });

  const planMap = new Map((planRows ?? []).map(p => [p.id, p]));
  const monthKey = (iso: string) => {
    const d = new Date(iso);
    // KST 기준으로 월을 가른다 (자정 직후 결제가 전날 달로 잡히지 않게)
    const kst = new Date(d.getTime() + 9 * 3600_000);
    return `${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}`;
  };

  // 최근 12개월 축 (결제가 없는 달도 빈칸으로 남긴다)
  const months: string[] = [];
  for (let i = MONTHS - 1; i >= 0; i--) {
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() - i, 1);
    const kst = new Date(d.getTime() + 9 * 3600_000);
    months.push(`${kst.getUTCFullYear()}-${String(kst.getUTCMonth() + 1).padStart(2, '0')}`);
  }

  // 쿠폰이 적용된 결제도 매출이다. 할인된 만큼 덜 들어왔을 뿐 실제로 들어온
  // 돈이고, 그 사람도 결제자다. 예전에는 이 결제를 집계에서 통째로 빼서
  // 무료 기간이 끝나고 자동결제된 사람들이 화면에서 사라졌다.
  // 대신 그중 얼마가 할인 결제였는지를 따로 세어 아래에 덧붙인다.
  // (무료 기간 쿠폰은 결제 자체가 없어 payments 행이 생기지 않는다)
  type Bucket = { gross: number; refund: number; count: number; payers: Set<string>;
                  couponNet: number; couponCount: number; discount: number };
  const buckets = new Map<string, Bucket>(
    months.map(m => [m, { gross: 0, refund: 0, count: 0, payers: new Set<string>(),
                          couponNet: 0, couponCount: 0, discount: 0 }]),
  );

  const totals = { gross: 0, refund: 0, count: 0, couponNet: 0, couponCount: 0, discount: 0 };
  const allPayers = new Set<string>();
  const byPlan = new Map<string, { name: string; interval: string; net: number; count: number }>();

  for (const p of pays) {
    const amount = Number(p.amount || 0);
    // status가 refunded면 전액 환불이다. refunded_amount는 웹훅이 채우는 값이라
    // 웹훅 등록 전이나 앱 밖에서 취소된 건은 비어 있을 수 있다. 그때 0으로 두면
    // 환불된 돈이 매출로 남으므로 결제액 전체를 환불로 본다.
    const recorded = Number(p.refunded_amount || 0);
    const refunded = p.status === 'refunded' ? Math.max(recorded, amount) : recorded;
    const mk = monthKey(p.created_at);

    // 쿠폰 적용 결제 — 매출에 함께 넣되 얼마나 깎아줬는지 따로 센다.
    // payments.discount는 공급가 기준이라 부가세를 붙여야 결제액과 단위가 맞는다.
    const discount = Number(p.discount || 0) > 0 ? withVat(Number(p.discount)).total : 0;
    if (discount > 0) {
      totals.couponNet += amount - refunded;
      totals.couponCount += 1;
      totals.discount += discount;
      const cb = buckets.get(mk);
      if (cb) { cb.couponNet += amount - refunded; cb.couponCount += 1; cb.discount += discount; }
    }

    totals.gross += amount;
    totals.refund += refunded;
    totals.count += 1;
    if (p.user_id) allPayers.add(p.user_id);

    const b = buckets.get(mk);
    if (b) {
      b.gross += amount;
      b.count += 1;
      if (p.user_id) b.payers.add(p.user_id);
    }

    // 환불은 환불 시점의 달에서 차감
    if (refunded > 0) {
      const rk = monthKey(p.refunded_at || p.created_at);
      const rb = buckets.get(rk);
      if (rb) rb.refund += refunded;
    }

    const planId = (p as any).subscriptions?.plan_id;
    const plan = planId ? planMap.get(planId) : null;
    const key = plan?.id ?? 'unknown';
    const cur = byPlan.get(key) ?? {
      name: plan?.name ?? '(플랜 정보 없음)',
      interval: plan?.interval ?? 'month',
      net: 0, count: 0,
    };
    cur.net += amount - refunded;
    cur.count += 1;
    byPlan.set(key, cur);
  }

  const monthly = months.map(m => {
    const b = buckets.get(m)!;
    return {
      month: m,
      gross: b.gross,
      refund: b.refund,
      net: b.gross - b.refund,
      count: b.count,
      payers: b.payers.size,
      couponNet: b.couponNet,
      couponCount: b.couponCount,
      discount: b.discount,
    };
  });

  const thisMonth = monthly[monthly.length - 1];
  const lastMonth = monthly[monthly.length - 2];

  return res.status(200).json({
    totals: {
      gross: totals.gross,
      refund: totals.refund,
      net: totals.gross - totals.refund,
      count: totals.count,
      payers: allPayers.size,
      couponNet: totals.couponNet,
      couponCount: totals.couponCount,
      discount: totals.discount,
    },
    thisMonth,
    lastMonth: lastMonth ?? null,
    // 결제자 1명당 이번 달 순매출
    arpu: thisMonth.payers > 0 ? Math.round(thisMonth.net / thisMonth.payers) : 0,
    monthly,
    byPlan: [...byPlan.values()].sort((a, b) => b.net - a.net),
  });
}

// export — Mainplace 연결부(api/admin.ts action=mainplace)가 같은 집계를 그대로 쓴다
export async function adminStats(res: VercelResponse) {
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const [{ data: subs }, { data: planRows }, { data: pays }] = await Promise.all([
    supabase.from('subscriptions').select('status, plan_id, canceled_at, updated_at'),
    supabase.from('plans').select('id, price, interval'),
    supabase.from('payments').select('amount, status, created_at').gte('created_at', monthAgo),
  ]);
  const planMap = new Map((planRows ?? []).map(p => [p.id, p]));
  const counts: Record<string, number> = { trial: 0, active: 0, past_due: 0, paused: 0, canceled: 0 };
  let mrr = 0;
  let canceled30d = 0;
  for (const s of subs ?? []) {
    counts[s.status] = (counts[s.status] || 0) + 1;
    if (['active', 'past_due'].includes(s.status)) {
      const p = planMap.get(s.plan_id);
      if (p) mrr += p.interval === 'year' ? Math.round(Number(p.price) / 12) : Number(p.price);
    }
    if (s.status === 'canceled' && s.canceled_at && s.canceled_at >= monthAgo) canceled30d += 1;
  }
  const paidList = (pays ?? []).filter(p => p.status === 'paid');
  const failedList = (pays ?? []).filter(p => p.status === 'failed');

  // 오늘 지표 — 매일 확인해야 이상을 하루 안에 발견할 수 있다
  const today = await collectTodayStats();
  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const sinceKst = new Date(startOfDay.getTime() - 9 * 3600_000).toISOString();
  const todayPays = (pays ?? []).filter(p => p.created_at >= sinceKst);

  // 해지 사유 분포 (최근 30일) — 무엇을 고쳐야 하는지 알려주는 지표
  const { data: reasons } = await supabase
    .from('subscriptions').select('cancel_reason')
    .not('cancel_reason', 'is', null).gte('canceled_at', monthAgo);
  const cancelReasons: Record<string, number> = {};
  for (const r of reasons ?? []) {
    if (r.cancel_reason) cancelReasons[r.cancel_reason] = (cancelReasons[r.cancel_reason] || 0) + 1;
  }

  return res.status(200).json({
    counts,
    totalSubscribers: counts.trial + counts.active + counts.past_due,
    mrr,
    // 해지 예약 — 아직 status가 canceled로 넘어가지 않은 구독.
    // 체험이나 남은 기간이 끝나는 날 크론이 canceled로 바꾼다. 그때까지
    // '최근 30일 해지'에는 안 잡히므로, 오늘 해지한 사람이 0으로 보인다.
    // 카드가 서로 어긋나 보이지 않게 여기서도 함께 내려준다.
    cancelScheduled: today.cancelScheduled,
    revenue30d: paidList.reduce((s, p) => s + Number(p.amount || 0), 0),
    payments30d: paidList.length,
    failed30d: failedList.length,
    canceled30d,
    today: {
      newSubs: today.newToday,
      canceled: today.canceledToday,
      paid: todayPays.filter(p => p.status === 'paid').length,
      failed: todayPays.filter(p => p.status === 'failed').length,
      revenue: todayPays.filter(p => p.status === 'paid').reduce((s, p) => s + Number(p.amount || 0), 0),
      needsAttention: counts.past_due + counts.paused,
      cancelScheduled: today.cancelScheduled,
    },
    cancelReasons,
  });
}

async function adminCoupons(res: VercelResponse) {
  const { data } = await supabase.from('coupons').select('*').order('created_at', { ascending: false });

  // 쿠폰마다 '지금 이 할인을 받고 있는 구독'이 몇 건인지 함께 센다.
  // 이 숫자가 없으면 관리자는 지워도 되는 쿠폰인지 알 수 없다.
  const { data: live } = await supabase
    .from('subscriptions')
    .select('coupon_id, coupon_remaining_cycles')
    .in('status', LIVE_COUPON_STATUSES)
    .not('coupon_id', 'is', null);

  const inUse: Record<string, number> = {};
  for (const sub of live ?? []) {
    // 판정은 src/lib/coupon.ts 한 곳에 둔다. 목록의 '할인 중 N명'과 삭제를
    // 막는 기준이 갈라지면, 눌러도 안 되는 버튼이 멀쩡히 활성화된다.
    if (!stillDiscounted({ ...sub, status: 'active' })) continue;
    const id = String(sub.coupon_id);
    inUse[id] = (inUse[id] ?? 0) + 1;
  }

  return res.status(200).json({
    coupons: (data ?? []).map(c => ({ ...c, inUse: inUse[String(c.id)] ?? 0 })),
  });
}


/**
 * 쿠폰 삭제.
 *
 * subscriptions.coupon_id에는 외래키가 걸려 있지 않다. 그래서 쿠폰을 지워도
 * DB는 아무 말 없이 받아 주고, 그 쿠폰으로 구독 중인 사람은 다음 갱신 때
 * 쿠폰 조회가 빈 값이 되어 조용히 정가로 청구된다. "해지할 때까지 할인"이라고
 * 약속하고 받은 사람이 어느 달 갑자기 11,000원을 더 내는 것이다.
 *
 * 그래서 쓰고 있는 사람이 있으면 지우지 않는다. 대신 '중지'를 안내한다 —
 * 중지는 새 사용만 막고 이미 받은 할인은 건드리지 않는다.
 */
async function adminCouponDelete(req: VercelRequest, res: VercelResponse) {
  const id = String(req.body?.id ?? '').trim();
  if (!id) return res.status(400).json({ error: '쿠폰을 지정해주세요.' });

  const { data: coupon } = await supabase
    .from('coupons').select('id, code').eq('id', id).maybeSingle();
  if (!coupon) return res.status(404).json({ error: '이미 삭제된 쿠폰입니다.' });

  const { data: live } = await supabase
    .from('subscriptions')
    .select('id, status, coupon_remaining_cycles')
    .eq('coupon_id', id)
    .in('status', LIVE_COUPON_STATUSES);

  const discountedCount = (live ?? []).filter(
    s => stillDiscounted({ ...s, coupon_id: id, status: s.status }),
  ).length;

  if (discountedCount > 0) {
    return res.status(409).json({
      error:
        `이 쿠폰으로 할인받는 구독이 ${discountedCount}건 있어 삭제할 수 없습니다. ` +
        `지우면 그분들이 다음 결제부터 말없이 정가로 청구됩니다. ` +
        `새로 쓰는 것만 막으려면 [중지]를 눌러주세요 — 이미 받은 할인은 그대로 유지됩니다.`,
      inUse: discountedCount,
    });
  }

  // 사용 기록(coupon_redemptions)은 외래키가 CASCADE라 함께 지워진다.
  const { error } = await supabase.from('coupons').delete().eq('id', id);
  if (error) return res.status(500).json({ error: '쿠폰을 삭제하지 못했습니다.' });
  return res.status(200).json({ ok: true, code: coupon.code });
}

/**
 * 쿠폰 적용 내역 — 누가 언제 어떤 쿠폰을 써서 무엇을 받았는지.
 * couponId를 주면 그 쿠폰만, kind(subscribe | existing)를 주면 그 구분만.
 * 최근 것부터 200건.
 */
async function adminCouponRedemptions(req: VercelRequest, res: VercelResponse) {
  const couponId = String(req.body?.couponId || '').trim();
  let q = supabase
    .from('coupon_redemptions')
    .select('*, users(name, email), coupons(code, type, value, trial_days, duration_cycles)')
    .order('created_at', { ascending: false })
    .limit(200);
  if (couponId) q = q.eq('coupon_id', couponId);
  // 구분으로 좁힌다 — 특히 '구독 중 추가'만 모아 보는 용도
  const kind = String(req.body?.kind || '');
  if (kind === 'subscribe' || kind === 'existing') q = q.eq('kind', kind);
  const { data, error } = await q;
  if (error) return res.status(500).json({ error: '쿠폰 적용 내역을 불러오지 못했습니다.' });
  return res.status(200).json({
    redemptions: (data ?? []).map((r: any) => ({
      id: r.id,
      createdAt: r.created_at,
      kind: r.kind ?? null,
      detail: r.detail ?? null,
      user: r.users ? { name: r.users.name, email: r.users.email } : null,
      coupon: r.coupons ?? null,
    })),
  });
}

/** timestamptz를 KST 날짜로 */
function kstDateOf(ts: string | null | undefined): string | null {
  if (!ts) return null;
  const t = new Date(ts).getTime();
  return Number.isFinite(t) ? new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10) : null;
}

/**
 * 무료 이용권 부여 — 이메일로 회원을 찾아 카드 없이 N일 이용하게 한다.
 * 판단은 src/lib/freeGrant.ts. dryRun이면 누구에게 무엇이 바뀌는지만 돌려준다
 * (이메일을 잘못 넣어 다른 사람에게 주는 일을 막으려고 화면이 먼저 보여 준다).
 */
async function adminFreeGrant(admin: any, req: VercelRequest, res: VercelResponse) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const days = Number(req.body?.days);
  const note = String(req.body?.note || '').trim().slice(0, 200) || null;
  const dryRun = req.body?.dryRun === true;
  if (!email) return res.status(400).json({ error: '이메일을 입력해주세요.' });

  const { data: users } = await supabase
    .from('users').select('id, name, email, status, withdrawn_at').ilike('email', email).limit(2);
  const target = (users ?? []).find(u => String(u.email).toLowerCase() === email);
  if (!target) return res.status(404).json({ error: '이 이메일로 가입한 회원이 없습니다.' });
  if (target.withdrawn_at) return res.status(400).json({ error: '탈퇴한 회원입니다.' });
  if (target.status === 'rejected') return res.status(400).json({ error: '이용이 중지된 회원입니다.' });

  const { data: sub } = await supabase.from('subscriptions').select('*').eq('user_id', target.id).maybeSingle();
  if (sub && await hasUnsettled('payments', sub.id)) {
    return res.status(409).json({ error: '이 회원의 결제 결과를 확인하는 중입니다. 내일 새벽에 확인되니 그 뒤에 다시 시도해주세요. 지금 이용권을 주면 이미 결제된 기간이 사라질 수 있습니다.' });
  }
  const today = kstToday();
  const plan = planFreeGrant(
    sub ? { status: sub.status, periodEndDate: kstDateOf(sub.current_period_end), next_billing_at: sub.next_billing_at } : null,
    days, today,
  );
  if ('problem' in plan) return res.status(400).json({ error: plan.problem });

  const before = sub ? { status: sub.status, endDate: kstDateOf(sub.current_period_end), nextBillingAt: sub.next_billing_at ?? null } : null;
  const description = plan.mode === 'create'
    ? `${days}일 무료 이용을 새로 엽니다 — ${plan.endDate}까지 (카드 없음, 끝나면 결제 없이 종료)`
    : `이용 기간을 ${days}일 늘립니다 — 종료일 ${plan.beforeEndDate ?? '-'} → ${plan.endDate}` +
      (plan.nextBillingAt ? `, 다음 결제일 ${sub!.next_billing_at} → ${plan.nextBillingAt}` : '');
  const summary = { user: { name: target.name, email: target.email }, before, mode: plan.mode, endDate: plan.endDate, description };
  if (dryRun) return res.status(200).json({ ok: true, dryRun: true, ...summary });

  const now = new Date().toISOString();
  const endTs = `${plan.endDate}T00:00:00+09:00`;
  if (plan.mode === 'create') {
    // plan_id는 비울 수 없다. 기존 구독의 플랜을 쓰고, 없으면 월간 플랜을 쓴다 (금액은 청구하지 않는다)
    let planId: string | null = sub?.plan_id ?? null;
    if (!planId) {
      const { data: p } = await supabase.from('plans').select('id').eq('interval', 'month').eq('active', true)
        .order('price', { ascending: true }).limit(1);
      planId = p?.[0]?.id ?? DEFAULT_PLAN_ID;
    }
    const fields = {
      user_id: target.id,
      plan_id: planId,
      status: 'trial',
      // customer_key는 비울 수 없다. 회원이 나중에 카드를 등록하면 새 값으로 바뀐다
      customer_key: sub?.customer_key ?? `grant_${crypto.randomUUID()}`,
      // 예전에 쓰던 카드는 지운다. 남겨 두면 [해지 취소]만 눌러도 옛 카드로 결제되고,
      // 이용권을 삭제할 때 '그 사이 카드를 등록한 사람'으로 잘못 보인다
      billing_key_enc: null,
      card_summary: null,
      current_period_start: now,
      current_period_end: endTs,
      next_billing_at: plan.endDate,
      // 끝나는 날 결제 없이 해지되게 예약한다. 카드를 등록하고 [해지 취소]하면 이어서 유료로 간다
      cancel_at_period_end: true,
      canceled_at: null,
      fail_count: 0,
      coupon_id: null,
      coupon_remaining_cycles: 0,
      updated_at: now,
    };
    const q = sub
      ? supabase.from('subscriptions').update(fields).eq('id', sub.id).eq('status', sub.status).select('id')
      : supabase.from('subscriptions').insert(fields).select('id');
    const { data: done, error } = await q;
    if (error || !done || done.length === 0) {
      return res.status(409).json({ error: '구독 정보가 방금 바뀌었거나 저장하지 못했습니다. 다시 시도해주세요.' });
    }
  } else {
    // 읽은 상태·결제일 그대로일 때만 바꾼다 (그 사이 크론이 청구했으면 옛 값으로 미루면 안 된다)
    let q = supabase.from('subscriptions').update({
      current_period_end: endTs,
      ...(plan.nextBillingAt ? { next_billing_at: plan.nextBillingAt } : {}),
      updated_at: now,
    }).eq('id', sub!.id).eq('status', sub!.status);
    q = sub!.next_billing_at ? q.eq('next_billing_at', sub!.next_billing_at) : q.is('next_billing_at', null);
    const { data: done, error } = await q.select('id');
    if (error || !done || done.length === 0) {
      return res.status(409).json({ error: '구독 정보가 방금 바뀌었습니다. 다시 시도해주세요.' });
    }
  }

  // 기록 — 표가 아직 없는 DB에서는 경고만 남긴다 (이용권 자체는 이미 들어갔다)
  const { error: logError } = await supabase.from('free_grants').insert({
    user_id: target.id,
    granted_by: admin.userId ?? null,
    days,
    mode: plan.mode,
    before_end: plan.mode === 'extend' ? plan.beforeEndDate : null,
    before_next_billing: plan.mode === 'extend' ? (sub!.next_billing_at ?? null) : null,
    after_end: plan.endDate,
    note,
  });
  if (logError) console.warn('[billing] free_grants 기록 실패', logError.code, logError.message);

  await sendEmail(target.email, `[훈프로] ${days}일 무료 이용권이 지급됐습니다`, wrapEmail(
    '무료 이용권이 지급됐습니다',
    `<p>${target.name ?? ''}님, 훈프로 <b style="color:#e8ecf5;">${days}일 무료 이용권</b>이 지급됐습니다.</p>` +
    `<p>이용 기간: <b style="color:#e8ecf5;">${plan.endDate}</b>까지</p>` +
    (plan.mode === 'create'
      ? `<p style="color:#b9c2d8;font-size:13px;">카드 등록 없이 이용하실 수 있고, 기간이 끝나면 결제 없이 종료됩니다.</p>`
      : `<p style="color:#b9c2d8;font-size:13px;">기존 구독의 이용 기간과 다음 결제일이 ${days}일 뒤로 미뤄졌습니다.</p>`) +
    emailButton('훈프로 열기')),
    { userId: target.id, kind: 'free-grant', ref: `${today}:${days}` });

  return res.status(200).json({ ok: true, ...summary, logged: !logError });
}

/**
 * 무료 이용권 삭제 — 그 이용권이 바꾼 기간을 되돌리고 기록을 지운다.
 * 판단은 src/lib/freeGrant.ts planFreeGrantRevoke. 되돌릴 수 없으면 409와 사유를 주고,
 * recordOnly: true로 다시 부르면 구독은 그대로 두고 기록만 지운다 (화면이 한 번 더 묻는다).
 */
async function adminFreeGrantDelete(req: VercelRequest, res: VercelResponse) {
  const id = String(req.body?.id || '').trim();
  const recordOnly = req.body?.recordOnly === true;
  if (!id) return res.status(400).json({ error: '삭제할 이용권을 지정해주세요.' });

  const { data: grant } = await supabase.from('free_grants').select('*').eq('id', id).maybeSingle();
  if (!grant) return res.status(404).json({ error: '이미 삭제된 이용권입니다.' });

  if (recordOnly) {
    const { error } = await supabase.from('free_grants').delete().eq('id', id);
    if (error) return res.status(500).json({ error: '기록을 지우지 못했습니다.' });
    return res.status(200).json({ ok: true, reverted: false });
  }

  const [{ data: latest }, { data: sub }] = await Promise.all([
    supabase.from('free_grants').select('id').eq('user_id', grant.user_id)
      .order('created_at', { ascending: false }).limit(1),
    supabase.from('subscriptions').select('*').eq('user_id', grant.user_id).maybeSingle(),
  ]);
  const plan = planFreeGrantRevoke(
    grant,
    sub ? {
      status: sub.status, periodEndDate: kstDateOf(sub.current_period_end),
      next_billing_at: sub.next_billing_at, hasCard: Boolean(sub.billing_key_enc),
    } : null,
    latest?.[0]?.id === id,
  );
  if ('problem' in plan) return res.status(409).json({ error: plan.problem, canRecordOnly: true });

  const now = new Date().toISOString();
  const fields = plan.mode === 'end'
    ? { status: 'canceled', canceled_at: now, current_period_end: now, next_billing_at: null, cancel_at_period_end: false, updated_at: now }
    : {
        current_period_end: `${plan.endDate}T00:00:00+09:00`,
        ...(plan.nextBillingAt ? { next_billing_at: plan.nextBillingAt } : {}),
        updated_at: now,
      };
  // 읽은 상태·결제일 그대로일 때만 바꾼다
  let q = supabase.from('subscriptions').update(fields).eq('id', sub!.id).eq('status', sub!.status);
  q = sub!.next_billing_at ? q.eq('next_billing_at', sub!.next_billing_at) : q.is('next_billing_at', null);
  const { data: done, error } = await q.select('id');
  if (error || !done || done.length === 0) {
    return res.status(409).json({ error: '구독 정보가 방금 바뀌었습니다. 새로고침 후 다시 시도해주세요.' });
  }
  await supabase.from('free_grants').delete().eq('id', id);
  return res.status(200).json({
    ok: true, reverted: true, mode: plan.mode,
    endDate: plan.mode === 'extend' ? plan.endDate : null,
  });
}

/** 최근 무료 이용권 부여 기록 50건. 표가 없는 DB면 빈 목록과 함께 알린다 */
async function adminFreeGrants(res: VercelResponse) {
  const { data, error } = await supabase
    .from('free_grants')
    .select('id, days, mode, before_end, after_end, note, created_at, users!free_grants_user_id_fkey(name, email)')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) {
    if (['42P01', 'PGRST205', 'PGRST200'].includes(String(error.code))) return res.status(200).json({ grants: [], tableMissing: true });
    return res.status(500).json({ error: '무료 이용권 기록을 불러오지 못했습니다.' });
  }
  return res.status(200).json({
    grants: (data ?? []).map((g: any) => ({
      id: g.id, days: g.days, mode: g.mode, beforeEnd: g.before_end, afterEnd: g.after_end,
      note: g.note, createdAt: g.created_at,
      user: g.users ? { name: g.users.name, email: g.users.email } : null,
    })),
  });
}

async function adminCouponCreate(req: VercelRequest, res: VercelResponse) {
  const { code, type, value, durationCycles, maxRedemptions, expiresAt, note, trialDays, fallbackCode } = req.body ?? {};
  if (!code || !type || !value) return res.status(400).json({ error: '코드·유형·값은 필수입니다.' });
  if (!['free_period', 'percent', 'amount', 'amount_monthly'].includes(type)) {
    return res.status(400).json({ error: '잘못된 쿠폰 유형입니다.' });
  }
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0 || (type === 'percent' && v > 100)) {
    return res.status(400).json({ error: '쿠폰 값이 올바르지 않습니다.' });
  }
  const days = trialDays === null || trialDays === undefined || trialDays === '' ? 0 : Number(trialDays);
  if (!Number.isFinite(days) || days < 0 || days > 3650) {
    return res.status(400).json({ error: '무료 일수가 올바르지 않습니다.' });
  }

  const { data, error } = await supabase.from('coupons').insert({
    code: String(code).trim().toUpperCase(),
    type,
    value: v,
    // 무료 기간만 주는 옛 유형은 회차가 1로 고정이다 (할인이 없어 쓸 자리가 없다)
    duration_cycles: type === 'free_period' ? 1 : (durationCycles === null || durationCycles === '' ? null : Number(durationCycles) || 1),
    trial_days: type === 'free_period' ? 0 : Math.floor(days),
    max_redemptions: maxRedemptions ? Number(maxRedemptions) : null,
    expires_at: expiresAt || null,
    note: note || null,
    fallback_code: fallbackCode ? String(fallbackCode).trim().toUpperCase() : null,
  }).select('*').single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: '이미 존재하는 쿠폰 코드입니다.' });
    return res.status(500).json({ error: '쿠폰 생성에 실패했습니다.' });
  }
  return res.status(200).json({ coupon: data });
}

async function adminCouponUpdate(req: VercelRequest, res: VercelResponse) {
  const { id, active } = req.body ?? {};
  if (!id || typeof active !== 'boolean') return res.status(400).json({ error: '잘못된 요청입니다.' });
  const { error } = await supabase.from('coupons').update({ active }).eq('id', id);
  if (error) return res.status(500).json({ error: '쿠폰 수정에 실패했습니다.' });
  return res.status(200).json({ ok: true });
}

// 유료화 강제 스위치 — 소프트 오픈 시점에 켠다 (켜면 구독 없는 계정의 기능 사용이 차단됨)
async function adminBillingConfig(req: VercelRequest, res: VercelResponse) {
  const { enforce } = req.body ?? {};
  if (typeof enforce === 'boolean') {
    await supabase.from('app_config').upsert({
      key: 'billing_enforced',
      value: enforce ? 'true' : 'false',
      updated_at: new Date().toISOString(),
    });
  }
  const { data } = await supabase.from('app_config').select('value').eq('key', 'billing_enforced').maybeSingle();
  return res.status(200).json({ billingEnforced: data?.value === 'true' });
}

/**
 * 결제 내역 — 누가 언제 얼마를 냈나.
 *
 * '결제 성공 0건' 같은 숫자만으로는 무엇을 확인할 수가 없다. 고객이 "돈이
 * 나갔는데요" 하고 물어올 때 답할 수 있어야 한다.
 *
 * payments.user_id는 회원 삭제 시 SET NULL이다(결제 기록은 법정 5년 보존).
 * 그래서 회원이 사라진 결제도 남아 있고, 그때는 이름 없이 주문번호로만
 * 보여준다 — 기록이 있는데 목록에서 사라지는 것보다 낫다.
 */
async function adminPayments(req: VercelRequest, res: VercelResponse) {
  const from = String(req.body?.from ?? req.query.from ?? '').trim();
  const to = String(req.body?.to ?? req.query.to ?? '').trim();
  const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

  let q = supabase
    .from('payments')
    .select('id, order_id, order_name, amount, discount, status, fail_reason, receipt_url, approved_at, created_at, refunded_amount, refunded_at, supply_amount, vat_amount, users(name, email)')
    .order('created_at', { ascending: false })
    .limit(200);
  if (isDate(from)) q = q.gte('created_at', `${from}T00:00:00+09:00`);
  if (isDate(to)) q = q.lte('created_at', `${to}T23:59:59+09:00`);

  const { data, error } = await q;
  if (error) {
    await logSystemError('결제 내역', `결제 내역을 불러오지 못했습니다: ${error.message}`, { severity: 'error' });
    return res.status(500).json({ error: `결제 내역 조회 실패: ${error.message}` });
  }

  const rows = data ?? [];
  // 합계는 이 기간의 것이다. 환불은 결제액에서 빼지 않고 따로 센다 —
  // 섞으면 '얼마 들어왔나'와 '얼마 돌려줬나'를 둘 다 잃는다.
  const paid = rows.filter((r: any) => r.status === 'paid');
  const refunded = rows.filter((r: any) => (Number(r.refunded_amount) || 0) > 0);
  return res.status(200).json({
    payments: rows,
    totals: {
      paidCount: paid.length,
      paidAmount: paid.reduce((n: number, r: any) => n + (Number(r.amount) || 0), 0),
      failedCount: rows.filter((r: any) => r.status === 'failed').length,
      refundedCount: refunded.length,
      refundedAmount: refunded.reduce((n: number, r: any) => n + (Number(r.refunded_amount) || 0), 0),
    },
    range: { from: isDate(from) ? from : null, to: isDate(to) ? to : null },
  });
}

async function adminSubscriptions(req: VercelRequest, res: VercelResponse) {
  // 기간. 안 주면 전체(누적)다 — '오늘'만 보이던 화면에서 되짚어 보려면
  // 기간을 고를 수 있어야 한다.
  const from = String(req.body?.from ?? req.query.from ?? '').trim();
  const to = String(req.body?.to ?? req.query.to ?? '').trim();
  const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

  let q = supabase
    .from('subscriptions')
    .select('id, status, card_summary, next_billing_at, current_period_end, cancel_at_period_end, canceled_at, cancel_reason, fail_count, created_at, users(name, email), coupons(code), plans(name)')
    .order('created_at', { ascending: false })
    .limit(200);
  // 시작일 기준으로 거른다. 해지 시점은 표에서 따로 보여준다.
  if (isDate(from)) q = q.gte('created_at', `${from}T00:00:00+09:00`);
  if (isDate(to)) q = q.lte('created_at', `${to}T23:59:59+09:00`);

  const { data, error } = await q;
  // error를 버리면 안 된다. 예전에는 조인 하나가 깨졌을 때 빈 배열이 나가서
  // 화면이 "아직 구독이 없습니다"로만 보였다 — 칩의 숫자는 조인 없는 별도
  // 쿼리라 멀쩡히 4가 뜨고. 어디가 고장 났는지 알 방법이 없었다.
  if (error) {
    await logSystemError('구독 목록', `구독 목록을 불러오지 못했습니다: ${error.message}`, { severity: 'error' });
    return res.status(500).json({ error: `구독 목록 조회 실패: ${error.message}` });
  }

  // 칩의 숫자는 늘 전체 기준이다. 기간을 좁혔다고 '해지 0'이 되면
  // 이 사람이 해지를 한 적이 없는 건지 그 기간에만 없는 건지 알 수 없다.
  const { data: counts } = await supabase.from('subscriptions').select('status');
  const byStatus: Record<string, number> = {};
  for (const row of counts ?? []) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;

  return res.status(200).json({
    subscriptions: data ?? [],
    byStatus,
    range: { from: isDate(from) ? from : null, to: isDate(to) ? to : null },
  });
}

// ═══════════════════════════════════════════════════════════════════
// AI 김선생(aikim.app) 구독 — 결제는 여기서, 이용권은 AI 김선생에서
// ═══════════════════════════════════════════════════════════════════
//
// AI 김선생 사이트는 토스 심사를 따로 받지 않았다. 그래서 결제창·카드 등록은 반드시 이 사이트
// (hoonproai.com)에서만 연다. AI 김선생은 서명한 표(ticket)를 들려 회원을 이쪽 결제 화면으로 보내고,
// 이쪽은 결제가 될 때마다 AI 김선생에 요금제·기간을 알린다(notice). 설계: docs/tubio-billing-plan.md.
//
// 훈프로 회원 구독(subscriptions)과는 표도 매출도 따로다 (aikim_subscriptions, aikim_payments).

const aikimSecret = () => (process.env.AIKIM_BILLING_SECRET || '').trim();
const aikimBase = () => (process.env.AIKIM_SITE_URL || AIKIM_SITE).replace(/\/+$/, '');

const AIKIM_BRAND: EmailBrand = { mark: '김', name: 'AI 김선생', sub: '유튜브 영상 제작', site: AIKIM_SITE, siteLabel: 'aikim.app' };
const aikimEmail = (heading: string, bodyHtml: string) => wrapEmailBase(
  heading, bodyHtml,
  '본 메일은 발신 전용입니다. AI 김선생 결제는 주식회사 오브원(hoonproai.com)이 처리하며, 카드 명세서에는 주식회사 오브원으로 표시됩니다.',
  AIKIM_BRAND,
);
const aikimButton = (label: string, href = `${AIKIM_SITE}/app/settings?section=account`) => emailButton(label, href);
const aikimPlanName = (plan: string) => (isAikimPlan(plan) ? AIKIM_PLANS[plan].name : plan);

/** 요청에 실린 표를 확인한다. 실패하면 응답을 보내고 null */
async function aikimTicketOf(req: VercelRequest, res: VercelResponse): Promise<AikimTicket | null> {
  if (!aikimSecret()) {
    res.status(503).json({ error: 'AI 김선생 결제 연동 설정이 아직 끝나지 않았습니다.' });
    return null;
  }
  const t = await verifyAikimTicket(String(req.body?.ticket || ''), aikimSecret());
  if (!t) {
    res.status(401).json({ error: '결제 화면이 만료됐습니다. AI 김선생의 [요금제] 화면에서 다시 열어 주세요.', expired: true });
    return null;
  }
  return t;
}

async function aikimSubOf(ws: string): Promise<any | null> {
  const { data } = await supabase.from('aikim_subscriptions').select('*').eq('workspace_id', ws).maybeSingle();
  return data ?? null;
}

/**
 * 구독 행을 바꾸고 바뀐 행을 돌려준다. updated_at은 늘 새로 찍는다 — AI 김선생이 알림 순서를 가리는 값이다.
 * nothingToTell: AI 김선생에 알릴 것이 없는 변경이다. 알린 것으로 표시해 크론이 다시 보내지 않게 한다.
 */
async function aikimUpdate(
  id: string, fields: Record<string, unknown>, guard?: Record<string, unknown>, nothingToTell = false,
): Promise<any | null> {
  const now = new Date().toISOString();
  let q = supabase.from('aikim_subscriptions')
    .update({ ...fields, updated_at: now, ...(nothingToTell ? { synced_at: now, sync_error: null } : {}) }).eq('id', id);
  for (const [k, v] of Object.entries(guard ?? {})) q = v === null ? q.is(k, null) : q.eq(k, v as any);
  const { data } = await q.select('*');
  return data?.[0] ?? null;
}

/** AI 김선생이 이 구독의 지금 상태를 알고 있는가 */
const aikimInSync = (sub: any): boolean =>
  Boolean(sub.synced_at) && !sub.sync_error && Date.parse(sub.synced_at) >= Date.parse(sub.updated_at);

/**
 * AI 김선생에 지금 상태를 알린다. 실패해도 결제는 이미 끝났으므로 되돌리지 않는다 —
 * sync_error를 남기고, 매일 크론이 다시 보낸다.
 */
async function aikimNotify(sub: any, event: string): Promise<boolean> {
  const secret = aikimSecret();
  if (!secret || !sub) return false;
  const access = aikimAccess(sub);
  let error = '';
  try {
    const token = await signAikimNotice({
      op: 'apply', ws: sub.workspace_id, plan: access.plan, status: access.status,
      periodStart: sub.current_period_start ?? null, periodEnd: access.periodEnd,
      seq: Date.parse(sub.updated_at) || Date.now(), event,
    }, secret);
    const r = await fetch(`${aikimBase()}/api/hoonpro/billing`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) error = `${r.status} ${(await r.text().catch(() => '')).slice(0, 200)}`;
  } catch (e: any) {
    error = e?.message ?? String(e);
  }
  // 알린 뒤에 행이 또 바뀌었으면(updated_at이 다르면) 그 변경은 아직 못 알린 것이다 — 표시하지 않는다
  await supabase.from('aikim_subscriptions')
    .update(error ? { sync_error: error.slice(0, 300) } : { synced_at: new Date().toISOString(), sync_error: null })
    .eq('id', sub.id).eq('updated_at', sub.updated_at);
  if (error) {
    await logSystemError('AI 김선생 결제', `AI 김선생에 구독 상태를 알리지 못했습니다 (${event}) — 크론이 다시 보냅니다`, { detail: error, severity: 'warn' });
  }
  return !error;
}

/** 환불 판정용 — 이 시각 이후 AI 김선생에서 쓴 횟수. 묻지 못하면 null (쓴 것으로 본다) */
async function aikimUsageSince(ws: string, since: string): Promise<number | null> {
  try {
    const token = await signAikimNotice({ op: 'usage', ws, since }, aikimSecret());
    const r = await fetch(`${aikimBase()}/api/hoonpro/billing`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return null;
    const j: any = await r.json();
    return Number.isFinite(Number(j?.count)) ? Number(j.count) : null;
  } catch {
    return null;
  }
}

function aikimSubView(sub: any) {
  if (!sub) return null;
  return {
    status: sub.status, plan: sub.plan, nextPlan: sub.next_plan ?? null,
    cardSummary: sub.card_summary, currentPeriodEnd: sub.current_period_end, nextBillingAt: sub.next_billing_at,
    cancelAtPeriodEnd: sub.cancel_at_period_end, failCount: sub.fail_count,
  };
}

/** 결제 화면을 여는 데 필요한 것 — 요금표, 지금 구독, 결제 내역 */
async function aikimInfo(req: VercelRequest, res: VercelResponse) {
  const t = await aikimTicketOf(req, res);
  if (!t) return;
  const sub = await aikimSubOf(t.ws);
  const { data: pays } = await supabase.from('aikim_payments')
    .select('order_name, amount, supply_amount, vat_amount, status, fail_reason, receipt_url, approved_at, refunded_amount, created_at')
    .eq('workspace_id', t.ws).order('created_at', { ascending: false }).limit(12);
  return res.status(200).json({
    ticket: { purpose: t.purpose, plan: t.plan, pack: t.pack, email: t.email, returnUrl: t.ret },
    plans: Object.values(AIKIM_PLANS).map(p => ({ ...p, chargedPrice: withVat(p.price).total, vat: withVat(p.price).vat })),
    packs: Object.values(AIKIM_CREDIT_PACKS).map(p => ({ ...p, chargedPrice: withVat(p.price).total, vat: withVat(p.price).vat })),
    canBuyCredits: aikimCanBuyCredits(sub),
    creditOrders: await aikimCreditOrdersView(t.ws),
    subscription: aikimSubView(sub),
    payments: pays ?? [],
    tossReady: Boolean(process.env.TOSS_SECRET_KEY),
  });
}

/** 카드 등록 + 첫 결제 → AI 김선생 요금제 켜기 */
async function aikimSubscribe(req: VercelRequest, res: VercelResponse) {
  const t = await aikimTicketOf(req, res);
  if (!t) return;
  const { authKey, customerKey } = req.body ?? {};
  const planId = isAikimPlan(req.body?.plan) ? req.body.plan : t.plan;
  if (!planId) return res.status(400).json({ error: '요금제를 골라 주세요.' });
  if (!authKey || !customerKey) return res.status(400).json({ error: '카드 등록 정보가 없습니다.' });
  if (!process.env.TOSS_SECRET_KEY) return res.status(500).json({ error: '결제 설정이 완료되지 않았습니다.' });

  const existing = await aikimSubOf(t.ws);
  if (existing && ['active', 'past_due'].includes(existing.status)) {
    return res.status(409).json({ error: '이미 구독 중입니다. 요금제 변경·카드 변경은 구독 관리에서 해 주세요.' });
  }
  if (existing) {
    // 조금 전 결제의 응답을 못 받고 다시 온 사람이다. 됐을지도 모르는 결제 위에 또 결제하지 않는다
    const before = await settleAikimFirstPayment(existing);
    if (before === 'opened') {
      return res.status(200).json({ ok: true, plan: existing.plan, nextBillingAt: kstDateOf(existing.current_period_end), synced: true, recovered: true });
    }
    if (before === 'waiting') return res.status(409).json({ error: AIKIM_PAYMENT_WAITING });
    if (before === 'refund') return res.status(409).json({ error: REFUND_FIRST });
  }

  const { billingKey, cardSummary } = await tossIssueBillingKey(String(authKey), String(customerKey));
  const plan = AIKIM_PLANS[planId];
  const today = kstToday();
  const periodEnd = addMonths(today, 1);
  const now = new Date().toISOString();
  const fields = {
    workspace_id: t.ws, plan: planId, next_plan: null, status: 'active',
    email: t.email, name: t.name,
    billing_key_enc: encryptBillingKey(billingKey), customer_key: String(customerKey), card_summary: cardSummary,
    current_period_start: now, current_period_end: `${periodEnd}T00:00:00+09:00`, next_billing_at: periodEnd,
    fail_count: 0, cancel_at_period_end: false, canceled_at: null, cancel_reason: null,
  };

  // 자리를 먼저 잡는다 — 두 번 눌러도 한 번만 결제된다 (새 행은 workspace_id 유일, 기존 행은 읽은 그대로일 때만)
  let sub: any;
  if (existing) {
    sub = await aikimUpdate(existing.id, fields, { status: existing.status, updated_at: existing.updated_at });
  } else {
    const { data } = await supabase.from('aikim_subscriptions').insert({ ...fields, updated_at: now }).select('*');
    sub = data?.[0] ?? null;
  }
  if (!sub) return res.status(409).json({ error: '결제가 이미 진행 중입니다. 잠시 후 구독 관리에서 확인해 주세요.' });

  const order = aikimOrder(sub, planId);
  // 첫 결제가 안 되면 AI 김선생에는 바꿀 것이 없다. 알림을 보내면 운영자가 준 요금제까지 무료로 내려간다
  const closeSub = async () => {
    const close = () => aikimUpdate(sub.id, { status: 'canceled', canceled_at: new Date().toISOString(), next_billing_at: null },
      undefined, !existing || aikimInSync(existing));
    if (!((await close()) ?? (await close()))) {
      await logSystemError('AI 김선생 결제', `결제되지 않은 구독을 닫지 못했습니다 — 확인해 주세요 (주문 ${order.order_id})`);
    }
  };
  if (!(await openPayment('aikim_payments', order))) {
    await closeSub();
    return res.status(500).json({ error: '결제 기록을 만들지 못해 결제하지 않았습니다. 잠시 후 다시 시도해 주세요.' });
  }
  const result = await tossCharge(billingKey, String(customerKey), order.order_id, order.amount, order.order_name, t.email, t.name ?? '');
  await closePayment('aikim_payments', order.order_id, result);
  if (!result.ok) {
    await closeSub();
    if (result.uncertain) {
      await logSystemError('AI 김선생 결제', '첫 결제 결과를 확인하지 못했습니다 — 다시 신청할 때와 매일 크론이 주문 번호로 확인합니다', {
        detail: `${order.order_id} ${result.failReason ?? ''}`,
      });
      return res.status(409).json({ error: AIKIM_PAYMENT_WAITING });
    }
    return res.status(402).json({ error: `결제에 실패했습니다: ${result.failReason}` });
  }

  const synced = await finishAikimFirstPayment(sub, order, result.receiptUrl);
  return res.status(200).json({ ok: true, plan: planId, nextBillingAt: periodEnd, synced });
}

const AIKIM_PAYMENT_WAITING =
  '결제 결과를 확인하는 중입니다. 두 번 결제되지 않도록 잠시 막아 두었습니다. 3분쯤 뒤 다시 신청해 주세요 — 이미 결제됐다면 추가 결제 없이 바로 시작됩니다.';

/** 구독 한 달치 주문 */
function aikimOrder(sub: any, planId: 'lite' | 'pro'): ChargeOrder {
  const plan = AIKIM_PLANS[planId];
  const { supply, vat, total } = withVat(plan.price);
  return {
    subscription_id: sub.id, workspace_id: sub.workspace_id, order_id: newOrderId(), order_name: `AI 김선생 ${plan.name} 구독`,
    plan: planId, amount: total, supply_amount: supply, vat_amount: vat,
  };
}

/** 첫 결제가 끝난 뒤의 일 — AI 김선생에 알리고, 시작 메일과 운영자 문자를 보낸다. AI 김선생에 바로 반영됐으면 true */
async function finishAikimFirstPayment(sub: any, order: ChargeOrder, receiptUrl?: string): Promise<boolean> {
  const plan = AIKIM_PLANS[sub.plan as 'lite' | 'pro'];
  const synced = await aikimNotify(sub, 'subscribe');
  await sendEmail(sub.email, `[AI 김선생] ${plan.name} 구독 시작 — ${won(order.amount)} 결제 완료`, aikimEmail(
    '구독이 시작됐습니다',
    `<p>AI 김선생 <b style="color:#e8ecf5;">${plan.name}</b> 요금제가 시작됐습니다. 매월 크레딧 ${plan.credits.toLocaleString('ko-KR')}을 드립니다.</p>` +
    `<p>결제 금액: <b style="color:#e8ecf5;">${won(order.amount)}</b> (공급가액 ${won(order.supply_amount)} + 부가세 ${won(order.vat_amount)})<br>` +
    `다음 결제일: <b style="color:#e8ecf5;">${kstDateOf(sub.current_period_end)}</b></p>` +
    `<p style="color:#b9c2d8;font-size:13px;">결제 후 7일 이내에 한 번도 사용하지 않으셨다면 전액 환불됩니다. 그 뒤에는 해지하면 결제한 기간까지 이용하고 다음 결제가 멈춥니다.</p>` +
    (receiptUrl ? emailButton('영수증 보기', receiptUrl) : aikimButton('AI 김선생 열기'))),
    { kind: 'aikim-subscribe-ok', ref: order.order_id });
  await sendAdminSms(paymentSmsText('신규', sub.name ?? sub.email, order.amount, `AI김선생 ${plan.name}`));
  return synced;
}

/** 결과를 받지 못한 첫 결제를 정리한다. 답의 뜻은 settleFirstPayment와 같다 */
async function settleAikimFirstPayment(sub: any): Promise<Settled> {
  const { data: rows, error } = await supabase.from('aikim_payments').select('*')
    .eq('subscription_id', sub.id).order('created_at', { ascending: false }).limit(1);
  if (error) return 'waiting';
  const last: any = rows?.[0];
  if (!isUnsettled(last) || !isFirstAttempt(sub, last)) return 'none';

  const found = await lookupAttempt(last);
  if (found.state === 'unknown') return 'waiting';
  const result = chargeResultOf(found);
  if (!result.ok) {
    await closePayment('aikim_payments', last.order_id, result);
    return 'closed';
  }
  // 그 사이 AI 김선생에서 탈퇴해 작업공간이 사라졌으면 열지 않는다 — 쓸 사람이 없는데 매달 청구된다
  const ws = await aikimSend({ op: 'usage', ws: sub.workspace_id, since: last.created_at });
  if (ws?.status === 404 && ws.body?.error === 'not_found') { // 본문까지 본다 — 배포 사고로 나온 404와 가린다
    await closePayment('aikim_payments', last.order_id, result);
    await logSystemError('AI 김선생 결제', `사라진 작업공간의 결제가 확인됐습니다 — 환불해 주세요 (주문 ${last.order_id})`);
    return 'refund';
  }
  // 구독부터 연다. 못 열었으면 결제 줄은 '확인 중' 그대로 둔다 (settleFirstPayment와 같다)
  const opened = await aikimUpdate(sub.id,
    { status: 'active', canceled_at: null, next_billing_at: kstDateOf(sub.current_period_end) }, { status: 'canceled' });
  if (!opened) {
    await logSystemError('AI 김선생 결제', `첫 결제가 확인됐는데 구독을 열지 못했습니다 — 밤에 다시 엽니다 (주문 ${last.order_id})`);
    return 'waiting';
  }
  await closePayment('aikim_payments', last.order_id, result);
  await finishAikimFirstPayment(opened, last, result.receiptUrl);
  return 'opened';
}

async function aikimLiveSub(req: VercelRequest, res: VercelResponse): Promise<{ t: AikimTicket; sub: any } | null> {
  const t = await aikimTicketOf(req, res);
  if (!t) return null;
  const sub = await aikimSubOf(t.ws);
  if (!sub || sub.status === 'canceled') {
    res.status(404).json({ error: '진행 중인 구독이 없습니다.' });
    return null;
  }
  return { t, sub };
}

/** 저장되지 않았는데 '됐다'고 하면 회원이 바꾼 줄 알고, 다음 달에 결제된다 */
const AIKIM_NOT_SAVED = '저장하지 못했습니다. 잠시 후 다시 눌러 주세요.';

/** 해지 — 정지 상태면 바로 끝내고, 그 외에는 결제한 기간까지 쓰고 다음 결제만 멈춘다 */
async function aikimCancel(req: VercelRequest, res: VercelResponse) {
  const got = await aikimLiveSub(req, res);
  if (!got) return;
  const { sub } = got;
  const reason = String(req.body?.reason || '').trim().slice(0, 300) || null;
  const now = new Date().toISOString();
  if (sub.status === 'paused') {
    const after = await aikimUpdate(sub.id, { status: 'canceled', canceled_at: now, next_billing_at: null, cancel_reason: reason });
    if (!after) return res.status(503).json({ error: AIKIM_NOT_SAVED });
    await aikimNotify(after, 'cancel-now');
    return res.status(200).json({ ok: true, canceledNow: true });
  }
  const after = await aikimUpdate(sub.id, { cancel_at_period_end: true, canceled_at: now, cancel_reason: reason });
  if (!after) return res.status(503).json({ error: AIKIM_NOT_SAVED });
  await aikimNotify(after, 'cancel-scheduled');
  return res.status(200).json({ ok: true, canceledNow: false, usableUntil: sub.current_period_end });
}

async function aikimResume(req: VercelRequest, res: VercelResponse) {
  const got = await aikimLiveSub(req, res);
  if (!got) return;
  if (!got.sub.cancel_at_period_end) return res.status(400).json({ error: '해지 예약 상태가 아닙니다.' });
  const after = await aikimUpdate(got.sub.id, { cancel_at_period_end: false, canceled_at: null, cancel_reason: null });
  if (!after) return res.status(503).json({ error: AIKIM_NOT_SAVED });
  await aikimNotify(after, 'resume');
  return res.status(200).json({ ok: true });
}

/** 요금제 변경 — 다음 결제일부터 바뀐다 (지금 기간은 이미 낸 요금제 그대로) */
async function aikimChangePlan(req: VercelRequest, res: VercelResponse) {
  const got = await aikimLiveSub(req, res);
  if (!got) return;
  const plan = req.body?.plan;
  if (!isAikimPlan(plan)) return res.status(400).json({ error: '요금제를 골라 주세요.' });
  const next = plan === got.sub.plan ? null : plan;
  if (!(await aikimUpdate(got.sub.id, { next_plan: next }, undefined, aikimInSync(got.sub)))) return res.status(503).json({ error: AIKIM_NOT_SAVED });
  return res.status(200).json({
    ok: true, nextPlan: next,
    message: next ? `${got.sub.next_billing_at ?? '다음 결제일'}부터 ${AIKIM_PLANS[plan].name} 요금제로 바뀝니다.` : '요금제 변경을 취소했습니다.',
  });
}

/** 카드 변경 — 결제 실패·정지 상태면 새 카드로 바로 다시 결제한다 */
async function aikimChangeCard(req: VercelRequest, res: VercelResponse) {
  const got = await aikimLiveSub(req, res);
  if (!got) return;
  const { authKey, customerKey } = req.body ?? {};
  if (!authKey || !customerKey) return res.status(400).json({ error: '카드 등록 정보가 없습니다.' });
  const { billingKey, cardSummary } = await tossIssueBillingKey(String(authKey), String(customerKey));
  // 훈프로 changeCard와 같다: 밀렸거나 정지된 구독은 '재시도 중'으로 바꿔 두고 새 카드로 바로 청구한다
  const chargeNow = (got.sub.status === 'past_due' || got.sub.status === 'paused') && !got.sub.cancel_at_period_end;
  const sub = await aikimUpdate(got.sub.id, {
    billing_key_enc: encryptBillingKey(billingKey), customer_key: String(customerKey), card_summary: cardSummary,
    ...(chargeNow ? { status: 'past_due', next_billing_at: kstToday() } : {}),
  }, undefined, !chargeNow && aikimInSync(got.sub));
  if (!sub) return res.status(503).json({ error: '카드를 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
  if (!chargeNow) return res.status(200).json({ ok: true, reactivated: false, cardSummary });

  const r = await aikimCharge(sub);
  if (r.ok) return res.status(200).json({ ok: true, reactivated: true, cardSummary });
  if (r.uncertain) {
    await aikimNotify(await aikimSubOf(sub.workspace_id), 'past-due');
    return res.status(502).json({ error: '카드는 변경됐지만 결제 결과를 확인하지 못했습니다. 다시 결제하지 마시고 기다려 주세요. 내일 새벽에 자동으로 확인합니다.' });
  }
  if (r.skipped) return res.status(409).json({ error: '카드는 변경됐습니다. 결제가 이미 진행 중이니 잠시 후 구독 관리에서 확인해 주세요.' });
  return res.status(402).json({ error: `카드는 변경됐지만 결제에 실패했습니다: ${r.failReason}` });
}

/** 환불 — 훈프로와 같은 규정 (src/lib/aikim.ts aikimRefundDecision) */
async function aikimRefund(req: VercelRequest, res: VercelResponse) {
  const got = await aikimLiveSub(req, res);
  if (!got) return;
  const { t, sub } = got;
  const [{ data: refunded }, { data: payment }] = await Promise.all([
    supabase.from('aikim_payments').select('id').eq('workspace_id', t.ws).in('status', ['refunded', 'partial_refund']).limit(1),
    supabase.from('aikim_payments').select('*').eq('subscription_id', sub.id).eq('status', 'paid').gt('amount', 0)
      .order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  const approvedAt = payment ? (payment.approved_at ?? payment.created_at) : null;
  const usedCount = approvedAt ? await aikimUsageSince(t.ws, new Date(approvedAt).toISOString()) : null;
  const decision = aikimRefundDecision({ approvedAt, usedCount, alreadyRefunded: (refunded?.length ?? 0) > 0 });
  if ('reason' in decision) return res.status(409).json({ error: decision.reason, useCancel: decision.useCancel });

  // 자리를 먼저 잡는다 — 두 번 눌러 두 번 환불되지 않게
  const prev = sub.status;
  const claimed = await aikimUpdate(sub.id, { status: 'canceled' }, { status: prev });
  if (!claimed) return res.status(409).json({ error: '환불 처리가 이미 진행 중입니다.' });
  const cancel = await tossCancelPayment(payment.payment_key, '7일 이내 미사용 전액 환불', undefined, `aikim-refund:${payment.id}`);
  if (!cancel.ok) {
    if (!((await aikimUpdate(sub.id, { status: prev })) ?? (await aikimUpdate(sub.id, { status: prev })))) {
      await logSystemError('AI 김선생 결제', `환불하지 않았는데 구독이 끝난 채로 남았습니다 — ${prev}로 되돌려 주세요 (구독 ${sub.id})`);
    }
    return res.status(502).json({ error: `환불 처리에 실패했습니다: ${cancel.message}` });
  }
  await supabase.from('aikim_payments').update({
    status: 'refunded', refunded_amount: payment.amount, refunded_at: new Date().toISOString(),
  }).eq('id', payment.id);
  const now = new Date().toISOString();
  const after = await aikimUpdate(sub.id, {
    status: 'canceled', canceled_at: now, current_period_end: now, next_billing_at: null, cancel_at_period_end: false,
  });
  await aikimNotify(after, 'refund');
  await sendEmail(t.email, '[AI 김선생] 환불 및 해지 완료', aikimEmail(
    '환불 및 해지가 완료됐습니다',
    `<p>AI 김선생 구독이 해지되고 <b style="color:#e8ecf5;">${won(payment.amount)}</b>이 환불됐습니다.</p>` +
    `<p style="color:#8a92a6;">카드사 사정에 따라 환불 반영까지 3~7영업일이 걸릴 수 있습니다.</p>`),
    { kind: 'aikim-refund-ok', ref: payment.order_id });
  return res.status(200).json({ ok: true, refunded: payment.amount });
}

/**
 * 토스 관리자 화면에서 AI 김선생 결제를 취소했을 때(웹훅) — 결제 기록, 구독·크레딧, AI 김선생 쪽까지 맞춘다.
 * 결제만 되돌리고 구독을 그대로 두면 환불받은 사람이 계속 쓰고 다음 달에 또 청구된다.
 * 처리했거나 할 일이 없으면 true. 지금은 못 했으니 웹훅을 다시 보내 달라고 할 때만 false.
 */
async function aikimTossRefund(orderId: string, status: string, refundedAmount: number): Promise<boolean> {
  const now = new Date().toISOString();
  const { data: pay, error } = await supabase.from('aikim_payments').select('*').eq('order_id', orderId).maybeSingle();
  if (error) return false;
  if (pay) {
    const { error: saveError } = await supabase.from('aikim_payments')
      .update({ status, refunded_amount: refundedAmount, refunded_at: pay.refunded_at ?? now }).eq('id', pay.id);
    if (saveError) return false;
    if (status !== 'refunded' || !pay.subscription_id) return true;
    const { data: sub, error: subError } = await supabase.from('aikim_subscriptions').select('*').eq('id', pay.subscription_id).maybeSingle();
    if (subError) return false;
    // 이미 끝났으면 할 일이 없다(결제 화면에서 한 환불이면 그쪽이 마저 처리한다). 지난 기간의 결제를 취소한 것이면 지금 구독은 그대로 둔다
    if (!sub || sub.status === 'canceled' || paymentVsPeriod(sub, pay) === 'before') return true;
    const another = await paidByAnother('aikim_payments', sub, pay.id);
    if (another !== false) return another === true;
    const after = await aikimUpdate(sub.id, {
      status: 'canceled', canceled_at: now, current_period_end: now, next_billing_at: null, cancel_at_period_end: false, cancel_reason: 'toss-refund',
    }, { status: sub.status });
    if (!after) return false;
    await aikimNotify(after, 'refund');
    console.log('[토스 웹훅] AI 김선생 구독 환불 반영', { orderId });
    return true;
  }

  const deps = creditDeps();
  const { data: found, error: orderError } = await supabase.from('aikim_credit_orders').select('*').eq('order_id', orderId).maybeSingle();
  if (orderError) return false;
  const order = found as CreditOrder | null;
  // 결제 화면에서 환불 중이면 그쪽이 끝낸다. 결제 확인 중(charging)이면 주문 정리가 '결제 없음'으로 닫는다
  if (!order || !['paid', 'grant_pending', 'granted', 'grant_failed', 'revoked'].includes(order.status)) return true;
  if (status !== 'refunded') {
    await deps.report(`추가 크레딧 결제가 토스에서 일부만 취소됐습니다 — 크레딧은 그대로입니다. 확인이 필요합니다 (주문 ${orderId})`, `${refundedAmount}원`);
    return true;
  }
  const r = await resumeCreditRefund(deps, order); // 크레딧 회수 → 카드 취소(이미 취소됨) → 환불됨
  if ('order' in r) { await aikimCreditRefundEmail(r.order); return true; }
  if (r.code !== 'used') return false;
  // 돈은 이미 돌려줬는데 크레딧을 썼다. 회수할 수 없으니 환불로만 적고 알린다
  if (!(await deps.move(orderId, [order.status], { status: 'refunded', refunded_at: now, refunded_amount: refundedAmount }))) return false;
  await deps.report(`토스에서 취소한 추가 크레딧은 이미 쓰여 회수하지 못했습니다 (주문 ${orderId})`);
  return true;
}

async function endAikimSubscription(id: string): Promise<void> {
  const after = await aikimUpdate(id, { status: 'canceled', next_billing_at: null });
  await aikimNotify(after, 'ended');
}

/** 정기 청구 1건 — 크론과 카드 변경이 쓴다. next_billing_at이 오늘 이전일 때만 */
async function aikimCharge(sub: any): Promise<ChargeOutcome> {
  if (!sub) return { ok: false, failReason: 'no-subscription' };
  const planId = isAikimPlan(sub.next_plan) ? sub.next_plan : sub.plan;
  if (!isAikimPlan(planId)) return { ok: false, failReason: 'bad-plan' };
  const plan = AIKIM_PLANS[planId];

  // 청구 전에 결제일을 내일로 밀어 자리를 잡는다 (중간에 함수가 죽어도 두 번 청구하지 않게)
  const today = kstToday();
  const { data: claimed } = await sameReservation(supabase.from('aikim_subscriptions')
    .update({ next_billing_at: addDays(today, 1) })
    .eq('id', sub.id).lte('next_billing_at', today), sub).select('id');
  if (!claimed || claimed.length === 0) return { ok: false, skipped: true, failReason: '이미 다른 곳에서 처리하고 있습니다.' };

  const billingKey = decryptBillingKey(sub.billing_key_enc);
  const attempt = await chargeRecorded('aikim_payments', sub, aikimOrder(sub, planId),
    o => tossCharge(billingKey, sub.customer_key, o.order_id, o.amount, o.order_name, sub.email, sub.name ?? ''));
  if (!attempt) {
    await endAikimSubscription(sub.id);
    return { ok: false, ended: true };
  }
  const { order, result, resumed, fails } = attempt;
  const { order_id: orderId, amount, supply_amount: supply, vat_amount: vat } = order;

  // 확인된 실패를 세는 방법은 chargeSubscription과 같다
  const missed = fails > (sub.fail_count ?? 0);
  if (result.uncertain && !(missed && fails >= AIKIM_MAX_FAIL)) {
    if (missed) {
      await aikimNotify(await aikimUpdate(sub.id, { status: 'past_due', fail_count: fails }), 'past-due');
      await sendEmail(sub.email, '[AI 김선생] 결제가 늦어지고 있습니다', aikimEmail(
        '결제가 늦어지고 있습니다',
        `<p>결제사 응답이 늦어 AI 김선생 ${plan.name} 요금제 결제를 아직 마치지 못했습니다.</p>` +
        `<p>지난번에 요청한 결제는 이루어지지 않았고, 오늘 다시 요청한 결제는 결과를 확인하고 있습니다. 내일 새벽에 다시 확인하며, 그때까지 그대로 쓰실 수 있습니다.</p>` +
        `<p style="color:#8a92a6;">결제가 ${AIKIM_MAX_FAIL}회 이루어지지 않으면 구독이 정지되고 무료 요금제로 바뀝니다. 다른 카드로 결제하시려면 카드를 변경해 주세요.</p>` +
        aikimButton('구독 관리 열기')),
        { kind: 'aikim-payment-fail', ref: orderId });
    }
    await logSystemError('AI 김선생 결제', '정기결제 결과를 확인하지 못했습니다 — 내일 크론이 주문 번호로 확인합니다', { detail: `${orderId} ${result.failReason ?? ''}` });
    return { ok: false, uncertain: true, failReason: result.failReason };
  }
  if (result.ok) {
    // 어제 보낸 청구를 오늘 확인했으면, 그때 결제한 요금제와 날짜로 맞춘다
    const paidPlan = resumed && isAikimPlan(order.plan) ? order.plan : planId;
    const next = addMonths((resumed && kstDateOf(result.approvedAt)) || today, 1);
    const fields = {
      // 어제 결제한 요금제가 지금 고른 것과 다르면(그 사이 바꿨다) 다음 결제부터 고른 것으로 한다
      status: 'active', fail_count: 0, plan: paidPlan, next_plan: paidPlan === planId ? null : planId,
      current_period_start: (resumed && result.approvedAt) || new Date().toISOString(),
      current_period_end: `${next}T00:00:00+09:00`, next_billing_at: next,
    };
    const after = (await aikimUpdate(sub.id, fields)) ?? (await aikimUpdate(sub.id, fields));
    if (!after) {
      // 내일 크론이 이 결제를 찾아 반영한다 (pendingPayment 'paid') — 다시 청구하지 않는다
      await logSystemError('AI 김선생 결제', `결제는 됐는데 구독 기간을 늘리지 못했습니다 — 내일 크론이 다시 반영합니다 (주문 ${orderId})`);
      return { ok: true };
    }
    // 해지를 예약한 구독이면 그렇다고 알린다 — 살아 있는 결제로 보면 AI 김선생이 탈퇴를 막는다
    await aikimNotify(after, sub.cancel_at_period_end ? 'cancel-scheduled' : 'renew');
    await sendEmail(sub.email, `[AI 김선생] 결제 완료 — ${won(amount)}`, aikimEmail(
      '결제가 완료됐습니다',
      `<p>AI 김선생 ${AIKIM_PLANS[paidPlan].name} 요금제 <b style="color:#e8ecf5;">${won(amount)}</b> 결제가 완료됐습니다. 크레딧이 다시 채워졌습니다.</p>` +
      `<p style="color:#b9c2d8;font-size:13px;">공급가액 ${won(supply)} + 부가세 ${won(vat)}</p>` +
      (sub.cancel_at_period_end
        ? `<p>해지를 예약하셨으므로 <b style="color:#e8ecf5;">${next}</b>까지 이용하시고 끝납니다. 더 결제되지 않습니다.</p>`
        : `<p>다음 결제 예정일: <b style="color:#e8ecf5;">${next}</b></p>`) +
      (result.receiptUrl ? emailButton('영수증 보기', result.receiptUrl) : aikimButton('AI 김선생 열기'))),
      { kind: 'aikim-payment-ok', ref: orderId });
    await sendAdminSms(paymentSmsText('정기', sub.name ?? sub.email, amount, `AI김선생 ${AIKIM_PLANS[paidPlan].name}`));
    return { ok: true };
  }

  const why = failReasonFor(result);
  await logSystemError('AI 김선생 결제', `정기결제가 실패했습니다: ${why}`, { severity: 'warn' });
  const failCount = fails + 1;
  if (failCount >= AIKIM_MAX_FAIL) {
    const after = await aikimUpdate(sub.id, { status: 'paused', fail_count: failCount, next_billing_at: null });
    await aikimNotify(after, 'paused');
    await sendEmail(sub.email, '[AI 김선생] 구독이 정지됐습니다', aikimEmail(
      '구독이 정지됐습니다',
      `<p>결제가 ${AIKIM_MAX_FAIL}회 실패해 AI 김선생 구독이 정지되고 무료 요금제로 바뀌었습니다.</p>` +
      `<p style="color:#8a92a6;">사유: ${why}</p>` +
      `<p>만든 영상과 자료는 그대로 남아 있습니다. 카드를 다시 등록하면 바로 복구됩니다.</p>` +
      aikimButton('카드 다시 등록하기')),
      { kind: 'aikim-paused', ref: orderId });
  } else {
    const retry = addDays(today, AIKIM_RETRY_DAYS[failCount - 1] ?? 2);
    const after = await aikimUpdate(sub.id, { status: 'past_due', fail_count: failCount, next_billing_at: retry });
    await aikimNotify(after, 'past-due');
    await sendEmail(sub.email, '[AI 김선생] 결제 실패 안내', aikimEmail(
      '결제가 실패했습니다',
      `<p>AI 김선생 ${plan.name} 요금제 결제가 실패했습니다.</p>` +
      `<p style="color:#8a92a6;">사유: ${why}</p>` +
      `<p><b style="color:#e8ecf5;">${retry}</b>에 다시 시도합니다. 그때까지는 지금 요금제로 계속 쓰실 수 있습니다. 카드 한도·유효기간을 확인하시거나 카드를 변경해 주세요.</p>` +
      aikimButton('카드 변경하기')),
      { kind: 'aikim-payment-fail', ref: orderId });
  }
  return { ok: false, failReason: why };
}

// ── AI 김선생 추가 크레딧 (한 번 결제하는 묶음) ─────────────────────
//
// 구독에 등록된 카드(빌링키)로 한 번 결제한다 — 결제창을 새로 열지 않으므로 이미 심사받은 이 사이트의
// 자동결제 계약 안에서 끝난다. 회원이 구매 확인 화면에서 [결제]를 눌러야만 결제된다.
// 주문 한 건의 흐름(결제 → 지급 알림 → 환불)은 src/lib/aikimCreditFlow.ts, 여기는 DB·토스·AI 김선생을 잇는다.

function newCreditOrderId(): string {
  return `hpc_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

/** AI 김선생에 알림 하나를 보내고 응답을 그대로 돌려준다. 응답을 받지 못하면 null */
async function aikimSend(notice: AikimNotice): Promise<AikimReply> {
  try {
    const token = await signAikimNotice(notice, aikimSecret());
    const r = await fetch(`${aikimBase()}/api/hoonpro/billing`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(8_000),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  } catch {
    return null;
  }
}

/** 주문 흐름에 넣어 줄 실제 DB·토스·AI 김선생. sub는 결제할 때만 필요하다 (등록 카드) */
function creditDeps(sub?: any): CreditDeps {
  return {
    get: async (id) => {
      const { data } = await supabase.from('aikim_credit_orders').select('*').eq('order_id', id).maybeSingle();
      return (data as CreditOrder | null) ?? null;
    },
    move: async (id, from, fields) => {
      const { data } = await supabase.from('aikim_credit_orders')
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq('order_id', id).in('status', from).select('*');
      return (data?.[0] as CreditOrder | undefined) ?? null;
    },
    charge: async (o) => {
      let billingKey = '';
      try { billingKey = sub?.billing_key_enc ? decryptBillingKey(sub.billing_key_enc) : ''; } catch { /* 아래에서 실패로 */ }
      if (!billingKey) return { ok: false, failReason: '등록된 카드를 읽지 못했습니다. 구독 관리에서 카드를 다시 등록해 주세요.' };
      return await tossCharge(billingKey, sub.customer_key, o.order_id, o.amount,
        `AI 김선생 ${AIKIM_CREDIT_PACKS[o.pack]?.name ?? '추가 크레딧'}`, o.email ?? sub.email, o.name ?? sub.name ?? '');
    },
    lookup: async (o) => {
      const found = await tossLookupOrder(o.order_id);
      return found.state === 'done' ? found : { state: found.state === 'unknown' ? 'unknown' : 'none' };
    },
    grant: (o) => aikimSend({ op: 'credits', ws: o.workspace_id, pack: o.pack, credits: o.credits, order: o.order_id, paidAt: o.paid_at ?? new Date().toISOString() }),
    revoke: (o) => aikimSend({ op: 'credits_revoke', ws: o.workspace_id, order: o.order_id }),
    cancel: (o) => tossCancelPayment(o.payment_key!, '추가 크레딧 7일 이내 미사용 전액 환불', undefined, `aikim-credit-refund:${o.order_id}`),
    now: () => Date.now(),
    sleep: (ms) => new Promise(r => setTimeout(r, ms)),
    report: (message, detail) => logSystemError('AI 김선생 결제', message, { detail, severity: 'warn' }),
  };
}

/** 결제 화면에 보여 줄 이 작업공간의 추가 크레딧 주문. 표가 아직 없으면(DB 변경 전) 빈 목록 */
async function aikimCreditOrdersView(ws: string) {
  // 결제 요청이 끝을 못 본 주문이 있으면 먼저 정리한다 (한참 동안 charging)
  const { data: stuck } = await supabase.from('aikim_credit_orders').select('*')
    .eq('workspace_id', ws).eq('status', 'charging').lt('updated_at', new Date(Date.now() - IN_FLIGHT_MS).toISOString());
  for (const o of stuck ?? []) {
    try { await settleCreditCharge(creditDeps(), o as CreditOrder); } catch { /* 크론이 다시 본다 */ }
  }
  const { data } = await supabase.from('aikim_credit_orders')
    .select('order_id, pack, credits, amount, status, paid_at, receipt_url, created_at')
    .eq('workspace_id', ws).not('status', 'in', '(pending,failed)')
    .order('created_at', { ascending: false }).limit(20);
  return (data ?? []).map((o: any) => ({
    order: o.order_id, pack: o.pack, name: AIKIM_CREDIT_PACKS[o.pack as AikimPackId]?.name ?? o.pack,
    credits: o.credits, amount: o.amount, status: o.status, paidAt: o.paid_at, receiptUrl: o.receipt_url, createdAt: o.created_at,
    refundable: aikimCreditRefundDecision({ status: o.status, paidAt: o.paid_at }).refund,
  }));
}

/**
 * 구매 확인 화면을 열 때 — 주문 번호를 먼저 만든다 (결제 전).
 * 작업공간·묶음마다 결제 전 주문은 하나뿐이다(유일 색인). [결제]는 이 번호로만 하므로 두 번 눌러도 한 번 결제된다.
 */
async function aikimCreditsOrder(req: VercelRequest, res: VercelResponse) {
  const t = await aikimTicketOf(req, res);
  if (!t) return;
  if (t.purpose !== 'credits') return res.status(400).json({ error: 'AI 김선생의 [요금제] 화면에서 추가 크레딧 구매를 눌러 다시 열어 주세요.' });
  const packId: AikimPackId | null = isAikimPack(req.body?.pack) ? req.body.pack : t.pack;
  if (!packId) return res.status(400).json({ error: '묶음을 골라 주세요.' });
  if (!process.env.TOSS_SECRET_KEY) return res.status(500).json({ error: '결제 설정이 완료되지 않았습니다.' });

  const sub = await aikimSubOf(t.ws);
  if (!aikimCanBuyCredits(sub)) return res.status(409).json({ error: AIKIM_CREDIT_NEED_PLAN, needPlan: true });
  if (!sub.billing_key_enc) return res.status(409).json({ error: '등록된 카드가 없습니다. 구독 관리에서 카드를 다시 등록해 주세요.' });

  // 결과를 모르는 결제가 남아 있으면 새 주문을 만들지 않는다 — 됐을지도 모르는 결제 위에 또 결제하지 않게
  const { data: stuck } = await supabase.from('aikim_credit_orders').select('*').eq('workspace_id', t.ws).eq('status', 'charging');
  for (const o of stuck ?? []) {
    // 다른 창에서 지금 결제하는 중일 수 있다. 그때는 토스에 물어도 '없다'고 하므로 묻지 않고 기다리게 한다
    const inFlight = Date.now() - Date.parse(o.updated_at) < IN_FLIGHT_MS;
    const settled = inFlight ? (o as CreditOrder) : await settleCreditCharge(creditDeps(), o as CreditOrder);
    if (settled.status === 'charging') return res.status(409).json({ error: '이전 결제를 확인하는 중입니다. 잠시 후 다시 열어 주세요.' });
  }

  const pack = AIKIM_CREDIT_PACKS[packId];
  const { supply, vat, total } = withVat(pack.price);
  const fields = {
    workspace_id: t.ws, subscription_id: sub.id, pack: packId, credits: pack.credits,
    amount: total, supply_amount: supply, vat_amount: vat, email: t.email, name: t.name,
  };
  const pending = () => supabase.from('aikim_credit_orders').select('*')
    .eq('workspace_id', t.ws).eq('pack', packId).eq('status', 'pending').maybeSingle();
  let { data: row } = await pending();
  if (row) {
    // 전에 만들어 둔 번호를 다시 쓴다. 그 사이 값이 바뀌었을 수 있으니 지금 값으로 맞춘다
    const { data } = await supabase.from('aikim_credit_orders')
      .update({ ...fields, updated_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'pending').select('*');
    row = data?.[0] ?? null;
  }
  if (!row) {
    const { data } = await supabase.from('aikim_credit_orders')
      .insert({ ...fields, order_id: newCreditOrderId(), status: 'pending' }).select('*');
    row = data?.[0] ?? (await pending()).data ?? null; // 동시에 열려 유일 색인에 걸렸으면 먼저 만든 쪽 것을 쓴다
  }
  if (!row) return res.status(500).json({ error: '주문을 만들지 못했습니다. 잠시 후 다시 시도해 주세요.' });
  return res.status(200).json({
    order: row.order_id, pack: packId, name: pack.name, credits: pack.credits,
    supply, vat, amount: total, cardSummary: sub.card_summary ?? null,
    validText: AIKIM_CREDIT_VALID_TEXT, refundText: AIKIM_CREDIT_REFUND_TEXT,
  });
}

/** [결제] — 만들어 둔 주문 번호를 등록 카드로 한 번 결제하고 AI 김선생에 지급을 알린다 */
async function aikimCreditsPay(req: VercelRequest, res: VercelResponse) {
  const t = await aikimTicketOf(req, res);
  if (!t) return;
  const orderId = String(req.body?.order || '');
  const deps0 = creditDeps();
  const order = orderId ? await deps0.get(orderId) : null;
  if (!order || order.workspace_id !== t.ws) return res.status(404).json({ error: '주문을 찾지 못했습니다. 화면을 다시 열어 주세요.' });

  const sub = await aikimSubOf(t.ws);
  if (order.status === 'pending') {
    // 결제 직전에 한 번 더 본다 — 화면을 열어 둔 사이 구독이 끝났거나 값이 바뀌었을 수 있다
    if (!aikimCanBuyCredits(sub)) return res.status(409).json({ error: AIKIM_CREDIT_NEED_PLAN, needPlan: true });
    const pack = AIKIM_CREDIT_PACKS[order.pack];
    if (!pack || order.amount !== withVat(pack.price).total || order.credits !== pack.credits) {
      return res.status(409).json({ error: '상품 정보가 바뀌었습니다. 화면을 다시 열어 주세요.' });
    }
  }

  const r = await payCreditOrder(creditDeps(sub), orderId);
  if ('reason' in r) {
    const status = r.code === 'failed' ? 402 : r.code === 'not_found' ? 404 : 409;
    return res.status(status).json({ error: r.reason, code: r.code });
  }
  const o = r.order;
  const granted = o.status === 'granted';
  if (!r.already) {
    const pack = AIKIM_CREDIT_PACKS[o.pack];
    const { supply, vat } = withVat(pack.price);
    await sendEmail(t.email, `[AI 김선생] ${pack.name} 결제 완료 — ${won(o.amount)}`, aikimEmail(
      '추가 크레딧 결제가 완료됐습니다',
      `<p>AI 김선생 <b style="color:#e8ecf5;">${pack.name}</b>(크레딧 ${pack.credits.toLocaleString('ko-KR')})을 결제했습니다.` +
      `${granted ? ' 크레딧이 바로 지급됐습니다.' : ' 크레딧은 잠시 뒤 지급됩니다.'}</p>` +
      `<p>결제 금액: <b style="color:#e8ecf5;">${won(o.amount)}</b> (공급가액 ${won(supply)} + 부가세 ${won(vat)})<br>` +
      `유효기간: ${AIKIM_CREDIT_VALID_TEXT} · 그 달 요금제 크레딧을 먼저 쓰고 모자랄 때 씁니다.</p>` +
      `<p style="color:#b9c2d8;font-size:13px;">${AIKIM_CREDIT_REFUND_TEXT}</p>` +
      (o.receipt_url ? emailButton('영수증 보기', o.receipt_url) : aikimButton('AI 김선생 열기'))),
      { kind: 'aikim-credits-ok', ref: o.order_id });
    await sendAdminSms(paymentSmsText('신규', t.name ?? t.email, o.amount, `AI김선생 ${pack.name}`));
  }
  return res.status(200).json({
    ok: true, order: o.order_id, status: o.status, granted, credits: o.credits, amount: o.amount, receiptUrl: o.receipt_url,
  });
}

/** 추가 크레딧 주문 한 건 환불 — 7일 이내, AI 김선생이 회수를 확인한 뒤에만 카드 결제를 취소한다 */
async function aikimCreditsRefund(req: VercelRequest, res: VercelResponse) {
  const t = await aikimTicketOf(req, res);
  if (!t) return;
  const orderId = String(req.body?.order || '');
  const deps = creditDeps();
  const order = orderId ? await deps.get(orderId) : null;
  if (!order || order.workspace_id !== t.ws) return res.status(404).json({ error: '주문을 찾지 못했습니다.' });
  const r = await refundCreditOrder(deps, orderId);
  if ('reason' in r) return res.status(r.code === 'cancel_failed' ? 502 : 409).json({ error: r.reason, code: r.code });
  await aikimCreditRefundEmail(r.order, t.email);
  return res.status(200).json({ ok: true, refunded: r.order.refunded_amount ?? r.order.amount });
}

async function aikimCreditRefundEmail(o: CreditOrder, to?: string) {
  const email = to ?? o.email;
  if (!email) return;
  await sendEmail(email, '[AI 김선생] 추가 크레딧 환불 완료', aikimEmail(
    '추가 크레딧이 환불됐습니다',
    `<p>${AIKIM_CREDIT_PACKS[o.pack]?.name ?? '추가 크레딧'} 결제 <b style="color:#e8ecf5;">${won(o.refunded_amount ?? o.amount)}</b>이 환불되고 해당 크레딧이 회수됐습니다.</p>` +
    `<p style="color:#8a92a6;">카드사 사정에 따라 환불 반영까지 3~7영업일이 걸릴 수 있습니다.</p>`),
    { kind: 'aikim-credits-refund-ok', ref: o.order_id });
}

/**
 * 매일 크론 — 끝을 못 본 추가 크레딧 주문을 잇는다.
 *   charging            주문 번호로 토스에 물어 결제됨/없음으로 정리
 *   paid·grant_pending  지급 알림 다시 보내기
 *   refunding·revoked   멈춘 환불 잇기 (회수 확인 → 카드 취소)
 * 방금 요청이 처리 중인 주문과 겹치지 않게 10분 넘게 그대로인 것만 본다.
 */
async function sweepAikimCredits(hasTime: () => boolean): Promise<Record<string, number>> {
  const out = { creditsGranted: 0, creditsWaiting: 0, creditsRefunded: 0 };
  const deps = creditDeps();
  const { data: rows, error } = await supabase.from('aikim_credit_orders').select('*')
    .in('status', ['charging', 'paid', 'grant_pending', 'refunding', 'revoked'])
    .lt('updated_at', new Date(Date.now() - 10 * 60_000).toISOString())
    .order('created_at', { ascending: true }).limit(100);
  if (error) return out; // 표가 아직 없다 (DB 변경 전) — 건너뛴다
  for (const row of (rows ?? []) as CreditOrder[]) {
    if (!hasTime()) break;
    try {
      if (row.status === 'refunding' || row.status === 'revoked') {
        const r = await resumeCreditRefund(deps, row);
        if ('order' in r) { out.creditsRefunded++; await aikimCreditRefundEmail(r.order); }
        continue;
      }
      const after = row.status === 'charging' ? await settleCreditCharge(deps, row) : await deliverCreditOrder(deps, row, 1);
      if (after.status === 'granted') out.creditsGranted++;
      else if (after.status === 'paid' || after.status === 'grant_pending') out.creditsWaiting++;
    } catch (e: any) {
      await logSystemError('AI 김선생 결제', '추가 크레딧 주문 정리 중 오류', { detail: `${row.order_id} ${e?.message ?? String(e)}`, severity: 'warn' });
    }
  }
  if (out.creditsWaiting > 0) {
    await logSystemError('AI 김선생 결제', `결제된 추가 크레딧 ${out.creditsWaiting}건을 AI 김선생에 아직 지급하지 못했습니다 — 내일 크론이 다시 보냅니다`, { severity: 'warn' });
  }
  // 결제까지 가지 않은 주문 번호는 이틀 뒤 지운다 (표는 30분이면 만료된다)
  await supabase.from('aikim_credit_orders').delete().eq('status', 'pending').lt('created_at', new Date(Date.now() - 2 * 86_400_000).toISOString());
  return out;
}

/** 관리자 — 지급 대기·지급 실패 주문의 지급 알림을 지금 다시 보낸다 */
async function adminAikimCreditResend(req: VercelRequest, res: VercelResponse) {
  const orderId = String(req.body?.order || '');
  const deps = creditDeps();
  const order = orderId ? await deps.get(orderId) : null;
  if (!order) return res.status(404).json({ error: '주문을 찾지 못했습니다.' });
  if (!['paid', 'grant_pending', 'grant_failed'].includes(order.status)) {
    return res.status(409).json({ error: '지급을 기다리는 주문이 아닙니다.' });
  }
  const after = await deliverCreditOrder(deps, order, 1);
  return res.status(200).json({ ok: after.status === 'granted', status: after.status, error: after.status === 'granted' ? null : after.grant_error });
}

/** 매일 크론 — 결제 7일 전 고지, 결제일 청구, 해지 예약 종료, 못 알린 상태 다시 알리기 */
async function chargeAikimDue(today: string, hasTime: () => boolean): Promise<Record<string, number>> {
  const out: Record<string, number> = { notified: 0, charged: 0, failed: 0, ended: 0, resynced: 0 };
  if (!aikimSecret()) return out;

  // 1) 결제 7일 전 고지 (약관). 이미 보낸 것은 email_log로 거른다
  const { data: upcoming } = await supabase.from('aikim_subscriptions').select('*')
    .in('status', ['active']).eq('cancel_at_period_end', false)
    .gte('next_billing_at', today).lte('next_billing_at', addDays(today, 7));
  for (const sub of upcoming ?? []) {
    const ref = `${sub.workspace_id}:${sub.next_billing_at}`;
    const { data: sent } = await supabase.from('email_log').select('id').eq('kind', 'aikim-billing-notice').eq('ref', ref).eq('ok', true).limit(1);
    if (sent && sent.length > 0) continue;
    if (await hasUnsettled('aikim_payments', sub.id)) continue; // 어제 청구한 결과를 확인하는 중이다
    const planId = isAikimPlan(sub.next_plan) ? sub.next_plan : sub.plan;
    const c = withVat(AIKIM_PLANS[planId as 'lite' | 'pro']?.price ?? 0);
    await sendEmail(sub.email, `[AI 김선생] ${sub.next_billing_at} 정기결제 예정 안내`, aikimEmail(
      '정기결제 예정 안내',
      `<p><b style="color:#e8ecf5;">${sub.next_billing_at}</b>에 AI 김선생 ${aikimPlanName(planId)} 요금제 ` +
      `<b style="color:#e8ecf5;">${won(c.total)}</b>이 등록하신 카드(${sub.card_summary ?? ''})로 자동결제될 예정입니다.</p>` +
      `<p style="color:#b9c2d8;font-size:13px;">공급가액 ${won(c.supply)} + 부가세 ${won(c.vat)} · 결제는 주식회사 오브원(hoonproai.com)이 처리합니다.</p>` +
      `<p>결제를 원치 않으시면 그 전에 해지해 주세요. 해지해도 남은 기간까지는 그대로 이용할 수 있습니다.</p>` +
      aikimButton('구독 관리 열기')),
      { kind: 'aikim-billing-notice', ref });
    out.notified++;
  }

  // 2) 결제일이 된 구독
  const { data: due } = await supabase.from('aikim_subscriptions').select('*')
    .in('status', ['active', 'past_due']).lte('next_billing_at', today).order('next_billing_at');
  let postponed = 0;
  for (const sub of due ?? []) {
    try {
      if (sub.cancel_at_period_end && await nothingPending('aikim_payments', sub.id)) {
        await endAikimSubscription(sub.id);
        out.ended++;
        continue;
      }
      if (!sub.billing_key_enc) {
        const after = await aikimUpdate(sub.id, { status: 'paused', next_billing_at: null });
        await aikimNotify(after, 'paused');
        continue;
      }
      if (!hasTime()) { postponed++; continue; }
      const r = await aikimCharge(sub);
      if (r.ok) out.charged++;
      else if (r.ended) out.ended++;
      else if (!r.skipped) out.failed++;
    } catch (e: any) {
      out.failed++;
      const after = await aikimUpdate(sub.id, { status: 'paused', next_billing_at: null });
      await aikimNotify(after, 'paused');
      await logSystemError('AI 김선생 결제', '구독 청구 중 예외가 발생해 이 구독을 멈췄습니다', { detail: e?.message ?? String(e) });
    }
  }

  out.failed += postponed;
  await reportPostponed('AI 김선생 결제', postponed);

  // 결과를 받지 못한 결제 정리 — 다시 신청하러 오지 않은 사람 몫
  try {
    await sweepUnsettled('aikim_payments', 'aikim_subscriptions', settleAikimFirstPayment, hasTime);
  } catch (e: any) {
    await logSystemError('AI 김선생 결제', '결과를 모르는 결제를 정리하는 중 오류', { detail: e?.message ?? String(e) });
  }

  // 3) 그동안 못 알린 상태 다시 알리기 — 알림이 실패했거나(sync_error), 알리기 전에 함수가 끊긴 것(synced_at이 더 옛날)
  const { data: recent } = await supabase.from('aikim_subscriptions').select('*')
    .order('updated_at', { ascending: false }).limit(500);
  const unsynced = (recent ?? []).filter(s => !aikimInSync(s));
  for (const sub of unsynced.slice(0, 50)) {
    // 해지를 예약한 구독은 그렇다고 알린다. 그냥 '다시 보냄'이면 AI 김선생이 살아 있는 결제로 보고 탈퇴를 막는다
    const event = sub.cancel_at_period_end && sub.status !== 'canceled' ? 'cancel-scheduled' : 'resync';
    if (await aikimNotify(sub, event)) out.resynced++;
  }

  // 4) 추가 크레딧 — 못 보낸 지급 알림, 끝을 못 본 결제·환불. 여기서 터져도 위 구독 처리는 이미 끝났다
  try {
    Object.assign(out, await sweepAikimCredits(hasTime));
  } catch (e: any) {
    await logSystemError('AI 김선생 결제', '추가 크레딧 주문 정리 중 오류', { detail: e?.message ?? String(e) });
  }
  return out;
}

/** 관리자 — AI 김선생 구독·결제 현황. 훈프로 매출과 섞지 않고 따로 보여 준다 */
export async function adminAikim(res: VercelResponse) {
  const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [{ data: subs }, { data: pays }, { data: pays30 }, { data: credits }, { data: credits30 }] = await Promise.all([
    supabase.from('aikim_subscriptions')
      .select('id, workspace_id, plan, next_plan, status, email, name, card_summary, current_period_end, next_billing_at, cancel_at_period_end, fail_count, synced_at, sync_error, created_at, updated_at')
      .order('updated_at', { ascending: false }).limit(200),
    supabase.from('aikim_payments')
      .select('id, workspace_id, order_name, plan, amount, status, fail_reason, receipt_url, refunded_amount, approved_at, created_at')
      .order('created_at', { ascending: false }).limit(100),
    supabase.from('aikim_payments').select('amount, status, refunded_amount').gte('created_at', since30),
    // 추가 크레딧 주문 — 결제 전·실패는 빼고 본다. 표가 아직 없으면(DB 변경 전) 빈 목록
    supabase.from('aikim_credit_orders')
      .select('order_id, workspace_id, pack, credits, amount, status, email, paid_at, granted_at, grant_attempts, grant_error, refunded_at, created_at')
      .not('status', 'in', '(pending,failed)').order('created_at', { ascending: false }).limit(100),
    supabase.from('aikim_credit_orders').select('amount, status, refunded_amount').not('paid_at', 'is', null).gte('paid_at', since30),
  ]);
  const creditRows = credits ?? [];
  const creditRevenue30d = (credits30 ?? []).reduce((sum, o: any) => sum + Number(o.amount) - Number(o.refunded_amount ?? 0), 0);
  const rows = subs ?? [];
  const live = rows.filter(s => s.status === 'active' || s.status === 'past_due');
  const revenue30d = (pays30 ?? []).reduce((sum, p: any) =>
    sum + (p.status === 'paid' || p.status === 'refunded' || p.status === 'partial_refund' ? Number(p.amount) - Number(p.refunded_amount ?? 0) : 0), 0);
  return res.status(200).json({
    configured: Boolean(aikimSecret()),
    totals: {
      subscribers: live.length,
      lite: live.filter(s => s.plan === 'lite').length,
      pro: live.filter(s => s.plan === 'pro').length,
      cancelScheduled: live.filter(s => s.cancel_at_period_end).length,
      unsynced: rows.filter(s => s.sync_error).length,
      revenue30d,
      // 추가 크레딧은 구독 결제액과 따로 센다
      creditRevenue30d,
      creditGrantWaiting: creditRows.filter(o => ['paid', 'grant_pending', 'grant_failed'].includes(o.status)).length,
    },
    subscriptions: rows,
    payments: pays ?? [],
    creditOrders: creditRows,
  });
}
