/**
 * 윙 정산 진단 — 주소에 ?wing-probe=1 을 붙여 열면 뜬다 (운영자가 한 번 돌려 보는 용도).
 *
 * 확장프로그램이 윙 탭을 열고, 사람이 로켓그로스 정산·입출고비 화면을 여는 동안 윙 화면이 부른 요청의
 * 주소·항목 이름·응답 생김새만 모아 서버 로그에 남긴다. 이 기록으로 "입출고비 실제 청구액 가져오기"를 만든다.
 */
import { useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { coupangApi } from '../lib/coupang';
import { EXT_INSTALL_LABEL, EXT_INSTALL_LINK, EXT_INSTALL_URL, EXT_WING_PROBE_MIN, extensionVersion, runWingProbeViaExtension, versionAtLeast } from '../lib/hoonproExt';

export function WingProbe({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const [site, setSite] = useState<'wing' | 'ads'>('wing');
  const ext = extensionVersion();
  const ready = versionAtLeast(ext, EXT_WING_PROBE_MIN);
  const run = async () => {
    if (busy) return;
    setBusy(true); setDone(null); setStep('윙 탭을 여는 중…');
    try {
      const job = runWingProbeViaExtension(s => setStep(s), site);
      stopRef.current = job.stop;
      const got = await job.done;
      setStep('기록을 보내는 중…');
      // 서버 로그는 한 번에 많이 적으면 뒤쪽이 잘린다 — 60건씩 나눠 보낸다
      const saved = { count: 0 };
      for (let i = 0; i < got.requests.length || i === 0; i += 60) {
        const part = await coupangApi.extCapture({ kind: `${site === 'ads' ? 'ads-probe' : 'wing-settle'}:${i / 60 + 1}`, found: got.requests.length > 0, ext: ext ?? '', requests: got.requests.slice(i, i + 60) });
        saved.count += part.count;
        await new Promise(r => setTimeout(r, 400));
      }
      setDone(saved.count > 0
        ? `기록 ${saved.count}건을 남겼습니다. 이제 이 기록으로 기능을 만들 수 있습니다.`
        : '기록이 한 건도 없습니다. 윙에 로그인한 뒤 정산 화면을 열고 다시 해 주세요.');
    } catch (e: any) {
      setDone(e?.message || '진단하지 못했습니다.');
    } finally {
      stopRef.current = null;
      setBusy(false); setStep('');
    }
  };
  return (
    <div className="fixed bottom-4 right-4 z-50 w-[min(440px,calc(100vw-2rem))] rounded-card border border-line-strong bg-paper p-4 shadow-xl">
      <div className="flex items-start justify-between gap-2">
        <p className="font-semibold text-ink">윙 정산 진단</p>
        <button type="button" onClick={onClose} aria-label="닫기" className="text-ink-3 hover:text-ink"><X className="h-4 w-4" /></button>
      </div>
      <ol className="mt-1 list-decimal space-y-1 pl-4 text-[12px] leading-relaxed text-ink-2">
        <li>[진단 시작]을 누르면 쿠팡 윙이 새 탭으로 열립니다.</li>
        <li>윙에서 <b className="text-ink">로켓그로스 정산</b> 화면을 열어 기간을 고르고 조회합니다. 입출고비·배송비가 상품별(또는 주문별)로 보이는 화면까지 들어가 주세요. 반드시 <b className="text-ink">[조회]를 누르고</b>, 목록의 한 줄(상세)을 눌러 보고, <b className="text-ink">엑셀 다운로드</b>도 눌러 주세요 — 누른 것만 기록됩니다.</li>
        <li>이어서 <b className="text-ink">판매분석(옵션별 다운로드)</b>, <b className="text-ink">로켓그로스 재고</b>, <b className="text-ink">상품 목록(아이템위너)</b> 화면도 한 번씩 열어 주세요. 연 화면만 기능으로 만들 수 있습니다.</li>
        <li>이 탭으로 돌아와 <b className="text-ink">[기록 끝내기]</b>를 누릅니다 (10분이 지나면 저절로 끝납니다).</li>
      </ol>
      <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">윙 화면이 부른 요청의 주소와 항목 이름만 기록합니다. 로그인 정보·금액·상품명·주문번호는 기록하지 않습니다.</p>
      {!ready && <p className="mt-2 text-[12px] text-caution">확장프로그램 {EXT_WING_PROBE_MIN} 이상이 필요합니다{ext ? ` (지금 ${ext})` : ' (설치되지 않음)'}. <a href={EXT_INSTALL_URL} {...EXT_INSTALL_LINK} className="underline">{EXT_INSTALL_LABEL}</a></p>}
      {step && <p className="mt-2 inline-flex items-center gap-1 text-[12px] text-accent"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {step}</p>}
      {done && <p className="mt-2 text-[12px] text-ink">{done}</p>}
      <label className="mt-2 flex items-center gap-2 text-[12px] text-ink-2">열 사이트
        <select value={site} onChange={e => setSite(e.target.value as 'wing' | 'ads')} disabled={busy} className="rounded-control border border-line-strong bg-paper px-2 py-1 text-[12px] text-ink">
          <option value="wing">쿠팡 윙 (정산 · 판매분석 · 재고)</option>
          <option value="ads">광고센터 (보고서)</option>
        </select>
      </label>
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={() => void run()} disabled={busy || !ready} className="rounded-control bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-60">진단 시작</button>
        {busy && <button type="button" onClick={() => stopRef.current?.()} className="rounded-control border border-line-strong px-4 py-2 text-[12px] font-semibold text-ink hover:bg-paper-2">기록 끝내기</button>}
      </div>
    </div>
  );
}
