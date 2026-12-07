/**
 * 쇼크트리AI(크롬 확장 프로그램)와 이야기하는 쪽.
 *
 * 확장 프로그램의 content script가 이 페이지에 들어와 있으면 html에
 * data-hoonpro-ext 속성을 달고 "hoonproExtReady"를 보낸다. 요청은 postMessage로
 * 보내고, 진행 상황·결과도 postMessage로 받는다. 확장이 없으면 즐겨찾기 방식을 쓴다.
 */
import { COUPANG_AUTO_PAUSED } from './coupangPolicy';
import type { WingStatRow, WingWanted } from './wingStats';
import { coupangApi } from './coupang';

export function extensionVersion(): string | null {
  return document.documentElement.getAttribute('data-hoonpro-ext');
}

/** 확장이 늦게 붙는 경우를 위해 잠깐 기다려 본다 */
export function waitForExtension(ms = 1500): Promise<string | null> {
  const now = extensionVersion();
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    const onMsg = (ev: MessageEvent) => {
      if (ev.source === window && ev.data?.hoonproExtReady) { cleanup(); resolve(String(ev.data.version || '1')); }
    };
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(t); };
    const t = setTimeout(() => { cleanup(); resolve(extensionVersion()); }, ms);
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'ping' }, window.location.origin);
  });
}

export interface ExtProgress { done: number; total: number; found: number; mode?: 'direct' | 'tab' }

/** 확장에게 윙 판매 데이터를 받아 오게 한다 */
export function runWingStatsViaExtension(items: WingWanted[], onProgress: (p: ExtProgress) => void, onRows?: (rows: WingStatRow[]) => void): Promise<{ rows: WingStatRow[]; missed: number; partial: boolean }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress({ done: d.done, total: d.total, found: d.found, mode: d.mode });
      else if (d.kind === 'rows') { if (onRows && Array.isArray(d.rows)) onRows(d.rows); }
      else if (d.kind === 'done') { cleanup(); resolve({ rows: d.rows || [], missed: d.missed || 0, partial: Boolean(d.partial) }); }
      else if (d.kind === 'error') { cleanup(); reject(new Error(d.message || '확장 프로그램 오류')); }
    };
    // 40개 × 최대 2초 + 여유. 그 안에 끝나지 않으면 포기한다
    const timer = setTimeout(() => { cleanup(); reject(new Error('확장 프로그램이 응답하지 않습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.')); }, 180_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'wing-stats', requestId, items }, window.location.origin);
  });
}

export interface AdReportPayload { base64?: string; url?: string; from: number; to: number; contentType?: string; dateGroup?: string }

/** 확장에게 광고센터 광고 보고서를 받아 오게 한다 (광고센터 탭 안에서 보고서를 만든다) */
export function runAdReportViaExtension(days: number, onProgress: (step: string) => void): Promise<AdReportPayload> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress(String(d.step || ''));
      else if (d.kind === 'done') { cleanup(); resolve(d as AdReportPayload); }
      else if (d.kind === 'error') { cleanup(); reject(new Error(d.message || '확장 프로그램 오류')); }
    };
    // 보고서 생성은 최대 3분 + 탭 열기·파일 받기
    const timer = setTimeout(() => { cleanup(); reject(new Error('광고센터가 4분 안에 응답하지 않았습니다. 잠시 뒤 다시 시도해 주세요.')); }, 240_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'ad-report', requestId, days }, window.location.origin);
  });
}

/** base64 → ArrayBuffer */
export function base64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** 크롬 웹스토어의 쇼크트리AI 설치 화면 */
export const EXT_STORE_URL = 'https://chromewebstore.google.com/detail/%EC%87%BC%ED%81%AC%ED%8A%B8%EB%A6%ACai/peaaadiomkddfcncneeegdfmcijghoed';
export const WING_URL = 'https://wing.coupang.com/';
export const ADS_URL = 'https://advertising.coupang.com/';
export const SHOP_URL = 'https://www.coupang.com/';

