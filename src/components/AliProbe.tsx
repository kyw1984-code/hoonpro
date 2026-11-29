/**
 * 1688 연결 진단 — 주소에 ?ali-probe=1 을 붙여 열면 뜬다 (운영자가 한 번 돌려 보는 용도).
 *
 * 확장프로그램이 1688 탭을 열고, 사람이 이미지 검색을 한 번 하는 동안 1688 화면이 부른 요청의
 * 주소·항목 이름·응답 생김새만 모아 서버 로그에 남긴다. 이 기록으로 "대표 이미지로 1688 유사 상품 찾기"를 만든다.
 */
import { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { coupangApi } from '../lib/coupang';
import { EXT_ALI_PROBE_MIN, EXT_INSTALL_LABEL, EXT_INSTALL_LINK, EXT_INSTALL_URL, extensionVersion, runAliProbeViaExtension, versionAtLeast } from '../lib/hoonproExt';

export function AliProbe({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const ext = extensionVersion();
  const ready = versionAtLeast(ext, EXT_ALI_PROBE_MIN);
  const run = async () => {
    if (busy) return;
    setBusy(true); setDone(null); setStep('1688 탭을 여는 중…');
    try {
      const got = await runAliProbeViaExtension(setStep);
      const saved = await coupangApi.extCapture({ kind: '1688', found: got.found, ext: ext ?? '', requests: got.requests });
      setDone(got.found
        ? `기록 ${saved.count}건을 남겼습니다. 이미지 검색 요청을 확인했습니다 — 이제 이 기록으로 기능을 만들 수 있습니다.`
        : `기록 ${saved.count}건을 남겼지만 이미지 검색 요청은 보이지 않았습니다. 1688에서 카메라 버튼으로 사진을 올려 결과 화면까지 간 뒤 다시 해 주세요.`);
    } catch (e: any) {
      setDone(e?.message || '진단하지 못했습니다.');
    } finally {
      setBusy(false); setStep('');
    }
  };
  return (
    <div className="fixed bottom-4 right-4 z-50 w-[min(420px,calc(100vw-2rem))] rounded-card border border-line-strong bg-paper p-4 shadow-xl">
      <div className="flex items-start justify-between gap-2">
        <p className="font-semibold text-ink">1688 연결 진단</p>
        <button type="button" onClick={onClose} aria-label="닫기" className="text-ink-3 hover:text-ink"><X className="h-4 w-4" /></button>
      </div>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-2">[진단 시작]을 누르면 1688이 새 탭으로 열립니다. 그 탭에서 검색창의 카메라 버튼으로 상품 사진을 올려 이미지 검색을 한 번 해 주세요. 그때 1688 화면이 부른 요청의 주소와 항목 이름만 기록합니다 (로그인 정보·사진·상품 내용은 기록하지 않습니다).</p>
      {!ready && <p className="mt-2 text-[12px] text-caution">확장프로그램 {EXT_ALI_PROBE_MIN} 이상이 필요합니다{ext ? ` (지금 ${ext})` : ' (설치되지 않음)'}. <a href={EXT_INSTALL_URL} {...EXT_INSTALL_LINK} className="underline">{EXT_INSTALL_LABEL}</a></p>}
      {step && <p className="mt-2 inline-flex items-center gap-1 text-[12px] text-accent"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {step}</p>}
      {done && <p className="mt-2 text-[12px] text-ink">{done}</p>}
      <button type="button" onClick={() => void run()} disabled={busy || !ready} className="mt-3 rounded-control bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-60">진단 시작</button>
    </div>
  );
}
