/**
 * 정산 명세 — 고른 기간의 돈 흐름을 한 장으로.
 *
 * 순이익 화면은 "얼마 남았나"를 보여 준다. 여기는 그 숫자가 어떻게 나왔는지를 단계로 풀어 준다:
 * 주문금액 → 쿠폰 → 매출 → 수수료 → 정산 예정액 → 원가·반품·광고비 → 순이익.
 * 같은 기간을 일자별·상품(옵션)별로도 내려 보고, 엑셀(CSV)로 받는다.
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Download, Loader2, Search } from 'lucide-react';
import { WingActualCard } from './WingActualCard';
import { coupangApi, won, type ProfitResponse, type ProfitRow, type SettlementResponse, type WingActual } from '../../lib/coupang';

/** 한국 날짜(YYYY-MM-DD) — 브라우저 시간대와 관계없이 */
const kst = (d = new Date()) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const monthStart = (ymd: string) => `${ymd.slice(0, 8)}01`;

type Preset = 'thisMonth' | 'lastMonth' | 'd7' | 'd30' | 'custom';
const PRESETS: Array<[Preset, string]> = [['thisMonth', '이번 달'], ['lastMonth', '지난달'], ['d7', '최근 7일'], ['d30', '최근 30일'], ['custom', '직접 고르기']];
function rangeOf(p: Preset): { from: string; to: string } {
  const today = kst();
  if (p === 'thisMonth') return { from: monthStart(today), to: today };
  if (p === 'lastMonth') { const end = addDays(monthStart(today), -1); return { from: monthStart(end), to: end }; }
  if (p === 'd7') return { from: addDays(today, -6), to: today };
  return { from: addDays(today, -29), to: today };
}

type Tab = 'summary' | 'daily' | 'items';
type SortKey = 'salesAmount' | 'quantity' | 'couponDiscount' | 'commission' | 'settlementAmount' | 'unitCostTotal' | 'returnCost' | 'adCost' | 'profit' | 'marginRate';

