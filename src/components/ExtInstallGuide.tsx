/**
 * 확장프로그램 설치 안내 창 — 그림과 함께 한 단계씩.
 *
 * 웹스토어가 최신 버전이 될 때까지는 파일을 받아 직접 설치해야 한다. 글로만 적은
 * "개발자 모드 → 압축해제된 확장 프로그램 로드"는 처음 보는 사람에게 어디를 누르라는
 * 건지 전해지지 않는다. 크롬 화면의 그 자리를 그려서 보여준다.
 *
 * 설치 버튼은 여러 곳(소싱AI 배너, 화면 위 표시등, 안내 문구)에 있지만 창은 하나다.
 * 버튼이 든 자리(예: 표시등 펼침)가 닫혀도 창이 같이 사라지지 않게, 버튼은 신호만
 * 보내고 창은 App 바로 아래에 둔 Host가 띄운다.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, Download, FolderOpen, RefreshCw, X } from 'lucide-react';
import { ModalPortal } from './ModalPortal';
import { ADS_URL, EXT_FILE_VERSION, EXT_INSTALL_URL, EXT_STORE_URL, EXT_VIA_STORE, SHOP_URL, WING_URL } from '../lib/hoonproExt';

const OPEN_EVENT = 'hoonpro-ext-install-open';
const EXT_PAGE = 'chrome://extensions';

/**
 * 설치 버튼 — 설치 안내 창을 연다. 스토어 설치여도 창을 거친다: [Chrome에 추가]만 누르고 끝내면
 * 쿠팡·윙에 로그인하고 새로고침해야 한다는 것을 모른 채 "안 된다"고 느낀다.
 */
export function ExtInstallButton({ className, children }: { className?: string; children: ReactNode }) {
  return <button type="button" className={className} onClick={() => window.dispatchEvent(new Event(OPEN_EVENT))}>{children}</button>;
}

/** 크롬 창 흉내 — 주소창과 그 아래 내용 */
function Browser({ address, children }: { address: string; children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-control border border-line bg-white text-[11px] text-slate-700 shadow-sm">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-100 px-2.5 py-1.5">
        <span className="flex gap-1"><i className="h-2 w-2 rounded-full bg-slate-300" /><i className="h-2 w-2 rounded-full bg-slate-300" /><i className="h-2 w-2 rounded-full bg-slate-300" /></span>
        <span className="flex-1 truncate rounded-full bg-white px-2.5 py-0.5 font-mono text-[10.5px] text-slate-600 ring-1 ring-slate-200">{address}</span>
      </div>
      <div className="p-3">{children}</div>
    </div>
  );
}
/** "여기를 누르세요" 표시 */
const Here = ({ children }: { children: ReactNode }) => (
  <span className="relative inline-flex rounded-md ring-2 ring-critical ring-offset-2 ring-offset-white">{children}
    <span className="absolute -right-2 -top-2.5 rounded-full bg-critical px-1.5 py-px text-[9px] font-bold text-white">여기</span>
  </span>
);

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-[13px] font-bold text-white">{n}</span>
      <div className="min-w-0 flex-1 pb-1">
        <p className="mb-2 pt-1 text-[13.5px] font-semibold text-ink">{title}</p>
        {children}
      </div>
    </li>
  );
}

