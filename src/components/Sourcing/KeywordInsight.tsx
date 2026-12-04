/**
 * 소싱AI 상품 목록 — 랭킹 보기.
 *
 * 쿠팡 윙의 유료 '카테고리 분석'과 같은 짜임으로, 우리가 가진 데이터만으로 만든다.
 *   · 쿠팡 순위 (광고·자연)          ← 쿠팡 검색 결과
 *   · 클릭·판매량·전환율·매출 (28일)   ← 윙 판매 데이터 (판매자가 가져온 것)
 *   · 검색·광고 비중                  ← 노출 자리로 가른 추정
 *   · 검색량                         ← 네이버 월간 검색량
 * 쿠팡의 '검색어 노출 수'와 '클릭률'은 유료 데이터에만 있어 여기에 없다.
 */
import { cleanCoupangUrl } from '../../lib/coupangLink';
import { AliFindButton } from './AliImageSearch';
import { useMemo, useState } from 'react';
import { Star } from 'lucide-react';
import { conversionRate } from '../../lib/wingStats';
import { SALES_TYPE, exposureMix, salesTypeOf } from '../../lib/salesType';
import type { WingStat } from './WingStats';

interface Row {
  productId: string; productName: string; productPrice: number; productUrl: string; productImage: string;
  rating: number; reviewCount: number; deliveryType: 'rocket' | 'jet' | 'general'; rank: number;
  isAd: boolean; organicRank?: number | null;
}
interface Kw { keyword: string; monthlyVolume: number; monthlyClicks: number; compIdx: string }
type SortKey = 'revenue' | 'pv' | 'sales' | 'cvr' | 'rank';

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'rank', label: '쿠팡 순위' }, { key: 'revenue', label: '매출 (원)' }, { key: 'pv', label: '클릭' }, { key: 'sales', label: '판매량' },
  { key: 'cvr', label: '전환율' },
];
const DELIVERY_LABEL: Record<Row['deliveryType'], string> = { rocket: '로켓배송', jet: '판매자로켓', general: '일반배송' };

/** 12,345 → 1.23만 — 큰 숫자를 한눈에 */
const short = (n: number) => (n >= 100_000_000 ? `${(n / 100_000_000).toFixed(2)}억` : n >= 1_000_000 ? `${Math.round(n / 10_000).toLocaleString()}만` : n >= 10_000 ? `${(n / 10_000).toFixed(2)}만` : n.toLocaleString());

function Donut({ search, ad }: { search: number; ad: number }) {
  return <div aria-hidden className="h-[76px] w-[76px] shrink-0 rounded-full" style={{ background: `conic-gradient(var(--color-positive) 0% ${search}%, var(--color-critical) ${search}% ${search + ad}%)` }} />;
}

