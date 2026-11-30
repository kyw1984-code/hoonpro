/**
 * 로켓그로스 입출고비 조회 — 카테고리 × 판매가 구간 × 사이즈.
 *
 * 표는 대표님이 쿠팡 Wing [로켓그로스 비용/수수료 > 입출고/배송 비용]에서 받은
 * 엑셀을 그대로 옮긴 것이다(src/data/rgFees.json, 2026.11.27 조회, VAT 별도).
 * 금액은 상품 1개·1주문 기준 입출고비 + 배송비 합계이고, 입출고비 몫을 따로 갖고 있다.
 *
 * 적용 순서 (엑셀 안내 그대로)
 *   1) 프로모션 기간(2027.01.31까지)이고 판매가 14,000원 미만이며 그 카테고리에
 *      저가 전용할인가가 있으면 → 저가 전용할인가
 *   2) 프로모션 기간이면 → 프로모션가
 *   3) 그 밖에는 → 정가
 *
 * 상품의 카테고리는 Wing 검색 응답의 category 경로("패션의류잡화>남성패션>…")로
 * 고른다. 표의 2차 분류는 Wing이 쓰는 묶음이라 쿠팡 카테고리와 1:1이 아니어서,
 * 경로 앞 두 단계가 맞는 묶음 가운데 이름이 경로에 가장 많이 들어간 것을 고른다.
 * 틀릴 수 있으므로 화면에서 늘 바꿀 수 있게 한다.
 */
import data from '../data/rgFees.json';
import { guessFeeGroup } from './rgFeeGuess';

export type FeeKind = 'low' | 'promo' | 'list';
type Six = (number | null)[] | null;
/** list·promo·low = 입출고비 + 배송비 합계, in* = 그중 입출고비 */
export interface RgBand { min: number; max: number | null; list: Six; promo: Six; low: Six; inList: Six; inPromo: Six; inLow: Six }
export interface RgGroup { g1: string; g2: string; cats: string[]; bands: RgBand[] }

export const RG_SIZES = data.sizes as string[];
export const RG_GROUPS = data.groups as RgGroup[];
export const RG_SOURCE = data.source as string;
export const RG_PROMO_UNTIL = data.promoUntil as string;

export const groupKey = (g: RgGroup) => `${g.g1}/${g.g2}`;

const won = (n: number) => n.toLocaleString('ko-KR');
export function bandLabel(b: RgBand): string {
  return b.max === null ? `${won(b.min)}원 이상` : `${won(b.min)}~${won(b.max)}원 미만`;
}

/** 오늘이 프로모션 기간인가 (한국 날짜 기준) */
export function promoActive(today = new Date()): boolean {
  const kst = new Date(today.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  return kst <= RG_PROMO_UNTIL;
}

/** fee = 입출고비 + 배송비, inout = 입출고비, ship = 배송비 (모두 VAT 별도) */
export interface FeeResult { fee: number; inout: number | null; ship: number | null; kind: FeeKind; band: RgBand }

/** 그 묶음·판매가·사이즈의 입출고비 + 배송비 (VAT 별도). 표에 없으면 null */
export function rgFee(key: string, price: number, sizeIndex: number, today = new Date()): FeeResult | null {
  const g = RG_GROUPS.find(x => groupKey(x) === key);
  if (!g || !(price >= 0) || sizeIndex < 0 || sizeIndex > 5) return null;
  const band = g.bands.find(b => price >= b.min && (b.max === null || price < b.max));
  if (!band) return null;
  const pick = (arr: Six) => (arr && arr[sizeIndex] != null ? Number(arr[sizeIndex]) : null);
  const result = (fee: number, inArr: Six, kind: FeeKind): FeeResult => {
    const inout = pick(inArr);
    return { fee, inout, ship: inout != null ? fee - inout : null, kind, band };
  };
  const promo = promoActive(today);
  if (promo && price < data.lowPriceUnder) {
    const v = pick(band.low);
    if (v != null) return result(v, band.inLow, 'low');
  }
  if (promo) {
    const v = pick(band.promo);
    if (v != null) return result(v, band.inPromo, 'promo');
  }
  const v = pick(band.list);
  return v != null ? result(v, band.inList, 'list') : null;
}

/** 쿠팡 카테고리 경로 → 표의 묶음 키. 고를 수 없으면 null */
export function matchGroup(categoryPath: string | null | undefined): string | null {
  const parts = String(categoryPath ?? '').split('>').map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const prefix = `${parts[0]}>${parts[1]}`;
  // 맨 앞 단계("패션의류잡화" 등)는 후보를 고를 때 이미 썼다. 점수는 그 아래로만 매긴다 —
  // 안 그러면 "패션의류잡화"의 "의류"가 신발·가방에까지 의류 점수를 준다
  const path = parts.slice(1).join('>');
  const candidates = RG_GROUPS.filter(g => g.cats.includes(prefix));
  if (candidates.length === 0) return null;
  // 경로 뒤쪽에 품목을 가리키는 말(머플러·운동화·가방 …)이 있으면 그것이 가장 확실하다.
  // 낱말 겹침만으로 고르면 "유니섹스/남녀공용 패션 > 머플러"가 '패션'이 겹친다는 이유로 "패션신발"이 됐다 (2026-11-30)
  const hinted = guessFeeGroup(candidates, [parts.slice(1).join(' ')]);
  if (hinted) return groupKey(hinted);
  const GENERIC = /^(패션|의류|잡화|용품|기타|공용|남녀공용|유니섹스|여성|남성)$/;
  const tokens = (s: string) => s.split(/[/&()\s,]+/).map(t => t.trim()).filter(t => t.length >= 2 && !GENERIC.test(t));
  const score = (g: RgGroup) => {
    let n = 0;
    for (const t of tokens(g.g2)) {
      if (path.includes(t)) n += 3;
      // 이름 끝 두 글자 ("패션신발"의 "신발", "남성의류"의 "의류")
      else if (t.length >= 3 && path.includes(t.slice(-2))) n += 1;
    }
    for (const t of tokens(g.g1)) if (path.includes(t)) n += 1;
    // 거꾸로, 경로의 낱말이 묶음 이름 안에 있으면 ("스킨" ⊂ "스킨케어")
    for (const seg of parts.slice(1)) for (const t of tokens(seg)) if (g.g2.includes(t)) n += 2;
    // 그 묶음이 이 1차 경로만 담고 있으면 더 확실하다
    if (g.cats.length === 1) n += 1;
    return n;
  };
  let best = candidates[0], bestScore = score(best);
  for (const g of candidates.slice(1)) {
    const s = score(g);
    if (s > bestScore) { best = g; bestScore = s; }
  }
  return groupKey(best);
}

/**
 * 그 상품의 요금표 묶음을 고른다. 쿠팡 카테고리 경로로 고를 수 있으면 그것(category),
 * 아니면 검색 키워드·상품명·경로에 든 말로 짐작한다(guess). 못 고르면 null.
 */
export function pickGroup(categoryPath: string | null | undefined, texts: Array<string | null | undefined>): { key: string; by: 'category' | 'guess' } | null {
  const k = matchGroup(categoryPath);
  if (k) return { key: k, by: 'category' };
  const g = guessFeeGroup(RG_GROUPS, [...texts, categoryPath]);
  return g ? { key: groupKey(g), by: 'guess' } : null;
}

export const FEE_KIND_LABEL: Record<FeeKind, string> = { low: '저가 전용할인가', promo: '프로모션가', list: '정가' };
