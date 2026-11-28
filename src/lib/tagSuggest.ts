/**
 * 상품명 → 쿠팡 검색어(태그). 태그AI와 상품등록AI가 같이 쓴다.
 *
 * 확장프로그램으로 열려 있는 쿠팡 탭에서 자동완성을 읽고, 상품과 관계없는 것을 거른 뒤,
 * 모자라면 상품명 단어 조합으로 채운다.
 */
import { coupangApi } from './coupang';
import { EXT_AUTOCOMPLETE_MIN, coupangExtHold, coupangExtUsed, runCoupangAutocompleteViaExtension, versionAtLeast, waitForExtension } from './hoonproExt';
import { cleanTags, extractSuggestions, shapeOf } from './coupangSuggest';

/** 대상을 가리키는 말 — 혼자서는 상품이 아니다 */
const TARGET = ['남자', '남성', '여자', '여성', '남녀공용', '공용', '아동', '키즈', '유아', '주니어', '아기', '커플'];
/** 철을 가리키는 말 */
const SEASON = ['봄', '여름', '가을', '겨울', '간절기', '사계절', '봄가을'];
/** 상품을 가리키지 않는 꼬리말 (2종세트, 3개입, 1+1, 100매 …) */
const JUNK = /\d|세트$|개입$|묶음$|\+/;

/**
 * 상품명에서 쿠팡 검색창에 칠 말을 만든다.
 *
 * "퍼스트비 남자 겨울 맨투맨 라운드넥 스웻 티셔츠 2종세트" → 남자 맨투맨, 남자 겨울 맨투맨,
 * 남자 라운드넥, 남자 스웻, 남자 티셔츠 … 상품을 가리키는 말 하나하나에 대상(남자)과 철(겨울)을
 * 붙인다. 앞 두 단어를 그대로 묶으면 '퍼스트비 남자'처럼 브랜드와 대상만 남아 엉뚱한 말이 나온다.
 * cores는 상품을 가리키는 말들이다 — 서버가 관계없는 검색어를 거를 때 쓴다.
 */
export function seedsFrom(name: string): { seeds: string[]; cores: string[]; more: string[]; combos: string[] } {
  const words = name.replace(/[^\p{L}\p{N}\s+]/gu, ' ').split(/\s+/).filter(w => w.length >= 2);
  const target = words.find(w => TARGET.includes(w)) ?? '';
  const season = words.find(w => SEASON.includes(w)) ?? '';
  // 대상 말(남자) 앞에 놓인 말은 대개 브랜드다 ("퍼스트비 남자 …") — 검색할 말에서 뺀다
  const from = target ? words.indexOf(target) : 0;
  const cores = [...new Set(words.slice(Math.max(0, from)).filter(w => !TARGET.includes(w) && !SEASON.includes(w) && !JUNK.test(w)))];
  const join = (...parts: string[]) => parts.filter(Boolean).join(' ');
  const seeds: string[] = [];
  for (const c of cores.slice(0, 6)) seeds.push(join(target, c));
  if (season) for (const c of cores.slice(0, 3)) seeds.push(join(target, season, c));
  // 상품명 단어를 둘·셋·넷씩 묶은 말. 자동완성을 더 캐묻는 데 쓰고(more), 그래도 30개가 안 되면
  // 이 조합 자체를 태그로 채운다(combos) — 상품명에 있는 말만 엮은 것이라 상품과 어긋나지 않는다.
  const top = cores.slice(0, 5);
  const combos: string[] = [];
  for (const c of top) combos.push(join(target, c));
  if (season) for (const c of top) combos.push(join(target, season, c));
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) combos.push(join(target, top[i], top[j]));
  if (season) for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) combos.push(join(target, season, top[i], top[j]));
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) combos.push(join(top[i], top[j]));
  if (season) for (const c of top) combos.push(join(season, c));
  for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) for (let k = j + 1; k < top.length; k++) combos.push(join(target, top[i], top[j], top[k]));
  const uniqSeeds = [...new Set(seeds)].slice(0, 8);
  const uniqCombos = [...new Set(combos)].filter(c => c.includes(' ') && c.replace(/\s+/g, '').length <= 25);
  return { seeds: uniqSeeds, cores: cores.slice(0, 8), more: uniqCombos.filter(c => !uniqSeeds.includes(c)).slice(0, 8), combos: uniqCombos };
}

export interface CoupangTagResult {
  /** 만든 태그. 확장프로그램으로 읽지 못했으면 null — why에 까닭이 있다 */
  tags: string[] | null;
  fromCoupang: number;
  filled: number;
  removed: number;
  filtered: boolean;
  seeds: string[];
  cores: string[];
  why: string;
}

