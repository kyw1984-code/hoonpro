/**
 * 소싱AI 맨 위 — 확장프로그램을 먼저 설치해 달라는 안내.
 *
 * 클릭수·판매량·매출·랭킹은 모두 확장프로그램이 윙에서 가져온 값으로 채워진다.
 * 설치하지 않으면 그 칸이 비어 보이므로, 검색하기 전에 먼저 알린다.
 * 설치돼 있으면 아무것도 그리지 않는다.
 */
import { useEffect, useState } from 'react';
import { Download, Puzzle } from 'lucide-react';
import { EXT_STORE_URL, waitForExtension } from '../../lib/hoonproExt';

export function ExtInstallBanner() {
  // 확인이 끝나기 전에는 그리지 않는다 — 설치한 사람에게 잠깐 번쩍이지 않게
  const [installed, setInstalled] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () => void waitForExtension().then(v => { if (alive) setInstalled(!!v); });
    check();
    // 설치하고 이 탭으로 돌아왔을 때 다시 본다
    window.addEventListener('focus', check);
    return () => { alive = false; window.removeEventListener('focus', check); };
  }, []);
  if (installed !== false) return null;

  return (
    <div className="rounded-panel border-2 border-accent bg-accent-soft p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-card bg-accent text-white">
          <Puzzle className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-bold text-ink">먼저 확장프로그램을 설치해 주세요</p>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">
            <b className="text-ink">쇼크트리AI 확장프로그램</b>이 있어야 경쟁 상품의 <b className="text-ink">클릭수 · 판매량 · 전환율 · 매출</b>이 표시됩니다.
            설치한 뒤 같은 크롬에서 <b className="text-ink">쿠팡윙</b>에 로그인하고 이 화면을 새로고침하세요.
          </p>
        </div>
        <a href={EXT_STORE_URL} target="_blank" rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-control bg-accent px-5 py-3 text-[14px] font-bold text-white shadow-sm hover:bg-accent-hover">
          <Download className="h-4 w-4" />확장프로그램 설치하기
        </a>
      </div>
      <ol className="mt-3.5 flex flex-col gap-1.5 border-t border-accent/20 pt-3 text-[12px] text-ink-2 sm:flex-row sm:flex-wrap sm:gap-x-5">
        <li><b className="text-accent">1</b> 크롬 웹스토어에서 [Chrome에 추가]</li>
        <li><b className="text-accent">2</b> 같은 크롬에서 쿠팡윙 로그인</li>
        <li><b className="text-accent">3</b> 이 화면 새로고침 → 위쪽 표시등이 초록</li>
      </ol>
    </div>
  );
}