/** 윙·광고센터 로그인 여부. 확장이 없거나 옛 버전(1.1.3 이하)이면 null — 알 수 없다 */
export function getExtLoginStatus(ms = 6000): Promise<{ wing: boolean; ads: boolean; shop: boolean | null } | null> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise(resolve => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId || d.kind !== 'status') return;
      cleanup(); resolve({ wing: Boolean(d.wing), ads: Boolean(d.ads), shop: typeof d.shop === 'boolean' ? d.shop : null });
    };
    const timer = setTimeout(() => { cleanup(); resolve(null); }, ms);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'status', requestId }, window.location.origin);
  });
}

/** a가 b 이상인 버전인가 ('1.2.0' 꼴) */
export function versionAtLeast(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return true;
}

/**
 * 확장에게 쿠팡 검색 화면을 읽어 오게 한다 (1.2.0부터). 실패하면 html이 null — 부르는 쪽이
 * 서버 수집으로 넘어간다. reason은 왜 못 읽었는지(또는 어느 길로 읽었는지)의 짧은 기록이다.
 */
export function runCoupangSearchViaExtension(keyword: string, ms = 50_000, page = 1): Promise<{ html: string | null; reason: string }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise(resolve => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'done') { cleanup(); resolve({ html: typeof d.html === 'string' ? d.html : null, reason: `ok:${d.mode || ''}${d.reason ? ',' + d.reason : ''}` }); }
      else if (d.kind === 'error') { cleanup(); resolve({ html: null, reason: String(d.reason || 'error') }); }
    };
    const timer = setTimeout(() => { cleanup(); resolve({ html: null, reason: 'page-timeout' }); }, ms);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'coupang-search', requestId, keyword, page }, window.location.origin);
  });
}

/**
 * 지금 안내할 설치 방법. 웹스토어의 버전이 최신(1.2.3)으로 바뀔 때까지는 파일을 직접
 * 내려받아 설치하게 한다 — 스토어 버전(1.1.2)은 쿠팡 직접 수집·표시등이 안 된다.
 * 스토어가 최신이 되면 EXT_VIA_STORE만 true로 바꾼다.
 */
// 2026-11-29 스토어에 1.4.3이 게시돼 스토어 설치로 바꿨다. 스토어 심사 전인 새 버전을 급히 돌려야 하면 false로 되돌린다.
export const EXT_VIA_STORE = true;
/** 내려받는 파일의 버전. 주소에 붙여 브라우저가 예전에 받아 둔 파일을 다시 쓰지 않게 한다 — 확장프로그램을 새로 묶을 때 함께 올린다 */
export const EXT_FILE_VERSION = '1.5.2';
export const EXT_INSTALL_URL = EXT_VIA_STORE ? EXT_STORE_URL : `/hoonpro-extension.zip?v=${EXT_FILE_VERSION}`;
export const EXT_INSTALL_LABEL = EXT_VIA_STORE ? '크롬 웹스토어에서 설치' : '확장프로그램 내려받기';
export const EXT_INSTALL_STEPS: string[] = EXT_VIA_STORE
  ? ['크롬 웹스토어에서 [Chrome에 추가]를 누릅니다.', '같은 크롬에서 쿠팡 · 쿠팡윙 · 광고센터를 열어 로그인합니다.', '이 화면을 새로고침합니다 → 위쪽 표시등이 초록이면 준비된 것입니다.']
  : ['내려받은 zip 파일의 압축을 풉니다.', '크롬 주소창에 chrome://extensions 를 입력하고, 오른쪽 위 [개발자 모드]를 켭니다.', '[압축해제된 확장 프로그램을 로드합니다]를 눌러 압축을 푼 폴더를 고릅니다.', '같은 크롬에서 쿠팡윙과 광고센터에 로그인합니다.', '이 화면을 새로고침합니다 → 위쪽 표시등이 초록이면 준비된 것입니다.'];
