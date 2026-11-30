/**
 * 윙 실제 청구액 가져오기 — 확장프로그램으로 윙 로켓그로스 정산 화면의 자료를 읽는다.
 *
 * 주소와 보내는 모양은 2026-11-29 진단으로 확인했다. 읽어도 되는 주소는 서버 허용 목록(extReadSign.ts)에 있다.
 *  · 기간 합계: 입고비·출고배송비·보관비 등을 한 번에 준다 → 정산 명세에 "실제 청구액"으로 보여 준다
 *  · 입출고/배송비 리포트: 윙에 만들어 달라고 요청 → 다 되면 파일 주소를 받는다 → 서버가 파일의 생김새를 본다
 *    (상품별 실제 청구액을 넣기 위한 준비 — 아직 값은 쓰지 않는다)
 */
import { coupangApi, type WingActual } from './coupang';
import { readSiteViaExtension } from './hoonproExt';

const BASE = '/tenants/rfm/v2/settlements';
// 윙 화면은 한국 시간 하루의 시작·끝을 세계 표준시 글자로 보낸다 (예: 2026-11-01 → 2026-10-31T15:00:00.000Z)
const kstStart = (day: string) => new Date(`${day}T00:00:00+09:00`).toISOString();
const kstEnd = (day: string) => new Date(`${day}T23:59:59.999+09:00`).toISOString();
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

function parse<T>(r: { status: number; text?: string; login?: boolean } | undefined, what: string): T {
  if (!r) throw new Error(`${what}: 윙에서 응답을 받지 못했습니다.`);
  if (r.login || r.status === 401) throw new Error('윙 로그인이 풀려 있습니다. 같은 크롬에서 wing.coupang.com에 로그인한 뒤 다시 눌러 주세요.');
  if (r.status !== 200 || !r.text) throw new Error(`${what}: 윙이 요청을 받지 않았습니다 (${r.status}).`);
  try { return JSON.parse(r.text) as T; } catch { throw new Error(`${what}: 윙의 응답을 읽지 못했습니다.`); }
}
const post = async <T,>(path: string, body: unknown, what: string): Promise<T> =>
  parse<T>((await readSiteViaExtension('wing', [{ path: BASE + path, method: 'POST', body: JSON.stringify(body) }]))[0], what);

/** 기간 합계(실제 청구액)를 윙에서 읽어 저장하고 돌려준다 */
export async function fetchWingActual(from: string, to: string): Promise<WingActual> {
  // 로그인된 윙 계정이 누구인지 먼저 본다 — 서버가 연결한 쿠팡 계정과 맞춰 보고, 다르면 저장하지 않는다
  const who = parse<{ content?: { vendorId?: string } }>((await readSiteViaExtension('wing', [{ path: '/tenants/rfm/v3/wallet/auto-withdrawal/status/api' }]))[0], '계정 확인');
  const vendorId = who.content?.vendorId || '';
  // 윙은 끝 날짜가 앞날이면 오류(500)를 낸다 (이번 달처럼 아직 안 끝난 기간, 2026-11-30 확인) — 지금 시각까지만 묻고,
  // 그래도 안 되면 어제까지로 한 번 더 묻는다 (오늘 치가 아직 집계되지 않은 때)
  const now = Date.now();
  const end = Math.min(Date.parse(kstEnd(to)), now);
  const ask = (endMs: number) => post<Record<string, unknown>>('/profit-status/search', { recognitionDateFrom: kstStart(from), recognitionDateTo: new Date(endMs).toISOString() }, '기간 합계');
  let raw: Record<string, unknown>;
  try { raw = await ask(end); }
  catch (e) {
    const yesterdayEnd = Date.parse(kstStart(new Date(now + 9 * 3600_000).toISOString().slice(0, 10))) - 1;
    if (end <= yesterdayEnd || yesterdayEnd <= Date.parse(kstStart(from))) throw e;
    raw = await ask(yesterdayEnd);
  }
  return (await coupangApi.wingActualSave({ from, to, vendorId, raw })).actual;
}

/**
 * 입출고/배송비 리포트를 윙에 요청하고, 다 만들어지면 서버가 그 파일의 생김새(시트·머리글)를 보게 한다.
 * 윙의 [정산관리 엑셀 다운로드 목록]에 요청 한 건이 생긴다. 실패해도 기간 합계에는 영향이 없다.
 */
export async function inspectWingReport(onStep: (s: string) => void): Promise<{ saved?: number; sheets: Array<{ name: string; rows: number; columns: number }> }> {
  const now = Date.now();
  onStep('정산 목록을 읽는 중…');
  const status = await post<{ settlementStatusReports?: Array<{ settlementGroupKey?: string }> }>('/status/api', { startDate: new Date(now - 60 * 86400_000).toISOString(), endDate: new Date(now).toISOString(), searchDateType: 'PAYMENT' }, '정산 목록');
  const keys = [...new Set((status.settlementStatusReports ?? []).map(r => r.settlementGroupKey).filter((k): k is string => typeof k === 'string' && !!k))].slice(0, 30);
  if (keys.length === 0) throw new Error('최근 60일에 정산 내역이 없어 리포트를 만들 수 없습니다.');
  onStep('윙에 입출고/배송비 리포트를 요청하는 중…');
  // 최근 정산 묶음을 한 번에 묻는다 (옵션을 많이 덮으려고). 윙이 여러 묶음을 받지 않으면 가장 앞의 하나만 묻는다
  const request = (k: string[]) => post<{ requestId?: string }>('/request-download/api', { sellerReportType: 'WAREHOUSING_SHIPPING', requestTime: now, settlementGroupKeys: k, locale: 'ko' }, '리포트 요청');
  let asked: { requestId?: string };
  try { asked = await request(keys); } catch { asked = await request(keys.slice(0, 1)); }
  let requestTime = 0;
  for (let i = 0; i < 20 && !requestTime; i++) {
    await wait(i === 0 ? 2000 : 4000);
    onStep(`윙이 리포트를 만드는 중… (${i + 1})`);
    const list = await post<Array<{ requestId?: string; requestTime?: number; downloadStatus?: string; sellerReportType?: string }>>('/download-list/api', { requestTimeFrom: now - 86400_000, requestTimeTo: Date.now() + 60_000 }, '리포트 목록');
    const mine = (Array.isArray(list) ? list : []).find(r => (asked.requestId ? r.requestId === asked.requestId : r.sellerReportType === 'WAREHOUSING_SHIPPING'));
    if (mine?.downloadStatus === 'COMPLETED' && mine.requestTime) requestTime = mine.requestTime;
  }
  if (!requestTime) throw new Error('윙이 리포트를 아직 다 만들지 못했습니다. 잠시 뒤 다시 눌러 주세요.');
  const file = await post<{ url?: string }>('/download/api/v2', { requestTime, locale: 'ko' }, '리포트 파일');
  if (!file.url) throw new Error('리포트 파일 주소를 받지 못했습니다.');
  onStep('리포트를 확인하는 중…');
  return coupangApi.wingReportInspect(file.url);
}
