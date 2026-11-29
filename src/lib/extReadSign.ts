/**
 * 확장프로그램 범용 읽기의 허용 서명.
 *
 * 확장프로그램은 윙·광고센터의 주소를 "서버가 서명해 준 것만" 읽는다. 무엇을 읽어도 되는지는 아래 허용 목록이
 * 정하고, 목록은 서버에만 있다 — 쇼크트리 화면이 뚫려도(XSS) 목록 밖의 주소는 읽지 못한다.
 * 새 기능은 여기에 한 줄을 더하면 되고, 확장프로그램은 고치지 않는다.
 *
 * 서명 키는 서버 비밀값에서 꺼낸다(바깥에 두지 않는다). 확장프로그램에는 짝이 되는 공개 키만 들어 있다.
 * 그 비밀값이 바뀌면 공개 키도 바뀌어 확장프로그램을 다시 심사받아야 한다.
 */
import crypto from 'node:crypto';

export interface ReadRule { site: 'wing' | 'ads'; method: 'GET' | 'POST'; /** 주소의 경로(물음표 앞)에 맞춰 본다 */ path: RegExp; why: string }

/** 읽어도 되는 주소. 진단으로 주소를 확인한 것만 넣는다 */
export const EXT_READ_RULES: ReadRule[] = [
  // 로켓그로스 정산 (2026-11-29 진단으로 확인). 모두 조회이거나, 판매자 본인의 리포트를 만들어 달라는 요청이다.
  { site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/v2\/settlements\/profit-status\/search$/, why: '기간 합계 — 입고비·출고배송비·보관비 실제 청구액' },
  { site: 'wing', method: 'GET', path: /^\/tenants\/rfm\/v3\/wallet\/auto-withdrawal\/status\/api$/, why: '로그인된 윙 계정의 업체코드 — 연결한 쿠팡 계정과 같은지 확인' },
  { site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/v2\/settlements\/status\/api$/, why: '정산현황 목록 — 정산 묶음 번호' },
  { site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/v2\/settlements\/request-download\/api$/, why: '입출고/배송비 리포트 만들기 요청' },
  { site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/v2\/settlements\/download-list\/api$/, why: '리포트가 다 만들어졌는지' },
  { site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/v2\/settlements\/download\/api\/v2$/, why: '리포트 파일 주소' },
];

export interface ReadAsk { path: string; method?: string; body?: string }

/** 허용 목록에 있는 요청인지 */
export function readAllowed(site: string, ask: ReadAsk, rules: ReadRule[] = EXT_READ_RULES): boolean {
  if (typeof ask?.path !== 'string' || ask.path[0] !== '/' || ask.path.length > 1500) return false;
  const method = String(ask.method || 'GET').toUpperCase();
  const pathname = ask.path.split('?')[0];
  // 경로를 꼬아 다른 주소로 가는 것을 막는다 (../ 와 % 로 감춘 것)
  if (/\.\.|%2e|%2f|%5c|\\|\/\//i.test(pathname)) return false;
  return rules.some(r => r.site === site && r.method === method && r.path.test(pathname));
}

/** 서명하는 글 — 확장프로그램(siteRead.js)이 같은 모양으로 다시 만들어 맞춰 본다 */
export function readCanonical(site: string, method: string, path: string, body: string, exp: number): string {
  const bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');
  return ['hp-read-v1', site, method.toUpperCase(), path, bodyHash, String(exp)].join('\n');
}

function keyPair(secret: string): { priv: crypto.KeyObject; pub: crypto.KeyObject } {
  const d = Buffer.from(crypto.hkdfSync('sha256', secret, 'hoonpro', 'ext-read-sign-v1', 32));
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const q = ecdh.getPublicKey();
  const b64u = (b: Buffer) => b.toString('base64url');
  const jwk = { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(q.subarray(1, 33)), y: b64u(q.subarray(33, 65)) };
  const priv = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  return { priv, pub: crypto.createPublicKey(priv) };
}

/** 공개 키 (확장프로그램에 넣는 값, 비밀이 아니다) */
export function readPublicKey(secret: string): string {
  return keyPair(secret).pub.export({ type: 'spki', format: 'der' }).toString('base64');
}

/** 허용된 요청 하나에 서명한다. 5분 동안만 쓸 수 있다 */
export function signRead(secret: string, site: string, ask: ReadAsk, now = Date.now()): { exp: number; sig: string } {
  const exp = now + 5 * 60_000;
  const sig = crypto.sign('sha256', Buffer.from(readCanonical(site, String(ask.method || 'GET'), ask.path, ask.body || '', exp)), { key: keyPair(secret).priv, dsaEncoding: 'ieee-p1363' });
  return { exp, sig: sig.toString('base64') };
}
