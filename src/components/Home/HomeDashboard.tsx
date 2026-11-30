/**
 * 홈 대시보드 — 로그인 후 첫 화면 (다크 테크 톤앤매너).
 * 기존 API 호출 로직·데이터 구조 100% 유지.
 * 시각만 다크 그라디언트 + 시안/보라 액센트로 통일.
 */
import { useEffect, useState } from 'react';
import {
  TrendingUp, ListOrdered, Zap, ChevronRight, ShoppingBag,
  BarChart3, MessageSquareText, Loader2, Check, X,
} from 'lucide-react';
import { getToken, getUser } from '../../lib/auth';
import { UsageLimits } from './UsageLimits';
import { coupangApi, won, type GoalsResponse, type SalesMoversResponse } from '../../lib/coupang';

const authHeaders = (): Record<string, string> => {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const BADGE = 'inline-flex items-center rounded-control border px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap tabular-nums';

interface Props {
  onNavigate: (tab: string) => void;
  /** 관리자가 숨긴 기능. 홈에서도 그 기능으로 가는 길을 내보이지 않는다 */
  hiddenTabs?: string[];
}

// 다크 테마: 각 액션 카드에 개별 액센트 컬러 지정
const ACTION_ACCENTS = [
  { bg: 'rgba(124,245,255,.08)', border: 'rgba(124,245,255,.22)', color: 'var(--color-accent)' }, // 시안
  { bg: 'rgba(139,123,255,.08)', border: 'rgba(139,123,255,.22)', color: '#7c3aed' }, // 보라
  { bg: 'rgba(62,231,163,.08)',  border: 'rgba(62,231,163,.22)',  color: 'var(--color-positive)' }, // 민트
  { bg: 'rgba(255,180,84,.08)',  border: 'rgba(255,180,84,.22)',  color: 'var(--color-caution)' }, // 앰버
];

// 온보딩 3단계 — 실제 사용 데이터로 완료를 판정하므로 기존 사용자에게는 뜨지 않는다.
// 순서는 '핵심 가치 → 재방문 이유 → 즉각적인 결과물' 로 잡았다.
const ONBOARDING_STEPS = [
  { key: 'sourcing',  tab: 'sourcing',    title: '팔 상품 찾기',   desc: '소싱AI에서 키워드를 ★로 저장해보세요' },
  { key: 'rank',      tab: 'ranktracker', title: '관심 상품 등록', desc: '순위 추적에 등록하면 매일 순위가 갱신됩니다' },
  { key: 'coupang',   tab: 'coupang',     title: '쿠팡 연동',      desc: '윙 API 키를 넣으면 매출·정산·순이익이 자동으로 들어옵니다' },
] as const;

interface Onboarding {
  steps: Record<string, boolean>;
  done: boolean;
  dismissed: boolean;
}

export function HomeDashboard({ onNavigate, hiddenTabs = [] }: Props) {
  // 숨긴 기능으로 가는 카드·링크를 남겨두면 눌렀을 때 홈으로 튕겨 나온다.
  // 고장난 것처럼 보이므로 길 자체를 지운다.
  const shown = (tab: string) => !hiddenTabs.includes(tab);
  const [onboarding, setOnboarding] = useState<Onboarding | null>(null);
  const [watches, setWatches] = useState<any[] | null>(null);
  const [report, setReport] = useState<any[] | null>(null);
  const [briefing, setBriefing] = useState<any | null>(null);
  // 이번 주 매출 변화 — 쿠팡 연동이 없으면 서버가 빈 목록을 준다
  const [salesMovers, setSalesMovers] = useState<SalesMoversResponse | null | 'none'>(null);
  const userName = getUser()?.name || '';
  // 새 카드는 관리자 [탭 표시·순서]에서 켜기 전까지 수강생에게 숨긴다 (관리자는 hiddenTabs가 비어 온다)
  const isAdmin = Boolean(getUser()?.isAdmin);
  // 이달 목표
  const [goals, setGoals] = useState<GoalsResponse | null | 'none'>(null);
  const [goalEdit, setGoalEdit] = useState<{ revenue: string; profit: string } | null>(null);
  const [goalSaving, setGoalSaving] = useState(false);
  const saveGoals = async () => {
    if (!goalEdit || goals === null || goals === 'none' || goalSaving) return;
    setGoalSaving(true);
    try {
      await coupangApi.goalsSave({ month: goals.month, revenueGoal: Number(goalEdit.revenue.replace(/[^0-9]/g, '')) || 0, profitGoal: Number(goalEdit.profit.replace(/[^0-9]/g, '')) || 0 });
      setGoals(await coupangApi.goals());
      setGoalEdit(null);
    } catch { /* 화면에 남은 값으로 다시 시도할 수 있다 */ } finally { setGoalSaving(false); }
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/usage?action=onboarding', {
          method: 'POST', headers: authHeaders(),
        });
        if (res.ok) setOnboarding(await res.json());
      } catch { /* 온보딩 실패는 화면을 막지 않는다 */ }
    })();
  }, []);

  const dismissOnboarding = async () => {
    setOnboarding(o => (o ? { ...o, dismissed: true } : o));
    try {
      await fetch('/api/usage?action=onboarding-dismiss', { method: 'POST', headers: authHeaders() });
    } catch { /* 실패해도 이번 세션에서는 숨긴 상태를 유지한다 */ }
  };

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/sourcing?type=rankwatch&action=list', { headers: authHeaders() });
        const data = await res.json();
        setWatches(res.ok && Array.isArray(data.watches) ? data.watches : []);
      } catch { setWatches([]); }
    })();
    (async () => {
      try {
        const res = await fetch('/api/sourcing?type=favorites&action=report', { headers: authHeaders() });
        const data = await res.json();
        setReport(res.ok && Array.isArray(data.report) ? data.report : []);
      } catch { setReport([]); }
    })();
    (async () => {
      try {
        const res = await fetch('/api/sourcing?type=briefing', { headers: authHeaders() });
        const data = await res.json();
        if (res.ok && !data.error) setBriefing(data);
      } catch { /* 무시 */ }
    })();
    (async () => {
      if (hiddenTabs.includes('home.movers') || hiddenTabs.includes('coupang')) { setSalesMovers('none'); return; }
      try { setSalesMovers(await coupangApi.salesMovers()); } catch { setSalesMovers('none'); }
    })();
    (async () => {
      if (hiddenTabs.includes('home.goals') || hiddenTabs.includes('coupang')) { setGoals('none'); return; }
      try { setGoals(await coupangApi.goals()); } catch { setGoals('none'); }
    })();
  }, []);

  const today = new Date();
  const dateLabel = `${today.getMonth() + 1}월 ${today.getDate()}일 ${['일', '월', '화', '수', '목', '금', '토'][today.getDay()]}요일`;

  const movers = (report || [])
    .flatMap((r: any) => (r.movers || []).map((m: any) => ({ ...m, keyword: r.keyword })))
    .sort((a: any, b: any) => (b.growthPerDay || 0) - (a.growthPerDay || 0))
    .slice(0, 4);

  const quickLinks = [
    { tab: 'sourcing', label: '소싱AI', desc: '오늘 팔릴 상품 찾기', icon: TrendingUp },
    { tab: 'coupang', label: '정산AI', desc: '매출·순이익·재고 한눈에', icon: ShoppingBag },
    { tab: 'analyzer', label: '광고 성과 분석', desc: '보고서 올리고 코칭 받기', icon: BarChart3 },
  ].filter(q => shown(q.tab));

  return (
    <div className="mx-auto flex w-full max-w-[1100px] flex-col gap-5 px-6">
      <div className="flex items-end justify-between gap-3 flex-wrap">
        <div>
          <p className="flex items-center gap-2 text-[12px] font-medium text-ink-3 tracking-wide">
            <span
              className="inline-block h-1.5 w-1.5 rounded-full"
              style={{ background: 'var(--color-positive)', boxShadow: '0 0 8px #3ee7a3', animation: 'hp-blink 1.6s infinite' }}
            />
            {dateLabel} · 실시간
          </p>
          <h2 className="mt-1 text-[26px] font-bold tracking-tight text-ink">
            {userName && (
              <span
                style={{
                  background: 'linear-gradient(120deg,#2563eb 0%,#7c3aed 60%)',
                  WebkitBackgroundClip: 'text',
                  backgroundClip: 'text',
                  color: 'transparent',
                }}
              >
                {userName}님
              </span>
            )}
            {userName ? ', ' : ''}오늘의 훈프로
          </h2>
        </div>
      </div>

      <style>{`
        @keyframes hp-blink { 50% { opacity: .35; } }
      `}</style>

      {/* 시작 안내 — 3단계를 다 끝내거나 닫으면 사라진다 */}
      {/* steps까지 확인한다. 응답이 비거나 형태가 어긋나면 아래에서 onboarding.steps[...]가
          터지면서 홈 화면 전체가 백스크린이 된다 — 카드 하나 때문에 첫 화면을 잃을 수는 없다. */}
      {onboarding && onboarding.steps && !onboarding.done && !onboarding.dismissed && (() => {
        const steps = ONBOARDING_STEPS.filter(st => shown(st.tab));
        const doneCount = steps.filter(st => onboarding.steps[st.key]).length;
        return (
          <div className="rounded-card border border-accent-line bg-accent-soft p-5">
            <div className="mb-4 flex items-center gap-3">
              <h3 className="text-[15px] font-bold text-ink">훈프로 시작하기</h3>
              <span className="text-[12px] font-semibold tabular-nums text-accent">
                {doneCount}/{steps.length} 완료
              </span>
              <button
                type="button"
                onClick={dismissOnboarding}
                aria-label="시작 안내 닫기"
                className="ml-auto flex h-8 w-8 items-center justify-center rounded-control text-ink-3 transition-colors hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ul className="flex flex-col gap-2">
              {steps.map(step => {
                const isDone = onboarding.steps[step.key];
                return (
                  <li key={step.key} className="flex items-center gap-3 rounded-control border border-line bg-paper px-3.5 py-3">
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        isDone ? 'border-positive bg-positive-soft text-positive' : 'border-line-strong text-transparent'
                      }`}
                    >
                      <Check className="h-3 w-3" strokeWidth={3} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className={`text-[13.5px] font-semibold ${isDone ? 'text-ink-3 line-through' : 'text-ink'}`}>
                        {step.title}
                      </p>
                      {!isDone && <p className="mt-0.5 text-[12px] text-ink-2">{step.desc}</p>}
                    </div>
                    {!isDone && (
                      <button
                        type="button"
                        onClick={() => onNavigate(step.tab)}
                        className="min-h-[36px] shrink-0 rounded-control border border-accent-line px-3 text-[12.5px] font-semibold text-accent transition-colors hover:bg-accent-soft"
                      >
                        바로가기
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })()}

      {/* 빠른 시작 — 다크 컬러 코딩 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {quickLinks.map(({ tab, label, desc, icon: Icon }, i) => {
          const acc = ACTION_ACCENTS[i];
          return (
            <button
              key={tab}
              onClick={() => onNavigate(tab)}
              className="group flex items-center gap-3 rounded-card border border-line bg-paper p-4 text-left transition-all hover:border-line-strong hover:-translate-y-0.5"
            >
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-card border"
                style={{ background: acc.bg, borderColor: acc.border, color: acc.color }}
              >
                <Icon className="h-[18px] w-[18px]" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-[13.5px] font-semibold text-ink">{label}</p>
                <p className="truncate text-[11.5px] text-ink-3 mt-0.5">{desc}</p>
              </div>
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* 관심 상품 순위 — 내 상품과 소싱AI에서 담은 경쟁 상품이 함께 들어온다 */}
        {shown('ranktracker') && (
        <div className="rounded-panel border border-line bg-paper p-5">
          <div className="mb-3 flex items-center gap-2">
            <ListOrdered className="h-4 w-4" style={{ color: '#7c3aed' }} />
            <h3 className="text-sm font-semibold text-ink">관심 상품 순위</h3>
            <button onClick={() => onNavigate('ranktracker')} className="ml-auto flex items-center gap-0.5 text-[12px] font-medium text-ink-2 hover:text-accent">
              전체 보기 <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          {watches === null ? (
            <div className="flex items-center gap-2 py-6 text-ink-3"><Loader2 className="h-4 w-4 animate-spin" /><span className="text-[12px]">불러오는 중...</span></div>
          ) : watches.length === 0 ? (
            <p className="py-4 text-[13px] text-ink-2">
              추적 중인 상품이 없습니다. <button onClick={() => onNavigate('ranktracker')} className="font-semibold text-accent hover:underline">순위 추적</button>에 내 상품이나 소싱AI에서 찾은 상품을 등록하면 매일 순위 변화가 여기 표시됩니다.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {watches.slice(0, 4).map((w: any) => (
                <div key={`${w.keyword}:${w.product_id}`} className="flex items-center gap-2.5 rounded-card border border-line bg-paper-2 px-3 py-2.5 hover:border-line-strong transition-colors">
                  <span className="shrink-0 text-[12.5px] font-semibold text-accent">"{w.keyword}"</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2">{w.product_name || `상품 ${w.product_id}`}</span>
                  {w.latestRank !== undefined && w.latestRank !== null ? (
                    <span className="text-[15px] font-bold tabular-nums text-ink">{w.latestRank}<span className="text-[11px] text-ink-3 font-medium ml-0.5">위</span></span>
                  ) : w.latestAt ? (
                    <span className="text-[11px] font-semibold text-ink-3">60위 밖</span>
                  ) : (
                    <span className="text-[11px] text-ink-3">기록 대기</span>
                  )}
                  {typeof w.delta === 'number' && w.delta !== 0 && (
                    <span className={`${BADGE} ${w.delta > 0 ? 'border-positive/35 bg-positive-soft text-positive' : 'border-critical/35 bg-critical-soft text-critical'}`}>
                      {w.delta > 0 ? `▲${w.delta}` : `▼${Math.abs(w.delta)}`}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        )}

        {/* 리뷰 급증 상품 */}
        {shown('sourcing') && (
        <div className="rounded-panel border border-line bg-paper p-5">
          <div className="mb-3 flex items-center gap-2">
            <TrendingUp className="h-4 w-4" style={{ color: 'var(--color-positive)' }} />
            <h3 className="text-sm font-semibold text-ink">관심 키워드 — 리뷰가 빠르게 느는 상품</h3>
            <button onClick={() => onNavigate('sourcing')} className="ml-auto flex items-center gap-0.5 text-[12px] font-medium text-ink-2 hover:text-accent">
              소싱AI <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          {report === null ? (
            <div className="flex items-center gap-2 py-6 text-ink-3"><Loader2 className="h-4 w-4 animate-spin" /><span className="text-[12px]">불러오는 중...</span></div>
          ) : movers.length === 0 ? (
            <p className="py-4 text-[13px] text-ink-2 leading-relaxed">
              아직 감지된 상품이 없습니다. <button onClick={() => onNavigate('sourcing')} className="font-semibold text-accent hover:underline">소싱AI</button>에서 <span style={{ color: 'var(--color-caution)' }}>★</span>로 키워드를 저장하면 매일 자동 수집되고, 리뷰가 빠르게 느는(≒<b className="text-ink font-medium">잘 팔리는</b>) 상품이 여기 표시됩니다.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {movers.map((m: any) => (
                <a key={`${m.keyword}:${m.productId}`} href={m.productUrl} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-2.5 rounded-card border border-line bg-paper-2 px-3 py-2 hover:border-line-strong transition-colors">
                  {m.productImage && <img src={m.productImage} alt="" className="h-8 w-8 shrink-0 rounded-control object-cover" />}
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink-2">{m.productName}</span>
                  <span className="shrink-0 text-[11px] text-accent">"{m.keyword}"</span>
                  <span className={`${BADGE} shrink-0 border-positive/35 bg-positive-soft text-positive`}>+{m.growthPerDay}/일</span>
                </a>
              ))}
            </div>
          )}
        </div>
        )}
      </div>

      {/* 이달 목표 — 매출·순이익 진행률과 이 속도로 가면 얼마가 될지 */}
      {shown('coupang') && shown('home.goals') && goals !== 'none' && goals !== null && (
        <div className="rounded-panel border border-line bg-paper p-5">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <BarChart3 className="h-4 w-4" style={{ color: 'var(--color-accent)' }} />
            <h3 className="text-sm font-semibold text-ink">{Number(goals.month.slice(5))}월 목표</h3>
            <span className="text-[12px] text-ink-3">{goals.actual.daysPassed}/{goals.actual.daysInMonth}일 지남 · 순이익은 광고비까지 뺀 값</span>
            <button type="button" onClick={() => setGoalEdit(goalEdit ? null : { revenue: String(goals.revenueGoal || ''), profit: String(goals.profitGoal || '') })} className="ml-auto text-[12px] font-medium text-ink-2 hover:text-accent">
              {goalEdit ? '닫기' : goals.revenueGoal || goals.profitGoal ? '목표 수정' : '목표 정하기'}
            </button>
          </div>
          {goalEdit && (
            <div className="mb-3 flex flex-wrap items-end gap-2 rounded-card border border-accent-line bg-accent-soft p-3">
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-2">목표 매출(원)
                <input inputMode="numeric" value={goalEdit.revenue} onChange={e => setGoalEdit({ ...goalEdit, revenue: e.target.value })} className="w-40 rounded-control border border-line bg-paper px-2 py-1.5 text-[13px] text-ink outline-none focus:ring-2 focus:ring-accent" placeholder="예: 30000000" />
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] text-ink-2">목표 순이익(원)
                <input inputMode="numeric" value={goalEdit.profit} onChange={e => setGoalEdit({ ...goalEdit, profit: e.target.value })} className="w-40 rounded-control border border-line bg-paper px-2 py-1.5 text-[13px] text-ink outline-none focus:ring-2 focus:ring-accent" placeholder="예: 5000000" />
              </label>
              <button type="button" onClick={saveGoals} disabled={goalSaving} className="inline-flex min-h-[36px] items-center gap-1.5 rounded-control bg-accent px-4 text-[13px] font-bold text-ground hover:opacity-90 disabled:opacity-40">
                {goalSaving && <Loader2 className="h-4 w-4 animate-spin" />}저장
              </button>
            </div>
          )}
          {!goals.revenueGoal && !goals.profitGoal && !goalEdit ? (
            <p className="text-[13px] text-ink-2">이달 목표를 정하면 진행률과 이 속도로 갔을 때의 예상치가 여기 보입니다. 지금까지 매출 {won(goals.actual.salesAmount)} · 순이익 {won(goals.actual.profit)}.</p>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[
                { label: '매출', goal: goals.revenueGoal, now: goals.actual.salesAmount, proj: goals.actual.projectedSales, color: '#c47a2c' },
                { label: '순이익', goal: goals.profitGoal, now: goals.actual.profit, proj: goals.actual.projectedProfit, color: '#2d9bb6' },
              ].filter(g => g.goal > 0).map(g => {
                const pct = Math.max(0, Math.min(100, Math.round((g.now / g.goal) * 100)));
                const pace = Math.round((g.proj / g.goal) * 100);
                return (
                  <div key={g.label} className="rounded-card border border-line bg-paper-2 p-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[13px] font-semibold text-ink">{g.label}</span>
                      <span className="text-[12px] tabular-nums text-ink-2">{won(g.now)} / {won(g.goal)}</span>
                    </div>
                    <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-paper">
                      <div className="h-full rounded-full" style={{ width: `${pct}%`, background: g.color }} />
                    </div>
                    <p className="mt-1.5 text-[12px] text-ink-3">
                      <b className="text-ink">{pct}%</b> 달성 · 이 속도면 월말 {won(g.proj)} (<span className={pace >= 100 ? 'text-positive' : 'text-caution'}>{pace}%</span>)
                    </p>
                  </div>
                );
              })}
            </div>
          )}
          {goals.actual.adCostCoveredDays === 0 && (goals.revenueGoal > 0 || goals.profitGoal > 0) && (
            <p className="mt-2 text-[11.5px] text-ink-3">이달 광고비가 아직 없어 순이익이 실제보다 크게 보일 수 있습니다.</p>
          )}
        </div>
      )}

      {/* 이번 주 매출 변화 — 최근 7일 vs 그 전 7일. 빠진 것부터, 원인 후보 한 줄과 함께 */}
      {shown('coupang') && shown('home.movers') && salesMovers !== 'none' && salesMovers !== null && (salesMovers.drops.length > 0 || salesMovers.rises.length > 0) && (
        <div className="rounded-panel border border-line bg-paper p-5">
          <div className="mb-3 flex items-center gap-2">
            <TrendingUp className="h-4 w-4" style={{ color: 'var(--color-caution)' }} />
            <h3 className="text-sm font-semibold text-ink">이번 주 매출 변화</h3>
            <span className="text-[12px] text-ink-3">{salesMovers.from.slice(5).replace('-', '/')}~{salesMovers.to.slice(5).replace('-', '/')} vs 그 전 7일</span>
            <button onClick={() => onNavigate('coupang')} className="ml-auto flex items-center gap-0.5 text-[12px] font-medium text-ink-2 hover:text-accent">
              정산AI <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {[
              { key: 'drops', title: '빠진 옵션', rows: salesMovers.drops, color: 'text-critical', badge: 'border-critical/35 bg-critical-soft text-critical' },
              { key: 'rises', title: '뛴 옵션', rows: salesMovers.rises, color: 'text-positive', badge: 'border-positive/35 bg-positive-soft text-positive' },
            ].map(g => (
              <div key={g.key}>
                <p className={`mb-1.5 text-[12.5px] font-semibold ${g.color}`}>{g.title} {g.rows.length}개</p>
                {g.rows.length === 0 ? (
                  <p className="text-[12.5px] text-ink-3">없음</p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {g.rows.slice(0, 5).map(m => (
                      <div key={m.vendorItemId} className="rounded-card border border-line bg-paper-2 px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-[13px] text-ink">
                            {m.productName}{m.optionName ? <span className="text-ink-3"> / {m.optionName}</span> : null}
                          </span>
                          <span className={`${BADGE} shrink-0 ${g.badge}`}>{m.pct === null ? '신규' : `${m.pct > 0 ? '+' : ''}${m.pct}%`}</span>
                        </div>
                        <p className="mt-0.5 text-[12px] text-ink-3">
                          {m.prevQty}개 → {m.recentQty}개 · {won(m.recentAmount)}
                          {m.hints[0] ? <span className="ml-1.5 text-ink-2">· {m.hints[0]}</span> : null}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 이번 주 추천 소싱 키워드 — 시안·보라 그라디언트 배너 */}
      <div
        className="relative overflow-hidden rounded-panel border p-5"
        style={{
          background: 'linear-gradient(135deg, rgba(124,245,255,.06), rgba(139,123,255,.06))',
          borderColor: 'rgba(124,245,255,.22)',
        }}
      >
        <div
          className="absolute -right-16 -top-16 h-64 w-64 rounded-full opacity-40 pointer-events-none"
          style={{ background: 'radial-gradient(circle, rgba(124,245,255,.15), transparent 70%)' }}
        />
        <div className="relative mb-1 flex items-center gap-2">
          <div
            className="flex h-6 w-6 items-center justify-center rounded-md"
            style={{
              background: 'linear-gradient(135deg,#7cf5ff,#8b7bff)',
              color: '#152140',
            }}
          >
            <Zap className="h-3.5 w-3.5" strokeWidth={2.5} />
          </div>
          <h3 className="text-sm font-semibold text-ink">
            이번 주 추천 소싱 키워드{briefing?.month ? <span className="ml-1 font-normal text-ink-2">— {briefing.month}월 판매 준비</span> : ''}
          </h3>
        </div>
        <p className="relative mb-3 text-[12.5px] text-ink-2">광고 없이 검색으로 잘 팔리는 키워드를 먼저 보여 줍니다. 누르면 소싱AI에서 이어집니다.</p>
        {!briefing ? (
          <div className="relative flex items-center gap-2 py-2 text-ink-3"><Loader2 className="h-4 w-4 animate-spin" /><span className="text-[12px]">불러오는 중...</span></div>
        ) : (
          <div className="relative flex gap-2 flex-wrap">
            {(briefing.items || []).slice(0, 8).map((it: any) => (
              <button
                key={it.keyword}
                onClick={() => onNavigate('sourcing')}
                className="group flex items-center gap-2 rounded-control border border-line bg-paper px-3 py-1.5 transition-all hover:-translate-y-0.5"
                style={{ transition: 'all .2s' }}
                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.borderColor = 'var(--color-accent)'; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.borderColor = ''; }}
              >
                <span className="text-[13px] font-semibold text-ink group-hover:text-accent transition-colors">{it.keyword}</span>
                {it.searchShare
                  ? <span className="rounded-full bg-positive-soft px-1.5 py-0.5 text-[10px] font-semibold text-positive">검색 판매 {it.searchShare.organicPct}%</span>
                  : Number(it.monthlyVolume) > 0 && <span className="text-[11px] tabular-nums text-ink-3">{Number(it.monthlyVolume).toLocaleString()}</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 오늘 남은 사용량 — 기능별 한도·잔여·초기화 시각 */}
      <UsageLimits />

      <div className="rounded-card border border-line bg-paper px-4 py-3 text-[12px] text-ink-2">
        <MessageSquareText className="mr-1.5 inline h-3.5 w-3.5 align-[-2px] text-accent" />
        소싱→입고→판매까지 <b className="text-ink font-semibold">1~2개월</b> — 항상 다음 달 팔릴 상품을 준비하세요. 막히는 건 <b className="text-ink font-semibold">[훈프로 코칭AI]</b>에서 물어볼 수 있습니다.
      </div>
    </div>
  );
}
