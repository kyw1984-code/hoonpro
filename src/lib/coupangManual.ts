/**
 * 회원이 쿠팡 화면을 직접 복사해 붙여 넣은 내용을 읽는다.
 *
 * 쿠팡 AI 이용 정책(2026-12-04)은 자동화된 수단으로 쿠팡에 접근하는 것을 막는다. 사람이 쿠팡을 직접 열어
 * 본 화면을 직접 복사해 오는 것은 접근이 아니다 — 쇼크트리는 쿠팡에 아무 요청도 보내지 않는다.
 * 여기 함수들은 붙여 넣은 글(HTML·글자)만 다룬다. 화면(브라우저)과 서버(api)가 같이 쓴다.
 */

/**
 * 붙여 넣은 HTML을 줄이고 고른다.
 *  · 크롬은 복사할 때 요소마다 긴 style을 붙인다 (수 MB가 된다) → 별점에 쓰는 width:N%만 남기고 지운다
 *  · 복사·저장한 화면은 링크가 전체 주소로 바뀐다 → 쿠팡 주소를 /vp/products/… 꼴로 되돌린다
 *  · 꾸밈·그림 조각·실행 코드는 필요 없다 (상품 정보가 든 JSON 조각은 남긴다)
 */
export function shrinkPastedHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (m, attrs: string) => (/application\/(ld\+)?json|__NEXT_DATA__/i.test(attrs) ? m : ''))
    .replace(/\sstyle="([^"]*)"/gi, (_m, s: string) => { const w = s.match(/width:\s*[\d.]+%/i); return w ? ` style="${w[0]}"` : ''; })
    .replace(/\sstyle='[^']*'/gi, '')
    .replace(/\s(src|srcset)="data:[^"]*"/gi, '')
    .replace(/\s(href|src)="https?:\/\/(?:www\.|m\.)?coupang\.com\//gi, ' $1="/')
    .replace(/[ \t]{2,}/g, ' ');
}

const decode = (s: string) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
const squash = (s: string) => s.replace(/\s+/g, '').toLowerCase();

