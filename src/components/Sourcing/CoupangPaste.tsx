/**
 * 쿠팡 화면 직접 가져오기 — 회원이 쿠팡에서 직접 연 화면을 복사해 붙여 넣는다.
 *
 * 쿠팡 AI 이용 정책(2026-12-04)으로 쇼크트리가 쿠팡 화면을 대신 읽을 수 없다 (src/lib/coupangPolicy.ts).
 * 사람이 직접 열어 본 화면을 직접 복사해 오는 것은 막힌 일이 아니다 — 쇼크트리는 쿠팡에 아무 요청도 보내지 않는다.
 * 여기서 여는 쿠팡 주소는 평범한 링크다 (회원이 눌러서 새 탭으로 연다).
 */
import { useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { ClipboardPaste, ExternalLink, FileUp, Loader2 } from 'lucide-react';
import { getToken } from '../../lib/auth';
import { COUPANG_AUTO_PAUSED } from '../../lib/coupangPolicy';
import { shrinkPastedHtml } from '../../lib/coupangManual';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
const MOD = isMac ? '⌘' : 'Ctrl';
/** 서버가 받는 크기(4.5MB)보다 조금 작게 */
const MAX_BYTES = 4_000_000;

const Key = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded border border-line-strong bg-paper px-1.5 py-0.5 font-mono text-[11.5px] text-ink">{children}</kbd>
);
const StepNo = ({ n }: { n: number }) => (
  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-white">{n}</span>
);

/** 쿠팡 검색 화면 주소 — 회원이 눌러 여는 평범한 링크 */
export const coupangSearchLink = (keyword: string) => `https://www.coupang.com/np/search?q=${encodeURIComponent(keyword)}`;

/**
 * 검색 결과 화면 붙여넣기.
 * onHtml은 서버에 보내고, 실패하면 까닭(글자)을 돌려준다. 성공하면 null.
 */
