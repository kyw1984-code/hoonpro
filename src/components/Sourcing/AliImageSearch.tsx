/**
 * 사진으로 1688 상품 찾기.
 *
 * 소싱AI의 상품 사진에 마우스를 올리면 돋보기가 뜨고, 누르면 확장프로그램이 내 크롬으로 1688에
 * 그 사진을 물어 같은·비슷한 상품을 여러 업체 것으로 보여 준다. 중계 서버를 거치지 않는다.
 */
import { useEffect, useState } from 'react';
import { Bookmark, BookmarkCheck, ExternalLink, Loader2, Search, X } from 'lucide-react';
import { coupangApi, type AliSavedItem } from '../../lib/coupang';
import { EXT_ALI_SEARCH_MIN, EXT_INSTALL_LABEL, EXT_INSTALL_LINK, EXT_INSTALL_URL, aliSearchHold, extensionVersion, runAliImageSearchViaExtension, versionAtLeast, type AliItem } from '../../lib/hoonproExt';

const EVENT = 'hoonpro-ali-search';
const SAVED_EVENT = 'hoonpro-ali-saved';

/** 저장한 1688 상품 창을 연다 (찾기를 하지 않고 목록만) */
export function openAliSaved(channel = ''): void { window.dispatchEvent(new CustomEvent(SAVED_EVENT + channel)); }
const RATE_KEY = 'hoonpro_cny_rate';

/** 사진으로 1688 찾기 창을 연다 — 돋보기와 [1688 찾기] 버튼이 같이 쓴다. id는 고른 가격을 돌려줄 상품 번호 */
export function openAliSearch(target: { image: string; name: string; price?: number; id?: string }, channel = ''): void {
  if (target.image) window.dispatchEvent(new CustomEvent(EVENT + channel, { detail: target }));
}

/** 상품 사진 위에 얹는 돋보기 버튼. 부모(a·div)에 `relative group/ali`가 있어야 한다 */
export function AliFindButton({ image, name, price, id }: { image: string; name: string; price?: number; id?: string }) {
  if (!image) return null;
  return (
    <button type="button" title="이 사진으로 1688에서 같은 상품 찾기" aria-label="1688에서 같은 상품 찾기"
      onClick={e => { e.preventDefault(); e.stopPropagation(); openAliSearch({ image, name, price, id }); }}
      className="absolute bottom-0.5 right-0.5 z-10 flex h-6 w-6 items-center justify-center rounded-full bg-accent text-white opacity-0 shadow transition-opacity hover:scale-110 focus:opacity-100 group-hover/ali:opacity-100 [@media(hover:none)]:opacity-90">
      <Search className="h-3.5 w-3.5" />
    </button>
  );
}

interface Target { image: string; name: string; price?: number; id?: string }
type Sort = 'similar' | 'price' | 'sold';
/** '3882' · '1万+' · '2.5万' 같은 판매량 표기를 숫자로 */
const soldNumber = (v: string): number => { const m = String(v || '').match(/([\d.]+)\s*(万)?/); return m ? parseFloat(m[1]) * (m[2] ? 10000 : 1) : 0; };

/** 결과 창 — 화면에 한 번만 둔다 */
/**
 * onPick: 결과에서 상품 하나를 골랐을 때 (위안 가격, 원화 환산). 주면 카드마다 [pickLabel] 버튼이 뜬다.
 */
