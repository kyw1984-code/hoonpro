/**
 * 태그AI — 상품명을 넣으면 쿠팡 검색어(태그) 30개를 만들어 준다.
 *
 * 상품등록AI 안에 있던 태그 채우기를 따로 뺐다. 등록 화면을 거치지 않고 태그만
 * 필요할 때가 많다. 쿠팡 자동완성(실제 소비자가 치는 조합)을 먼저 채우고, 모자라면
 * 네이버 검색량이 많은 연관 키워드로 보충한다.
 */
import { useState } from 'react';
import { Check, Copy, Loader2, Sparkles, Tags, X } from 'lucide-react';
import { coupangApi } from '../../lib/coupang';
import { coupangTagsFromName, seedsFrom } from '../../lib/tagSuggest';

const WANT = 30;

export function TagAI() {
  const [name, setName] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const run = async () => {
    if (busy) return;
    const { seeds, cores } = seedsFrom(name);
    if (seeds.length === 0) { setNote({ ok: false, text: '상품명을 두 글자 이상 적어주세요.' }); return; }
    setBusy(true); setNote(null);
    try {
      // 확장프로그램이 있으면 열려 있는 쿠팡 탭에서 자동완성을 직접 읽는다 — 쿠팡 것만 30개.
      const got = await coupangTagsFromName(name, WANT);
      if (got.tags) {
        const tags = got.tags;
        setTags(tags);
        setNote({ ok: true, text: `${tags.length}개 · 쿠팡 자동완성 ${got.fromCoupang}개${got.filled > 0 ? ` + 상품명 단어 조합 ${got.filled}개` : ''} (검색한 말: ${seeds.join(', ')})`
          + (got.filtered ? ` · 상품과 관계없는 검색어 ${got.removed}개는 뺐습니다` : ' · 관계없는 검색어를 거르지 못해 그대로 보여드립니다')
          + (tags.length < WANT ? ` · 상품명이 짧아 ${tags.length}개까지만 만들었습니다` : '') });
        return;
      }
      const why = got.why;

      const r = await coupangApi.listingTagSuggest({ seeds, cores, limit: WANT }, 'tag', why);
      setTags(r.tags);
      setNote(r.tags.length === 0
        ? { ok: false, text: '이 상품명으로는 연관 검색어를 찾지 못했습니다. 상품의 종류가 드러나는 말을 넣어 보세요. (예: 남성 라운드 니트)' }
        : { ok: r.sources.coupang > 0, text: `${r.tags.length}개 · 쿠팡 자동완성 ${r.sources.coupang}개${r.sources.naver ? ` + 네이버 연관 검색어 ${r.sources.naver}개` : ''} (검색한 말: ${r.seeds.join(', ')})`
          + (r.sources.coupang === 0 ? ' — 쿠팡 자동완성을 읽지 못해 네이버 검색어로 채웠습니다. 쇼크트리AI 확장프로그램(최신)을 설치하고 쿠팡 탭을 하나 열어 두면 쿠팡 자동완성만으로 채워집니다.' : '') });
    } catch (e: any) {
      setNote({ ok: false, text: e?.message || '태그를 가져오지 못했습니다.' });
    } finally {
      setBusy(false);
    }
  };
  const copy = (text: string, key: string) => {
    void navigator.clipboard.writeText(text).then(() => { setCopied(key); setTimeout(() => setCopied(null), 1800); }).catch(() => { /* 복사가 막힌 브라우저 */ });
  };

  return (
    <div className="mx-auto w-full max-w-[860px] px-4 sm:px-6">
      <div className="mb-5 flex items-center gap-2.5">
        <span className="flex h-9 w-9 items-center justify-center rounded-card bg-accent text-white"><Tags className="h-[18px] w-[18px]" /></span>
        <div>
          <h1 className="text-[18px] font-bold text-ink">태그AI</h1>
          <p className="text-[12.5px] text-ink-3">상품명을 넣으면 쿠팡 검색어(태그) {WANT}개를 만들어 드립니다.</p>
        </div>
      </div>

      <form onSubmit={e => { e.preventDefault(); void run(); }} className="rounded-panel border-2 border-accent bg-paper p-3">
        <div className="flex flex-col gap-2 sm:flex-row">
          <input value={name} onChange={e => setName(e.target.value)} maxLength={100} autoFocus
            placeholder="상품명 입력 (예: 남성 라운드 니트 긴팔 스웨터)"
            className="min-w-0 flex-1 rounded-control border border-line bg-paper px-4 py-3 text-[14px] text-ink outline-none focus:border-accent" />
          <button type="submit" disabled={busy || !name.trim()}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-control bg-accent px-5 py-3 text-[14px] font-bold text-white hover:bg-accent-hover disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {busy ? '찾는 중' : `태그 ${WANT}개 만들기`}
          </button>
        </div>
      </form>
      {note && <p className={`mt-2.5 text-[12.5px] ${note.ok ? 'text-ink-2' : 'text-critical'}`}>{note.text}</p>}

      {tags.length > 0 && (
        <div className="mt-5 rounded-panel border border-line bg-paper p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <p className="text-[13.5px] font-semibold text-ink">태그 <span className="text-accent">{tags.length}개</span></p>
            <span className="text-[11.5px] text-ink-3">누르면 하나씩 복사 · ✕로 빼기</span>
            <button type="button" onClick={() => copy(tags.join(', '), 'all')}
              className="ml-auto inline-flex items-center gap-1.5 rounded-control bg-ink px-3.5 py-2 text-[12.5px] font-semibold text-paper hover:opacity-90">
              {copied === 'all' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied === 'all' ? '복사됐습니다' : '전체 복사 (쉼표로 구분)'}
            </button>
          </div>
          <ul className="flex flex-wrap gap-2">
            {tags.map((t, i) => (
              <li key={t} className={`inline-flex items-center overflow-hidden rounded-full border text-[13px] ${copied === t ? 'border-positive bg-positive-soft text-positive' : 'border-line bg-paper-2 text-ink'}`}>
                <button type="button" onClick={() => copy(t, t)} title="누르면 복사됩니다" className="py-1.5 pl-3 pr-1.5 hover:text-accent">
                  <span className="mr-1.5 text-[10.5px] tabular-nums text-ink-3">{i + 1}</span>{t}
                </button>
                <button type="button" onClick={() => setTags(list => list.filter(x => x !== t))} aria-label={`${t} 빼기`} className="py-1.5 pl-1 pr-2.5 text-ink-3 hover:text-critical">
                  <X className="h-3 w-3" />
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-3.5 text-[11.5px] leading-relaxed text-ink-3">
            쿠팡 상품 등록의 검색어 칸에는 20개까지 들어갑니다. 내 상품과 맞지 않는 태그는 ✕로 뺀 뒤 복사하세요. 다른 브랜드 이름이 들어간 태그는 쓰지 마세요.
          </p>
        </div>
      )}
    </div>
  );
}