/** 설치 링크에 붙일 속성 — 파일이면 내려받기, 스토어면 새 탭 */
export const EXT_INSTALL_LINK = EXT_VIA_STORE ? { target: '_blank', rel: 'noopener noreferrer' } : { download: true };

/** 확장에게 쿠팡 리뷰 응답을 읽어 오게 한다 (1.3.0부터). 못 읽으면 pages가 빈 배열 */
export function runCoupangReviewsViaExtension(urls: string[], referer: string, ms = 45_000): Promise<{ pages: string[]; reason: string }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise(resolve => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'done') { cleanup(); resolve({ pages: Array.isArray(d.pages) ? d.pages.filter((t: unknown) => typeof t === 'string') : [], reason: `ok:${d.mode || ''}${d.reason ? ',' + d.reason : ''}` }); }
      else if (d.kind === 'error') { cleanup(); resolve({ pages: [], reason: String(d.reason || 'error') }); }
    };
    const timer = setTimeout(() => { cleanup(); resolve({ pages: [], reason: 'page-timeout' }); }, ms);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'coupang-reviews', requestId, urls, referer }, window.location.origin);
  });
}

export interface WingInsightPayload { base64: string; url: string; contentType?: string; requests: unknown[] }

/** 확장에게 윙 판매분석 파일을 받아 오게 한다 (1.3.0부터). 윙 탭이 열리고, 판매자가 [다운로드]를 누르면 끝난다 */
export function runWingInsightViaExtension(onProgress: (step: string) => void): Promise<WingInsightPayload> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress(String(d.step || ''));
      else if (d.kind === 'done') { cleanup(); resolve({ base64: String(d.base64 || ''), url: String(d.url || ''), contentType: d.contentType, requests: Array.isArray(d.requests) ? d.requests : [] }); }
      else if (d.kind === 'error') { cleanup(); reject(Object.assign(new Error(d.message || '확장 프로그램 오류'), { requests: Array.isArray(d.requests) ? d.requests : [] })); }
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('윙에서 4분 안에 파일을 받지 못했습니다. 다시 눌러주세요.')); }, 240_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'wing-insight', requestId }, window.location.origin);
  });
}

/**
 * 쿠팡(www.coupang.com) 화면을 확장프로그램으로 읽게 하는 최소 버전.
 * 1.2.0~1.3.2는 화면 없이 바로 부르는 요청을 먼저 보냈고, 쿠팡이 그걸 늘 거절했다.
 * 거절이 쌓여 사용자의 인터넷 주소가 쿠팡에서 통째로 막힌 일이 있었다. 그 버전들에는
 * 쿠팡 수집을 아예 맡기지 않는다 — 스토어에 옛 버전이 승인돼 깔리더라도 요청이 나가지 않는다.
 * 1.3.3은 쿠팡 창을 띄웠다 닫는 방식이라 쓰지 않는다. 1.3.4는 열려 있는 쿠팡 탭 안에서 읽는다.
 *
 * 1.3.5부터 켠다. 막힌 까닭은 방식이 아니라 주소였다 — 정렬·개수(&sorter=…&listSize=60)를 붙인
 * 검색 주소를 쿠팡이 403으로 거절했고, 사람이 검색할 때의 주소로 바꾸자 3초 만에 읽혔다 (2026-11-29 새벽,
 * 남자맨투맨·남자가디건). 아래는 그 전의 기록이다.
 *
 * (이전) 꺼 두었던 때의 사정: 쿠키를 지워 깨끗한 상태에서 1.3.4로 한 번 불렀는데도 쿠팡이
 * 403으로 거절했다 (2026-11-28). 화면 안에서 보내는 요청도 자동화로 걸러진다는 뜻이고, 거절이
 * 그 브라우저의 쿠팡 검색 자체를 막는다. 사용자에게 해가 되므로 서버 수집만 쓴다.
 * 다시 켜려면 실제 쿠팡에서 통하는 방법을 먼저 확인해야 한다.
 */
export const EXT_COUPANG_MIN = '1.3.5';