/** 붙여 넣은 검색 화면이 어떤 검색어의 것인지 — 상품 링크에 붙은 q= 값 중 가장 많은 것. 없으면 빈 글자 */
export function pastedSearchKeyword(html: string): string {
  const counts = new Map<string, number>();
  for (const m of html.matchAll(/\/vp\/products\/\d+\?[^"'\s>]*?[?&](?:amp;)?q=([^&"'\s>]+)/g)) {
    const k = decode(m[1]).trim();
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best = '', n = 0;
  for (const [k, c] of counts) if (c > n) { best = k; n = c; }
  return best;
}

/** 두 검색어가 같은가 (띄어쓰기·대소문자 무시) */
export function sameKeyword(a: string, b: string): boolean {
  return squash(a) === squash(b);
}

export interface PastedProduct {
  productId: string; productName: string; productPrice: number; productUrl: string; productImage: string;
  rating: number; reviewCount: number; deliveryType: 'rocket' | 'jet' | 'general'; rank: number; isAd: boolean;
}

/**
 * 쿠팡이 화면의 이름표(class)를 바꿔 평소 방식으로 못 읽을 때의 예비.
 * 상품 링크(/vp/products/번호)를 기준으로 그 뒤에 이어지는 그림 설명·가격·리뷰 수를 읽는다.
 */
export function parsePastedAnchors(html: string): PastedProduct[] {
  const out: PastedProduct[] = [];
  const parts = html.split(/(?=<a\b[^>]*href="[^"]*\/vp\/products\/\d+)/i);
  let rank = 0;
  for (const part of parts) {
    const href = part.match(/^<a\b[^>]*href="([^"]*\/vp\/products\/(\d+)[^"]*)"/i);
    if (!href) continue;
    const block = part.slice(0, 12000);
    const text = block.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    const name = (block.match(/<img\b[^>]*\salt="([^"]{4,200})"/i)?.[1] ?? '').replace(/&amp;/g, '&').trim();
    // 할인 전 가격이 먼저 나오기도 한다 — "원"이 붙은 값 중 가장 작은 것(1,000원 이상)을 판매가로 본다. 100g당 가격 같은 단가는 괄호 안이라 뺀다
    const prices = [...text.replace(/\([^)]*\)/g, ' ').matchAll(/([\d,]{4,})\s*원/g)].map(m => parseInt(m[1].replace(/,/g, ''), 10)).filter(n => n >= 1000 && n < 100_000_000);
    const price = prices.length ? Math.min(...prices) : 0;
    if (!name || price <= 0) continue;
    const review = text.match(/\(\s*([\d,]{1,9})\s*\)/);
    const path = href[1].replace(/&amp;/g, '&').replace(/^https?:\/\/[^/]+/i, '');
    rank += 1;
    out.push({
      productId: href[2], productName: name, productPrice: price,
      productUrl: `https://www.coupang.com${path}`,
      productImage: (block.match(/<img\b[^>]*\ssrc="(https?:\/\/[^"]+|\/\/[^"]+)"/i)?.[1] ?? '').replace(/^\/\//, 'https://'),
      rating: 0, reviewCount: review ? parseInt(review[1].replace(/,/g, ''), 10) || 0 : 0,
      deliveryType: /로켓|rocket/i.test(block) ? 'rocket' : 'general',
      rank, isAd: /srp_product_ads|[?&](?:amp;)?adId=|AdMark|>\s*광고\s*</i.test(block),
    });
  }
  return out;
}

// 리뷰를 복사하면 함께 딸려 오는 화면 글자들 — 리뷰 본문이 아니다
const REVIEW_NOISE = /^(도움이 돼요|도움안돼요|도움이 안 돼요|신고하기|판매자\s*[:：].*|구매옵션.*|\d+\s*명에게 도움|리뷰 더보기|더보기|접기|사진\s*\d*|동영상|베스트순|최신순|별점순|모든 별점 보기|상품평|상품 리뷰|리뷰\s*\d*|[\d,]+)$/;
const REVIEW_DATE = /^(20\d{2})[.\-/]\s?(\d{1,2})[.\-/]\s?(\d{1,2})\.?$/;

/**
 * 복사해 붙인 리뷰 글을 리뷰 하나씩으로 나눈다. 쿠팡 리뷰는 "작성자 / 날짜 / 판매자·옵션 / 본문 / 도움이 돼요" 순으로 복사된다 —
 * 날짜 줄을 경계로 삼는다. 날짜가 없으면(본문만 복사한 경우) 빈 줄로 나눈다. 별점은 그림이라 글에 없다 (0으로 둔다).
 */
export function splitPastedReviews(raw: string, max = 60): { rating: number; text: string }[] {
  const lines = raw.replace(/\r/g, '').split('\n').map(l => l.trim());
  const hasDates = lines.filter(l => REVIEW_DATE.test(l)).length >= 2;
  const chunks: string[][] = [[]];
  if (hasDates) {
    for (const l of lines) {
      if (REVIEW_DATE.test(l)) {
        // 날짜 바로 앞줄은 작성자 이름이다 — 앞 리뷰에서 떼어 버린다
        const prev = chunks[chunks.length - 1];
        while (prev.length && !prev[prev.length - 1]) prev.pop();
        prev.pop();
        chunks.push([]);
      } else chunks[chunks.length - 1].push(l);
    }
  } else {
    for (const l of lines) { if (!l) chunks.push([]); else chunks[chunks.length - 1].push(l); }
  }
  const seen = new Set<string>();
  const out: { rating: number; text: string }[] = [];
  for (const c of chunks) {
    const text = c.filter(l => l && !REVIEW_NOISE.test(l)).join(' ').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (text.length < 8 || seen.has(text)) continue;
    seen.add(text);
    out.push({ rating: 0, text });
    if (out.length >= max) break;
  }
  return out;
}
