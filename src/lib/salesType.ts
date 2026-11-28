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
 * 맨 윗자리에 몰려 있어 실제로 보이는 몫은 훨씬 크다. 쿠팡 인사이트가 보여주는
 * 값(광고 노출 50%대)도 노출 횟수 기준이다. 그래서 자리마다 1/순위의 무게를 주어
 * 윗자리일수록 많이 보인다고 보고 센다. 실제 키워드 12개로 견줘 보니 35~51%가 나왔다.
 * 노출 횟수를 직접 아는 것은 아니므로 추정이다.
 */
export function exposureMix<T extends { rank: number; isAd: boolean }>(products: T[]): { search: number; ad: number; adSlots: number; total: number } | null {
  const ranked = products.filter(p => p.rank > 0);
  if (ranked.length === 0) return null;
  let ad = 0, all = 0;
  for (const p of ranked) { const w = 1 / p.rank; all += w; if (p.isAd) ad += w; }
  const adPct = Math.round((ad / all) * 100);
  return { search: 100 - adPct, ad: adPct, adSlots: ranked.filter(p => p.isAd).length, total: ranked.length };
}