/**
 * 쿠팡 수집을 확장프로그램에 맡겨도 되는 때인가 — 사용자의 인터넷 주소가 다시 막히지 않게 아낀다.
 *
 * 창을 열어 읽는 것은 사람이 검색하는 것과 같은 요청이지만, 짧은 사이에 여러 번 열면
 * 쿠팡 눈에는 자동화로 보인다. 그래서 이 브라우저에서
 *   · 쿠팡이 막은 화면을 본 뒤 12시간은 맡기지 않는다 (서버 수집으로 간다)
 *   · 연달아 부를 때는 15초 간격을 둔다 (그 안에 또 누르면 서버 수집으로 간다)
 *   · 하루 40번까지만 맡긴다
 * 기록은 이 브라우저(localStorage)에만 둔다.
 */
const GUARD_KEY = 'hoonpro_coupang_ext_guard';
const BLOCK_REST_MS = 12 * 3600_000;
const MIN_GAP_MS = 15_000;
const DAILY_MAX = 40;
type Guard = { blockedAt?: number; lastAt?: number; day?: string; count?: number };
const readGuard = (): Guard => { try { return JSON.parse(localStorage.getItem(GUARD_KEY) || '{}') || {}; } catch { return {}; } };
const writeGuard = (g: Guard) => { try { localStorage.setItem(GUARD_KEY, JSON.stringify(g)); } catch { /* 저장이 막힌 브라우저 */ } };
const today = () => new Date().toISOString().slice(0, 10);

/** 맡겨도 되면 null, 아니면 왜 안 되는지 (서버 로그용 짧은 말) */
export function coupangExtHold(sameJob = false): string | null {
  // 쿠팡 정책(2026-12-04)에 따라 확장프로그램으로 쿠팡 화면을 읽지 않는다 (coupangPolicy.ts)
  if (COUPANG_AUTO_PAUSED) return 'policy-paused';
  const g = readGuard(), now = Date.now();
  if (g.blockedAt && now - g.blockedAt < BLOCK_REST_MS) return 'rest-after-block';
  // sameJob: 방금 한 일에 이어지는 요청(2쪽 읽기)이다 — 간격은 부르는 쪽이 따로 둔다
  if (!sameJob && g.lastAt && now - g.lastAt < MIN_GAP_MS) return 'too-soon';
  if (g.day === today() && (g.count || 0) >= DAILY_MAX) return 'daily-max';
  return null;
}
/** 확장프로그램에 한 번 맡겼다고 적는다. reason에 blocked가 있으면 쉬는 시간을 건다 */
export function coupangExtUsed(reason: string): void {
  const g = readGuard(), d = today();
  writeGuard({
    blockedAt: /blocked|:403|status:403/.test(reason) ? Date.now() : g.blockedAt,
    lastAt: Date.now(), day: d, count: (g.day === d ? g.count || 0 : 0) + 1,
  });
}

/** 쉬는 시간·횟수 기록을 지운다. 주소에 ?coupang-reset=1 을 붙여 열면 불린다 (차단을 푼 뒤 바로 다시 써 보려고) */
export function coupangExtReset(): void {
  try { localStorage.removeItem(GUARD_KEY); } catch { /* 저장이 막힌 브라우저 */ }
}

/**
 * 쿠팡 직접 수집 시험 스위치 — 이 브라우저에서만 켠다.
 * 기본은 꺼짐(EXT_COUPANG_MIN이 없는 버전). 주소에 ?coupang-ext=1 을 붙여 열면 이 브라우저에서
 * 1.3.5 이상 확장프로그램으로 쿠팡을 읽고 (1.3.4까지는 쿠팡이 거절하는 주소 모양을 썼다), ?coupang-ext=0 이면 다시 끈다. 쿠팡의 차단이 느슨해진
 * 때에 운영자가 한 번 시험해 보려는 용도다 — 일반 사용자에게는 켜지지 않는다.
 */
