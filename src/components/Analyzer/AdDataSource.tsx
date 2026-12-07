/**
 * 광고분석AI — 광고 데이터 가져오기.
 *
 * 확장프로그램(쇼크트리AI)이 기본 길이다. 버튼 하나로 광고센터 보고서를 받아 저장하고 그 자리에서 분석까지 연다.
 * 예전에는 파일을 내려받아 올리는 것이 맨 위에 있었고, 확장프로그램으로 받아도 새로고침해야 분석이 보였다.
 * 파일 올리기와 즐겨찾기는 [다른 방법]으로 접어 둔다 (휴대폰·다른 브라우저용).
 */
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { CheckCircle2, ChevronDown, Circle, Download, ExternalLink, Loader2, RefreshCw, Upload, Zap } from 'lucide-react';
import { ExtInstallButton } from '../ExtInstallGuide';
import { AdCenterConnect } from '../AdCenter/AdCenterConnect';
import { ymdToIso } from '../../lib/adCollector';
import { ADS_URL, base64ToBuffer, getExtLoginStatus, runAdReportViaExtension, waitForExtension } from '../../lib/hoonproExt';
import { saveAdReportBuffer } from '../../lib/adReportSave';
import { coupangApi, sinceText } from '../../lib/coupang';
import { COUPANG_AUTO_PAUSED } from '../../lib/coupangPolicy';
import { AdReportUpload } from '../AdCenter/AdReportUpload';

const DAY_CHOICES = [7, 14, 30, 90] as const;
const AUTO_KEY = 'hoonpro_ad_auto_refresh';
/** 이보다 오래된 보고서는 열 때 새로 받는다 (자동 새로 받기를 켠 경우) */
const STALE_MS = 20 * 3600_000;

export interface AdReportMeta { from: string; to: string; savedAt: string }