/** 표를 엑셀에서 바로 열리는 CSV로 내려받는다 (한글이 깨지지 않게 BOM을 붙인다) */
function downloadCsv(name: string, header: string[], rows: Array<Array<string | number>>) {
  const esc = (v: string | number) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const text = '﻿' + [header, ...rows].map(r => r.map(esc).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function SettlementStatement({ onEditCosts, onGoSchedule }: { onEditCosts: () => void; onGoSchedule: () => void }) {
  const [preset, setPreset] = useState<Preset>('thisMonth');
  const [range, setRange] = useState(() => rangeOf('thisMonth'));
  const [data, setData] = useState<ProfitResponse | null>(null);
  const [pay, setPay] = useState<SettlementResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('summary');
  // 윙에서 읽어 온 그 기간의 실제 청구액 (없으면 null), 옵션별 실제값을 새로 받으면 표를 다시 부른다
  const [wing, setWing] = useState<WingActual | null>(null);
  const [reload, setReload] = useState(0);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'salesAmount', dir: -1 });

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(range.from) || !/^\d{4}-\d{2}-\d{2}$/.test(range.to) || range.from > range.to) return;
    let alive = true;
    setLoading(true); setError(null);
    coupangApi.profitRange(range.from, range.to)
      .then(d => { if (alive) setData(d); })
      .catch(e => { if (alive) { setError(e?.message || '불러오지 못했습니다.'); setData(null); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [range.from, range.to, reload]);
  useEffect(() => { coupangApi.settlement().then(setPay).catch(() => setPay(null)); }, []);

  const pick = (p: Preset) => { setPreset(p); if (p !== 'custom') setRange(rangeOf(p)); };

  // 광고비: 옵션에 붙은 것(이미 순이익에서 빠짐)과 일자별 합계 중 큰 쪽이 실제 쓴 돈이다.
  // 그 차이(캠페인 단위로만 잡힌 광고비)를 순이익에서 한 번 더 뺀다 — 순이익 화면과 같은 셈이다.
  const calc = useMemo(() => {
    if (!data) return null;
    const t = data.totals;
    const adTotal = Math.max(t.adCost ?? 0, data.adCost?.total ?? data.adCostHint ?? 0);
    const adExtra = Math.max(0, adTotal - (t.adCost ?? 0));
    // 윙 실제 청구액에서 출고·배송비(이미 상품별로 뺀 것)를 뺀 나머지 — 입고비·보관비·반출비 등. 판매와 따로 붙는 비용이라 한 줄로 뺀다
    const wingTotal = wing?.totals.totalCfsAmountWithVat;
    const cfsExtra = wingTotal != null ? Math.max(0, Math.round(wingTotal - (wing?.totals.totalFulfillmentFeeAmount ?? 0) * 1.1)) : 0;
    const net = t.profit - adExtra - cfsExtra;
    const orderAmount = data.coupon?.orderAmount && data.coupon.orderAmount > 0 ? data.coupon.orderAmount : t.salesAmount + (t.couponDiscount ?? 0);
    const otherDeduct = Math.round(t.salesAmount - t.commission - t.settlementAmount);
    return { adTotal, adExtra, cfsExtra, net, orderAmount, otherDeduct, rate: t.salesAmount > 0 ? (net / t.salesAmount) * 100 : 0 };
  }, [data, wing]);

  const items = useMemo(() => {
    if (!data) return [] as ProfitRow[];
    const k = q.trim().toLowerCase();
    const list = k ? data.rows.filter(r => `${r.productName} ${r.optionName} ${r.vendorItemId}`.toLowerCase().includes(k)) : data.rows;
    return [...list].sort((a, b) => ((Number(a[sort.key]) || 0) - (Number(b[sort.key]) || 0)) * sort.dir);
  }, [data, q, sort]);

  const ful = data?.totals.fulfillmentCost ?? 0;
  const fulAuto = data?.totals.fulfillmentAuto ?? 0;
  const pct = (v: number) => (data && data.totals.salesAmount > 0 ? `${((v / data.totals.salesAmount) * 100).toFixed(1)}%` : '-');
  const CH = { marketplace: '윙', growth: '그로스', both: '윙+그로스' } as const;

  const exportDaily = () => {
    if (!data) return;
    let run = 0;
    downloadCsv(`정산명세_일자별_${data.from}_${data.to}.csv`, ['날짜', '판매수량', '매출', '수수료', '광고비', '순이익(광고비 후)', '누적 순이익'],
      data.daily.map(d => { const p = Math.round(d.profit - (d.adCost ?? 0)); run += p; return [d.date, d.quantity, Math.round(d.salesAmount), Math.round(d.commission), Math.round(d.adCost ?? 0), p, run]; }));
  };
  const exportItems = () => {
    if (!data) return;
    downloadCsv(`정산명세_상품별_${data.from}_${data.to}.csv`, ['상품명', '옵션', '옵션ID', '채널', '판매수량', '매출', '쿠폰', '수수료', '정산 예정액', '원가', '입출고비', '입출고비 기준', '반품수', '반품비용', '광고비', '순이익', '마진율(%)', '원가 입력'],
      items.map(r => [r.productName, r.optionName, r.vendorItemId, CH[r.channel], r.quantity, Math.round(r.salesAmount), Math.round(r.couponDiscount), Math.round(r.commission), Math.round(r.settlementAmount), Math.round(r.unitCostTotal - (r.fulfillmentCost ?? 0)), Math.round(r.fulfillmentCost ?? 0), r.fulfillmentSource === 'entered' ? '입력값' : r.fulfillmentSource === 'actual' ? '윙 실제 청구액' : r.fulfillmentSource === 'table' ? '요금표 극소형' : r.fulfillmentSource === 'guess' ? '요금표 극소형(상품명으로 카테고리 추정)' : r.fulfillmentSource === 'typical' ? '요금표 극소형(카테고리 모름)' : '', r.returnCount, Math.round(r.returnCost), Math.round(r.adCost), Math.round(r.profit), r.marginRate.toFixed(1), r.costEntered ? 'O' : 'X']));
  };

  const Th = ({ k, label }: { k: SortKey; label: string }) => (
    <th className="px-3 py-2 text-right">
      <button type="button" onClick={() => setSort(s => ({ key: k, dir: s.key === k ? (s.dir === -1 ? 1 : -1) : -1 }))} className={`font-semibold ${sort.key === k ? 'text-accent' : ''}`}>
        {label}{sort.key === k ? (sort.dir === -1 ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );
  // 명세 한 줄. sign: 더하는 줄(=)인지 빼는 줄(−)인지, strong: 중간 합계
  const Line = ({ label, value, sign, strong, note }: { label: string; value: number; sign: '=' | '−' | ''; strong?: boolean; note?: string }) => (
    <tr className={strong ? 'border-t border-line bg-paper-2/70' : 'border-t border-line/60'}>
      <td className={`px-4 py-2.5 ${strong ? 'font-semibold text-ink' : 'text-ink-2'}`}>
        <span className="mr-2 inline-block w-3 text-center text-ink-3">{sign}</span>{label}
        {note && <span className="ml-2 text-[11.5px] font-normal text-ink-3">{note}</span>}
      </td>
      <td className={`px-4 py-2.5 text-right tabular-nums ${strong ? 'font-semibold text-ink' : sign === '−' ? 'text-ink-2' : 'text-ink'}`}>{sign === '−' ? `− ${won(value)}` : won(value)}</td>
      <td className="w-24 whitespace-nowrap px-4 py-2.5 text-right text-[12px] tabular-nums text-ink-3">{pct(value)}</td>
    </tr>
  );

  return (
    <div className="flex flex-col gap-5">
      {/* 기간 */}
      <div className="flex flex-wrap items-center gap-2 rounded-panel border border-line bg-paper px-5 py-4">
        <div className="inline-flex overflow-hidden rounded-control border border-line text-[12.5px]">
          {PRESETS.map(([p, l]) => (
            <button key={p} type="button" onClick={() => pick(p)} className={`px-3 py-2 font-semibold ${preset === p ? 'bg-accent text-white' : 'bg-paper text-ink-2 hover:text-ink'}`}>{l}</button>
          ))}
        </div>
        {preset === 'custom' ? (
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <input type="date" value={range.from} max={range.to} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} className="rounded-control border border-line bg-paper-2 px-2 py-1.5 text-ink" />
            ~
            <input type="date" value={range.to} min={range.from} max={kst()} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} className="rounded-control border border-line bg-paper-2 px-2 py-1.5 text-ink" />
          </span>
        ) : <span className="text-[12.5px] text-ink-3">{range.from} ~ {range.to}</span>}
        {loading && <Loader2 className="h-4 w-4 animate-spin text-ink-3" />}
      </div>

      {error && <div className="rounded-panel border border-critical/35 bg-critical-soft px-5 py-4 text-[13px] text-ink-2">{error}</div>}

      {data && calc && (
        <>
          {/* 핵심 숫자 넷 */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {([
              ['매출', won(data.totals.salesAmount), `${data.totals.quantity.toLocaleString('ko-KR')}개 판매`],
              ['정산 예정액', won(data.totals.settlementAmount), `수수료 ${won(data.totals.commission)} 차감 후`],
              ['순이익', won(calc.net), `마진율 ${calc.rate.toFixed(1)}%`],
              ['앞으로 받을 돈', pay ? won(pay.totals.upcoming) : '-', pay ? `7일 안에 ${won(pay.totals.in7)}` : '지급 일정을 불러오는 중'],
            ] as const).map(([label, value, sub], i) => (
              <button key={label} type="button" onClick={i === 3 ? onGoSchedule : undefined} className={`rounded-panel border border-line bg-paper px-4 py-3.5 text-left ${i === 3 ? 'hover:border-line-strong' : 'cursor-default'}`}>
                <p className="text-[12px] text-ink-3">{label}</p>
                <p className={`mt-1 text-[19px] font-semibold tabular-nums ${i === 2 ? (calc.net >= 0 ? 'text-positive' : 'text-critical') : 'text-ink'}`}>{value}</p>
                <p className="mt-0.5 text-[11.5px] text-ink-3">{sub}{i === 3 ? ' · 지급 일정 보기 →' : ''}</p>
              </button>
            ))}
          </div>

          {ful > 0 && <WingActualCard from={data.from} to={data.to} estimated={ful} onActual={setWing} onUnitFees={() => setReload(n => n + 1)} />}

          {fulAuto > 0 && (
            <div className="rounded-panel border border-line bg-paper px-5 py-3 text-[12.5px] leading-relaxed text-ink-2">
              로켓그로스 입출고비를 적지 않은 옵션 <b className="text-ink">{data.totals.fulfillmentAutoOptions ?? 0}개</b>는 쿠팡 요금표에서 그 상품의 카테고리·판매가에 맞는 값을 찾아 <b className="text-ink">극소형 기준</b>으로 넣었습니다(입출고비 + 배송비, 부가세 포함). 실제 사이즈가 더 크면 비용도 더 큽니다 — 정확히 하려면{' '}
              <button type="button" onClick={onEditCosts} className="font-semibold text-accent hover:underline">원가 입력</button>의 입출고비 칸에 직접 적어 주세요. 적은 값이 먼저 쓰입니다.
            </div>
          )}

          {/* 숫자를 믿어도 되는지 */}
          {(data.missingCost > 0 || (data.adCost && data.adCost.coveredDays < data.adCost.spanDays)) && (
            <div className="flex items-start gap-2 rounded-panel border border-caution/35 bg-caution-soft px-5 py-3 text-[12.5px] leading-relaxed text-ink-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-caution" />
              <div>
                {data.missingCost > 0 && <p>원가가 비어 있는 옵션이 <b className="text-ink">{data.missingCost}개</b> 있습니다. 그만큼 순이익이 실제보다 크게 나옵니다. <button type="button" onClick={onEditCosts} className="font-semibold text-accent hover:underline">원가 입력하기</button></p>}
                {data.adCost && data.adCost.coveredDays < data.adCost.spanDays && <p>광고비가 {data.adCost.spanDays}일 중 <b className="text-ink">{data.adCost.coveredDays}일치</b>만 들어와 있습니다. 광고분석AI에서 이 기간을 가져오면 채워집니다.</p>}
              </div>
            </div>
          )}

          <div className="flex gap-1 border-b border-line">
            {([['summary', '정산 명세'], ['daily', `일자별 (${data.daily.length}일)`], ['items', `상품별 (${data.rows.length}개)`]] as const).map(([t, l]) => (
              <button key={t} type="button" onClick={() => setTab(t)} className={`-mb-px border-b-2 px-3 py-2.5 text-[13px] ${tab === t ? 'border-accent font-semibold text-ink' : 'border-transparent font-medium text-ink-3 hover:text-ink'}`}>{l}</button>
            ))}
          </div>

          {tab === 'summary' && (
            <div className="grid gap-5 lg:grid-cols-[1fr_320px]">
              <div className="overflow-hidden rounded-panel border border-line bg-paper">
                <table className="w-full text-[13px]">
                  <thead><tr className="text-[11.5px] text-ink-3"><th className="px-4 py-2 text-left font-medium">항목</th><th className="px-4 py-2 text-right font-medium">금액</th><th className="whitespace-nowrap px-4 py-2 text-right font-medium">매출 대비</th></tr></thead>
                  <tbody>
                    <Line sign="" label="주문금액" value={calc.orderAmount} note="쿠폰을 빼기 전 판매가 기준" />
                    <Line sign="−" label="판매자 쿠폰" value={data.totals.couponDiscount ?? 0} note="즉시할인 · 다운로드 쿠폰" />
                    <Line sign="=" label="매출" value={data.totals.salesAmount} strong />
                    <Line sign="−" label="판매 수수료" value={data.totals.commission} note="부가세 포함" />
                    {Math.abs(calc.otherDeduct) >= 1 && <Line sign="−" label="그 밖의 차감" value={calc.otherDeduct} note="쿠팡이 정산에서 따로 뺀 금액" />}
                    <Line sign="=" label="정산 예정액" value={data.totals.settlementAmount} strong note="쿠팡에서 받는 돈" />
                    <Line sign="−" label="상품 원가" value={data.totals.unitCostTotal - ful} note={data.missingCost > 0 ? `${data.missingCost}개 옵션 미입력` : '매입가 · 포장 · 배송'} />
                    <Line sign="−" label="로켓그로스 입출고비" value={ful} note={ful === 0 ? '그로스 판매 없음' : fulAuto > 0 ? `배송비 포함 · 이 중 ${won(fulAuto)}은 요금표(극소형)로 잡음` : '원가 입력에 적은 값'} />
                    {calc.cfsExtra > 0 && <Line sign="−" label="입고비 · 보관비 등" value={calc.cfsExtra} note="윙 실제 청구액 (부가세 포함)" />}
                    <Line sign="−" label="반품 비용" value={data.totals.returnCost} note={`반품 ${data.totals.returnCount}건`} />
                    <Line sign="−" label="광고비" value={calc.adTotal} note={calc.adTotal === 0 ? '들어온 광고비 없음' : calc.adExtra > 0 ? `상품에 붙은 ${won(data.totals.adCost)} + 캠페인 단위 ${won(calc.adExtra)}` : '상품별로 붙음'} />
                    <tr className="border-t-2 border-line-strong bg-paper-2">
                      <td className="px-4 py-3 font-semibold text-ink"><span className="mr-2 inline-block w-3 text-center text-ink-3">=</span>순이익</td>
                      <td className={`px-4 py-3 text-right text-[15px] font-semibold tabular-nums ${calc.net >= 0 ? 'text-positive' : 'text-critical'}`}>{won(calc.net)}</td>
                      <td className="px-4 py-3 text-right text-[12px] tabular-nums text-ink-3">{calc.rate.toFixed(1)}%</td>
                    </tr>
                  </tbody>
                </table>
                {data.totals.returnAmount > 0 && <p className="border-t border-line px-4 py-2.5 text-[11.5px] text-ink-3">반품된 물건값 {won(data.totals.returnAmount)}은 매출에 처음부터 잡히지 않아 위에서 다시 빼지 않았습니다. 반품 비용은 왕복 배송비 등 판매자가 실제로 낸 돈입니다.</p>}
              </div>

              <div className="flex flex-col gap-3">
                {data.channels && (
                  <div className="rounded-panel border border-line bg-paper p-4">
                    <p className="mb-2 text-[12.5px] font-semibold text-ink">채널별 매출</p>
                    {([['윙 (판매자 배송)', data.channels.marketplace], ['로켓그로스', data.channels.growth]] as const).map(([label, c]) => (
                      <div key={label} className="flex items-baseline justify-between border-t border-line/60 py-2 text-[12.5px] first:border-t-0">
                        <span className="text-ink-2">{label}</span>
                        <span className="text-right"><b className="tabular-nums text-ink">{won(c.salesAmount)}</b><span className="ml-2 text-ink-3">{c.quantity.toLocaleString('ko-KR')}개</span></span>
                      </div>
                    ))}
                    {data.channels.growth.cancel && data.channels.growth.cancel.quantity > 0 && <p className="mt-1 text-[11.5px] text-ink-3">그로스 취소 {data.channels.growth.cancel.quantity}건({won(data.channels.growth.cancel.amount)})은 뺀 값입니다.</p>}
                  </div>
                )}
                {data.previous?.hasData && (
                  <div className="rounded-panel border border-line bg-paper p-4">
                    <p className="mb-2 text-[12.5px] font-semibold text-ink">직전 같은 기간과 비교 <span className="font-normal text-ink-3">({data.previous.from} ~ {data.previous.to})</span></p>
                    {([['매출', data.totals.salesAmount, data.previous.salesAmount], ['판매수량', data.totals.quantity, data.previous.quantity], ['수수료', data.totals.commission, data.previous.commission]] as const).map(([label, now, before]) => {
                      const d = before > 0 ? ((now - before) / before) * 100 : 0;
                      return (
                        <div key={label} className="flex items-baseline justify-between border-t border-line/60 py-2 text-[12.5px] first:border-t-0">
                          <span className="text-ink-2">{label}</span>
                          <span><span className="tabular-nums text-ink-3">{label === '판매수량' ? `${before.toLocaleString('ko-KR')}개` : won(before)}</span><b className={`ml-2 tabular-nums ${d >= 0 ? 'text-positive' : 'text-critical'}`}>{d >= 0 ? '+' : ''}{d.toFixed(1)}%</b></span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {pay && (
                  <button type="button" onClick={onGoSchedule} className="rounded-panel border border-line bg-paper p-4 text-left hover:border-line-strong">
                    <p className="mb-2 text-[12.5px] font-semibold text-ink">지급 일정</p>
                    <div className="flex items-baseline justify-between py-1 text-[12.5px]"><span className="text-ink-2">7일 안에</span><b className="tabular-nums text-ink">{won(pay.totals.in7)}</b></div>
                    <div className="flex items-baseline justify-between py-1 text-[12.5px]"><span className="text-ink-2">30일 안에</span><b className="tabular-nums text-ink">{won(pay.totals.in30)}</b></div>
                    {pay.totals.unscheduled > 0 && <div className="flex items-baseline justify-between py-1 text-[12.5px]"><span className="text-ink-2">지급일 미정</span><b className="tabular-nums text-ink">{won(pay.totals.unscheduled)}</b></div>}
                    <p className="mt-1 text-[11.5px] font-semibold text-accent">날짜별로 보기 →</p>
                  </button>
                )}
              </div>
            </div>
          )}

          {tab === 'daily' && (
            <div className="rounded-panel border border-line bg-paper">
              <div className="flex items-center justify-between px-4 py-3">
                <p className="text-[12.5px] text-ink-3">판매가 없던 날도 0으로 나옵니다. 순이익은 그날 광고비를 뺀 값입니다.</p>
                <button type="button" onClick={exportDaily} className="inline-flex items-center gap-1.5 rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong"><Download className="h-3.5 w-3.5" />엑셀(CSV)</button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[13px]">
                  <thead className="bg-paper-2 text-[11.5px] text-ink-3"><tr><th className="px-3 py-2 text-left">날짜</th><th className="px-3 py-2 text-right">판매수량</th><th className="px-3 py-2 text-right">매출</th><th className="px-3 py-2 text-right">수수료</th><th className="px-3 py-2 text-right">광고비</th><th className="px-3 py-2 text-right">순이익</th><th className="px-3 py-2 text-right">누적 순이익</th></tr></thead>
                  <tbody>
                    {(() => { let run = 0; return [...data.daily].map(d => { const p = d.profit - (d.adCost ?? 0); run += p; return { d, p, run }; }).reverse().map(({ d, p, run: acc }) => (
                      <tr key={d.date} className="border-t border-line/60">
                        <td className="px-3 py-2 text-ink">{d.date} <span className="text-ink-3">{'일월화수목금토'[new Date(`${d.date}T00:00:00Z`).getUTCDay()]}</span></td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-2">{d.quantity || '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink">{d.salesAmount ? won(d.salesAmount) : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{d.commission ? won(d.commission) : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{d.adCost ? won(d.adCost) : '-'}</td>
                        <td className={`px-3 py-2 text-right font-semibold tabular-nums ${p > 0 ? 'text-positive' : p < 0 ? 'text-critical' : 'text-ink-3'}`}>{p ? won(p) : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-2">{won(acc)}</td>
                      </tr>
                    )); })()}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'items' && (
            <div className="rounded-panel border border-line bg-paper">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <label className="relative block w-full max-w-xs">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
                  <input value={q} onChange={e => setQ(e.target.value)} placeholder="상품명 · 옵션 · 옵션ID" className="w-full rounded-control border border-line bg-paper-2 py-1.5 pl-8 pr-3 text-[12.5px] text-ink focus:border-line-strong focus:outline-none" />
                </label>
                <button type="button" onClick={exportItems} className="inline-flex items-center gap-1.5 rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong"><Download className="h-3.5 w-3.5" />엑셀(CSV)</button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1140px] text-[12.5px]">
                  <thead className="bg-paper-2 text-[11.5px] text-ink-3"><tr>
                    <th className="px-3 py-2 text-left">상품 · 옵션</th>
                    <Th k="quantity" label="수량" /><Th k="salesAmount" label="매출" /><Th k="couponDiscount" label="쿠폰" /><Th k="commission" label="수수료" /><Th k="settlementAmount" label="정산 예정액" /><Th k="unitCostTotal" label="원가" /><th className="px-3 py-2 text-right">입출고비</th><Th k="returnCost" label="반품" /><Th k="adCost" label="광고비" /><Th k="profit" label="순이익" /><Th k="marginRate" label="마진율" />
                  </tr></thead>
                  <tbody>
                    {items.map(r => (
                      <tr key={r.vendorItemId} className="border-t border-line/60 align-top">
                        <td className="max-w-[280px] px-3 py-2">
                          <p className="truncate text-ink" title={r.productName}>{r.productName}</p>
                          <p className="truncate text-[11.5px] text-ink-3">{r.optionName || '단일 옵션'} · {CH[r.channel]}{r.resale ? ' · 반품 재판매' : ''}</p>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-2">{r.quantity}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink">{won(r.salesAmount)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{r.couponDiscount > 0 ? won(r.couponDiscount) : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{won(r.commission)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-2">{won(r.settlementAmount)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{r.costEntered ? <span className="text-ink-3">{won(r.unitCostTotal - (r.fulfillmentCost ?? 0))}</span> : <button type="button" onClick={onEditCosts} className="font-semibold text-caution hover:underline">미입력</button>}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{(r.fulfillmentCost ?? 0) > 0 ? <>{won(r.fulfillmentCost ?? 0)}<span className="block text-[11px]">개당 {won(r.fulfillmentUnit ?? 0)}{r.fulfillmentSource === 'actual' ? ' · 윙 실제' : r.fulfillmentSource === 'table' ? ' · 극소형' : r.fulfillmentSource === 'guess' || r.fulfillmentSource === 'typical' ? ' · 극소형(추정)' : ''}</span></> : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{r.returnCount > 0 ? <>{won(r.returnCost)}<span className="block text-[11px]">{r.returnCount}건</span></> : '-'}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-3">{r.adCost > 0 ? won(r.adCost) : '-'}</td>
                        <td className={`px-3 py-2 text-right font-semibold tabular-nums ${r.profit >= 0 ? 'text-positive' : 'text-critical'}`}>{won(r.profit)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-2">{r.marginRate.toFixed(1)}%</td>
                      </tr>
                    ))}
                    {items.length === 0 && <tr><td colSpan={12} className="px-3 py-10 text-center text-ink-3">{q ? '찾는 상품이 없습니다.' : '이 기간에 판매가 없습니다.'}</td></tr>}
                  </tbody>
                  {items.length > 0 && !q && (
                    <tfoot><tr className="border-t-2 border-line-strong bg-paper-2 font-semibold text-ink">
                      <td className="px-3 py-2.5">합계</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{data.totals.quantity.toLocaleString('ko-KR')}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.salesAmount)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.couponDiscount ?? 0)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.commission)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.settlementAmount)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.unitCostTotal - ful)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(ful)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.returnCost)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.adCost ?? 0)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{won(data.totals.profit)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{data.totals.marginRate.toFixed(1)}%</td>
                    </tr></tfoot>
                  )}
                </table>
              </div>
              {calc.adExtra > 0 && <p className="border-t border-line px-4 py-2.5 text-[11.5px] text-ink-3">캠페인 단위로만 잡힌 광고비 {won(calc.adExtra)}은 상품에 나눌 수 없어 이 표에는 없습니다. 위 [정산 명세]의 순이익에는 들어 있습니다.</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