const TRIAL_KEY = 'hoonpro_coupang_ext_trial';
export function coupangExtTrial(set?: boolean): boolean {
  try {
    if (set === true) localStorage.setItem(TRIAL_KEY, '1');
    if (set === false) localStorage.removeItem(TRIAL_KEY);
    return localStorage.getItem(TRIAL_KEY) === '1';
  } catch { return false; }
}
/** 지금 이 브라우저에서 쿠팡 수집을 확장프로그램에 맡길 수 있나 */
export function coupangExtEnabled(): boolean {
  if (COUPANG_AUTO_PAUSED) return false;
  const v = extensionVersion();
  return versionAtLeast(v, EXT_COUPANG_MIN) || (coupangExtTrial() && versionAtLeast(v, '1.3.5'));
}

/** 검색 결과의 2쪽 이후를 읽을 수 있는 최소 버전 — 그 전 버전은 쪽 번호를 모르고 1쪽을 다시 읽는다 */
export const EXT_PAGES_MIN = '1.3.8';

/**
 * 뒤쪽(2쪽~)을 읽어도 되는가. 쿠팡이 뒤쪽 주소를 한 번이라도 거절했으면 이 브라우저에서는
 * 일주일 동안 다시 묻지 않는다 — 거절당하는 요청을 되풀이하면 검색 자체가 막힌다.
 */
const PAGES_OFF_KEY = 'hoonpro_coupang_pages_off';
export function coupangPagesOk(): boolean {
  if (!coupangExtEnabled() || !versionAtLeast(extensionVersion(), EXT_PAGES_MIN)) return false;
  try { const at = Number(localStorage.getItem(PAGES_OFF_KEY) || 0); return !(at && Date.now() - at < 7 * 86400_000); } catch { return true; }
}
export function coupangPagesFailed(): void {
  try { localStorage.setItem(PAGES_OFF_KEY, String(Date.now())); } catch { /* 저장이 막힌 브라우저 */ }
}

/**
 * 검색 결과 한 쪽을 확장프로그램으로 읽어 서버에 맡긴다 (순위 확인·2쪽 분석이 같이 쓴다).
 * 서버는 받은 화면을 읽어 잠깐 보관하고, 뒤이은 요청이 그것을 쓴다. 성공하면 true.
 */
