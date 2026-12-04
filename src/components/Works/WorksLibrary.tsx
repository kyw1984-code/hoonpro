/**
 * 내 작업 — 저장해 둔 결과를 다시 보는 보관함.
 *
 * 상세페이지 기획안·썸네일은 내린 기능이라 새로 쌓이지 않지만, 만들어 둔
 * 것까지 없앨 이유는 없어 보는 것과 내려받는 것은 그대로 둔다.
 * 리뷰 분석은 여기에 새로 쌓인다 — 예전에는 화면을 닫으면 사라졌다.
 */
import { cleanCoupangUrl } from '../../lib/coupangLink';
import { useEffect, useState } from 'react';
import { FolderOpen, FileText, Image as ImageIcon, Loader2, RefreshCw, X, Copy, Download, MessageSquareText, TrendingUp, ExternalLink, BarChart3, ArrowRight } from 'lucide-react';
import { getToken } from '../../lib/auth';
import { ReviewSummaryView } from '../ReviewAnalyzer';
import { diffSourcing, rankMoveLabel } from '../../lib/sourcingDiff';

/** 종류마다 이름·아이콘이 다르다. 한 곳에 둬야 카드와 모달이 어긋나지 않는다 */
const KIND_META: Record<string, { label: string; badge: string; Icon: typeof FileText }> = {
  thumbnail: { label: '썸네일', badge: 'Thumbnail', Icon: ImageIcon },
  'detail-plan': { label: '상세페이지 기획안', badge: 'Detail Plan', Icon: FileText },
  review: { label: '리뷰 분석', badge: '리뷰 분석AI', Icon: MessageSquareText },
  sourcing: { label: '소싱 검색', badge: '소싱AI', Icon: TrendingUp },
  'ad-report': { label: '광고 분석', badge: '광고분석AI', Icon: BarChart3 },
};

/**
 * 섹션 탭.
 *
 * 저장한 것이 한 줄로 섞여 나오면 열 개만 넘어도 찾기 어렵다. 어느 기능에서
 * 나온 결과인지로 나눈다. 담긴 것이 없는 섹션은 탭을 띄우지 않는다 — 눌러도
 * 빈 화면인 탭은 없느니만 못하다.
 */
const SECTIONS: { key: string; label: string; kinds: string[] }[] = [
  { key: 'all', label: '전체', kinds: [] },
  { key: 'sourcing', label: '소싱AI', kinds: ['sourcing'] },
  { key: 'review', label: '리뷰 분석AI', kinds: ['review'] },
  { key: 'ad-report', label: '광고분석AI', kinds: ['ad-report'] },
  { key: 'legacy', label: '기획안·썸네일', kinds: ['detail-plan', 'thumbnail'] },
];
const metaOf = (kind: string) => KIND_META[kind] ?? KIND_META['detail-plan'];

/** 날짜 한 줄. 컴포넌트 안에만 두면 밖에서 쓸 수 없어 모듈 위로 올렸다 */
const fmtDate = (s: string) => {
  const d = new Date(s);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
};