export function SearchPastePanel({ keyword, onHtml, title }: { keyword: string; onHtml: (html: string) => Promise<string | null>; title?: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const send = async (raw: string) => {
    if (busy) return;
    setErr(null);
    if (!raw || raw.length < 2000) { setErr(`복사된 내용이 거의 없습니다. 쿠팡 검색 결과 화면을 한 번 클릭한 뒤 ${MOD}+A → ${MOD}+C 로 전체를 복사해 주세요.`); return; }
    const html = shrinkPastedHtml(raw);
    if (new Blob([html]).size > MAX_BYTES) { setErr('내용이 너무 큽니다. 검색 결과 한 쪽만 복사해 주세요.'); return; }
    setBusy(true);
    try { setErr(await onHtml(html)); } catch (e: any) { setErr(e?.message || '보내지 못했습니다.'); } finally { setBusy(false); }
  };

  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    const html = e.clipboardData.getData('text/html');
    if (!html) { setErr('글자만 복사됐습니다. PC 크롬·엣지에서 쿠팡 검색 결과 화면 전체를 복사해 주세요. 안 되면 아래 [저장한 화면 파일 올리기]를 써 보세요.'); return; }
    void send(html);
  };
  // 버튼으로 붙여넣기 — 브라우저가 클립보드 읽기를 허락해야 한다. 안 되면 칸을 누르고 직접 붙여 넣으면 된다
  const pasteByButton = async () => {
    setErr(null);
    try {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        if (it.types.includes('text/html')) { void send(await (await it.getType('text/html')).text()); return; }
      }
      setErr('복사된 화면이 없습니다. 쿠팡 검색 결과 화면에서 전체를 복사한 뒤 다시 눌러 주세요.');
    } catch {
      setErr(`브라우저가 붙여넣기 버튼을 막았습니다. 아래 칸을 한 번 클릭한 뒤 ${MOD}+V 를 눌러 주세요.`);
    }
  };
  const onFile = async (f: File | null) => {
    if (!f) return;
    if (f.size > 30_000_000) { setErr('파일이 너무 큽니다.'); return; }
    void send(await f.text());
  };

  return (
    <div className="rounded-card border border-accent/40 bg-accent-soft p-4">
      <p className="text-[14px] font-semibold text-ink">{title ?? `"${keyword}" 쿠팡 검색 결과를 직접 가져와 분석하기`}</p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">
        쿠팡이 12월 4일부터 프로그램이 쿠팡 화면을 대신 읽는 것을 금지했습니다. 대신 <b className="text-ink">내가 쿠팡에서 직접 연 화면을 복사해 붙여 넣으면</b> 예전과 같은 분석을 볼 수 있습니다.
      </p>
      <ol className="mt-3 space-y-2.5 text-[13px] leading-relaxed text-ink">
        <li className="flex items-start gap-2"><StepNo n={1} />
          <span>
            <a href={coupangSearchLink(keyword)} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-control bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-white hover:bg-accent-hover">
              쿠팡에서 "{keyword}" 검색 열기 <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </span>
        </li>
        <li className="flex items-start gap-2"><StepNo n={2} />
          <span>열린 쿠팡 화면의 빈 곳을 한 번 클릭하고 <Key>{MOD}</Key>+<Key>A</Key> (전체 선택) → <Key>{MOD}</Key>+<Key>C</Key> (복사)</span>
        </li>
        <li className="flex items-start gap-2"><StepNo n={3} />
          <span>이 화면으로 돌아와 아래 칸을 클릭하고 <Key>{MOD}</Key>+<Key>V</Key> (붙여넣기)</span>
        </li>
      </ol>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <div tabIndex={0} onPaste={onPaste} role="textbox" aria-label="쿠팡 검색 결과 붙여넣기"
          className="flex min-h-[64px] flex-1 cursor-text items-center justify-center rounded-control border-2 border-dashed border-accent/50 bg-paper px-3 text-center text-[12.5px] text-ink-3 outline-none focus:border-accent focus:text-ink-2">
          {busy ? <span className="inline-flex items-center gap-2 text-ink-2"><Loader2 className="h-4 w-4 animate-spin text-accent" />붙여 넣은 화면을 분석하는 중…</span> : `여기를 클릭하고 ${MOD}+V`}
        </div>
        <button type="button" onClick={() => void pasteByButton()} disabled={busy}
          className="inline-flex items-center justify-center gap-1.5 rounded-control border border-line-strong bg-paper px-4 py-2 text-[12.5px] font-semibold text-ink hover:bg-paper-2 disabled:opacity-50">
          <ClipboardPaste className="h-4 w-4" />붙여넣기
        </button>
      </div>
      {err && <p className="mt-2 whitespace-pre-wrap text-[12.5px] font-medium text-critical">{err}</p>}
      <details className="mt-3">
        <summary className="cursor-pointer text-[11.5px] font-semibold text-ink-3 hover:text-ink-2">붙여넣기가 안 될 때 — 저장한 화면 파일 올리기</summary>
        <p className="mt-1.5 text-[12px] leading-relaxed text-ink-2">
          쿠팡 검색 결과 화면에서 <Key>{MOD}</Key>+<Key>S</Key> 로 화면을 저장한 뒤(.html), 그 파일을 올려 주세요.
        </p>
        <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
          className="mt-2 inline-flex items-center gap-1.5 rounded-control border border-line-strong bg-paper px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-paper-2 disabled:opacity-50">
          <FileUp className="h-3.5 w-3.5" />저장한 화면 파일 올리기 (.html)
        </button>
        <input ref={fileRef} type="file" accept=".html,.htm,text/html" hidden onChange={e => { void onFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
      </details>
      <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
        한 번에 화면에 보이는 한 쪽(보통 36개)을 분석합니다. 붙여 넣은 내용에서 상품 목록만 읽고 원문은 저장하지 않습니다. 쇼크트리는 쿠팡에 접속하지 않습니다.
      </p>
    </div>
  );
}

/** 상품번호나 주소에서 쿠팡 상품 화면 주소를 만든다 (회원이 눌러 여는 링크) */
const productLink = (product: string): string => {
  if (/^https?:\/\/(www\.|m\.)?coupang\.com\//i.test(product)) return product;
  const id = product.match(/\d{5,}/)?.[0];
  return id ? `https://www.coupang.com/vp/products/${id}` : 'https://www.coupang.com';
};

/** 리뷰 붙여넣기 — 복사한 리뷰 글을 보내 분석 결과를 받는다 */
export function ReviewPastePanel({ product, name, onResult }: { product: string; name?: string; onResult: (data: any) => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    if (busy) return;
    if (text.trim().length < 40) { setErr('리뷰를 복사해 붙여 넣어 주세요.'); return; }
    setBusy(true); setErr(null);
    try {
      const q = new URLSearchParams({ type: 'reviews', product });
      if (name?.trim()) q.set('name', name.trim().slice(0, 100));
      const res = await fetch(`/api/sourcing?${q.toString()}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken() ?? ''}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ manual: true, text: text.slice(0, 200_000) }),
      });
      const data = await res.json().catch(() => ({ error: '응답을 읽지 못했습니다.' }));
      if (!res.ok || (data.error && !data.summary)) { setErr(data.error || '분석하지 못했습니다.'); return; }
      if (typeof data.remaining === 'number') window.dispatchEvent(new CustomEvent('usage-updated', { detail: { remaining: data.remaining } }));
      setText('');
      onResult(data);
    } catch (e: any) {
      setErr(e?.message || '분석하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-card border border-accent/40 bg-accent-soft p-4">
      <p className="text-[14px] font-semibold text-ink">리뷰를 직접 가져와 분석하기</p>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">
        쿠팡이 12월 4일부터 프로그램이 쿠팡 화면을 대신 읽는 것을 금지했습니다. <b className="text-ink">쿠팡 상품 화면에서 리뷰를 직접 복사해 붙여 넣으면</b> 분석해 드립니다.
      </p>
      <ol className="mt-3 space-y-2.5 text-[13px] leading-relaxed text-ink">
        <li className="flex items-start gap-2"><StepNo n={1} />
          <span>
            <a href={productLink(product)} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-control bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-white hover:bg-accent-hover">
              쿠팡에서 이 상품 열기 <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </span>
        </li>
        <li className="flex items-start gap-2"><StepNo n={2} />
          <span>상품평(리뷰)까지 내려가 첫 리뷰부터 마지막 리뷰까지 마우스로 끌어 고르고 <Key>{MOD}</Key>+<Key>C</Key>. 다음 쪽 리뷰도 같은 방법으로 이어 붙이면 더 정확합니다.</span>
        </li>
        <li className="flex items-start gap-2"><StepNo n={3} /><span>아래 칸에 <Key>{MOD}</Key>+<Key>V</Key> 하고 [분석]을 누릅니다.</span></li>
      </ol>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={5} placeholder="복사한 리뷰를 여기에 붙여 넣으세요 (10건 이상이면 좋습니다)"
        className="mt-3 w-full rounded-control border border-line-strong bg-paper px-3 py-2 text-[13px] text-ink outline-none placeholder:text-ink-3 focus:border-accent" />
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void run()} disabled={busy || text.trim().length < 40}
          className="inline-flex items-center gap-1.5 rounded-control bg-accent px-5 py-2 text-[13px] font-semibold text-white hover:bg-accent-hover disabled:opacity-40">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}{busy ? '분석하는 중… (10~30초)' : '분석'}
        </button>
        <span className="text-[11.5px] text-ink-3">별점은 그림이라 복사되지 않습니다 — 글 내용으로 분석합니다. 원문은 저장하지 않습니다.</span>
      </div>
      {err && <p className="mt-2 text-[12.5px] font-medium text-critical">{err}</p>}
    </div>
  );
}

/**
 * 리뷰 분석 결과 아래에 붙이는 자리. 받아 둔 분석이 없어 멈춘 상태면 붙여넣기 칸을 바로 보여 주고,
 * 예전 분석을 보고 있으면 접어 둔다 (최신 리뷰로 다시 분석).
 */
export function ReviewPasteSlot({ data, product, name, onResult }: { data: any; product: string; name?: string; onResult: (data: any) => void }) {
  if (!COUPANG_AUTO_PAUSED || !product) return null;
  if (data?.paused) return <ReviewPastePanel product={product} name={name} onResult={onResult} />;
  if (!data || data.pending) return null;
  return (
    <details className="mt-4">
      <summary className="cursor-pointer text-[12.5px] font-semibold text-accent hover:underline">
        {data.error ? '리뷰를 직접 붙여 넣어 분석하기' : '최신 리뷰를 직접 붙여 넣어 다시 분석하기'}
      </summary>
      <div className="mt-2"><ReviewPastePanel product={product} name={name} onResult={onResult} /></div>
    </details>
  );
}
