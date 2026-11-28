/**
 * 판매 유형 추정 — 이 상품이 광고로 팔리는지, 자연 노출로 팔리는지.
 *
 * 경쟁 상품의 광고 판매 수량은 그 판매자만 볼 수 있다. 우리가 아는 건 검색
 * 화면에서 광고 자리로 나왔는지와, 광고를 뺀 자연 순위뿐이다. 그래서 이건
 * 비중(%)이 아니라 '어떻게 노출되고 있는가'로 가른 추정이다. 화면에도 늘
 * 추정이라고 밝힌다.
 */
export type SalesType = 'organic' | 'mixed' | 'ad';

/** 자연 순위가 이 안이면 광고 없이도 보이는 자리로 본다 (쿠팡 검색 첫 화면 남짓) */
const ORGANIC_VISIBLE_RANK = 20;

export function salesTypeOf(p: { isAd: boolean; organicRank?: number | null }): SalesType {
  if (!p.isAd) return 'organic';
  if (p.organicRank != null && p.organicRank <= ORGANIC_VISIBLE_RANK) return 'mixed';
  return 'ad';
}

export const SALES_TYPE: Record<SalesType, { label: string; cls: string; bar: string; hint: string; order: number }> = {
  organic: { label: '검색 판매형', cls: 'bg-positive-soft text-positive', bar: 'bg-positive', order: 0,
    hint: '광고 자리 없이 검색 순위로 노출되고 있습니다 (추정)' },
  mixed: { label: '혼합형', cls: 'bg-caution-soft text-caution', bar: 'bg-caution', order: 1,
    hint: `광고 자리에도 나오고 검색 순위도 ${ORGANIC_VISIBLE_RANK}위 안입니다 (추정)` },
  ad: { label: '광고 의존형', cls: 'bg-critical-soft text-critical', bar: 'bg-critical', order: 2,
    hint: `광고 자리로 노출되고 검색 순위는 ${ORGANIC_VISIBLE_RANK}위 밖이거나 없습니다 (추정)` },
};

/**
 * 시장 전체의 유형별 비중. 판매량을 아는 상품이 절반 이상이면 판매량으로,
 * 아니면 상품 수로 센다 — 어느 쪽으로 셌는지 함께 돌려준다.
 */
export function salesTypeMix<T extends { productId: string; isAd: boolean; organicRank?: number | null }>(
  products: T[], sales: (p: T) => number | null | undefined,
): { basis: 'sales' | 'count'; total: number; share: Record<SalesType, number> } | null {
  if (products.length === 0) return null;
  const known = products.filter(p => sales(p) != null);
  const totalSales = known.reduce((a, p) => a + (sales(p) || 0), 0);
  // 판매량으로 세려면 유형마다 판매량을 아는 상품이 절반은 돼야 한다. 광고 상품만
  // 판매량이 비어 있으면 그 몫이 0으로 잡혀 검색 비중이 부풀려진다 — 그럴 땐 상품 수로 센다.
  const covered = (['organic', 'mixed', 'ad'] as SalesType[]).every(t => {
    const all = products.filter(p => salesTypeOf(p) === t);
    return all.length === 0 || all.filter(p => sales(p) != null).length * 2 >= all.length;
  });
  const bySales = covered && known.length * 2 >= products.length && totalSales > 0;
  const sum: Record<SalesType, number> = { organic: 0, mixed: 0, ad: 0 };
  for (const p of bySales ? known : products) sum[salesTypeOf(p)] += bySales ? (sales(p) || 0) : 1;
  const total = bySales ? totalSales : products.length;
  const share = {
    organic: Math.round((sum.organic / total) * 100),
    mixed: Math.round((sum.mixed / total) * 100),
    ad: 0,
  };
  share.ad = Math.max(0, 100 - share.organic - share.mixed);
  return { basis: bySales ? 'sales' : 'count', total: bySales ? known.length : products.length, share };
}

/**
 * 검색 화면의 노출 비중 (추정) — 광고 자리가 가져가는 눈길의 몫.
 *
 * 상품 수로 세면 광고는 50여 개 중 10개 안팎(약 17%)이지만, 광고는 1·2위 같은
 * 맨 윗자리에 몰려 있어 실제로 보이는 몫은 훨씬 크다. 그래서 자리마다
 * 순위^-1.25의 무게를 주어 윗자리일수록 많이 보인다고 보고 센다.
 *
 * 지수 1.25는 쿠팡 인사이트(카테고리 분석)의 실제 광고 노출 비중과 견줘 맞춘 값이다
 * (2026-11): 남성 라운드넥 55.9% ↔ '남자니트' 57%, 후드집업 51.7%·50.2% ↔ '후드집업' 54%.
 * 지수 1.0이면 47%·43%로 낮게, 1.5면 67%·64%로 높게 나왔다.
 *
 * 한계: 쿠팡 검색 화면의 광고 자리는 키워드가 달라도 거의 같은 곳에 있어, 이 값은
 * 시장마다 크게 벌어지지 않는다 (인사이트는 7.7%~62.8%). 그래서 광고 자리 상품이
 * 실제로 받은 클릭의 몫(윙 28일)을 함께 준다 — 이쪽은 시장마다 다르다.
 */
const EXPOSURE_EXPONENT = 1.25;

export function exposureMix<T extends { rank: number; isAd: boolean }>(
  products: T[], clicks?: (p: T) => number | null | undefined,
): { search: number; ad: number; adSlots: number; total: number; adClickShare: number | null } | null {
  const ranked = products.filter(p => p.rank > 0);
  if (ranked.length === 0) return null;
  let ad = 0, all = 0;
  for (const p of ranked) { const w = Math.pow(p.rank, -EXPOSURE_EXPONENT); all += w; if (p.isAd) ad += w; }
  const adPct = Math.round((ad / all) * 100);
  // 광고 자리 상품의 클릭 몫 — 광고·검색 양쪽 모두 클릭수를 아는 상품이 절반은 돼야 낸다
  let adClickShare: number | null = null;
  if (clicks) {
    const half = (list: T[]) => list.length > 0 && list.filter(p => clicks(p) != null).length * 2 >= list.length;
    const ads = ranked.filter(p => p.isAd), rest = ranked.filter(p => !p.isAd);
    if (half(ads) && half(rest)) {
      const sum = (list: T[]) => list.reduce((a, p) => a + (clicks(p) || 0), 0);
      const total = sum(ads) + sum(rest);
      if (total > 0) adClickShare = Math.round((sum(ads) / total) * 100);
    }
  }
  return { search: 100 - adPct, ad: adPct, adSlots: ranked.filter(p => p.isAd).length, total: ranked.length, adClickShare };
}