export function AliSearchHost({ onPick, pickLabel = '원가로 넣기', channel = '' }: { onPick?: (target: Target, item: AliItem, cny: number, krw: number) => void; pickLabel?: string; /** 같은 화면에 창이 둘일 때 서로 섞이지 않게 나누는 이름 */ channel?: string } = {}) {
  const [sort, setSort] = useState<Sort>('similar');
  const [onePerShop, setOnePerShop] = useState(false);
  const [ko, setKo] = useState<Record<string, string>>({});
  const [target, setTarget] = useState<Target | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState('');
  const [items, setItems] = useState<AliItem[]>([]);
  const [note, setNote] = useState<string | null>(null);
  // 저장한 1688 상품 — 창을 처음 열 때 한 번 불러온다. view가 'saved'면 찾은 결과 대신 저장 목록을 보여 준다
  const [saved, setSaved] = useState<AliSavedItem[] | null>(null);
  const [view, setView] = useState<'search' | 'saved'>('search');
  const [savedOpen, setSavedOpen] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const loadSaved = () => { if (saved === null) void coupangApi.aliSaved().then(r => setSaved(r.items)).catch(() => setSaved([])); };
  const savedIds = new Set((saved ?? []).map(x => x.offerId));
  const toggleSave = async (it: AliItem) => {
    setSaveNote(null);
    try {
      const cny = parseFloat(it.price);
      const r = savedIds.has(it.id)
        ? await coupangApi.aliSavedWrite({ op: 'remove', offerId: it.id })
        : await coupangApi.aliSavedWrite({ op: 'save', offerId: it.id, title: it.title, titleKo: ko[it.id] || '', image: it.image, priceCny: Number.isFinite(cny) ? cny : undefined, company: it.company, location: it.location, sold: it.sold, sourceName: target?.name, sourceImage: target?.image, sourcePrice: target?.price });
      setSaved(r.items);
    } catch (e: any) { setSaveNote(e?.message || '저장하지 못했습니다.'); }
  };
  const [rate, setRate] = useState(() => { try { return localStorage.getItem(RATE_KEY) || '200'; } catch { return '200'; } });

  const run = async (t: Target) => {
    setItems([]); setNote(null); setKo({});
    const ext = extensionVersion();
    if (!versionAtLeast(ext, EXT_ALI_SEARCH_MIN)) { setNote(`ext:${ext ?? ''}`); return; }
    const hold = aliSearchHold();
    if (hold) { setNote(hold); return; }
    setBusy(true); setStep('1688에서 사진으로 찾는 중…');
    try {
      // 쿠팡 썸네일은 작다(230px) — 같은 사진의 큰 판(492px)으로 물어야 잘 찾는다
      const big = t.image.replace(/\/thumbnails\/remote\/\d+x\d+(ex)?\//, '/thumbnails/remote/492x492ex/');
      const got = await runAliImageSearchViaExtension(big.startsWith('//') ? `https:${big}` : big, setStep);
      setItems(got.items);
      if (got.items.length === 0) setNote(got.message || '1688에서 결과를 읽지 못했습니다.');
      // 중국어 상품명을 한국어로 옮겨 아래에 붙인다 (못 옮겨도 결과는 그대로 보인다)
      else void coupangApi.aliTranslate(got.items.map(it => it.title)).then(r => { const m: Record<string, string> = {}; got.items.forEach((it, i) => { if (r.ko[i]) m[it.id] = r.ko[i]; }); setKo(m); }).catch(() => { /* 번역 없이 보여 준다 */ });
      // 1688은 화면을 자주 바꾼다 — 어떻게 읽었는지(값 없이 생김새만) 남겨 못 읽을 때 고친다
      void coupangApi.extCapture({ kind: `1688-search:${got.items.length}:${got.mode || 'fail'}:${got.reason}`.slice(0, 240), found: got.items.length > 0, ext: ext ?? '', requests: got.items.length > 0 ? got.diag.slice(0, 10) : got.diag }).catch(() => { /* 진단용 */ });
    } finally {
      setBusy(false); setStep('');
    }
  };

  useEffect(() => {
    const on = (e: Event) => { const d = (e as CustomEvent).detail as Target; if (d?.image) { setTarget(d); setView('search'); loadSaved(); void run(d); } };
    const onSaved = () => { setSavedOpen(true); setView('saved'); loadSaved(); };
    window.addEventListener(EVENT + channel, on);
    window.addEventListener(SAVED_EVENT + channel, onSaved);
    return () => { window.removeEventListener(EVENT + channel, on); window.removeEventListener(SAVED_EVENT + channel, onSaved); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!target && !savedOpen) return null;
  const close = () => { setTarget(null); setSavedOpen(false); setView('search'); };
  const fx = Number(rate) || 0;
  const needExt = note?.startsWith('ext:');
  // 보기 좋게 고른다: 정렬(닮은 순은 1688이 준 순서 그대로), 업체마다 하나씩
  let shown = items.map((it, i) => ({ it, i }));
  if (onePerShop) { const seen = new Set<string>(); shown = shown.filter(({ it }) => { const k = it.company || it.id; if (seen.has(k)) return false; seen.add(k); return true; }); }
  if (sort === 'price') shown = [...shown].sort((a, b) => (parseFloat(a.it.price) || Infinity) - (parseFloat(b.it.price) || Infinity) || a.i - b.i);
  if (sort === 'sold') shown = [...shown].sort((a, b) => soldNumber(b.it.sold) - soldNumber(a.it.sold) || a.i - b.i);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={() => !busy && close()}>
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col rounded-card border border-line-strong bg-paper shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-3 border-b border-line p-4">
          {target && view === 'search' ? (
            <>
              <img src={target.image} alt="" className="h-14 w-14 shrink-0 rounded-control border border-line bg-white object-cover" />
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-semibold uppercase tracking-widest text-accent">1688에서 같은 상품 찾기</p>
                <p className="truncate text-sm font-semibold text-ink" title={target.name}>{target.name}</p>
                {typeof target.price === 'number' && target.price > 0 && <p className="text-[12px] text-ink-3">쿠팡 판매가 {target.price.toLocaleString()}원</p>}
              </div>
            </>
          ) : (
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold uppercase tracking-widest text-accent">저장한 1688 상품</p>
              <p className="text-sm font-semibold text-ink">{saved === null ? '불러오는 중…' : `${saved.length}개`}</p>
            </div>
          )}
          {target && (
            <button type="button" onClick={() => setView(v => (v === 'saved' ? 'search' : 'saved'))} className="inline-flex shrink-0 items-center gap-1 rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">
              <Bookmark className="h-3.5 w-3.5" />{view === 'saved' ? '찾은 결과로' : `저장한 상품 ${saved?.length ?? 0}`}
            </button>
          )}
          <label className="hidden shrink-0 text-[11px] text-ink-3 sm:block">환율 (원/위안)
            <input inputMode="decimal" value={rate} onChange={e => { const v = e.target.value.replace(/[^\d.]/g, ''); setRate(v); try { localStorage.setItem(RATE_KEY, v); } catch { /* 저장이 막힌 브라우저 */ } }} className="mt-0.5 block w-20 rounded-control border border-line bg-paper-2 px-2 py-1 text-right text-sm text-ink" />
          </label>
          <button type="button" onClick={close} aria-label="닫기" className="shrink-0 text-ink-3 hover:text-ink"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-40 flex-1 overflow-y-auto p-4">
          {saveNote && <p className="mb-2 text-[12px] text-caution">{saveNote}</p>}
          {view === 'saved' && (
            saved === null ? <p className="py-12 text-center text-sm text-ink-2">불러오는 중…</p>
            : saved.length === 0 ? <p className="py-12 text-center text-sm text-ink-2">저장한 상품이 없습니다. 1688 찾기 결과에서 <b>저장</b>을 누르면 여기에 모입니다.</p>
            : (
              <ul className="grid gap-3 sm:grid-cols-2">
                {saved.map(x => (
                  <li key={x.id} className="flex gap-3 rounded-card border border-line bg-paper-2/60 p-2.5">
                    <a href={`https://detail.1688.com/offer/${x.offerId}.html`} target="_blank" rel="noopener noreferrer" className="shrink-0">
                      {x.image ? <img src={x.image} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-24 w-24 rounded-control bg-white object-cover" /> : <div className="h-24 w-24 rounded-control bg-paper-2" />}
                    </a>
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-sm font-semibold text-ink">{x.priceCny != null ? <>¥{x.priceCny.toLocaleString()} {fx > 0 && <span className="text-[12px] font-normal text-ink-2">≈ {Math.round(x.priceCny * fx).toLocaleString()}원</span>}</> : <span className="text-ink-3">가격은 1688에서 확인</span>}</p>
                      <p className="line-clamp-2 text-[12px] leading-snug text-ink" title={x.title}>{x.titleKo || x.title || '상품명 없음'}</p>
                      {(x.company || x.location) && <p className="truncate text-[11px] text-ink-3">{[x.company, x.location].filter(Boolean).join(' · ')}</p>}
                      {x.sourceName && <p className="truncate text-[11px] text-ink-3" title={x.sourceName}>쿠팡: {x.sourceName}{x.sourcePrice ? ` · ${x.sourcePrice.toLocaleString()}원` : ''}</p>}
                      <input defaultValue={x.memo} placeholder="메모 (예: 샘플 주문함)" maxLength={300}
                        onBlur={e => { const v = e.target.value.trim(); if (v !== x.memo) void coupangApi.aliSavedWrite({ op: 'memo', offerId: x.offerId, memo: v }).then(r => setSaved(r.items)).catch(() => setSaveNote('메모를 저장하지 못했습니다.')); }}
                        className="w-full rounded-control border border-line bg-paper px-2 py-1 text-[12px] text-ink outline-none focus:ring-2 focus:ring-accent" />
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                        <a href={`https://detail.1688.com/offer/${x.offerId}.html`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-semibold text-accent hover:underline">1688에서 보기 <ExternalLink className="h-3 w-3" /></a>
                        <button type="button" onClick={() => { void navigator.clipboard?.writeText(`https://detail.1688.com/offer/${x.offerId}.html`).then(() => setSaveNote('링크를 복사했습니다.')).catch(() => setSaveNote('복사하지 못했습니다.')); }} className="font-semibold text-ink-2 hover:text-ink">링크 복사</button>
                        <button type="button" onClick={() => void coupangApi.aliSavedWrite({ op: 'remove', offerId: x.offerId }).then(r => setSaved(r.items)).catch(() => setSaveNote('지우지 못했습니다.'))} className="font-semibold text-ink-3 hover:text-critical">삭제</button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )
          )}
          {view === 'search' && target && (<>
          {busy && <p className="flex items-center justify-center gap-2 py-12 text-sm text-ink-2"><Loader2 className="h-4 w-4 animate-spin" /> {step || '찾는 중…'}</p>}
          {!busy && needExt && (
            <div className="py-8 text-center text-sm text-ink-2">
              <p>쇼크트리AI 확장프로그램 {EXT_ALI_SEARCH_MIN} 이상이 필요합니다.</p>
              <a href={EXT_INSTALL_URL} {...EXT_INSTALL_LINK} className="mt-3 inline-block rounded-control bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90">{EXT_INSTALL_LABEL}</a>
            </div>
          )}
          {!busy && note && !needExt && (
            <div className="py-8 text-center text-sm text-ink-2">
              <p>{note}</p>
              <button type="button" onClick={() => void run(target)} className="mt-3 rounded-control border border-line px-4 py-2 text-[12px] font-semibold text-ink-2 hover:border-line-strong">다시 찾기</button>
            </div>
          )}
          {!busy && items.length > 0 && (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="inline-flex overflow-hidden rounded-control border border-line text-[12px]">
                  {([['similar', '닮은 순'], ['price', '가격 낮은 순'], ['sold', '판매 많은 순']] as const).map(([v, l]) => (
                    <button key={v} type="button" onClick={() => setSort(v)} className={`px-3 py-1.5 font-semibold ${sort === v ? 'bg-accent text-white' : 'bg-paper text-ink-2 hover:text-ink'}`}>{l}</button>
                  ))}
                </div>
                <label className="inline-flex items-center gap-1 text-[12px] text-ink-2"><input type="checkbox" checked={onePerShop} onChange={e => setOnePerShop(e.target.checked)} /> 업체마다 하나씩</label>
                <span className="text-[12px] text-ink-3">{shown.length}개</span>
              </div>
              <p className="mb-3 text-[12px] text-ink-3">1688이 이 사진과 닮았다고 본 상품입니다. 같은 상품인지는 사진·옵션을 직접 확인하세요. 원화는 환율만 곱한 값이고 배송비·관세는 들어 있지 않습니다.</p>
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
                {shown.map(({ it }) => {
                  const cny = parseFloat(it.price);
                  return (
                    <li key={it.id} className="overflow-hidden rounded-card border border-line bg-paper-2/60">
                      <a href={`https://detail.1688.com/offer/${it.id}.html`} target="_blank" rel="noopener noreferrer" className="block">
                        <img src={it.image} alt="" loading="lazy" referrerPolicy="no-referrer" className="aspect-square w-full bg-white object-cover" />
                        <div className="space-y-1 p-2.5">
                          <p className="text-sm font-semibold text-ink">{Number.isFinite(cny) ? <>¥{cny.toLocaleString()} {fx > 0 && <span className="text-[12px] font-normal text-ink-2">≈ {Math.round(cny * fx).toLocaleString()}원</span>}</> : <span className="text-ink-3">가격은 1688에서 확인</span>}</p>
                          {ko[it.id] && <p className="line-clamp-2 text-[12px] font-semibold leading-snug text-ink" title={ko[it.id]}>{ko[it.id]}</p>}
                          <p className={`line-clamp-2 leading-snug ${ko[it.id] ? 'text-[11px] text-ink-3' : 'text-[12px] text-ink-2'}`} title={it.title}>{it.title || '상품명 없음'}</p>
                          {(it.company || it.location) && <p className="truncate text-[11px] text-ink-3">{[it.company, it.location].filter(Boolean).join(' · ')}</p>}
                          {(it.sold || it.moq || it.years) && <p className="truncate text-[11px] text-ink-3">{[it.sold && `판매 ${it.sold}`, it.moq && `최소 ${it.moq}개`, it.years && `업력 ${it.years}년`].filter(Boolean).join(' · ')}</p>}
                          <p className="inline-flex items-center gap-1 text-[11px] font-semibold text-accent">1688에서 보기 <ExternalLink className="h-3 w-3" /></p>
                        </div>
                      </a>
                      <div className="mx-2.5 mb-2.5 flex gap-1.5">
                        <button type="button" onClick={() => void toggleSave(it)} title={savedIds.has(it.id) ? '저장한 상품에서 빼기' : '이 상품의 링크를 저장해 두기'}
                          className={`inline-flex shrink-0 items-center gap-1 rounded-control border px-2 py-1.5 text-[12px] font-semibold ${savedIds.has(it.id) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'}`}>
                          {savedIds.has(it.id) ? <BookmarkCheck className="h-3.5 w-3.5" /> : <Bookmark className="h-3.5 w-3.5" />}{savedIds.has(it.id) ? '저장됨' : '저장'}
                        </button>
                        {onPick && Number.isFinite(cny) && cny > 0 && (
                          <button type="button" onClick={() => { onPick(target, it, cny, Math.round(cny * fx)); close(); }}
                            className="min-w-0 flex-1 truncate rounded-control bg-accent px-2 py-1.5 text-[12px] font-semibold text-white hover:opacity-90">{pickLabel}</button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          </>)}
        </div>
      </div>
    </div>
  );
}