const authHeaders = (): Record<string, string> => {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

/**
 * 저장해 둔 소싱 검색 결과.
 *
 * 소싱AI 화면을 통째로 재현하지 않는다. 저장 시점의 시장 요약과 상품 목록만
 * 보여준다 — 그때 무엇을 보고 판단했는지 확인하는 것이 목적이고, 지금 화면은
 * 다시 조회하면 나오는 최신 결과이기 때문이다.
 */
function SourcingSavedView({ payload }: { payload: any }) {
  const m = payload?.market;
  const products: any[] = Array.isArray(payload?.products) ? payload.products : [];
  const won = (n: any) => (typeof n === 'number' ? `${n.toLocaleString()}원` : '—');
  const keyword = String(payload?.keyword ?? '').trim();

  return (
    <div className="flex flex-col gap-4">
      {m && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { k: '경쟁 강도', v: m.competitionRate === null || m.competitionRate === undefined ? '—' : String(m.competitionRate), hint: '상품수 ÷ 검색량' },
            { k: '리뷰 중앙값', v: (m.medianReviews ?? 0).toLocaleString(), hint: '진입장벽' },
            { k: '평균 판매가', v: won(m.avgPrice), hint: `상위 ${m.totalOnPage ?? 0}개` },
            { k: '로켓 비중', v: m.totalOnPage ? `${Math.round(((m.rocketCount ?? 0) / m.totalOnPage) * 100)}%` : '—', hint: `로켓 ${m.rocketCount ?? 0}개` },
          ].map(c => (
            <div key={c.k} className="rounded-card border border-line bg-paper-2 p-3">
              <p className="text-[10.5px] font-semibold uppercase tracking-wider text-ink-3">{c.k}</p>
              <p className="mt-0.5 text-[16px] font-semibold tabular-nums text-ink">{c.v}</p>
              <p className="text-[10.5px] text-ink-3">{c.hint}</p>
            </div>
          ))}
        </div>
      )}

      {products.length > 0 ? (
        <div className="overflow-x-auto rounded-card border border-line">
          <table className="w-full text-[12.5px]">
            <thead className="bg-paper-2 text-[10.5px] font-semibold uppercase tracking-wider text-ink-3">
              <tr>
                <th className="px-3 py-2 text-left">순위 · 상품</th>
                <th className="px-3 py-2 text-right">가격</th>
                <th className="px-3 py-2 text-right">리뷰</th>
                <th className="px-3 py-2 text-right">점수</th>
              </tr>
            </thead>
            <tbody>
              {products.map((p: any, i: number) => (
                <tr key={p.productId ?? i} className="border-t border-line">
                  <td className="max-w-[320px] px-3 py-2">
                    <span className="mr-1.5 text-[11px] tabular-nums text-ink-3">{p.rank ?? i + 1}위</span>
                    <span className="line-clamp-2 text-ink">{p.productName ?? '—'}</span>
                    {p.productUrl && (
                      <a href={cleanCoupangUrl(p.productUrl, p.productId)} target="_blank" rel="noopener noreferrer"
                        className="mt-0.5 inline-flex items-center gap-1 text-[10.5px] font-semibold text-accent hover:underline">
                        쿠팡에서 보기 <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-ink-2">{won(p.productPrice)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-ink-2">{(p.reviewCount ?? 0).toLocaleString()}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums font-semibold text-ink">
                    {p.calculated?.opportunityScore ?? '—'}
                    {p.calculated?.grade && <span className="ml-1 text-[10.5px] font-normal text-ink-3">{p.calculated.grade}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-[13px] text-ink-3">저장된 상품 목록이 없습니다.</p>
      )}

      {keyword && <SourcingCompare keyword={keyword} saved={products} savedAt={payload?.searchedAt ?? null} />}

      <p className="text-[11px] text-ink-3">
        위 표는 저장 시점의 결과입니다. 같은 키워드도 다시 조회하면 순위와 상품이 달라집니다.
      </p>
    </div>
  );
}

/**
 * 저장 시점과 지금을 견준다.
 *
 * 열 때마다 새로 긁지 않는다 — Bright Data 비용이 붙고 그 사람의 하루 한도까지
 * 깎인다. 매일 도는 소싱 크론이 쌓아 둔 관측치를 읽는다. 그래서 자동 수집
 * 대상(관심 키워드·순위 추적)인 키워드만 견줄 수 있고, 아닌 키워드는 그렇다고
 * 말한다. 없는 값을 지어내는 것보다 낫다.
 *
 * 여기서 제일 쓸모 있는 칸은 순위가 아니라 '리뷰 +N'이다. 저장 이후 붙은
 * 리뷰가 그동안 그 상품이 얼마나 팔렸는지를 알려 준다.
 */
function SourcingCompare({ keyword, saved, savedAt }: { keyword: string; saved: any[]; savedAt: string | null }) {
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'untracked' | 'error'>('idle');
  const [data, setData] = useState<ReturnType<typeof diffSourcing> | null>(null);
  const [capturedAt, setCapturedAt] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    setState('loading');
    setErr(null);
    try {
      const res = await fetch(`/api/sourcing?type=saved-compare&keyword=${encodeURIComponent(keyword)}`, { headers: authHeaders() });
      const d = await res.json();
      if (!res.ok || d.error) { setErr(d.error || '불러오지 못했습니다.'); setState('error'); return; }
      if (!d.tracked) { setState('untracked'); return; }
      setCapturedAt(d.capturedAt ?? null);
      setData(diffSourcing(saved, d.products ?? []));
      setState('done');
    } catch (e: any) {
      setErr(e?.message ?? '불러오지 못했습니다.');
      setState('error');
    }
  };

  const days = savedAt && capturedAt
    ? Math.max(0, Math.round((Date.parse(capturedAt) - Date.parse(savedAt)) / 86400000))
    : null;

  if (state === 'idle') {
    return (
      <button onClick={() => void run()}
        className="inline-flex w-fit items-center gap-1.5 rounded-control border border-line px-3 py-1.5 text-[12.5px] font-semibold text-ink-2 transition-colors hover:border-accent-line hover:text-accent">
        <TrendingUp className="h-3.5 w-3.5" />그 뒤로 어떻게 됐는지 보기
      </button>
    );
  }

  if (state === 'loading') {
    return (
      <p className="flex items-center gap-2 text-[12.5px] text-ink-3">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />견주는 중...
      </p>
    );
  }

  if (state === 'untracked') {
    return (
      <div className="rounded-card border border-line bg-paper-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-2">
        <b>{keyword}</b>는 자동 수집 대상이 아니라 견줄 기록이 없습니다.
        소싱AI에서 <b>관심 키워드</b>로 등록하면 매일 순위와 리뷰가 쌓이고, 다음부터 여기서 변화를 볼 수 있습니다.
      </div>
    );
  }

  if (state === 'error' || !data) {
    return <p className="text-[12px] text-critical">{err ?? '견주지 못했습니다.'}</p>;
  }

  const { rows, summary } = data;
  const moved = rows.filter(r => r.status !== 'unknown');

  return (
    <div className="rounded-card border border-line bg-paper-2 p-3">
      <p className="mb-2 text-[12px] font-semibold text-ink">
        저장 시점 대비 지금
        <span className="ml-1.5 font-normal text-ink-3">
          {days !== null ? `${days}일 경과 · ` : ''}{capturedAt ? `${fmtDate(capturedAt)} 수집분 기준` : ''}
        </span>
      </p>

      {moved.length === 0 ? (
        <p className="text-[12px] text-ink-2">
          저장해 둔 상품이 최근 수집분에 하나도 없습니다. 상위권이 통째로 바뀐 키워드입니다.
        </p>
      ) : (
        <>
          <div className="mb-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              { k: '순위 상승', v: `${summary.up}개`, tone: 'text-positive' },
              { k: '순위 하락', v: `${summary.down}개`, tone: 'text-critical' },
              { k: '1페이지 밖', v: `${summary.gone}개`, tone: 'text-ink-2' },
              { k: '리뷰 증가 합', v: `+${summary.totalReviewGain.toLocaleString()}`, tone: 'text-accent' },
            ].map(c => (
              <div key={c.k} className="rounded-card border border-line bg-paper px-2.5 py-2">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-ink-3">{c.k}</p>
                <p className={`text-[14px] font-semibold tabular-nums ${c.tone}`}>{c.v}</p>
              </div>
            ))}
          </div>

          {summary.topMover && (summary.topMover.reviewDelta ?? 0) > 0 && (
            <p className="mb-2.5 rounded-card border border-accent-line bg-accent-soft px-2.5 py-2 text-[12px] leading-relaxed text-ink-2">
              그동안 가장 많이 팔린 상품은 <b>{summary.topMover.productName.slice(0, 40) || summary.topMover.productId}</b>입니다 —
              리뷰가 <b>{summary.topMover.reviewDelta!.toLocaleString()}개</b> 붙었습니다.
              {days ? ` (${days}일 동안)` : ''}
            </p>
          )}

          <div className="overflow-x-auto rounded-card border border-line bg-paper">
            <table className="w-full min-w-[460px] text-[12px]">
              <thead className="bg-paper-2 text-[10px] font-semibold uppercase tracking-wider text-ink-3">
                <tr>
                  <th className="px-2.5 py-2 text-left">상품</th>
                  <th className="px-2.5 py-2 text-right">순위</th>
                  <th className="px-2.5 py-2 text-right">리뷰</th>
                  <th className="px-2.5 py-2 text-right">가격</th>
                </tr>
              </thead>
              <tbody>
                {moved.map(d => (
                  <tr key={d.productId} className="border-t border-line">
                    <td className="max-w-[260px] px-2.5 py-2">
                      <span className="line-clamp-1 text-ink">{d.productName || d.productId}</span>
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums">
                      <span className="text-ink-3">{d.savedRank}위</span>
                      <span className="mx-1 text-ink-3">→</span>
                      <span className={d.status === 'up' ? 'font-semibold text-positive' : d.status === 'down' || d.status === 'gone' ? 'font-semibold text-critical' : 'text-ink'}>
                        {d.status === 'gone' ? '밖' : `${d.currentRank}위`}
                      </span>
                      <span className="mt-0.5 block text-[10px] text-ink-3">{rankMoveLabel(d)}</span>
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums">
                      {d.reviewDelta === null ? (
                        <span className="text-ink-3">—</span>
                      ) : (
                        <>
                          <span className={d.reviewDelta > 0 ? 'font-semibold text-accent' : 'text-ink-3'}>
                            {d.reviewDelta > 0 ? `+${d.reviewDelta.toLocaleString()}` : '변화 없음'}
                          </span>
                          {d.currentReviews !== null && <span className="mt-0.5 block text-[10px] text-ink-3">현재 {d.currentReviews.toLocaleString()}</span>}
                        </>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-right tabular-nums">
                      {d.priceDelta === null ? (
                        <span className="text-ink-3">—</span>
                      ) : d.priceDelta === 0 ? (
                        <span className="text-ink-3">그대로</span>
                      ) : (
                        <span className={d.priceDelta < 0 ? 'text-critical' : 'text-ink-2'}>
                          {d.priceDelta > 0 ? '+' : ''}{d.priceDelta.toLocaleString()}원
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <p className="mt-2 text-[10.5px] leading-relaxed text-ink-3">
        매일 자동으로 모아 둔 기록과 견줍니다 — 여기서 새로 조회하지 않으니 하루 한도가 줄지 않습니다.
        리뷰 증가는 그 기간 팔린 양의 대리 지표입니다(구매자 일부만 리뷰를 씁니다).
      </p>
    </div>
  );
}

export function WorksLibrary({ onNavigate }: { onNavigate?: (tab: string) => void }) {
  const [works, setWorks] = useState<any[] | null>(null);
  const [section, setSection] = useState<string>('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<any | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      // 광고 분석 저장본은 ad_reports에 따로 있다. 비교 기능이 그 테이블에
      // 묶여 있어 옮기지 않고, 여기서는 읽어서 함께 보여주기만 한다.
      const [wRes, rRes] = await Promise.all([
        fetch('/api/works?action=list', { headers: authHeaders() }),
        fetch('/api/usage?action=report-list', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ action: 'report-list' }),
        }).catch(() => null),
      ]);
      const data = await wRes.json();
      if (!wRes.ok || data.error) { setWorks([]); setError(data.error || '조회 실패'); return; }

      const reports = rRes && rRes.ok ? ((await rRes.json()).reports ?? []) : [];
      const asWork = reports.map((r: any) => ({
        id: `ad-${r.id}`,
        reportId: r.id,
        kind: 'ad-report',
        title: r.summary?.label
          || (r.summary?.from && r.summary?.to ? `${r.summary.from} ~ ${r.summary.to}` : '광고 분석'),
        payload: r.summary ?? {},
        rowCount: r.row_count ?? 0,
        created_at: r.created_at,
      }));

      setWorks([...(data.works || []), ...asWork]
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()));
    } catch (e: any) {
      setWorks([]);
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const remove = async (item: any) => {
    if (!confirm('이 항목을 보관함에서 삭제할까요?')) return;
    // 광고 분석은 ad_reports에 있으므로 지우는 창구도 다르다
    if (item.kind === 'ad-report') {
      await fetch('/api/usage?action=report-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ action: 'report-delete', id: item.reportId }),
      }).catch(() => {});
    } else {
      await fetch('/api/works?action=delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ id: item.id }),
      }).catch(() => {});
    }
    setViewer(null);
    load();
  };

  /** 광고 분석은 여기서 그리지 않고 광고분석AI로 보낸다 — 비교·재계산이 거기 있다 */
  const openInAnalyzer = (item: any) => {
    try { sessionStorage.setItem('hoonpro_open_ad_report', String(item.reportId)); } catch { /* 무시 */ }
    setViewer(null);
    onNavigate?.('analyzer');
  };

  const copyPlanText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* 무시 */ }
  };

  const kinds = SECTIONS.find(x => x.key === section)?.kinds ?? [];
  const shown = (works ?? []).filter((w: any) => section === 'all' || kinds.includes(w.kind));

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-5 px-6">
      <div className="rounded-panel border border-line bg-paper p-6">
        <div className="mb-1 flex items-center gap-2">
          <FolderOpen className="h-4 w-4 text-accent" />
          <h2 className="text-base font-semibold text-ink">내 작업</h2>
          <button onClick={load} disabled={loading}
            className="ml-auto flex items-center gap-1 rounded-control border border-line px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:border-line-strong hover:text-ink disabled:opacity-50">
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />새로고침
          </button>
        </div>
        <p className="text-[12px] text-ink-2">
          저장해 두신 결과가 모입니다. 각 화면에서 [내 작업에 저장]을 누르면 여기 쌓입니다.
        </p>
        {error && <p className="mt-2 text-[12px] text-critical">{error}</p>}

        {works && works.length > 0 && (
          <div className="mt-4 flex flex-wrap gap-1.5">
            {SECTIONS.filter(sec => sec.key === 'all' || works.some((w: any) => sec.kinds.includes(w.kind))).map(sec => {
              const n = sec.key === 'all' ? works.length : works.filter((w: any) => sec.kinds.includes(w.kind)).length;
              return (
                <button
                  key={sec.key}
                  onClick={() => setSection(sec.key)}
                  className={`rounded-control border px-3 py-1.5 text-[12.5px] font-semibold transition-colors ${
                    section === sec.key
                      ? 'border-accent-line bg-accent-soft text-accent'
                      : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'
                  }`}
                >
                  {sec.label} <span className="tabular-nums opacity-70">{n}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {works === null || (loading && works.length === 0) ? (
        <div className="flex items-center justify-center gap-2 rounded-panel border border-line bg-paper py-14 text-ink-3">
          <Loader2 className="h-5 w-5 animate-spin" /><span className="text-[13px]">불러오는 중...</span>
        </div>
      ) : shown.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-panel border border-line bg-paper py-16 text-ink-3">
          <FolderOpen className="mb-4 h-12 w-12 opacity-20" />
          <p className="text-sm font-semibold">
            {works.length === 0 ? '저장된 작업이 없습니다' : '이 섹션에는 저장된 것이 없습니다'}
          </p>
          <p className="mt-1.5 text-[12px]">
            소싱AI·리뷰 분석AI에서 [내 작업에 저장], 광고분석AI에서 [현재 분석 저장]을 누르면 여기 모입니다
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4">
          {shown.map((w: any) => (
            <div key={w.id} className="group overflow-hidden rounded-card border border-line bg-paper">
              {w.kind === 'thumbnail' && w.payload?.url ? (
                <button onClick={() => setViewer(w)} className="block aspect-square w-full overflow-hidden bg-paper-2">
                  <img src={w.payload.url} alt={w.title || '썸네일'} className="h-full w-full object-cover transition-transform group-hover:scale-[1.02]" />
                </button>
              ) : (
                <button onClick={() => setViewer(w)} className="flex aspect-square w-full flex-col items-center justify-center gap-2 bg-paper-2 p-4">
                  {(() => { const I = metaOf(w.kind).Icon; return <I className="h-8 w-8 text-ink-3" />; })()}
                  <span className="line-clamp-3 text-center text-[12px] font-medium leading-snug text-ink-2">{w.title || metaOf(w.kind).label}</span>
                  {w.kind === 'review' && w.payload?.summary?.oneLine && (
                    <span className="line-clamp-2 text-center text-[10.5px] leading-snug text-ink-3">{w.payload.summary.oneLine}</span>
                  )}
                  {w.kind === 'sourcing' && (
                    <span className="text-center text-[10.5px] leading-snug text-ink-3">상품 {(w.payload?.products?.length ?? 0)}개</span>
                  )}
                  {w.kind === 'ad-report' && (
                    <span className="text-center text-[10.5px] leading-snug text-ink-3">
                      ROAS {Number(w.payload?.roasPct ?? 0).toFixed(0)}% · 광고비 {Number(w.payload?.totalCost ?? 0).toLocaleString()}원
                    </span>
                  )}
                </button>
              )}
              <div className="flex items-center gap-1.5 border-t border-line px-3 py-2">
                {(() => { const I = metaOf(w.kind).Icon; return <I className="h-3 w-3 shrink-0 text-ink-3" />; })()}
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-ink">{w.title || metaOf(w.kind).label}</span>
                <span className="shrink-0 text-[10px] tabular-nums text-ink-3">{fmtDate(w.created_at)}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 뷰어 모달 */}
      {viewer && (
        <>
          <div onClick={() => setViewer(null)} className="fixed inset-0 z-[80] bg-ink/50 backdrop-blur-sm" />
          <div className="fixed inset-0 z-[90] m-auto flex h-fit max-h-[88vh] w-[92%] max-w-[720px] flex-col overflow-hidden rounded-panel border border-line bg-paper shadow-overlay">
            <div className="flex items-start justify-between gap-3 border-b border-line px-6 py-4">
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-widest text-accent">{metaOf(viewer.kind).badge}</p>
                <h3 className="truncate text-[15px] font-semibold text-ink">{viewer.title || metaOf(viewer.kind).label}</h3>
                {viewer.kind === 'review' && (
                  <p className="mt-0.5 text-[11.5px] text-ink-3">
                    리뷰 {viewer.payload?.reviewCount ?? 0}개 분석 · {fmtDate(viewer.created_at)}
                  </p>
                )}
                {viewer.kind === 'sourcing' && (
                  <p className="mt-0.5 text-[11.5px] text-ink-3">
                    상품 {viewer.payload?.products?.length ?? 0}개 · {fmtDate(viewer.created_at)} 저장
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {viewer.kind === 'thumbnail' && viewer.payload?.url && (
                  <a href={viewer.payload.url} download target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1 rounded-control border border-line px-2.5 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">
                    <Download className="h-3.5 w-3.5" />다운로드
                  </a>
                )}
                {viewer.kind === 'detail-plan' && viewer.payload?.planText && (
                  <button onClick={() => copyPlanText(viewer.payload.planText)}
                    className="flex items-center gap-1 rounded-control border border-line px-2.5 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong hover:text-ink">
                    <Copy className="h-3.5 w-3.5" />{copied ? '복사됨 ✓' : '전체 복사'}
                  </button>
                )}
                <button onClick={() => remove(viewer)}
                  className="rounded-control border border-line px-2.5 py-1.5 text-[12px] font-semibold text-critical hover:border-critical/40">
                  삭제
                </button>
                <button onClick={() => setViewer(null)} className="rounded-full p-1.5 text-ink-3 hover:bg-paper-2 hover:text-ink">
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>
            <div className="overflow-y-auto p-6">
              {viewer.kind === 'ad-report' ? (
                <div className="flex flex-col gap-4">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {[
                      { k: 'ROAS', v: `${Number(viewer.payload?.roasPct ?? 0).toFixed(0)}%` },
                      { k: '광고비', v: `${Number(viewer.payload?.totalCost ?? 0).toLocaleString()}원` },
                      { k: '매출', v: `${Number(viewer.payload?.totalRevenue ?? 0).toLocaleString()}원` },
                      {
                        k: '실질 순이익',
                        v: viewer.payload?.totalProfit === null || viewer.payload?.totalProfit === undefined
                          ? '—' : `${Number(viewer.payload.totalProfit).toLocaleString()}원`,
                      },
                    ].map(c => (
                      <div key={c.k} className="rounded-card border border-line bg-paper-2 p-3">
                        <p className="text-[10.5px] font-semibold uppercase tracking-wider text-ink-3">{c.k}</p>
                        <p className="mt-0.5 text-[16px] font-semibold tabular-nums text-ink">{c.v}</p>
                      </div>
                    ))}
                  </div>
                  {viewer.rowCount > 0 ? (
                    <button
                      onClick={() => openInAnalyzer(viewer)}
                      className="flex w-full items-center justify-center gap-1.5 rounded-control bg-accent px-4 py-2.5 text-[13px] font-semibold text-paper transition-opacity hover:opacity-90"
                    >
                      광고분석AI에서 열기 <ArrowRight className="h-4 w-4" />
                    </button>
                  ) : (
                    <p className="text-[12.5px] text-ink-3">
                      요약만 저장된 옛 기록이라 본문을 열 수 없습니다. 비교 기준으로는 그대로 쓰입니다.
                    </p>
                  )}
                  <p className="text-[11px] text-ink-3">
                    키워드별 판정과 제외 후보는 광고분석AI에서 봅니다 — 지난 보고서와의 비교도 그쪽에 있습니다.
                  </p>
                </div>
              ) : viewer.kind === 'review' ? (
                <ReviewSummaryView data={viewer.payload} />
              ) : viewer.kind === 'sourcing' ? (
                <SourcingSavedView payload={viewer.payload} />
              ) : viewer.kind === 'thumbnail' && viewer.payload?.url ? (
                <img src={viewer.payload.url} alt="" className="mx-auto max-h-[65vh] rounded-card border border-line" />
              ) : (
                <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed text-ink-2">
                  {viewer.payload?.planText || '내용이 없습니다.'}
                </pre>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