export function KeywordInsight<T extends Row>({ keyword, products, stats, keywords, volume, onCalc, onReview, onKeyword }: {
  keyword: string; products: T[]; stats: Record<string, WingStat>;
  keywords: Kw[]; volume: number | null;
  onCalc: (p: T) => void; onReview: (p: T) => void; onKeyword: (k: string) => void;
}) {
  const [tab, setTab] = useState<'products' | 'keywords'>('products');
  const [sort, setSort] = useState<SortKey>('rank');
  const [page, setPage] = useState(10);

  const value = (p: T, key: SortKey): number | null => {
    const s = stats[p.productId];
    if (key === 'rank') return -p.rank;
    if (key === 'pv') return s?.pv28 ?? null;
    if (key === 'sales') return s?.sales28 ?? null;
    if (key === 'cvr') return s ? conversionRate(s.pv28, s.sales28) : null;
    return s?.sales28 != null ? s.sales28 * p.productPrice : null;
  };
  const sorted = useMemo(() => [...products].sort((a, b) => {
    const va = value(a, sort), vb = value(b, sort);
    if (va === null && vb === null) return a.rank - b.rank;
    if (va === null) return 1;
    if (vb === null) return -1;
    return vb - va;
  }), [products, stats, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  const known = products.filter(p => stats[p.productId]);
  const totalPv = known.reduce((a, p) => a + (stats[p.productId].pv28 || 0), 0);
  const totalSales = known.reduce((a, p) => a + (stats[p.productId].sales28 || 0), 0);
  const totalRevenue = known.reduce((a, p) => a + (stats[p.productId].sales28 || 0) * p.productPrice, 0);
  // 판매 데이터를 받은 뒤에만 비중을 보여준다 (소싱AI 위쪽 카드와 같은 기준)
  const mix = known.length * 2 >= products.length ? exposureMix(products, p => stats[p.productId]?.pv28) : null;
  const topKeywords = useMemo(() => [...keywords].sort((a, b) => b.monthlyVolume - a.monthlyVolume).slice(0, 30), [keywords]);

  const stat = (label: string, v: string, sub?: string) => (
    <div className="min-w-0 px-4 py-3.5">
      <p className="truncate text-xl font-bold tabular-nums text-ink">{v}</p>
      <p className="mt-0.5 text-[12px] text-ink-2">{label}</p>
      {sub && <p className="mt-0.5 text-[10.5px] text-ink-3">{sub}</p>}
    </div>
  );
  const cell = (label: string, v: React.ReactNode, sub?: React.ReactNode) => (
    <div className="min-w-0">
      <p className="whitespace-nowrap text-[15px] font-bold tabular-nums text-ink">{v}</p>
      <p className="mt-0.5 whitespace-nowrap text-[11px] text-ink-3">{label}</p>
      {sub}
    </div>
  );
  const dash = <span className="font-normal text-ink-3">—</span>;

  return (
    <div>
      {/* 요약 — 이 검색 결과 전체 */}
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-bold text-ink">“{keyword}” 검색 결과</h3>
          <p className="mt-1 text-[12px] text-ink-3">쿠팡 검색 상위 {products.length}개 · 판매 데이터 {known.length}개 (최근 28일)</p>
        </div>
        <div className="grid w-full grid-cols-2 divide-line overflow-hidden rounded-card border border-line bg-paper sm:w-auto sm:grid-cols-[auto_auto_auto_auto] sm:divide-x">
          {stat('월 검색량', volume != null ? short(volume) : '—', '네이버 기준')}
          {stat('클릭', known.length ? short(totalPv) : '—', known.length ? `상품 ${known.length}개 합계` : '판매 데이터 필요')}
          {stat('매출', known.length ? `${short(totalRevenue)}원` : '—', known.length ? `판매 ${totalSales.toLocaleString()}개` : '판매 데이터 필요')}
          <div className="col-span-2 flex items-center gap-3 border-t border-line bg-accent-soft/60 px-4 py-3 sm:col-span-1 sm:border-t-0">
            {mix && <Donut search={mix.search} ad={mix.ad} />}
            <div className="text-[11.5px] leading-relaxed">
              <p className="mb-0.5 font-semibold text-ink">검색 · 광고 노출 비중 <span className="font-normal text-ink-3">(추정)</span></p>
              {mix && (
                <>
                  <p className="whitespace-nowrap text-ink-2"><i className="mr-1.5 inline-block h-2 w-2 rounded-full bg-positive" />검색 <b className="ml-1 tabular-nums text-ink">{mix.search}%</b></p>
                  <p className="whitespace-nowrap text-ink-2"><i className="mr-1.5 inline-block h-2 w-2 rounded-full bg-critical" />광고 <b className="ml-1 tabular-nums text-ink">{mix.ad}%</b></p>
                  <p className="text-[10.5px] text-ink-3">광고 자리 {mix.adSlots}개{mix.adClickShare != null ? ` · 클릭 비중 ${mix.adClickShare}%` : ''}</p>
                </>
              )}
              {!mix && <p className="max-w-[190px] text-ink-3">위 [데이터 가져오기]를 누르면 표시됩니다.</p>}
            </div>
          </div>
        </div>
      </div>

      <div className="mb-4 flex gap-6 border-b border-line">
        {([['products', 'Top 경쟁상품'], ['keywords', 'Top 검색어']] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className={`-mb-px border-b-2 px-1 pb-2.5 text-[14px] font-semibold ${tab === k ? 'border-accent text-accent' : 'border-transparent text-ink-3 hover:text-ink'}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'products' ? (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-end gap-2">
            <select value={sort} onChange={e => setSort(e.target.value as SortKey)} aria-label="정렬 기준"
              className="rounded-control border border-line bg-paper px-3 py-2 text-[12.5px] font-medium text-ink">
              {SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
            </select>
            <select value={page} onChange={e => setPage(Number(e.target.value))} aria-label="한 번에 볼 개수"
              className="rounded-control border border-line bg-paper px-3 py-2 text-[12.5px] font-medium text-ink">
              {[10, 20, 50].map(n => <option key={n} value={n}>{n}개씩 보기</option>)}
            </select>
          </div>
          <ol className="space-y-2">
            {sorted.slice(0, page).map(p => {
              const s = stats[p.productId];
              const cvr = s ? conversionRate(s.pv28, s.sales28) : null;
              const st = SALES_TYPE[salesTypeOf(p)];
              return (
                <li key={p.productId} className="flex flex-col gap-3 rounded-card border border-line bg-paper-2/60 p-3.5 lg:flex-row lg:items-center lg:gap-5">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <a href={cleanCoupangUrl(p.productUrl, p.productId)} target="_blank" rel="noopener noreferrer" className="group/ali relative shrink-0">
                      <img src={p.productImage} alt="" loading="lazy" className="h-16 w-16 rounded-control border border-line bg-white object-cover" />
                      <AliFindButton image={p.productImage} name={p.productName} price={p.productPrice} id={p.productId} />
                      <span className="absolute -left-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded bg-accent px-1 text-[11px] font-bold text-white" title="쿠팡 검색 화면에서의 실제 순위 (광고 포함)">{p.rank}</span>
                    </a>
                    <div className="min-w-0">
                      <a href={cleanCoupangUrl(p.productUrl, p.productId)} target="_blank" rel="noopener noreferrer" title={p.productName} className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-ink hover:text-accent">{p.productName}</a>
                      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
                        <span>{p.isAd ? `광고 ${p.rank}위${p.organicRank ? ` · 검색 ${p.organicRank}위` : ''}` : `쿠팡 ${p.rank}위`}</span>
                        <span>{DELIVERY_LABEL[p.deliveryType]}</span>
                        {p.reviewCount > 0 && <span className="inline-flex items-center gap-0.5"><Star className="h-3 w-3 fill-current text-caution" />{p.rating} ({p.reviewCount.toLocaleString()})</span>}
                        <span title={st.hint} className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${st.cls}`}>{st.label}</span>
                      </p>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-x-5 gap-y-3 sm:grid-cols-5 lg:w-[520px] lg:shrink-0">
                    {cell('클릭', s?.pv28 != null ? short(s.pv28) : dash)}
                    {cell('판매량', s?.sales28 != null ? s.sales28.toLocaleString() : dash)}
                    {cell('전환율', cvr != null ? `${cvr}%` : dash)}
                    {cell('매출', s?.sales28 != null ? <span className="text-positive">{short(s.sales28 * p.productPrice)}원</span> : dash)}
                    {cell('판매가', `₩${p.productPrice.toLocaleString()}`)}
                  </div>
                  <div className="flex shrink-0 gap-1.5 lg:flex-col">
                    <button onClick={() => onCalc(p)} className="flex-1 whitespace-nowrap rounded-control bg-accent px-3 py-1.5 text-[11.5px] font-semibold text-white hover:opacity-90">마진 분석</button>
                    <button onClick={() => onReview(p)} className="flex-1 whitespace-nowrap rounded-control border border-line bg-paper px-3 py-1.5 text-[11.5px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">리뷰 분석</button>
                  </div>
                </li>
              );
            })}
          </ol>
          {sorted.length > page && (
            <button onClick={() => setPage(n => (n < 20 ? 20 : 50))} className="mt-3 w-full rounded-control border border-line py-2.5 text-[12.5px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">
              더 보기 ({Math.min(page, sorted.length)} / {sorted.length})
            </button>
          )}
        </>
      ) : topKeywords.length === 0 ? (
        <p className="rounded-card border border-line bg-paper px-4 py-6 text-center text-[12.5px] text-ink-3">연관 검색어가 없습니다. 위 검색창에서 키워드를 찾으면 여기에 표시됩니다.</p>
      ) : (
        <div className="overflow-x-auto rounded-card border border-line bg-paper">
          <table className="w-full min-w-[520px] text-[12.5px]">
            <thead className="bg-paper-2 text-[11.5px] text-ink-3">
              <tr>
                <th className="w-12 px-3 py-2.5 text-left font-semibold">순위</th>
                <th className="px-3 py-2.5 text-left font-semibold">검색어</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">월 검색량</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">월 클릭</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-center font-semibold">광고 경쟁</th>
              </tr>
            </thead>
            <tbody>
              {topKeywords.map((k, i) => (
                <tr key={k.keyword} className="border-t border-line hover:bg-paper-2/60">
                  <td className="px-3 py-2.5 tabular-nums text-ink-3">{i + 1}</td>
                  <td className="px-3 py-2.5"><button onClick={() => onKeyword(k.keyword)} className="font-semibold text-ink hover:text-accent" title="이 검색어로 쿠팡 분석">{k.keyword}</button></td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right font-semibold tabular-nums text-ink">{k.monthlyVolume.toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2.5 text-right tabular-nums text-ink-2">{Math.round(k.monthlyClicks).toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-center text-ink-2">{k.compIdx}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-[11px] leading-relaxed text-ink-3">
        클릭·판매량·매출은 쿠팡 윙의 최근 28일 값이고, 검색량은 네이버 기준입니다. 검색·광고 노출 비중은 검색 화면의 광고 자리에 윗자리일수록 큰 무게를 주어 계산한 추정입니다. 쿠팡의 검색어 노출 수와 클릭률은 유료 데이터라 포함되지 않습니다.
      </p>
    </div>
  );
}
