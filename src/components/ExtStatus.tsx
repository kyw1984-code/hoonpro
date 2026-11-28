/**
 * 화면 위 연결 표시등 — 확장프로그램 / 쿠팡윙 / 광고센터.
 *
 * 윙 판매 데이터와 광고비는 사용자의 크롬에서 가져온다. 그러려면 확장프로그램이
 * 깔려 있고, 같은 크롬에서 윙과 광고센터에 로그인돼 있어야 한다. 셋 중 무엇이
 * 빠졌는지 버튼을 누르기 전에 보이게 한다. 회색 = 아직, 초록 = 준비됨.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { ExtInstallButton } from './ExtInstallGuide';
import { ADS_URL, SHOP_URL, WING_URL, getExtLoginStatus, waitForExtension } from '../lib/hoonproExt';

type State = { ext: string | null; wing: boolean | null; ads: boolean | null; shop: boolean | null };

export function ExtStatus() {
  const [st, setSt] = useState<State>({ ext: null, wing: null, ads: null, shop: null });
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const check = useCallback(async () => {
    setBusy(true);
    const ext = await waitForExtension(1200);
    const login = ext ? await getExtLoginStatus() : null;
    setSt({ ext, wing: login ? login.wing : null, ads: login ? login.ads : null, shop: login ? login.shop : null });
    setBusy(false);
  }, []);

  // 로그인은 다른 탭에서 한다 — 이 화면으로 돌아올 때마다 다시 본다
  useEffect(() => {
    void check();
    const onFocus = () => { if (document.visibilityState === 'visible') void check(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const t = setInterval(onFocus, 120_000);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); clearInterval(t); };
  }, [check]);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  // 옛 확장(1.1.3 이하)은 로그인 여부를 알려주지 못한다
  const oldExt = !!st.ext && st.wing === null;
  const items = [
    { key: 'ext', label: '확장프로그램', on: !!st.ext, href: '', action: '설치 방법',
      off: '쇼크트리AI 확장프로그램을 설치하세요. [설치 방법]을 누르면 그림으로 안내합니다.' },
    { key: 'shop', label: '쿠팡', on: st.shop === true, href: SHOP_URL, action: '쿠팡 열기',
      off: st.ext && st.shop === null ? '확장프로그램이 새 버전으로 바뀌면 표시됩니다.' : '같은 크롬에서 쿠팡(coupang.com)을 탭 하나로 열어 두세요. 쿠팡 분석과 리뷰 분석이 이 탭으로 빠르게 가져옵니다. 닫혀 있어도 분석은 됩니다 (조금 느립니다).' },
    { key: 'wing', label: '쿠팡윙', on: st.wing === true, href: WING_URL, action: '윙 열기',
      off: oldExt ? '확장프로그램이 새 버전으로 바뀌면 표시됩니다. 지금도 윙에 로그인돼 있으면 가져오기는 됩니다.' : '같은 크롬에서 쿠팡윙을 열고 로그인해 두세요. 윙 탭을 닫으면 회색으로 바뀝니다. 경쟁 상품 판매 데이터를 가져올 때 필요합니다.' },
    { key: 'ads', label: '광고센터', on: st.ads === true, href: ADS_URL, action: '광고센터 열기',
      off: oldExt ? '확장프로그램이 새 버전으로 바뀌면 표시됩니다. 지금도 광고센터에 로그인돼 있으면 가져오기는 됩니다.' : '같은 크롬에서 광고센터를 열고 로그인해 두세요. 광고센터 탭을 닫으면 회색으로 바뀝니다. 광고비 보고서를 가져올 때 필요합니다.' },
  ];
  const dot = (on: boolean) => <i className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${on ? 'bg-positive' : 'bg-ink-3/45'}`} />;
  const ready = items.filter(i => i.on).length;

  return (
    <div ref={box} className="relative">
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
        aria-label={`연결 상태: ${items.map(i => `${i.label} ${i.on ? '연결됨' : '연결 안 됨'}`).join(', ')}`}
        className="flex items-center gap-1.5 rounded-full border border-line bg-paper px-2.5 py-1.5 hover:border-line-strong md:gap-3 md:px-3">
        {items.map(i => (
          <span key={i.key} className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] font-medium text-ink-2" title={`${i.label}: ${i.on ? '연결됨' : '연결 안 됨'}`}>
            {dot(i.on)}<span className={`hidden md:inline ${i.on ? 'text-ink' : ''}`}>{i.label}</span>
          </span>
        ))}
      </button>
      {open && (
        <div className="fixed inset-x-3 top-[60px] z-30 md:absolute md:inset-x-auto md:left-0 md:top-full md:mt-2 md:w-[340px] rounded-panel border border-line bg-paper p-4 shadow-overlay">
          <div className="mb-1 flex items-center justify-between">
            <p className="text-[13px] font-semibold text-ink">데이터 가져오기 준비 <span className="font-normal text-ink-3">{ready} / {items.length}</span></p>
            <button type="button" onClick={() => void check()} disabled={busy} className="inline-flex items-center gap-1 text-[11.5px] font-medium text-ink-2 hover:text-ink disabled:opacity-50">
              <RefreshCw className={`h-3 w-3 ${busy ? 'animate-spin' : ''}`} />다시 확인
            </button>
          </div>
          <p className="mb-3 text-[11.5px] leading-relaxed text-ink-3">
            확장프로그램을 설치한 뒤, <b className="text-ink-2">같은 크롬</b>에서 쿠팡 · 쿠팡윙 · 광고센터를 열어 두세요 (윙과 광고센터는 로그인). 모두 초록이면 버튼 하나로 가져옵니다.
          </p>
          <ol className="space-y-2.5">
            {items.map((i, n) => (
              <li key={i.key} className="flex items-start gap-2.5">
                <span className="mt-1">{dot(i.on)}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-[12.5px] font-semibold text-ink">{n + 1}. {i.label} <span className={`ml-1 text-[11px] font-medium ${i.on ? 'text-positive' : 'text-ink-3'}`}>{i.on ? '연결됨' : '연결 안 됨'}</span></p>
                  {!i.on && <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-2">{i.off}</p>}
                </div>
                {!i.on && i.key === 'ext' && (
                  <ExtInstallButton className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-control bg-accent px-2.5 py-1.5 text-[11.5px] font-semibold text-white hover:bg-accent-hover">
                    설치 방법<ExternalLink className="h-3 w-3" />
                  </ExtInstallButton>
                )}
                {!i.on && i.key !== 'ext' && (
                  <a href={i.href} target="_blank" rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-control bg-accent px-2.5 py-1.5 text-[11.5px] font-semibold text-white hover:bg-accent-hover">
                    {i.action}<ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
