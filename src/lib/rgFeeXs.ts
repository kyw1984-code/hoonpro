/**
 * 정산에 쓰는 로켓그로스 입출고비(+배송비) — 그 상품의 카테고리·판매가로 표에서 찾는다. 사이즈는 극소형 기준.
 *
 * 판매자가 [원가 입력]에 입출고비를 적지 않은 그로스 옵션은 예전에 0원으로 계산돼 순이익이 실제보다 크게 나왔다.
 * 이제 적지 않았으면 쿠팡 요금표에서 그 상품의 값을 찾아 넣는다. 사이즈를 알 수 없어 가장 작은 극소형으로 잡는다 —
 * 실제 사이즈가 더 크면 비용도 더 크므로, 정확히 하려면 [원가 입력]에 직접 적는다(적은 값이 먼저다).
 */
import { RG_XS_GROUPS, RG_XS_LOW_UNDER, RG_XS_PROMO_UNTIL, type XsGroup } from './rgFeeXsData.js';
import { guessFeeGroup } from './rgFeeGuess.js';

const kstDate = (d: Date) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);

/** 쿠팡 카테고리 경로("패션의류잡화>남성패션>…") → 표의 묶음. src/lib/rgFees.ts matchGroup과 같은 규칙 */
export function matchXsGroup(categoryPath: string | null | undefined): XsGroup | null {
  const parts = String(categoryPath ?? '').split('>').map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const prefix = `${parts[0]}>${parts[1]}`;
  const path = parts.slice(1).join('>');
  const candidates = RG_XS_GROUPS.filter(g => g.cats.includes(prefix));
  if (candidates.length === 0) return null;
  // 경로에 품목을 가리키는 말이 있으면 그것이 먼저다 (rgFees.ts의 matchGroup과 같은 규칙 — 머플러가 '패션'이 겹쳐 패션신발이 되던 것)
  const hinted = guessFeeGroup(candidates, [parts.slice(1).join(' ')]);
  if (hinted) return hinted;
  const GENERIC = /^(패션|의류|잡화|용품|기타|공용|남녀공용|유니섹스|여성|남성)$/;
  const tokens = (s: string) => s.split(/[/&()\s,]+/).map(t => t.trim()).filter(t => t.length >= 2 && !GENERIC.test(t));
  const score = (g: XsGroup) => {
    let n = 0;
    for (const t of tokens(g.g2)) {
      if (path.includes(t)) n += 3;
      else if (t.length >= 3 && path.includes(t.slice(-2))) n += 1;
    }
    for (const t of tokens(g.g1)) if (path.includes(t)) n += 1;
    for (const seg of parts.slice(1)) for (const t of tokens(seg)) if (g.g2.includes(t)) n += 2;
    if (g.cats.length === 1) n += 1;
    return n;
  };
  let best = candidates[0], bestScore = score(best);
  for (const g of candidates.slice(1)) { const s = score(g); if (s > bestScore) { best = g; bestScore = s; } }
  return best;
}

/** 그 묶음·판매가의 극소형 요금 (VAT 별도). on: 요금을 매기는 날 — 프로모션 기간이면 프로모션가 */
function feeIn(g: XsGroup, price: number, on: Date): number | null {
  const band = g.b.find(b => price >= b[0] && (b[1] === null || price < b[1]));
  if (!band) return null;
  const promo = kstDate(on) <= RG_XS_PROMO_UNTIL;
  if (promo && price < RG_XS_LOW_UNDER && band[4] != null) return band[4];
  if (promo && band[3] != null) return band[3];
  return band[2];
}

export interface XsFee {
  /** 개당 입출고비 + 배송비, VAT 포함 (쿠팡이 실제로 떼는 돈) */
  perUnit: number;
  /** table = 그 상품의 카테고리로 찾음 · typical = 카테고리를 몰라 같은 판매가의 가장 흔한 값으로 잡음 */
  source: 'table' | 'guess' | 'typical';
  group: string | null;
}

/**
 * 그 상품의 극소형 입출고비 + 배송비 (VAT 포함, 개당).
 * 카테고리를 알면 그 묶음의 값, 모르면 같은 판매가 구간에서 가장 많은 묶음이 쓰는 값.
 */
export function xsFulfillment(categoryPath: string | null | undefined, price: number, on = new Date(), productName = ''): XsFee | null {
  if (!(price > 0)) return null;
  const g = matchXsGroup(categoryPath);
  if (g) {
    const v = feeIn(g, price, on);
    if (v != null) return { perUnit: Math.round(v * 1.1), source: 'table', group: `${g.g1}/${g.g2}` };
  }
  // 카테고리를 모르면 상품명에 든 말로 묶음을 짐작한다 (니트 → 의류, 무드등 → 홈데코 …)
  const guessed = guessFeeGroup(RG_XS_GROUPS, [productName, categoryPath]);
  if (guessed) {
    const v = feeIn(guessed, price, on);
    if (v != null) return { perUnit: Math.round(v * 1.1), source: 'guess', group: `${guessed.g1}/${guessed.g2}` };
  }
  const count = new Map<number, number>();
  for (const x of RG_XS_GROUPS) { const v = feeIn(x, price, on); if (v != null) count.set(v, (count.get(v) ?? 0) + 1); }
  let best: number | null = null, n = 0;
  for (const [v, c] of count) if (c > n || (c === n && best !== null && v < best)) { best = v; n = c; }
  return best === null ? null : { perUnit: Math.round(best * 1.1), source: 'typical', group: null };
}
