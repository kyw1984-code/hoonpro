// 바닥글 상단의 바로가기 링크 (유튜브, 훈프로 홈페이지 등).
//
// 예전에는 두 푸터(Footer.tsx, AuthGate.tsx)에 주소가 그대로 박혀 있었다.
// Mainplace 허브가 공통 값(footer_links)을 보내면 app_config(footer_links)에
// 저장되고 화면은 그 값을 쓴다. 저장된 값이 없거나 못 읽으면 아래 기본값을
// 그대로 쓴다 — 허브가 꺼져도 화면은 달라지지 않는다.

export interface FooterLink {
  label: string;
  url: string;
}

export const DEFAULT_FOOTER_LINKS: FooterLink[] = [
  { label: '유튜브', url: 'https://www.youtube.com/@saupsin89' },
  { label: '훈프로 홈페이지', url: 'https://hoonpro.liveklass.com/' },
];

export const FOOTER_LINKS_MAX = 8;
const LABEL_MAX = 40;
const URL_MAX = 300;

/**
 * 받은 값이 링크 목록으로 쓸 수 있는지 검사한다. 문제가 있으면 이유를,
 * 괜찮으면 다듬은 목록을 돌려준다. 서버 저장(api/admin.ts)과 화면이 함께 쓴다.
 *
 * http(s) 주소만 받는다. javascript: 같은 주소가 저장되면 모든 방문자의
 * 화면에 그대로 링크로 걸린다.
 */
export function validateFooterLinks(raw: unknown): { links: FooterLink[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: '링크 목록이 배열이 아닙니다.' };
  if (raw.length > FOOTER_LINKS_MAX) return { error: `링크는 ${FOOTER_LINKS_MAX}개까지 넣을 수 있습니다.` };
  const links: FooterLink[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: '링크 항목이 올바르지 않습니다.' };
    const label = typeof (item as any).label === 'string' ? (item as any).label.trim() : '';
    const url = typeof (item as any).url === 'string' ? (item as any).url.trim() : '';
    if (!label || label.length > LABEL_MAX) return { error: `링크 이름은 1~${LABEL_MAX}자여야 합니다.` };
    if (!url || url.length > URL_MAX || !/^https?:\/\/[^\s]+$/i.test(url)) {
      return { error: `링크 주소(${label})는 http(s)로 시작해야 합니다.` };
    }
    links.push({ label, url });
  }
  return { links };
}

/** 저장된 문자열(JSON) → 목록. 비었거나 깨졌으면 null (호출부가 기본값을 쓴다) */
export function parseFooterLinks(raw: string | null | undefined): FooterLink[] | null {
  if (!raw) return null;
  try {
    const result = validateFooterLinks(JSON.parse(raw));
    return 'links' in result && result.links.length > 0 ? result.links : null;
  } catch {
    return null;
  }
}

export function isYoutubeLink(url: string): boolean {
  return /^https?:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be)\//i.test(url);
}

const CACHE_KEY = 'hoonpro_footer_links';

export function loadCachedFooterLinks(): FooterLink[] {
  try {
    return parseFooterLinks(localStorage.getItem(CACHE_KEY)) ?? DEFAULT_FOOTER_LINKS;
  } catch {
    return DEFAULT_FOOTER_LINKS;
  }
}

/** 서버 응답의 footerLinks를 캐시에 넣고, 화면에 쓸 목록을 돌려준다 */
export function cacheFooterLinks(fromServer: unknown): FooterLink[] {
  const result = validateFooterLinks(fromServer);
  const links = 'links' in result && result.links.length > 0 ? result.links : null;
  try {
    if (links) localStorage.setItem(CACHE_KEY, JSON.stringify(links));
    else localStorage.removeItem(CACHE_KEY);
  } catch { /* 캐시 실패 무시 */ }
  return links ?? DEFAULT_FOOTER_LINKS;
}