export function ExtInstallGuideHost() {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const on = () => setOpen(true);
    window.addEventListener(OPEN_EVENT, on);
    return () => window.removeEventListener(OPEN_EVENT, on);
  }, []);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);
  if (!open) return null;

  const copy = () => { void navigator.clipboard.writeText(EXT_PAGE).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2500); }).catch(() => { /* 복사가 막힌 브라우저 — 주소는 화면에 보인다 */ }); };
  const hint = 'text-[12px] leading-relaxed text-ink-2';

  return (
    <ModalPortal>
      <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/45 p-3 sm:p-6" onMouseDown={e => { if (e.target === e.currentTarget) setOpen(false); }}>
        <div role="dialog" aria-modal="true" aria-label="확장프로그램 설치 방법" className="my-auto w-full max-w-[560px] rounded-panel border border-line bg-paper shadow-overlay">
          <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <h2 className="text-[16px] font-bold text-ink">쇼크트리AI 확장프로그램 설치</h2>
              <p className="mt-0.5 text-[12px] text-ink-3">처음 한 번만 하면 됩니다 · {EXT_VIA_STORE ? '1분' : '2분'} 정도 걸립니다 · 크롬(PC)에서만 됩니다</p>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="닫기" className="rounded-control p-1.5 text-ink-3 hover:bg-paper-2 hover:text-ink"><X className="h-4 w-4" /></button>
          </div>

          <ol className="space-y-5 px-5 py-5">
            {EXT_VIA_STORE ? (
              <Step n={1} title="크롬 웹스토어에서 [Chrome에 추가]를 누릅니다">
                <a href={EXT_STORE_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 rounded-control bg-accent px-4 py-2.5 text-[13px] font-bold text-white hover:bg-accent-hover">
                  <Download className="h-4 w-4" />크롬 웹스토어 열기
                </a>
                <div className="mt-3">
                  <Browser address="chromewebstore.google.com › 쇼크트리AI">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[13px] font-semibold text-slate-800">쇼크트리AI</span>
                      <Here><span className="rounded-full bg-blue-600 px-3 py-1.5 font-medium text-white">Chrome에 추가</span></Here>
                    </div>
                  </Browser>
                </div>
                <p className={`mt-2 ${hint}`}>새 탭으로 스토어가 열립니다. 오른쪽 위 파란 <b className="text-ink">[Chrome에 추가]</b>를 누르고, 확인 창에서 <b className="text-ink">[확장 프로그램 추가]</b>를 누르면 설치가 끝납니다. 설치한 뒤 이 탭으로 돌아오세요.</p>
              </Step>
            ) : (<>
            <Step n={1} title="파일을 내려받습니다">
              <a href={EXT_INSTALL_URL} download className="inline-flex items-center gap-2 rounded-control bg-accent px-4 py-2.5 text-[13px] font-bold text-white hover:bg-accent-hover">
                <Download className="h-4 w-4" />확장프로그램 파일 받기
              </a>
              <p className={`mt-2 ${hint}`}><b className="text-ink">hoonpro-extension.zip</b> 파일이 다운로드 폴더에 저장됩니다. (버전 {EXT_FILE_VERSION})</p>
            </Step>

            <Step n={2} title="받은 파일의 압축을 풉니다">
              <div className="flex items-center gap-3 rounded-control border border-line bg-paper-2 px-3 py-2.5">
                <FolderOpen className="h-8 w-8 shrink-0 text-caution" />
                <p className={hint}>
                  <b className="text-ink">윈도우</b>: 파일을 마우스 오른쪽 버튼으로 누르고 <b className="text-ink">[압축 풀기]</b><br />
                  <b className="text-ink">맥</b>: 파일을 두 번 누르면 풀립니다
                </p>
              </div>
              <p className={`mt-2 ${hint}`}>풀면 <b className="text-ink">hoonpro-extension</b> 폴더가 생깁니다. 이 폴더는 지우지 말고 그대로 두세요.</p>
            </Step>

            <Step n={3} title="크롬의 확장프로그램 화면을 엽니다">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <code className="rounded-control border border-line bg-paper-2 px-3 py-2 font-mono text-[13px] font-semibold text-ink">{EXT_PAGE}</code>
                <button type="button" onClick={copy} className="inline-flex items-center gap-1.5 rounded-control border border-accent bg-accent-soft px-3 py-2 text-[12.5px] font-semibold text-accent hover:bg-accent hover:text-white">
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? '복사됐습니다' : '주소 복사'}
                </button>
              </div>
              <p className={hint}>[주소 복사]를 누른 뒤, <b className="text-ink">새 탭</b>을 열어 주소창에 <b className="text-ink">붙여넣고(Ctrl+V) Enter</b>를 누르세요. (이 주소는 눌러서 바로 열 수 없게 크롬이 막아 두었습니다)</p>
            </Step>

            <Step n={4} title="오른쪽 위 [개발자 모드]를 켭니다">
              <Browser address={EXT_PAGE}>
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-slate-800">확장 프로그램</span>
                  <Here>
                    <span className="flex items-center gap-2 px-1.5 py-1">
                      <span className="text-slate-700">개발자 모드</span>
                      <span className="relative h-3.5 w-7 rounded-full bg-blue-300"><i className="absolute -top-[3px] right-0 h-5 w-5 rounded-full bg-blue-600 shadow" /></span>
                    </span>
                  </Here>
                </div>
              </Browser>
              <p className={`mt-2 ${hint}`}>스위치가 파랗게 켜지면 왼쪽 위에 버튼 세 개가 새로 나타납니다.</p>
            </Step>

            <Step n={5} title="[압축해제된 확장 프로그램을 로드합니다]를 누르고 폴더를 고릅니다">
              <Browser address={EXT_PAGE}>
                <div className="flex flex-wrap items-center gap-2">
                  <Here><span className="rounded border border-blue-500 px-2 py-1 font-medium text-blue-600">압축해제된 확장 프로그램을 로드합니다</span></Here>
                  <span className="rounded border border-slate-300 px-2 py-1 text-slate-400">확장 프로그램 압축</span>
                  <span className="rounded border border-slate-300 px-2 py-1 text-slate-400">업데이트</span>
                </div>
              </Browser>
              <p className={`mt-2 ${hint}`}>폴더를 고르는 창이 뜨면 2번에서 생긴 <b className="text-ink">hoonpro-extension</b> 폴더를 한 번 눌러 고르고 <b className="text-ink">[폴더 선택]</b>을 누르세요. 목록에 <b className="text-ink">쇼크트리AI</b>가 보이면 설치된 것입니다.</p>
            </Step>

            </>)}

            <Step n={EXT_VIA_STORE ? 2 : 6} title="쿠팡 · 쿠팡윙 · 광고센터를 열어 두고, 이 화면을 새로고침합니다">
              <div className="flex flex-wrap items-center gap-2">
                <a href={SHOP_URL} target="_blank" rel="noopener noreferrer" className="rounded-control border border-line px-3 py-2 text-[12.5px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">쿠팡 열기</a>
                <a href={WING_URL} target="_blank" rel="noopener noreferrer" className="rounded-control border border-line px-3 py-2 text-[12.5px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">쿠팡윙 열기</a>
                <a href={ADS_URL} target="_blank" rel="noopener noreferrer" className="rounded-control border border-line px-3 py-2 text-[12.5px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">광고센터 열기</a>
                <button type="button" onClick={() => window.location.reload()} className="inline-flex items-center gap-1.5 rounded-control bg-ink px-3 py-2 text-[12.5px] font-semibold text-paper hover:opacity-90">
                  <RefreshCw className="h-3.5 w-3.5" />설치했어요 — 새로고침
                </button>
              </div>
              <p className={`mt-2 flex flex-wrap items-center gap-x-1.5 ${hint}`}>
                화면 위 표시등이
                <span className="inline-flex items-center gap-2 rounded-full border border-line px-2 py-0.5 text-[11px]">
                  <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-positive" />확장프로그램</span>
                  <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-positive" />쿠팡</span>
                  <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-positive" />쿠팡윙</span>
                  <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-full bg-positive" />광고센터</span>
                </span>
                처럼 모두 초록이면 끝입니다.
              </p>
            </Step>
          </ol>

          {EXT_VIA_STORE ? (
            <div className="rounded-b-panel border-t border-line bg-paper-2 px-5 py-3">
              <p className="text-[11.5px] leading-relaxed text-ink-3">
                예전에 파일(zip)로 설치하셨다면 <b className="text-ink-2">{EXT_PAGE}</b> 화면에서 그 확장프로그램을 <b className="text-ink-2">삭제</b>한 뒤 스토어에서 다시 설치해 주세요. 스토어로 설치하면 새 버전이 자동으로 반영됩니다. 1688 찾기를 쓰려면 같은 크롬에서 1688(www.1688.com)에도 로그인해 두세요.
              </p>
            </div>
          ) : (
          <div className="rounded-b-panel border-t border-line bg-paper-2 px-5 py-3">
              <p className="text-[11.5px] leading-relaxed text-ink-3">
                크롬을 켤 때 "개발자 모드 확장 프로그램 사용 중지" 안내가 뜨면 <b className="text-ink-2">닫기(✕)</b>만 누르세요. [사용 중지]를 누르면 확장프로그램이 꺼집니다. 크롬 웹스토어 버전이 준비되면 이 과정 없이 버튼 하나로 설치됩니다.
              </p>
            </div>
          )}
        </div>
      </div>
    </ModalPortal>
  );
}
