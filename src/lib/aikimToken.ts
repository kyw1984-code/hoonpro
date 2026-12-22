/**
 * AI 김선생 ↔ 훈프로 서명 — 서버 전용 (화면에서 import하지 않는다).
 *
 * 두 사이트는 회원·DB가 따로다. 대신 같은 비밀값(훈프로 AIKIM_BILLING_SECRET = AI 김선생
 * HOONPRO_BILLING_SECRET)으로 서명한 짧은 표를 주고받는다.
 *
 *   표(ticket)  AI 김선생 → 훈프로. 회원 브라우저 주소로 실려 온다. "이 워크스페이스가 결제·관리를 하려 한다"
 *   알림(notice) 훈프로 → AI 김선생. 서버끼리. "이 워크스페이스의 요금제·기간을 이렇게 맞춰라" / "사용 횟수를 알려 달라"
 *
 * 방향마다 iss·aud를 달리 둔다 — 한쪽에서 받은 서명을 반대쪽에 되돌려 써도 통과하지 못한다.
 */
import { SignJWT, jwtVerify } from 'jose';
import { isAikimPack, isAikimPlan, type AikimPackId, type AikimPlanId } from './aikim.js';

const TICKET_ISS = 'aikim';
const TICKET_AUD = 'hoonpro-billing';
const NOTICE_ISS = 'hoonpro';
const NOTICE_AUD = 'aikim-billing';

function keyOf(secret: string): Uint8Array {
  if (!secret || secret.length < 32) throw new Error('AIKIM_BILLING_SECRET가 없거나 너무 짧습니다 (32자 이상).');
  return new TextEncoder().encode(secret);
}

export interface AikimTicket {
  /** AI 김선생 워크스페이스 ID */
  ws: string;
  purpose: 'checkout' | 'manage' | 'credits';
  /** 회원이 고른 요금제 (checkout만) */
  plan: AikimPlanId | null;
  /** 회원이 고른 추가 크레딧 묶음 (credits만 — 없거나 모르는 묶음이면 표를 받지 않는다) */
  pack: AikimPackId | null;
  /** 영수증·안내 메일을 받을 주소 */
  email: string;
  name: string | null;
  /** 끝나면 돌아갈 AI 김선생 주소 (aikim.app 안쪽만) */
  ret: string;
}

/** 돌아갈 주소는 AI 김선생 사이트 안쪽만 받는다 — 표가 새도 다른 곳으로 보내는 데 쓰이지 않게 */
export function safeReturnUrl(ret: unknown, site = 'https://aikim.app'): string {
  try {
    const u = new URL(String(ret ?? ''), site);
    const base = new URL(site);
    if (u.origin === base.origin || u.hostname === `www.${base.hostname}`) return u.toString();
  } catch { /* 아래 기본값 */ }
  return `${site}/app/settings?section=account`;
}

/** 표 확인. 통과하면 내용, 아니면 null (만료·서명 불일치·형식 오류) */
export async function verifyAikimTicket(token: string, secret: string): Promise<AikimTicket | null> {
  try {
    const { payload } = await jwtVerify(String(token || ''), keyOf(secret), {
      issuer: TICKET_ISS, audience: TICKET_AUD, algorithms: ['HS256'],
    });
    const ws = typeof payload.ws === 'string' ? payload.ws : '';
    const email = typeof payload.email === 'string' ? payload.email.trim() : '';
    const purpose = payload.purpose === 'manage' ? 'manage' : payload.purpose === 'checkout' ? 'checkout'
      : payload.purpose === 'credits' ? 'credits' : null;
    if (!/^[0-9a-f-]{36}$/i.test(ws) || !purpose || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    const pack = purpose === 'credits' && isAikimPack(payload.pack) ? payload.pack : null;
    if (purpose === 'credits' && !pack) return null;
    return {
      ws, purpose, email, pack,
      plan: isAikimPlan(payload.plan) ? payload.plan : null,
      name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 60) : null,
      ret: safeReturnUrl(payload.ret),
    };
  } catch {
    return null;
  }
}

/** 표 만들기 — AI 김선생이 쓰는 것과 같은 모양 (테스트와 로컬 확인용) */
export async function signAikimTicket(
  t: Omit<AikimTicket, 'ret' | 'pack'> & { ret?: string; pack?: string | null }, secret: string, ttlSec = 30 * 60,
): Promise<string> {
  return await new SignJWT({ ws: t.ws, purpose: t.purpose, plan: t.plan, ...(t.pack ? { pack: t.pack } : {}), email: t.email, name: t.name, ret: t.ret })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(TICKET_ISS).setAudience(TICKET_AUD)
    .setIssuedAt().setExpirationTime(`${ttlSec}s`)
    .sign(keyOf(secret));
}

export type AikimNotice =
  | {
      op: 'apply';
      ws: string;
      plan: AikimPlanId | 'free';
      status: 'active' | 'canceled';
      /** 크레딧을 이 시각부터 다시 센다 (결제가 새로 된 때만 앞으로 옮긴다) */
      periodStart: string | null;
      periodEnd: string | null;
      /** 늦게 도착한 옛 알림이 새 상태를 덮지 않게 — 받는 쪽은 더 큰 값만 반영한다 */
      seq: number;
      event: string;
    }
  | { op: 'usage'; ws: string; since: string }
  /** 추가 크레딧 지급 — order가 같으면 AI 김선생은 한 번만 지급한다 */
  | { op: 'credits'; ws: string; pack: AikimPackId; credits: number; order: string; paidAt: string }
  /** 환불 전 회수 — 하나도 쓰지 않았을 때만 회수된다 */
  | { op: 'credits_revoke'; ws: string; order: string };

/** 알림 서명 — 5분짜리. 서버끼리 바로 보내므로 길 필요가 없다 */
export async function signAikimNotice(n: AikimNotice, secret: string): Promise<string> {
  return await new SignJWT({ ...n })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(NOTICE_ISS).setAudience(NOTICE_AUD)
    .setIssuedAt().setExpirationTime('5m')
    .setJti(crypto.randomUUID())
    .sign(keyOf(secret));
}

/** 알림 확인 — AI 김선생 쪽과 같은 규칙 (테스트용) */
export async function verifyAikimNotice(token: string, secret: string): Promise<Record<string, unknown> | null> {
  try {
    const { payload } = await jwtVerify(token, keyOf(secret), { issuer: NOTICE_ISS, audience: NOTICE_AUD, algorithms: ['HS256'] });
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}
