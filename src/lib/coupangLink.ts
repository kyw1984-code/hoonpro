/**
 * 쿠팡 상품 링크를 깨끗하게 — 상품 번호와 옵션(itemId·vendorItemId)만 남긴다.
 *
 * 검색 결과에서 읽은 링크에는 그 검색 한 번에만 쓰는 값(searchId·clickEventId·rank·광고 추적값)이 붙어 있다.
 * 검색 결과는 하루 동안 저장해 두고 다시 보여 주므로, 시간이 지난 추적값이 붙은 링크를 누르면 쿠팡이
 * 간헐적으로 "접근할 수 없습니다"를 띄운다. 같은 상품·같은 옵션으로 가는 데는 두 값이면 충분하다.
 */
export function cleanCoupangUrl(url: string | null | undefined, productId?: string | number | null): string {
  const raw = String(url ?? '');
  const id = String(productId ?? '').trim() || (raw.match(/\/vp\/products\/(\d+)/)?.[1] ?? '');
  if (!/^\d+$/.test(id)) return raw;
  const out = new URL(`https://www.coupang.com/vp/products/${id}`);
  try {
    const u = new URL(raw, 'https://www.coupang.com');
    for (const k of ['itemId', 'vendorItemId']) {
      const v = u.searchParams.get(k);
      if (v && /^\d+$/.test(v)) out.searchParams.set(k, v);
    }
  } catch { /* 링크를 못 읽으면 상품 번호만 */ }
  return out.toString();
}
