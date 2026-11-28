/**
 * 쿠팡 자동완성 응답에서 검색어를 뽑는다 (api/sourcing.ts extractSuggestions와 같은 규칙).
 * 응답은 JSONP일 때도, 순수 JSON일 때도 있다. 생김새에 기대지 않고 문자열과 {keyword} 꼴을 전부 줍는다.
 */
export function extractSuggestions(body: string): string[] {
  const text = String(body || '').trim();
  if (!text) return [];
  let json = text;
  const jsonp = text.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
  if (jsonp?.[1]) json = jsonp[1];
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return []; }
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 5 || out.length > 80) return;
    if (typeof v === 'string') { if (v.length <= 40) out.push(v); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return; }
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      for (const key of ['keyword', 'query', 'text', 'value', 'name', 'suggest', 'suggestion']) {
        if (typeof o[key] === 'string') { out.push(o[key] as string); return; }
      }
      Object.values(o).forEach(x => walk(x, depth + 1));
    }
  };
  walk(parsed, 0);
  return out;
}

/** 태그로 쓸 수 있게 다듬는다: 기호 제거, 공백 정리, 2~25자, 띄어쓰기만 다른 중복 제거 */
export function cleanTags(list: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const t = String(raw || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (t.length < 2 || t.length > 25) continue;
    const key = t.replace(/\s+/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

/** 응답의 생김새만 적는다 (값 없이 키 이름·자료형) — 못 읽었을 때 고치기 위한 단서 */
export function shapeOf(body: string): string {
  const text = String(body || '').trim();
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/, '$1')); } catch { return `notjson:${text.length}`; }
  const d = (n: unknown, depth: number): string => {
    if (n === null) return 'null';
    if (Array.isArray(n)) return `[${n.length ? d(n[0], depth + 1) : ''}]`;
    if (typeof n === 'object') return depth > 2 ? '{}' : `{${Object.keys(n as object).slice(0, 8).map(k => `${k}:${d((n as any)[k], depth + 1)}`).join(',')}}`;
    return typeof n;
  };
  return d(parsed, 0).slice(0, 120);
}