export function AdDataSource({ meta, onLoaded, onFile, fileName, error }: {
  /** 지금 화면에 올라와 있는, 광고센터에서 가져온 보고서 (없으면 null) */
  meta: AdReportMeta | null;
  /** 저장된 보고서를 분석 화면에 올린다. 올렸으면 true */
  onLoaded: () => Promise<boolean>;
  onFile: (e: ChangeEvent<HTMLInputElement>) => void;
  fileName: string;
  error: string;
}) {
  const [ext, setExt] = useState<string | null | undefined>(undefined);
  const [adsOn, setAdsOn] = useState<boolean | null>(null);
  const [days, setDays] = useState<number>(30);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [more, setMore] = useState(false);
  const [auto, setAuto] = useState(() => { try { return localStorage.getItem(AUTO_KEY) === '1'; } catch { return false; } });
  const autoRan = useRef(false);

  // 확장프로그램과 광고센터 로그인 상태 — 탭을 열고 닫으면 바뀌므로 몇 초마다 다시 본다
  useEffect(() => {
    if (COUPANG_AUTO_PAUSED) return; // 광고센터를 대신 읽지 않는다 — 로그인 상태도 살피지 않는다
    let alive = true;
    const check = async () => {
      const v = await waitForExtension(1200);
      if (!alive) return;
      setExt(v);
      if (v) { const st = await getExtLoginStatus(4000); if (alive) setAdsOn(st ? st.ads : null); }
    };
    void check();
    const t = setInterval(() => void check(), 6000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const fetchNow = async (n = days) => {
    if (busy) return;
    setMsg(null); setBusy('광고센터에 연결하는 중…');
    try {
      const p = await runAdReportViaExtension(n, step => setBusy(step || '진행 중…'));
      const from = ymdToIso(p.from), to = ymdToIso(p.to);
      if (!from || !to) throw new Error('기간 정보가 없습니다.');
      setBusy('보고서를 저장하는 중…');
      let total = 0, got = 0, estimated = false;
      if (p.url) {
        const r = await coupangApi.adImportUrl(p.url, from, to);
        total = r.total; got = r.days; estimated = r.source === 'spread';
      } else if (p.base64) {
        const r = await saveAdReportBuffer(base64ToBuffer(p.base64), from, to, { contentType: p.contentType, dateGroup: p.dateGroup });
        total = r.total; got = r.days; estimated = r.estimated;
      } else throw new Error('보고서 파일이 비어 있습니다.');
      setBusy('분석하는 중…');
      const shown = await onLoaded();
      setMsg({ ok: true, text: `${from} ~ ${to} · ${got}일 · 광고비 합계 ${Math.round(total).toLocaleString('ko-KR')}원${estimated ? ' (일자 구분 없는 보고서라 기간에 나눠 넣었습니다)' : ''}`
        + (shown ? ' — 아래에 분석 결과가 나왔습니다. 정산AI 순이익에도 반영됩니다.' : ' — 광고비는 반영됐지만 분석할 행이 없습니다.') });
    } catch (e: any) {
      setMsg({ ok: false, text: e?.message || '가져오지 못했습니다.' });
    } finally {
      setBusy(null);
    }
  };

  // 자동 새로 받기: 켜 두었고, 준비가 됐고, 보고서가 없거나 오래됐으면 화면을 열 때 한 번 받는다
  useEffect(() => {
    if (COUPANG_AUTO_PAUSED || !auto || autoRan.current || !ext || adsOn !== true || busy) return;
    const age = meta ? Date.now() - new Date(meta.savedAt).getTime() : Infinity;
    if (age < STALE_MS) return;
    autoRan.current = true;
    void fetchNow();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, ext, adsOn, meta]);

  const ready = Boolean(ext) && adsOn === true;
  const Step = ({ ok, children }: { ok: boolean; children: React.ReactNode }) => (
    <li className={`flex items-start gap-2 text-[12.5px] leading-relaxed ${ok ? 'text-ink-2' : 'text-ink'}`}>
      {ok ? <CheckCircle2 className="mt-[2px] h-4 w-4 shrink-0 text-positive" /> : <Circle className="mt-[2px] h-4 w-4 shrink-0 text-ink-3" />}
      <span>{children}</span>
    </li>
  );

  // 쿠팡 정책으로 광고센터를 대신 읽는 길을 멈췄다 — 회원이 직접 받은 보고서 파일을 올려 분석한다
  if (COUPANG_AUTO_PAUSED) {
    return (
      <div className="mb-8 rounded-panel border border-accent/40 bg-paper p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">광고 보고서 파일을 올려 분석</h2>
            <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">
              쿠팡이 12월 4일부터 프로그램이 쿠팡 화면을 대신 읽는 것을 금지해, 버튼으로 가져오던 방식을 멈췄습니다.
              광고센터에서 보고서를 직접 내려받아 올리면 아래에 분석이 나오고 정산AI 순이익에도 반영됩니다.
            </p>
          </div>
          {meta && (
            <div className="shrink-0 rounded-control border border-line bg-paper-2 px-3 py-2 text-right">
              <p className="text-[11px] text-ink-3">지금 보고 있는 보고서</p>
              <p className="text-[12.5px] font-semibold text-ink">{meta.from} ~ {meta.to}</p>
              <p className="text-[11px] text-ink-3">{sinceText(meta.savedAt)} 올림</p>
            </div>
          )}
        </div>
        <div className="mt-4"><AdReportUpload onSaved={onLoaded} /></div>
        {error && <p className="mt-2 text-[12.5px] font-medium text-critical">{error}</p>}
      </div>
    );
  }

  return (
    <div className="mb-8 space-y-3">
      <div className="rounded-panel border border-accent/40 bg-paper p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">광고센터에서 가져와 바로 분석</h2>
            <p className="mt-1 text-[12.5px] text-ink-2">파일을 내려받지 않습니다. 버튼을 누르면 내 크롬이 광고센터 보고서를 받아 와 아래에 분석까지 보여 줍니다.</p>
          </div>
          {meta && (
            <div className="shrink-0 rounded-control border border-line bg-paper-2 px-3 py-2 text-right">
              <p className="text-[11px] text-ink-3">지금 보고 있는 보고서</p>
              <p className="text-[12.5px] font-semibold text-ink">{meta.from} ~ {meta.to}</p>
              <p className="text-[11px] text-ink-3">{sinceText(meta.savedAt)} 가져옴</p>
            </div>
          )}
        </div>

        {/* 준비 상태 — 안 된 것만 눈에 띄게 */}
        {ext !== undefined && !ready && (
          <ul className="mt-4 space-y-1.5 rounded-control border border-caution/35 bg-caution-soft px-3.5 py-3">
            <Step ok={Boolean(ext)}>
              {ext ? <>확장프로그램(쇼크트리AI {ext}) 설치됨</> : <>
                <ExtInstallButton className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"><Download className="h-3.5 w-3.5" />쇼크트리AI 확장프로그램 설치하기</ExtInstallButton>
                <span className="text-ink-2"> — 설치한 뒤 이 화면을 새로고침하세요.</span>
              </>}
            </Step>
            <Step ok={adsOn === true}>
              {adsOn === true ? '광고센터 로그인됨' : <>
                같은 크롬에서 <a href={ADS_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-accent hover:underline">광고센터 열기 <ExternalLink className="h-3 w-3" /></a>
                <span className="text-ink-2"> — 로그인한 탭을 열어 두면 몇 초 안에 여기가 바뀝니다.</span>
              </>}
            </Step>
          </ul>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="inline-flex overflow-hidden rounded-control border border-line text-[12.5px]">
            {DAY_CHOICES.map(d => (
              <button key={d} type="button" onClick={() => setDays(d)} disabled={!!busy}
                className={`px-3 py-2 font-semibold ${days === d ? 'bg-accent text-white' : 'bg-paper text-ink-2 hover:text-ink'}`}>최근 {d}일</button>
            ))}
          </div>
          <button type="button" onClick={() => void fetchNow()} disabled={!!busy || !ext}
            className="inline-flex items-center gap-2 rounded-control bg-accent px-5 py-2.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : meta ? <RefreshCw className="h-4 w-4" /> : <Zap className="h-4 w-4" />}
            {busy ? '가져오는 중' : meta ? '새로 가져와 분석' : '가져와서 분석하기'}
          </button>
          <label className="ml-auto inline-flex items-center gap-1.5 text-[12px] text-ink-2" title="화면을 열 때 보고서가 없거나 하루 가까이 지났으면 자동으로 새로 받습니다">
            <input type="checkbox" checked={auto} onChange={e => { setAuto(e.target.checked); try { if (e.target.checked) localStorage.setItem(AUTO_KEY, '1'); else localStorage.removeItem(AUTO_KEY); } catch { /* 저장이 막힌 브라우저 */ } }} />
            열 때 자동으로 최신 보고서 받기
          </label>
        </div>
        {(busy || msg) && <p className={`mt-3 text-[12.5px] ${busy ? 'text-ink-2' : msg?.ok ? 'text-positive' : 'text-critical'}`}>{busy ?? msg?.text}</p>}
        {!busy && !msg && <p className="mt-3 text-[11.5px] text-ink-3">기간이 길수록 보고서가 만들어지는 데 오래 걸립니다(30일 기준 10~40초). 여러 번 받아도 같은 날짜는 덮어쓰므로 광고비가 두 번 잡히지 않습니다.</p>}
      </div>

      {/* 다른 방법 — 파일 올리기 · 즐겨찾기 */}
      <div className="rounded-panel border border-line bg-paper">
        <button type="button" onClick={() => setMore(v => !v)} className="flex w-full items-center justify-between px-5 py-3 text-left text-[12.5px] font-semibold text-ink-2 hover:text-ink">
          <span>다른 방법으로 넣기 — 보고서 파일 올리기 · 즐겨찾기 <span className="font-normal text-ink-3">(휴대폰이나 확장프로그램을 못 쓰는 브라우저)</span></span>
          <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${more ? 'rotate-180' : ''}`} />
        </button>
        {more && (
          <div className="space-y-4 border-t border-line p-5">
            <label className="flex h-28 w-full cursor-pointer flex-col items-center justify-center rounded-card border-2 border-dashed border-line-strong bg-paper transition-colors hover:bg-paper-2">
              <Upload className="mb-2 h-7 w-7 text-ink-3" />
              <p className="text-sm text-ink-2"><span className="font-semibold">광고 보고서 파일 올리기</span> (CSV · XLSX)</p>
              <input type="file" className="hidden" accept=".csv, .xlsx" onChange={onFile} />
            </label>
            <AdCenterConnect compact bookmarkOnly />
          </div>
        )}
        {(fileName || error) && (
          <div className="border-t border-line px-5 py-2.5">
            {fileName && <p className="text-[12.5px] font-medium text-positive">분석 중인 자료: {fileName}</p>}
            {error && <p className="text-[12.5px] font-medium text-critical">{error}</p>}
          </div>
        )}
      </div>
    </div>
  );
}