/**
 * 확장프로그램으로 쿠팡 자동완성을 읽어 태그 want개를 만든다.
 * exclude는 이미 가진 태그 — 겹치지 않게 뺀다. maxLen은 태그 한 개의 글자 수 한도(쿠팡 등록은 20자).
 */
export async function coupangTagsFromName(name: string, want: number, opts: { exclude?: string[]; maxLen?: number; from?: 'listing' | 'tag' } = {}): Promise<CoupangTagResult> {
  const { seeds, cores, more, combos } = seedsFrom(name);
  const base: CoupangTagResult = { tags: null, fromCoupang: 0, filled: 0, removed: 0, filtered: false, seeds, cores, why: '' };
  if (seeds.length === 0) return { ...base, why: 'noseed' };
  const ext = await waitForExtension(800);
  if (!ext) return { ...base, why: 'noext' };
  if (!versionAtLeast(ext, EXT_AUTOCOMPLETE_MIN)) return { ...base, why: `old:${ext}` };
  if (coupangExtHold()) return { ...base, why: 'hold' };

  const norm = (t: string) => t.replace(/\s+/g, '');
  const maxLen = opts.maxLen ?? 25;
  const taken = new Set((opts.exclude ?? []).map(norm));
  const usable = (t: string) => t.length <= maxLen && !taken.has(norm(t));
  const related = (t: string) => cores.length === 0 || cores.some(c => norm(t).includes(norm(c)));
  let why = '';
  // 검색한 말마다 따로 모았다가 번갈아 뽑는다 — 차례로 이어 붙이면 앞의 두세 말이 다 채운다
  const groups: string[][] = [];
  const mixed = () => { const out: string[] = []; for (let i = 0; i < 12; i++) for (const g of groups) if (g[i]) out.push(g[i]); return out.filter(usable); };
  const asked = new Set<string>();
  const round = async (keywords: string[]) => {
    const list = keywords.filter(k => !asked.has(norm(k))).slice(0, 8);
    if (list.length === 0) return;
    list.forEach(k => asked.add(norm(k)));
    const got = await runCoupangAutocompleteViaExtension(list);
    coupangExtUsed(got.reason);
    const lists = got.items.map(it => extractSuggestions(it.text));
    if (got.items.length === 0) why = got.reason;
    else if (lists.flat().length === 0) why = `parse0:${shapeOf(got.items[0].text)}`;
    lists.forEach(l => groups.push(l.filter(related)));
  };
  await round(seeds);
  // 후보를 넉넉히 모은다 — 관계없는 것을 걸러 내고도 want개가 남게. 모자라면 나온 검색어로 한 번 더 묻는다
  const POOL = Math.min(80, Math.max(40, want * 3));
  let pool = cleanTags(mixed(), POOL);
  if (pool.length > 0 && pool.length < POOL) { await round(pool.slice(0, 6)); pool = cleanTags(mixed(), POOL); }
  // 그래도 모자라면 상품명 단어를 둘·셋씩 묶어 더 묻는다 (남자 맨투맨 라운드넥, 남자 겨울 맨투맨 티셔츠 …)
  if (pool.length > 0 && pool.length < POOL && more.length > 0) { await round(more); pool = cleanTags(mixed(), POOL); }
  if (pool.length === 0) return { ...base, why: why || 'empty' };

  // 자동완성은 '남자 라운드넥 가디건'·'…잠옷'처럼 다른 품목도 이어 붙인다 — 이 상품과 관계없는 것은 뺀다
  let kept = pool, removed = 0, filtered = false;
  try {
    const f = await coupangApi.tagFilter({ name: name.trim(), candidates: pool }, opts.from ?? 'tag');
    const keepSet = new Set(f.kept.map(norm));
    kept = pool.filter(t => keepSet.has(norm(t)));
    removed = pool.length - kept.length; filtered = f.filtered;
    if (kept.length === 0) { kept = pool; removed = 0; filtered = false; }
  } catch { /* 거르기에 실패하면 그대로 쓴다 */ }
  // 걸러 내고 모자라면 상품명 단어 조합으로 채운다
  const fromCoupang = Math.min(kept.length, want);
  if (kept.length < want) kept = cleanTags([...kept, ...combos.filter(usable)], want);
  const tags = kept.slice(0, want);
  return { tags, fromCoupang, filled: tags.length - fromCoupang, removed, filtered, seeds, cores, why };
}