export async function putCoupangSearchPage(keyword: string, page: number, token: string): Promise<boolean> {
  const got = await runCoupangSearchViaExtension(keyword, 50_000, page);
  coupangExtUsed(got.reason);
  if (!got.html) {
    // 1쪽은 되는데 뒤쪽만 거절하면 뒤쪽 읽기를 쉬게 한다
    if (page > 1) coupangPagesFailed();
    return false;
  }
  const body = JSON.stringify({ html: got.html });
  if (new Blob([body]).size > 4_200_000) return false;
  try {
    const res = await fetch(`/api/sourcing?type=rankwatch&action=page-put&keyword=${encodeURIComponent(keyword)}&page=${page}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body,
    });
    const d = await res.json().catch(() => ({}));
    return res.ok && d?.ok === true;
  } catch { return false; }
}

/** 쿠팡 자동완성을 확장프로그램으로 읽을 수 있는 최소 버전 */
export const EXT_AUTOCOMPLETE_MIN = '1.3.7';

/** 확장에게 쿠팡 자동완성을 읽어 오게 한다. items는 검색어별 응답 원문, 못 읽으면 빈 배열 */
export function runCoupangAutocompleteViaExtension(keywords: string[], ms = 30_000): Promise<{ items: { keyword: string; text: string }[]; reason: string }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise(resolve => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'done') { cleanup(); resolve({ items: Array.isArray(d.items) ? d.items : [], reason: `ok:ep${d.ep}${d.reason ? ',' + d.reason : ''}` }); }
      else if (d.kind === 'error') { cleanup(); resolve({ items: [], reason: String(d.reason || 'error') }); }
    };
    const timer = setTimeout(() => { cleanup(); resolve({ items: [], reason: 'page-timeout' }); }, ms);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'coupang-autocomplete', requestId, keywords }, window.location.origin);
  });
}

/** 1688 연결 진단을 할 수 있는 최소 버전 */
export const EXT_ALI_PROBE_MIN = '1.3.9';

/**
 * 1688 연결 진단 — 확장프로그램이 1688 탭을 열고, 사람이 이미지 검색을 한 번 하는 동안 화면이 부른
 * 요청의 주소·항목 이름·응답 생김새만 모아 온다 (값은 모으지 않는다).
 */
export function runAliProbeViaExtension(onProgress: (step: string) => void): Promise<{ requests: unknown[]; found: boolean }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress(String(d.step || ''));
      else if (d.kind === 'done') { cleanup(); resolve({ requests: Array.isArray(d.requests) ? d.requests : [], found: d.found === true }); }
      else if (d.kind === 'error') { cleanup(); reject(new Error(d.message || '확장 프로그램 오류')); }
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('4분 안에 끝나지 않았습니다. 다시 눌러주세요.')); }, 240_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'ali-probe', requestId }, window.location.origin);
  });
}

/** 윙 정산 진단을 할 수 있는 최소 버전 */
export const EXT_WING_PROBE_MIN = '1.5.2';

/**
 * 윙 정산 진단 — 확장프로그램이 윙 탭을 열고, 사람이 로켓그로스 정산·입출고비 화면을 여는 동안 화면이 부른
 * 요청의 주소·항목 이름·응답 생김새만 모아 온다 (값은 모으지 않는다). stop()을 부르면 그때까지의 기록으로 끝낸다.
 */
export function runWingProbeViaExtension(onProgress: (step: string, count: number) => void, site: 'wing' | 'ads' = 'wing'): { done: Promise<{ requests: unknown[] }>; stop: () => void } {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const done = new Promise<{ requests: unknown[] }>((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress(String(d.step || ''), Number(d.count) || 0);
      else if (d.kind === 'done') { cleanup(); resolve({ requests: Array.isArray(d.requests) ? d.requests : [] }); }
      else if (d.kind === 'error') { cleanup(); reject(new Error(d.message || '확장 프로그램 오류')); }
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('11분 안에 끝나지 않았습니다. 다시 눌러주세요.')); }, 660_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'wing-probe', requestId, site }, window.location.origin);
  });
  return { done, stop: () => window.postMessage({ hoonproExt: true, type: 'wing-probe-stop', requestId }, window.location.origin) };
}

/** 범용 읽기(윙·광고센터) · 쿠팡 상품 화면 · 1688 상품 화면을 읽을 수 있는 최소 버전 */
export const EXT_READ_MIN = '1.5.2';
/**
 * 그 버전이 크롬 웹스토어에 게시됐는지. 심사 중에는 false — 그 버전이 없는 회원에게 "설치하세요"라고 해도
 * 스토어에는 아직 예전 버전뿐이라, 그 버전이 필요한 화면을 아예 보여 주지 않는다. 게시되면 true로 바꾼다.
 */
export const EXT_READ_IN_STORE = true;

/** 확장프로그램에 일을 맡기고 끝(done)·오류(error)를 기다린다 */
function askExtension<T>(type: string, payload: Record<string, unknown>, ms: number, onProgress?: (d: any) => void): Promise<T> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise<T>((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      if (d.kind === 'progress') onProgress?.(d);
      else if (d.kind === 'done') { cleanup(); resolve(d as T); }
      else if (d.kind === 'error') { cleanup(); reject(Object.assign(new Error(d.message || '확장프로그램이 읽지 못했습니다.'), { reason: String(d.reason || ''), blocked: d.blocked === true })); }
    };
    const timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error('시간 안에 끝나지 않았습니다. 다시 눌러주세요.'), { reason: 'timeout' })); }, ms);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type, requestId, ...payload }, window.location.origin);
  });
}

export interface SiteReadRequest { path: string; method?: 'GET' | 'POST'; body?: string }
export interface SiteReadResult { status: number; ctype?: string; text?: string; b64?: string; file?: string; login?: boolean; tooBig?: number; error?: string }
/**
 * 윙·광고센터의 읽기 주소를 판매자 크롬으로 읽는다 (한 번에 20개까지, 차례로).
 * 서버 허용 목록(src/lib/extReadSign.ts)에 있는 주소만 서명을 받아 읽을 수 있고,
 * 고치거나 지우는 주소는 확장프로그램도 따로 거절한다 (extension/siteRead.js) — 읽기에만 쓴다.
 */
export async function readSiteViaExtension(site: 'wing' | 'ads', requests: SiteReadRequest[], onProgress?: (done: number, total: number) => void): Promise<SiteReadResult[]> {
  if (!versionAtLeast(extensionVersion(), EXT_READ_MIN)) throw Object.assign(new Error(`확장프로그램 ${EXT_READ_MIN} 이상이 필요합니다.`), { reason: 'version' });
  // 서버가 허용 목록에 있는 주소에만 서명해 준다 — 서명이 없는 요청은 확장프로그램이 읽지 않는다
  const { signed } = await coupangApi.extReadSign({ site, requests });
  const got = await askExtension<{ results: SiteReadResult[] }>('site-read', { site, requests: requests.map((q, i) => ({ ...q, method: q.method || 'GET', exp: signed[i]?.exp, sig: signed[i]?.sig })) }, 120_000, d => onProgress?.(Number(d.done) || 0, Number(d.total) || 0));
  return Array.isArray(got.results) ? got.results : [];
}

/** 쿠팡 상품 화면(최대 3개)의 원문을 판매자 크롬으로 읽는다. 쿠팡 간격·하루 횟수 제한(coupangExtHold)은 부르는 쪽이 지킨다 */
export async function readCoupangPagesViaExtension(urls: string[]): Promise<Array<{ url: string; status: number; html: string }>> {
  if (!versionAtLeast(extensionVersion(), EXT_READ_MIN)) throw Object.assign(new Error(`확장프로그램 ${EXT_READ_MIN} 이상이 필요합니다.`), { reason: 'version' });
  const got = await askExtension<{ pages: Array<{ url: string; status: number; html: string }> }>('coupang-page', { urls }, 60_000);
  return Array.isArray(got.pages) ? got.pages : [];
}

/** 1688 상품 화면의 원문을 판매자 크롬으로 읽는다 (옵션별 가격·최소 주문 수량용). 1688 간격 제한(aliSearchHold)은 부르는 쪽이 지킨다 */
export async function readAliDetailViaExtension(offerId: string): Promise<{ html: string; title: string }> {
  if (!versionAtLeast(extensionVersion(), EXT_READ_MIN)) throw Object.assign(new Error(`확장프로그램 ${EXT_READ_MIN} 이상이 필요합니다.`), { reason: 'version' });
  const got = await askExtension<{ html: string; title: string }>('ali-detail', { offerId }, 60_000);
  return { html: String(got.html || ''), title: String(got.title || '') };
}

/** 사진으로 1688 상품을 찾을 수 있는 최소 버전 */
export const EXT_ALI_SEARCH_MIN = '1.4.2';

export interface AliItem { id: string; title: string; image: string; price: string; company: string; sold: string; moq: string; location: string; years?: string }

// 1688도 짧은 사이에 여러 번 부르면 확인(슬라이드) 화면을 띄운다 — 이 브라우저에서 간격과 하루 횟수를 지킨다
const ALI_GUARD_KEY = 'hoonpro_ali_guard';
const ALI_GAP_MS = 8_000;
const ALI_DAILY_MAX = 40;
export function aliSearchHold(): string | null {
  try {
    const g = JSON.parse(localStorage.getItem(ALI_GUARD_KEY) || '{}');
    const day = new Date().toISOString().slice(0, 10);
    if (g.lastAt && Date.now() - g.lastAt < ALI_GAP_MS) return '방금 찾았습니다. 몇 초 뒤에 다시 눌러 주세요.';
    if (g.day === day && (g.count || 0) >= ALI_DAILY_MAX) return `1688 찾기는 하루 ${ALI_DAILY_MAX}번까지입니다 (1688이 막지 않게 아껴 씁니다).`;
    return null;
  } catch { return null; }
}
/** 방금 센 한 번을 되돌린다 (1688에 묻지도 못하고 끝난 때) */
function aliSearchUnused(): void {
  try {
    const g = JSON.parse(localStorage.getItem(ALI_GUARD_KEY) || '{}');
    localStorage.setItem(ALI_GUARD_KEY, JSON.stringify({ ...g, lastAt: 0, count: Math.max(0, (g.count || 1) - 1) }));
  } catch { /* 저장이 막힌 브라우저 */ }
}
function aliSearchUsed(): void {
  try {
    const g = JSON.parse(localStorage.getItem(ALI_GUARD_KEY) || '{}');
    const day = new Date().toISOString().slice(0, 10);
    localStorage.setItem(ALI_GUARD_KEY, JSON.stringify({ lastAt: Date.now(), day, count: (g.day === day ? g.count || 0 : 0) + 1 }));
  } catch { /* 저장이 막힌 브라우저 */ }
}

/**
 * 상품 사진으로 1688에서 같은·비슷한 상품을 찾는다 (확장프로그램이 내 크롬으로 1688에 직접 묻는다).
 * diag는 1688 화면이 부른 요청의 생김새(값 없음) — 못 읽었을 때 고치는 단서다.
 */
export function runAliImageSearchViaExtension(imageUrl: string, onProgress: (step: string) => void): Promise<{ items: AliItem[]; mode: string; reason: string; message: string; blocked: boolean; diag: unknown[] }> {
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  aliSearchUsed();
  return new Promise(resolve => {
    const end = (v: { items: AliItem[]; mode: string; reason: string; message: string; blocked: boolean; diag: unknown[] }) => { cleanup(); resolve(v); };
    const onMsg = (ev: MessageEvent) => {
      const d = ev.data;
      if (ev.source !== window || !d?.hoonproExtReply || d.requestId !== requestId) return;
      const diag = Array.isArray(d.diag) ? d.diag : [];
      if (d.kind === 'progress') onProgress(String(d.step || ''));
      else if (d.kind === 'done') end({ items: Array.isArray(d.items) ? d.items : [], mode: String(d.mode || ''), reason: String(d.reason || ''), message: '', blocked: false, diag });
      else if (d.kind === 'error') {
        const reason = String(d.reason || 'error');
        // 확장프로그램 파일을 못 읽은 경우 — 압축을 푼 폴더가 지워지거나 옮겨졌다 (파일로 설치한 때만 생긴다). 1688에 묻지도 못했으니 횟수·간격에 넣지 않는다
        const broken = /Could not load|로드할 수 없습니다/i.test(reason);
        if (broken) aliSearchUnused();
        end({ items: [], mode: '', reason, message: broken ? '확장프로그램 파일을 읽지 못했습니다. 압축을 푼 폴더가 지워졌거나 옮겨진 것 같습니다 — 크롬 웹스토어에서 다시 설치하거나, 폴더를 다시 풀어 chrome://extensions 에서 새로고침해 주세요.' : String(d.message || '1688에서 찾지 못했습니다.'), blocked: d.reason0 === 'blocked', diag });
      }
    };
    const timer = setTimeout(() => end({ items: [], mode: '', reason: 'page-timeout', message: '1688이 응답하지 않습니다. 잠시 후 다시 눌러 주세요.', blocked: false, diag: [] }), 90_000);
    const cleanup = () => { window.removeEventListener('message', onMsg); clearTimeout(timer); };
    window.addEventListener('message', onMsg);
    window.postMessage({ hoonproExt: true, type: 'ali-image-search', requestId, imageUrl }, window.location.origin);
  });
}
