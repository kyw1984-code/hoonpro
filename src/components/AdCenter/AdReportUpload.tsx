/**
 * 광고 보고서 파일 올리기 — 회원이 광고센터에서 직접 내려받은 보고서(엑셀·CSV)를 올린다.
 *
 * 쿠팡 AI 이용 정책(2026-12-04)으로 확장프로그램·즐겨찾기가 광고센터를 대신 읽는 길을 멈췄다 (src/lib/coupangPolicy.ts).
 * 회원이 직접 받은 파일을 올리는 것은 쿠팡에 접속하는 일이 아니다. 저장은 예전과 같은 곳으로 간다 —
 * 날짜별 광고비는 정산AI 순이익에, 보고서 원본은 광고분석AI에.
 */
import { useRef, useState } from 'react';
import { ExternalLink, Loader2, Upload } from 'lucide-react';
import { parseAdReportBuffer } from '../../lib/adReport';
import { extractDailyAdCost } from '../../lib/adcost';
import { saveAdReportBuffer } from '../../lib/adReportSave';

const ADS_HOME = 'https://advertising.coupang.com';

export function AdReportUpload({ onSaved, compact = false }: { /** 저장이 끝나면 부른다 (화면을 새로 그리게) */ onSaved?: () => void | Promise<unknown>; compact?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const upload = async (file: File | null) => {
    if (!file || busy) return;
    setMsg(null); setBusy('보고서를 읽는 중…');
    try {
      if (file.size > 30_000_000) throw new Error('파일이 너무 큽니다 (30MB 이하).');
      const buf = await file.arrayBuffer();
      const rows = await parseAdReportBuffer(buf, { filename: file.name, contentType: file.type });
      if (rows.length === 0) throw new Error('보고서가 비어 있습니다.');
      // 기간은 보고서 안의 날짜에서 읽는다. 날짜 칸이 없으면 어느 날의 광고비인지 알 수 없다
      const daily = extractDailyAdCost(rows);
      if (!daily) throw new Error("보고서에 '날짜' 칸이 없어 어느 날의 광고비인지 알 수 없습니다. 광고센터에서 보고서를 만들 때 기간 구분을 '일별'로 골라 다시 받아 주세요.");
      setBusy('저장하는 중…');
      const r = await saveAdReportBuffer(buf, daily.from, daily.to, { filename: file.name, contentType: file.type });
      await onSaved?.();
      setMsg({ ok: true, text: `${daily.from} ~ ${daily.to} · ${r.days}일 · 광고비 합계 ${Math.round(r.total).toLocaleString('ko-KR')}원이 반영됐습니다.${r.rawSaved === false ? ' (광고분석AI용 원본 저장은 실패했습니다 — 한 번 더 올려 주세요)' : ''}` });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || '올리지 못했습니다.' });
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div>
      <ol className="list-decimal space-y-1 pl-5 text-[12.5px] leading-relaxed text-ink-2">
        <li>
          <a href={ADS_HOME} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-accent hover:underline">쿠팡 광고센터 열기<ExternalLink className="h-3 w-3" /></a>
          {' '}→ <b className="text-ink">광고보고서</b> 메뉴에서 보고서를 만듭니다. 기간 구분은 <b className="text-ink">일별</b>로 고르세요.
        </li>
        <li>만들어진 보고서를 <b className="text-ink">엑셀로 내려받습니다</b>.</li>
        <li>그 파일을 아래에 올립니다. 같은 날짜를 다시 올리면 덮어쓰므로 광고비가 두 번 잡히지 않습니다.</li>
      </ol>
      <label
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); void upload(e.dataTransfer.files?.[0] ?? null); }}
        className={`mt-3 flex ${compact ? 'h-20' : 'h-28'} w-full cursor-pointer flex-col items-center justify-center rounded-card border-2 border-dashed border-accent/50 bg-paper transition-colors hover:bg-paper-2`}
      >
        {busy ? <Loader2 className="mb-1.5 h-6 w-6 animate-spin text-accent" /> : <Upload className="mb-1.5 h-6 w-6 text-ink-3" />}
        <p className="text-[13px] text-ink-2">{busy ?? <><span className="font-semibold text-ink">광고 보고서 파일 올리기</span> (XLSX · CSV) — 끌어다 놓거나 클릭</>}</p>
        <input ref={fileRef} type="file" className="hidden" accept=".xlsx,.xls,.csv" disabled={!!busy} onChange={e => void upload(e.target.files?.[0] ?? null)} />
      </label>
      {msg && <p className={`mt-2 text-[12.5px] ${msg.ok ? 'text-positive' : 'text-critical'}`}>{msg.text}</p>}
    </div>
  );
}
