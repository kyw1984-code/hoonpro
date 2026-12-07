/**
 * 윙 실제 청구액 — 정산 명세의 입출고비는 요금표로 잡은 값이다. 여기서 윙 로켓그로스 정산 화면의 실제 값을
 * 확장프로그램으로 읽어 와 나란히 보여 준다. 저장해 두므로 다음에 같은 기간을 열면 바로 보인다.
 */
import { useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { coupangApi, won, type WingActual } from '../../lib/coupang';
import { EXT_READ_IN_STORE, EXT_READ_MIN, extensionVersion, versionAtLeast } from '../../lib/hoonproExt';
import { fetchWingActual, inspectWingReport } from '../../lib/wingActual';
import { ExtInstallButton } from '../ExtInstallGuide';

const ROWS: Array<[string, string]> = [
  ['totalWarehousingFeeAmount', '입고비'],
  ['totalFulfillmentFeeAmount', '출고 · 배송비'],
  ['totalStorageFeeAmount', '보관비'],
  ['totalVreturnHandlingFeeAmount', '반출 처리비'],
  ['totalVreturnShippingFeeAmount', '반출 배송비'],
  ['totalCreturnGradingFeeAmount', '반품 검수비'],
  ['totalBarcodeLabelingFeeAmount', '바코드 부착비'],
  ['totalCfsVatAmount', '부가세'],
];

export function WingActualCard({ from, to, estimated, onActual, onUnitFees }: { from: string; to: string; /** 쇼크트리가 잡은 입출고비 (요금표·입력값·옵션별 실제값) */ estimated: number; /** 실제 청구액이 바뀔 때 (없으면 null) */ onActual?: (a: WingActual | null) => void; /** 옵션별 실제 청구액을 새로 받았을 때 — 표를 다시 불러오게 */ onUnitFees?: () => void }) {
  const [actual, setActual] = useState<WingActual | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const ready = versionAtLeast(extensionVersion(), EXT_READ_MIN);
  useEffect(() => { onActual?.(actual); }, [actual]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let alive = true;
    setActual(null); setNote(null);
    coupangApi.wingActual(from, to).then(r => { if (alive) setActual(r.actual); }).catch(() => { /* 없으면 버튼만 보인다 */ });
    return () => { alive = false; };
  }, [from, to]);

  const run = async () => {
    if (busy) return;
    setBusy(true); setNote(null); setStep('윙에서 실제 청구액을 읽는 중…');
    try {
      setActual(await fetchWingActual(from, to));
      // 상품별 청구액을 넣기 위한 준비 — 리포트 파일의 생김새를 한 번 본다. 안 돼도 합계는 그대로다
      try { const r = await inspectWingReport(setStep); if ((r.saved ?? 0) > 0) { setNote(`옵션 ${r.saved}개의 실제 입출고비·배송비를 받아 상품별 표에 반영했습니다.`); onUnitFees?.(); } } catch { /* 합계만으로도 쓸 수 있다 */ }
    } catch (e: any) {
      setNote(e?.message || '윙에서 읽지 못했습니다.');
    } finally {
      setBusy(false); setStep('');
    }
  };

  // 필요한 확장프로그램 버전이 아직 스토어에 없으면, 그 버전이 없는 회원에게는 보여 주지 않는다 (이미 받아 둔 값이 있으면 보여 준다)
  if (!ready && !actual && !EXT_READ_IN_STORE) return null;
  const total = actual?.totals.totalCfsAmountWithVat;
  return (
    <div className="rounded-panel border border-line bg-paper px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-[13.5px] font-semibold text-ink">윙 실제 청구액 <span className="ml-1 rounded-full bg-paper-2 px-2 py-0.5 text-[11px] font-medium text-ink-3">베타</span></p>
          <p className="mt-0.5 text-[12px] text-ink-3">쿠팡 윙 로켓그로스 정산 화면의 값을 내 크롬으로 읽어 옵니다 (매출 인식일 기준 · {from} ~ {to}).</p>
        </div>
        {ready ? (
          <button type="button" onClick={() => void run()} disabled={busy} className="inline-flex items-center gap-1.5 rounded-control bg-accent px-3.5 py-2 text-[12.5px] font-semibold text-white hover:bg-accent-hover disabled:opacity-60">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}{actual ? '다시 가져오기' : '윙에서 가져오기'}
          </button>
        ) : (
          <ExtInstallButton className="rounded-control border border-line-strong px-3.5 py-2 text-[12.5px] font-semibold text-ink hover:bg-paper-2">확장프로그램 {EXT_READ_MIN} 이상 필요</ExtInstallButton>
        )}
      </div>
      {step && <p className="mt-2 text-[12px] text-accent">{step}</p>}
      {note && <p className={`mt-2 text-[12px] ${note.startsWith('옵션') ? 'text-positive' : 'text-caution'}`}>{note}</p>}
      {actual && (
        <div className="mt-3 grid gap-x-8 gap-y-1 text-[12.5px] sm:grid-cols-2">
          {ROWS.filter(([k]) => (actual.totals[k] ?? 0) !== 0).map(([k, label]) => (
            <div key={k} className="flex justify-between border-b border-line/60 py-1"><span className="text-ink-2">{label}</span><span className="tabular-nums text-ink">{won(actual.totals[k])}</span></div>
          ))}
          {total != null && (
            <div className="flex justify-between py-1.5 font-semibold sm:col-span-2"><span className="text-ink">쿠팡 풀필먼트 비용 합계 (부가세 포함)</span><span className="tabular-nums text-ink">{won(total)}</span></div>
          )}
          {total != null && (
            <p className="text-[12px] leading-relaxed text-ink-3 sm:col-span-2">
              쇼크트리가 잡은 출고·배송비는 <b className="text-ink-2">{won(estimated)}</b>이고, 윙의 출고·배송비는 부가세를 더해 <b className="text-ink-2">{won(Math.round((actual.totals.totalFulfillmentFeeAmount ?? 0) * 1.1))}</b>입니다. 그 밖의 입고비·보관비·반출비 등 <b className="text-critical">{won(Math.max(0, Math.round(total - (actual.totals.totalFulfillmentFeeAmount ?? 0) * 1.1)))}</b>은 아래 정산 명세에 따로 한 줄로 넣어 순이익에서 뺐습니다. 윙은 매출 인식일 기준이라 며칠 어긋날 수 있습니다.
            </p>
          )}
          <p className="text-[11.5px] text-ink-3 sm:col-span-2">가져온 때: {new Date(actual.fetchedAt).toLocaleString('ko-KR')}</p>
        </div>
      )}
      {!actual && !busy && !note && <p className="mt-2 text-[12px] text-ink-3">같은 크롬에서 쿠팡 윙에 로그인돼 있어야 합니다. 입고비·보관비 같은 실제 비용이 순이익에 반영되고, 상품별 입출고비가 실제 청구액으로 바뀝니다. 누르면 윙의 [정산관리 엑셀 다운로드 목록]에 입출고/배송비 리포트 요청이 한 건 생깁니다.</p>}
    </div>
  );
}
