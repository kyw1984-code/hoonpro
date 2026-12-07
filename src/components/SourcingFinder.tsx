/**
 * 소싱 파인더 v4
 *
 *  1) 니치 키워드 발굴 — 네이버 검색광고 API: 실제 월간검색량 + 광고경쟁도
 *  2) 쿠팡 상품 분석 — Bright Data Web Unlocker 실시간 수집:
 *     실제 리뷰수·평점·로켓비중·총 상품수로 "판매자 적고 잘 팔리는" 시장 판별
 *  3) 리뷰 증가속도 — 수집 이력이 쌓이면 상품별 리뷰 +N/일(≒판매속도) 표시
 *  4) 심층 확장 · 관심 키워드 · 1688 이미지 소싱 · 마진 계산기 · CSV
 */
import { cleanCoupangUrl } from '../lib/coupangLink';
import React, { useState, useEffect, useRef } from 'react';
import { SourcingProfit } from './Sourcing/SourcingProfit';
import { MarketChanges } from './Sourcing/MarketChanges';
import {
  Search, ChevronRight, Loader2, ExternalLink, Sparkles,
  Download, X, ArrowUpDown, KeyRound, RefreshCw, Star, Calculator,
  TrendingUp, Home, Rocket, Store, LayoutDashboard, Zap, BarChart3, Copy, Check,
  Bookmark,
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getToken } from '../lib/auth';
import { AliFindButton, AliSearchHost, openAliSaved, openAliSearch } from './Sourcing/AliImageSearch';
import { sortByRelevance } from '../lib/keywordRelevance';
import { ReviewSummaryView, SaveReviewButton, safeJson } from './ReviewAnalyzer';
import { SaveToWorksButton } from './SaveToWorks';
import { useWingStats, WingStatLine, WingStatsBar, type ProductView } from './Sourcing/WingStats';
import { KeywordInsight } from './Sourcing/KeywordInsight';
import { ExtInstallBanner } from './Sourcing/ExtInstallBanner';
import { coupangExtEnabled, coupangExtHold, coupangExtUsed, coupangPagesOk, extensionVersion, putCoupangSearchPage, runCoupangReviewsViaExtension, runCoupangSearchViaExtension, versionAtLeast } from '../lib/hoonproExt';
import { CategoryMix } from './Sourcing/CategoryMix';
import { SALES_TYPE, exposureMix, salesTypeOf } from '../lib/salesType';
import { ProductTable } from './Sourcing/ProductTable';
import { ReviewPasteSlot, SearchPastePanel } from './Sourcing/CoupangPaste';
import { COUPANG_AUTO_PAUSED } from '../lib/coupangPolicy';

/** 중달이(1688 소싱처) 가입 시 넣는 훈프로 추천인 코드 */
const JUNGDARI_REFERRAL_CODE = 'hoonpro05';

// ─── Types ────────────────────────────────────────────────────────────────────
interface KeywordStat {
  keyword: string;
  monthlyPcVolume: number;
  monthlyMobileVolume: number;
  monthlyVolume: number;
  monthlyClicks: number;
  compIdx: string;
  adDepth: number;
  volumeScore: number;
  competition: number;
  opportunityScore: number;
  grade: 'Great' | 'Good' | 'Normal' | 'Bad';
}

interface Product {
  productId: string;
  productName: string;
  productPrice: number;
  productUrl: string;
  productImage: string;
  rating: number;
  reviewCount: number;
  deliveryType: 'rocket' | 'jet' | 'general';
  rank: number;
  isAd: boolean;
  /** 광고를 뺀 자연 순위. 광고 자리로만 나왔으면 null */
  organicRank?: number | null;
  isBrand: boolean;
  reviewGrowthPerDay: number | null;
  obsDays: number | null;
  estimated1688Price?: number;
  /** 검색에 섞여 든 다른 상품군 (음반·도서 등). 없으면 null */
  offCategory: { category: string; label: string; matched: string } | null;
  /** 몇 개들이 세트인가. 단품이면 1 */
  setCount?: number;
  /** 낱개 가격 — 세트를 감안한 값 */
  unitPrice?: number;
  calculated: {
    demandScore: number;
    entryEase: number;
    priceFit: number;
    opportunityScore: number;
    /** 적합도를 섞기 전, 시장 자체의 점수 */
    marketScore?: number;
    grade: 'Great' | 'Good' | 'Normal' | 'Bad';
    /** 왜 이 점수인지 세 줄 (+ 내 가게 기준 한 줄) */
    reasons: string[];
    /** 내 가게와 닮은 정도 (0~100). 실적이 적으면 null */
    fitScore?: number | null;
  };
}

interface MyProductHit {
  productId: string;
  productName: string;
  rank: number;
  isAd: boolean;
}

interface Market {
  /** 세트를 낱개로 환산한 중앙값 — 세트가 섞인 시장은 표시가 평균이 체감가와 다르다 */
  unitMedianPrice?: number;
  /** 세트 상품 비중 (%) */
  setRatio?: number;
  totalOnPage: number;
  rocketCount: number;
  jetCount: number;
  generalCount: number;
  rocketRatio: number;
  totalProducts: number;
  totalProductsEstimated?: boolean;
  totalProductsSource?: 'coupang' | 'naver';
  keywordVolume: number;
  competitionRate: number | null;
  medianReviews: number;
  maxReviews: number;
  avgPrice: number;
  minPrice: number;
  maxPrice: number;
  entryVerdict: 'Excellent' | 'Good' | 'Fair' | 'Bad';
}

// ─── 공통 헬퍼 ────────────────────────────────────────────────────────────────

/** 쿠팡 분석에서 검색 결과 2쪽까지 읽을지 — 지금은 1쪽만 본다 */
const SECOND_PAGE = false;

const authHeaders = (): Record<string, string> => {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

// 응답 본문을 JSON으로 읽는다. Vercel이 함수 타임아웃(504)·크래시(502)를 낼 때는
// JSON이 아니라 평문("An error occurred with your deployment")을 돌려주므로,
// 그대로 res.json()을 부르면 "Unexpected token 'A'" 같은 파싱 오류가 화면에 뜬다.
// 그런 경우 사용자가 읽을 수 있는 안내로 바꿔 돌려준다.
const readJson = async (res: Response): Promise<any> => {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    if (res.status === 504) return { error: '수집 시간이 초과됐습니다. 잠시 후 다시 시도해주세요.' };
    if (res.status >= 500) return { error: '서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' };
    return { error: text.slice(0, 120) || `요청 실패 (${res.status})` };
  }
};

// 쿠팡 대표 카테고리 (서버 CATEGORY_SEEDS와 키가 일치해야 함)
const KW_CATEGORIES = [
  '여성패션', '남성패션', '뷰티', '출산/유아', '식품', '주방용품', '생활용품', '홈인테리어',
  '가전디지털', '스포츠/레저', '자동차용품', '완구/취미', '문구/오피스', '헬스/건강', '반려동물',
];

const coupangSearchUrl = (kw: string) => `https://www.coupang.com/np/search?q=${encodeURIComponent(kw)}`;
const naverShopUrl = (kw: string) => `https://search.shopping.naver.com/search/all?query=${encodeURIComponent(kw)}`;

// 뱃지는 채운 배경 대신 얇은 테두리 — 카드 위에 여러 개가 올라가도 시끄럽지 않다.
const BADGE_BASE = 'inline-flex items-center rounded-control border px-2 py-0.5 text-[11px] font-semibold';

const gradeStyle = (grade: string) => {
  if (grade === 'Great') return 'text-positive border-positive/35 bg-positive-soft';
  if (grade === 'Good') return 'text-accent border-accent/35 bg-accent-soft';
  if (grade === 'Normal') return 'text-caution border-caution/35 bg-caution-soft';
  return 'text-ink-3 border-line-strong bg-paper-2';
};

const compStyle = (compIdx: string) => {
  if (compIdx === '낮음') return 'text-positive border-positive/35 bg-positive-soft';
  if (compIdx === '중간') return 'text-caution border-caution/35 bg-caution-soft';
  return 'text-critical border-critical/35 bg-critical-soft';
};

// ─── 메인 컴포넌트 ────────────────────────────────────────────────────────────
export function SourcingFinder() {
  // 키워드 발굴
  const [seedInput, setSeedInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seedStat, setSeedStat] = useState<KeywordStat | null>(null);
  const [currentSeed, setCurrentSeed] = useState<string | null>(null);
  const [keywords, setKeywords] = useState<KeywordStat[]>([]);
  const [cached, setCached] = useState(false);
  const [seedTrail, setSeedTrail] = useState<string[]>([]);
  const [activeKwCategory, setActiveKwCategory] = useState<string | null>(null);
  const [activeMonth, setActiveMonth] = useState<number | null>(null);
  // 데이터랩 월별 트렌드: keyword → { monthlyAvg, peakMonths, seasonality, insufficient }
  const [trendMap, setTrendMap] = useState<Record<string, any>>({});
  const [trendLoading, setTrendLoading] = useState<string | null>(null);
  const [openTrend, setOpenTrend] = useState<string | null>(null);
  // 관심 키워드 리포트 (크론이 축적한 리뷰 증가 속도)
  // 주간 소싱 브리핑
  const [briefing, setBriefing] = useState<any | null>(null);
  // 상품 리뷰 분석
  const [reviewTarget, setReviewTarget] = useState<Product | null>(null);
  const [reviewData, setReviewData] = useState<any | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  // 관심 상품 순위 추적 (목록·관리는 '순위 추적' 탭, 여기선 원클릭 등록만)
  const [rankAdded, setRankAdded] = useState<Record<string, boolean>>({});

  // 필터/정렬 (키워드)
  // 검색어로 찾았을 때는 관련도순이 기본이다. 기회점수순으로 늘어놓으면 검색어와
  // 가장 가까운 키워드가 40번째 줄에 가 있어 셀러가 자기가 찾던 말을 다시 찾아야 한다.
  const [sortKey, setSortKey] = useState<'relevance' | 'opportunityScore' | 'monthlyVolume' | 'monthlyClicks' | 'competition'>('relevance');
  const [minVolume, setMinVolume] = useState('100');
  // 표 필터 — 키워드 글자, 등급, 경쟁강도. 132개 목록에서 원하는 줄만 남긴다.
  const [kwFilter, setKwFilter] = useState('');
  const [gradeFilter, setGradeFilter] = useState<'all' | 'Great' | 'Good' | 'Normal' | 'Bad'>('all');
  const [compFilter, setCompFilter] = useState<'all' | '낮음' | '중간' | '높음'>('all');

  // 관심 키워드

  // 쿠팡 상품 분석
  const [activeKeyword, setActiveKeyword] = useState<string | null>(null);
  // 2쪽을 뒤에서 읽는 동안 다른 키워드로 넘어갔는지 보려고 최신 값을 따로 둔다
  const activeKwRef = useRef<string | null>(null);
  const [morePages, setMorePages] = useState(false);
  const [prodLoading, setProdLoading] = useState(false);
  const [prodError, setProdError] = useState<string | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [market, setMarket] = useState<Market | null>(null);
  const [myProducts, setMyProducts] = useState<MyProductHit[]>([]);
  const [servedFrom, setServedFrom] = useState<string>('fresh');
  // 쿠팡 정책으로 새로 수집하지 못할 때: 직접 붙여넣기 칸을 보여 준다 (Sourcing/CoupangPaste.tsx)
  const [prodPaused, setProdPaused] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [capturedAt, setCapturedAt] = useState<string | null>(null);
  const activeVolRef = useRef(0);
  const [prodDebug, setProdDebug] = useState<string | null>(null);
  // 1688 소싱처(중달이) 추천인 안내 — 버튼을 누른 뒤 잠깐 뜬다
  // 1688 소싱처(중달이) 팝업 — 추천인 코드 복사와 이동 버튼만 둔다
  const [referralModal, setReferralModal] = useState<{ imageUrl: string; copied: boolean; blocked: boolean } | null>(null);
  const [rocketFilter, setRocketFilter] = useState<'all' | 'general' | 'jet' | 'rocket'>('all');
  const [prodSort, setProdSort] = useState<'opportunityScore' | 'reviewCount' | 'rank' | 'priceAsc'>('rank');
  const [excludeBrands, setExcludeBrands] = useState(true);
  const [gemMode, setGemMode] = useState(false);
  const [prodMinPrice, setProdMinPrice] = useState('');
  const [prodMaxPrice, setProdMaxPrice] = useState('');
  const productsRef = useRef<HTMLDivElement>(null);

  // [마진 분석]로 고른 상품 — 아래 손익 계산기가 이 값으로 채워진다
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  // 마진 계산은 버튼을 눌렀을 때만 창으로 띄운다 — 화면에 늘 펼쳐 두면 분석 결과가 묻힌다
  const [calcOpen, setCalcOpen] = useState(false);


  // ─── 카테고리 한정어 ──────────────────────────────────────────────────────
  // 추천 키워드는 카테고리로 뽑히지만 쿠팡 검색은 키워드만 받는다. 성별·연령이
  // 갈리는 카테고리는 검색어 앞에 그 말을 붙인다. 키워드에 이미 들어 있으면
  // 그대로 둔다 ("여성 경량패딩"이 "여성 여성 경량패딩"이 되면 안 된다).
  const CATEGORY_QUALIFIER: Record<string, { prefix: string; has: RegExp }> = {
    '여성패션': { prefix: '여성', has: /여성|여자|우먼|레이디|women|woman|lady/i },
    '남성패션': { prefix: '남성', has: /남성|남자|맨즈|men\b|man\b|mens/i },
    '출산/유아': { prefix: '유아', has: /유아|아기|아동|키즈|베이비|신생아|주니어|임산부|출산/i },
  };
  const qualifyForCategory = (kw: string, cat: string | null): string => {
    const q = cat ? CATEGORY_QUALIFIER[cat] : undefined;
    if (!q || q.has.test(kw)) return kw;
    return `${q.prefix} ${kw}`;
  };

  // ─── API: 키워드 발굴 ───────────────────────────────────────────────────────
  const fetchKeywords = async (kw: string, mode: 'new' | 'drill' | 'trail' = 'new') => {
    const trimmed = kw.trim();
    if (!trimmed) return;
    setActiveKwCategory(null);
    setActiveMonth(null);
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/sourcing?type=keywords&seed=${encodeURIComponent(trimmed)}`, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data.error) {
        setError(data.error || '키워드 조회 실패');
        return;
      }
      setSeedStat(data.seedStat || null);
      setKeywords(Array.isArray(data.keywords) ? data.keywords : []);
      setCached(!!data.cached);
      setCurrentSeed(trimmed);
      setSeedInput(trimmed);
      setSortKey('relevance');
      if (mode === 'new') setSeedTrail([trimmed]);
      else if (mode === 'drill') setSeedTrail(prev => [...prev.filter(s => s !== trimmed), trimmed]);
      else setSeedTrail(prev => prev.slice(0, prev.indexOf(trimmed) + 1));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  // ─── API: 카테고리 추천 키워드 (시드 없이) ──────────────────────────────────
  const fetchCategoryKeywords = async (cat: string) => {
    setActiveKwCategory(cat);
    setActiveMonth(null);
    setLoading(true);
    setError(null);
    setSeedStat(null);
    setSortKey(k => (k === 'relevance' ? 'opportunityScore' : k));
    setSeedTrail([]);
    setSeedInput('');
    setCurrentSeed(cat);
    try {
      const res = await fetch(`/api/sourcing?type=keywords&category=${encodeURIComponent(cat)}`, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data.error) {
        setError(data.error || '추천 키워드 조회 실패');
        setKeywords([]);
        return;
      }
      setKeywords(Array.isArray(data.keywords) ? data.keywords : []);
      setCached(!!data.cached);
    } catch (e: any) {
      setError(e.message);
      setKeywords([]);
    } finally {
      setLoading(false);
    }
  };

  const fetchMonthKeywords = async (m: number) => {
    setActiveMonth(m);
    setActiveKwCategory(null);
    setLoading(true);
    setError(null);
    setSeedStat(null);
    setSortKey(k => (k === 'relevance' ? 'opportunityScore' : k));
    setSeedTrail([]);
    setSeedInput('');
    setCurrentSeed(`${m}월 시즌`);
    try {
      const res = await fetch(`/api/sourcing?type=keywords&month=${m}`, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data.error) {
        setError(data.error || '월별 시즌 키워드 조회 실패');
        setKeywords([]);
        return;
      }
      setKeywords(Array.isArray(data.keywords) ? data.keywords : []);
      setCached(!!data.cached);
    } catch (e: any) {
      setError(e.message);
      setKeywords([]);
    } finally {
      setLoading(false);
    }
  };

  // ─── API: 데이터랩 월별 트렌드 (계절성) ─────────────────────────────────────
  const ensureTrend = async (kw: string): Promise<void> => {
    if (trendMap[kw]) return;
    try {
      const res = await fetch(`/api/sourcing?type=trend&keyword=${encodeURIComponent(kw)}`, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data.error) {
        setTrendMap(prev => ({ ...prev, [kw]: { keyword: kw, error: data.error || '트렌드 조회 실패' } }));
      } else {
        const t = (data.trends || []).find((x: any) => x.keyword === kw) || data.trends?.[0];
        setTrendMap(prev => ({ ...prev, [kw]: t || { keyword: kw, insufficient: true } }));
      }
    } catch (e: any) {
      setTrendMap(prev => ({ ...prev, [kw]: { keyword: kw, error: e.message } }));
    }
  };

  const fetchTrend = async (kw: string) => {
    if (openTrend === kw) { setOpenTrend(null); return; }
    if (trendMap[kw]) { setOpenTrend(kw); return; }
    setTrendLoading(kw);
    await ensureTrend(kw);
    setOpenTrend(kw);
    setTrendLoading(null);
  };

  // 계절성 요약 (배지용): 피크 월 + 소싱 적기
  const seasonalitySummary = (t: any): { label: string; prep?: string } | null => {
    if (!t || t.error || t.insufficient || !Array.isArray(t.monthlyAvg) || t.monthlyAvg.length === 0) return null;
    const peaks: number[] = Array.isArray(t.peakMonths) ? t.peakMonths : [];
    const flat = peaks.length === 0 || peaks.length > 4 || (t.seasonality > 0 && t.seasonality < 1.4);
    if (flat) return { label: '연중 고른 수요' };
    const p = peaks[0];
    const a = ((p - 3 + 12) % 12) + 1;
    const b = ((p - 2 + 12) % 12) + 1;
    return { label: `매년 ${peaks.join('·')}월 피크`, prep: `${a}~${b}월 소싱 적기` };
  };

  // ─── API: 주간 소싱 브리핑 ──────────────────────────────────────────────────
  const fetchBriefing = async () => {
    try {
      const res = await fetch('/api/sourcing?type=briefing', { headers: authHeaders() });
      const data = await readJson(res);
      if (res.ok && !data.error) setBriefing(data);
    } catch { /* 브리핑 실패는 조용히 무시 */ }
  };

  // ─── API: 관심 상품 순위 추적 (원클릭 등록 — 관리는 '순위 추적' 탭에서) ────────
  const addRankWatch = async (keyword: string, product: string, name = ''): Promise<boolean> => {
    const params = new URLSearchParams({ type: 'rankwatch', action: 'add', keyword: keyword.trim(), product: product.trim() });
    if (name) params.set('name', name.slice(0, 150));
    try {
      const res = await fetch(`/api/sourcing?${params.toString()}`, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data.error) { alert(data.error || '순위 추적 등록 실패'); return false; }
      return true;
    } catch (e: any) {
      alert(e.message);
      return false;
    }
  };

  useEffect(() => {
    fetchBriefing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── API: 상품 리뷰 분석 ────────────────────────────────────────────────
  const fetchReviewAnalysis = async (p: Product) => {
    setReviewTarget(p);
    setReviewData(null);
    setReviewLoading(true);
    try {
      // 상품번호만 보내면 서버가 대표 옵션의 리뷰를 찾는다. 검색에서 받은
      // 주소에는 옵션 번호가 들어 있어, 있으면 그대로 넘긴다.
      let url = `/api/sourcing?type=reviews&product=${encodeURIComponent(p.productUrl || p.productId)}&name=${encodeURIComponent(p.productName.slice(0, 100))}`;
      // 확장프로그램(1.3.0+)이 있으면 내 크롬으로 리뷰를 읽어 보낸다 — 서버 수집은 리뷰가 많은
      // 상품에서 1~2분 걸리고 자주 막힌다. 못 읽으면 예전처럼 서버가 수집한다.
      let res: Response | null = null;
      let data: any = null;
      if (coupangExtEnabled() && !coupangExtHold()) {
        res = await fetch(`${url}&browser=1`, { headers: authHeaders() });
        data = await safeJson(res);
        if (res.ok && data?.needPages && Array.isArray(data.urls)) {
          const got = await runCoupangReviewsViaExtension(data.urls, String(data.referer || ''));
          coupangExtUsed(got.reason);
          res = null;
          if (got.pages.length > 0) {
            res = await fetch(url, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ pages: got.pages }) });
            data = await safeJson(res);
          } else {
            url = `${url}&ext=${encodeURIComponent(`${extensionVersion()}:${got.reason}`.slice(0, 300))}`;
          }
        }
      }
      if (!res) {
        res = await fetch(url, { headers: authHeaders() });
        data = await safeJson(res);
      }
      setReviewData(data);
      if (typeof data.remaining === 'number') {
        window.dispatchEvent(new CustomEvent('usage-updated', { detail: { remaining: data.remaining } }));
      }
    } catch (e: any) {
      setReviewData({ error: e.message });
    } finally {
      setReviewLoading(false);
    }
  };

  // ─── API: 쿠팡 상품 분석 ────────────────────────────────────────────────────
  const fetchProducts = async (rawKw: string, volume = 0) => {
    // 카테고리에서 고른 키워드는 카테고리를 붙여 찾는다. "여성패션 › 경량패딩"을
    // 그냥 "경량패딩"으로 검색하면 남성 패딩이 섞여 나온다.
    const kw = qualifyForCategory(rawKw, activeKwCategory);
    setActiveKeyword(kw);
    activeKwRef.current = kw;
    void ensureTrend(kw); // 시장 분석 헤더의 계절성 배지용 (7일 캐시라 부담 없음)
    setProdLoading(true);
    setProdError(null);
    setProdPaused(false);
    setManualOpen(false);
    activeVolRef.current = volume;
    setTimeout(() => productsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    try {
      const params = new URLSearchParams({ type: 'products', keyword: kw });
      // 2쪽까지 넓혀 보는 기능은 꺼 둔다 (1쪽 상품 수 유지) — 켜려면 SECOND_PAGE를 true로
      if (SECOND_PAGE) params.set('pages', '2');
      if (volume > 0) params.set('volume', String(volume));
      // 확장프로그램(1.2.0+)이 있으면 내 크롬으로 쿠팡 검색 화면을 읽어 보낸다 — 빠르고 차단이 거의 없다.
      // 서버에 최근 결과가 있으면 그걸 쓰고, 확장이 못 읽으면 예전처럼 서버가 수집한다.
      let url = `/api/sourcing?${params.toString()}`;
      let res: Response | null = null;
      let data: any = null;
      if (coupangExtEnabled() && !coupangExtHold()) {
        res = await fetch(`${url}&browser=1`, { headers: authHeaders() });
        data = await readJson(res);
        if (res.ok && data?.needHtml) {
          const got = await runCoupangSearchViaExtension(kw);
          coupangExtUsed(got.reason);
          res = null;
          // 서버가 받는 한도(4.5MB)를 넘지 않게 보낼 크기를 미리 잰다
          const body = got.html ? JSON.stringify({ html: got.html }) : '';
          if (body && new Blob([body]).size <= 4_200_000) {
            res = await fetch(url, { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body });
            data = await readJson(res);
            if (res.status === 413) res = null; // 너무 커서 거절됨 → 서버 수집으로
          }
          // 못 읽은 까닭을 서버에 남긴다 (짧은 상태 기록뿐) — 다음 수집에서 고칠 수 있게
          if (!res) url = `${url}&ext=${encodeURIComponent(`${extensionVersion()}:${got.html ? 'big=' + got.html.length : got.reason}`.slice(0, 160))}`;
        }
      }
      if (!res) {
        res = await fetch(url, { headers: authHeaders() });
        data = await readJson(res);
      }
      if (!res.ok || (data.error && !data.products?.length)) {
        // 정책으로 멈춘 경우는 오류가 아니다 — 직접 가져오는 방법을 보여 준다
        if (data?.paused) setProdPaused(true);
        else setProdError(data.error || '상품 조회 실패');
        setProducts([]);
        setMarket(null);
        return;
      }
      applyProductData(data);
      // 1쪽(36개)만 받았으면 2쪽을 뒤에서 이어 읽는다 — 화면은 먼저 보여 주고, 오면 72개쯤으로 넓힌다
      if (SECOND_PAGE && data.pages !== 2 && data.servedFrom !== 'stale' && (data.products?.length ?? 0) >= 20 && coupangPagesOk() && !coupangExtHold(true)) {
        void loadSecondPage(kw, `/api/sourcing?${params.toString()}`);
      }
    } catch (e: any) {
      setProdError(e.message);
      setProducts([]);
      setMarket(null);
    } finally {
      setProdLoading(false);
    }
  };
  /** 서버가 준 분석 결과를 화면에 올린다 */
  const applyProductData = (data: any) => {
    const savedPrices = JSON.parse(localStorage.getItem('1688prices') || '{}');
    setProducts((data.products || []).map((p: Product) => ({
      ...p,
      estimated1688Price: savedPrices[p.productId] || undefined,
    })));
    setMarket(data.market || null);
    setMyProducts(Array.isArray(data.myProducts) ? data.myProducts : []);
    setServedFrom(data.servedFrom || 'fresh');
    setCapturedAt(typeof data.capturedAt === 'string' ? data.capturedAt : null);
    setProdDebug(data.parseDebug || null);
    if (typeof data.remaining === 'number') {
      window.dispatchEvent(new CustomEvent('usage-updated', { detail: { remaining: data.remaining } }));
    }
  };
  /** 회원이 쿠팡에서 복사해 붙여 넣은 검색 화면을 보내 분석한다. 실패하면 까닭을 돌려준다 */
  const submitPastedSearch = async (html: string): Promise<string | null> => {
    const kw = activeKwRef.current;
    if (!kw) return '키워드를 먼저 골라 주세요.';
    const params = new URLSearchParams({ type: 'products', keyword: kw });
    if (activeVolRef.current > 0) params.set('volume', String(activeVolRef.current));
    const res = await fetch(`/api/sourcing?${params.toString()}`, {
      method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ manual: true, html }),
    });
    const data = await readJson(res);
    if (res.status === 413) return '내용이 너무 큽니다. 검색 결과 한 쪽만 복사해 주세요.';
    if (!res.ok || !data?.products?.length) return data?.error || '분석하지 못했습니다.';
    if (activeKwRef.current !== kw) return null;
    setProdPaused(false); setManualOpen(false); setProdError(null);
    applyProductData(data);
    return null;
  };
  /** 2쪽을 확장프로그램으로 읽어 서버에 맡기고, 합친 결과로 화면을 바꾼다. 그사이 다른 키워드를 열었으면 버린다 */
  const loadSecondPage = async (kw: string, url: string) => {
    setMorePages(true);
    try {
      await new Promise(r => setTimeout(r, 2000 + Math.random() * 1500));
      if (activeKwRef.current !== kw) return;
      if (!(await putCoupangSearchPage(kw, 2, getToken() ?? ''))) return;
      const res = await fetch(url, { headers: authHeaders() });
      const data = await readJson(res);
      if (!res.ok || data?.pages !== 2 || !Array.isArray(data.products) || activeKwRef.current !== kw) return;
      const savedPrices = JSON.parse(localStorage.getItem('1688prices') || '{}');
      setProducts(data.products.map((p: Product) => ({ ...p, estimated1688Price: savedPrices[p.productId] || undefined })));
      setMarket(data.market || null);
      setMyProducts(Array.isArray(data.myProducts) ? data.myProducts : []);
    } catch { /* 1쪽 결과를 그대로 둔다 */ } finally {
      setMorePages(false);
    }
  };

  // 마진 계산은 손익 계산기(SourcingProfit) 한 곳에서 한다. 예전에는 여기에도
  // 계산기가 있었는데 수수료 12%·배송비 3,000원이 코드에 박혀 있어 실측 비율을
  // 쓰는 손익 계산기와 다른 답을 냈다. 둘이 다르면 어느 쪽도 못 믿는다.
  const openCalcForProduct = (p: Product) => {
    setSelectedProduct(p);
    setCalcOpen(true);
  };

  // ─── 1688 소싱 ─────────────────────────────────────────────────────────────
  // 새 창이 안 뜨면 대개 팝업 차단이다. 창을 먼저 열어 손에 쥐고(클릭 안에서만
  // 허용된다) 거기로 폼을 보낸다. 창이 안 열리면 null이 오므로 그때는 안내에
  // 직접 누를 링크를 남긴다 — 링크 클릭은 팝업 차단에 안 걸린다.
  const submit1688ImageSearch = (imageUrl: string): boolean => {
    const win = window.open('', 'hoonpro-1688');
    if (!win) return false;
    if (!imageUrl) { win.location.href = 'https://jungdari.com'; return true; }
    try {
      win.document.write('<p style="font:14px sans-serif;padding:24px">중달이(1688 소싱처)로 이동하는 중...</p>');
    } catch { /* 이미 다른 문서가 있으면 그냥 넘어간다 */ }
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = 'https://jungdari.com/search1688/image/string';
    form.target = 'hoonpro-1688';
    const sourceInput = document.createElement('input');
    sourceInput.type = 'hidden'; sourceInput.name = 'source'; sourceInput.value = imageUrl;
    const pageInput = document.createElement('input');
    pageInput.type = 'hidden'; pageInput.name = 'beginPage'; pageInput.value = '1';
    form.appendChild(sourceInput); form.appendChild(pageInput);
    document.body.appendChild(form); form.submit(); document.body.removeChild(form);
    return true;
  };

  // 예전에는 여기서 추천인 이벤트 팝업으로 한 번 가로막았다. '오늘 그만보기'를
  // 눌러도 다음 날 또 떠서, 기억에 남는 건 혜택이 아니라 팝업이었다. 그런데
  // 팝업을 걷어내면서 안내 자체가 사라져 코드를 아는 사람이 없어졌다.
  //
  // 중달이는 다른 사이트라 가입 칸을 우리가 대신 채울 수는 없다. 대신 누르는
  // 순간 코드를 클립보드에 넣고, 가로막지 않는 안내를 잠깐 띄운다. 가입 칸에
  // 붙여넣기만 하면 된다.
  const copyReferralCode = async () => {
    try {
      await navigator.clipboard.writeText(JUNGDARI_REFERRAL_CODE);
      setReferralModal(m => (m ? { ...m, copied: true } : m));
    } catch {
      /* 클립보드가 막힌 브라우저 — 코드는 화면에 그대로 있다 */
    }
  };
  // 버튼을 누르면 먼저 팝업이 뜬다. 새 창은 팝업 안의 [이동] 클릭에서 연다 —
  // 클릭 안에서 열어야 팝업 차단에 안 걸린다.
  /** [1688 찾기] — 사진의 돋보기와 같은 일: 이 상품 사진으로 1688에서 같은 상품을 찾는다 */
  const findOn1688 = (p: Product) => openAliSearch({ image: p.productImage, name: p.productName, price: p.productPrice, id: p.productId });
  /** 1688 결과에서 고른 가격(위안)을 이 상품의 원가로 적어 두고 마진 계산을 연다 */
  const pick1688Cost = (productId: string, cny: number) => {
    setProducts(prev => prev.map(p => (p.productId === productId ? { ...p, estimated1688Price: cny } : p)));
    try { const saved = JSON.parse(localStorage.getItem('1688prices') || '{}'); saved[productId] = cny; localStorage.setItem('1688prices', JSON.stringify(saved)); } catch { /* 저장이 막힌 브라우저 */ }
    const p = products.find(x => x.productId === productId);
    if (p) openCalcForProduct({ ...p, estimated1688Price: cny });
  };
  const handle1688Click = (target: Product | 'generic') => {
    setReferralModal({ imageUrl: target === 'generic' ? '' : target.productImage, copied: false, blocked: false });
  };
  const go1688 = () => {
    if (!referralModal) return;
    const opened = submit1688ImageSearch(referralModal.imageUrl);
    if (opened) setReferralModal(null);
    else setReferralModal(m => (m ? { ...m, blocked: true } : m));
  };

  // ─── 파생 목록 ──────────────────────────────────────────────────────────────
  const sourceList = keywords;
  // 관련도순은 검색어가 있을 때만 뜻이 있다. 카테고리·시즌 모드면 기회점수순으로 본다
  const seedForRelevance = seedStat?.keyword || (!activeKwCategory && !activeMonth ? currentSeed : null);
  const effectiveSort = sortKey === 'relevance' && !seedForRelevance ? 'opportunityScore' : sortKey;
  const filteredKeywords = sourceList
    .filter(k => k.monthlyVolume >= (Number(minVolume) || 0))
    .filter(k => !kwFilter.trim() || k.keyword.replace(/\s+/g, '').includes(kwFilter.replace(/\s+/g, '')))
    .filter(k => gradeFilter === 'all' || k.grade === gradeFilter)
    .filter(k => compFilter === 'all' || k.compIdx === compFilter);
  const sortedKeywords = effectiveSort === 'relevance'
    ? sortByRelevance(seedForRelevance as string, filteredKeywords)
    : [...filteredKeywords].sort((a, b) => {
        if (effectiveSort === 'competition') return a.competition - b.competition;
        return (b[effectiveSort] as number) - (a[effectiveSort] as number);
      });
  // 검색어 자체는 정렬·필터와 상관없이 늘 첫 줄. 셀러가 찾던 그 말이 맨 위에 있어야 한다
  const displayKeywords = seedStat
    ? [seedStat, ...sortedKeywords.filter(k => k.keyword !== seedStat.keyword)]
    : sortedKeywords;

  const displayProducts = [...products]
    .filter(p => !excludeBrands || !p.isBrand)
    .filter(p => rocketFilter === 'all' || p.deliveryType === rocketFilter)
    .filter(p => !prodMinPrice || p.productPrice >= Number(prodMinPrice))
    .filter(p => !prodMaxPrice || p.productPrice <= Number(prodMaxPrice))
    // 숨은 보석: 수요는 검증됐지만(리뷰 30~1000) 로켓·브랜드가 장악하지 않은 자리
    .filter(p => !gemMode || (p.reviewCount >= 30 && p.reviewCount <= 1000 && p.deliveryType !== 'rocket' && !p.isBrand))
    .sort((a, b) => {
      if (prodSort === 'rank') return a.rank - b.rank;
      if (prodSort === 'priceAsc') return a.productPrice - b.productPrice;
      if (prodSort === 'reviewCount') return b.reviewCount - a.reviewCount;
      return b.calculated.opportunityScore - a.calculated.opportunityScore;
    });

  const { stats: wingStats, reload: reloadWingStats } = useWingStats(displayProducts);
  // 표가 기본 — 여러 상품의 숫자를 견주기 좋다. 고른 보기는 기억해 둔다
  const [productView, setProductView] = useState<ProductView>(() => {
    const v = localStorage.getItem('sourcingProductView');
    return v === 'card' || v === 'rank' ? v : 'table';
  });
  const changeProductView = (v: ProductView) => {
    setProductView(v);
    try { localStorage.setItem('sourcingProductView', v); } catch { /* 무시 */ }
  };

  // 평균 판매가는 아래 목록에 실제로 보이는 상품 기준이다. 전체 평균은 80만원짜리 한 개에
  // 끌려 올라가 목록의 가격대(3~5만원)와 동떨어진 숫자가 됐다. 필터를 바꾸면 같이 바뀐다.
  // 광고로 파는 시장인지 — 판매량을 알면 판매량 기준, 모르면 상품 수 기준 (추정)
  // [데이터 가져오기]로 판매 데이터를 받은 뒤에만 보여준다 — 받기 전에는 근거가 노출 자리뿐이라 숫자가 앞서 나간다
  const hasSalesData = displayProducts.length > 0 && displayProducts.filter(p => wingStats[p.productId]).length * 2 >= displayProducts.length;
  // 필터(브랜드 제외·가격)와 상관없이 검색 화면 전체로 센다 — 필터가 광고 자리를 빼면 비중이 달라진다
  const typeMix = hasSalesData ? exposureMix(products, p => wingStats[p.productId]?.pv28) : null;
  const shownCategories = displayProducts.map(p => wingStats[p.productId]?.category).filter((c): c is string => !!c);
  const shownPrices = displayProducts.map(p => p.productPrice).filter(v => v > 0);
  const shownPrice = shownPrices.length > 0
    ? { avg: Math.round(shownPrices.reduce((a, b) => a + b, 0) / shownPrices.length), min: Math.min(...shownPrices), max: Math.max(...shownPrices), count: shownPrices.length }
    : null;

  // ─── CSV 내보내기 ───────────────────────────────────────────────────────────
  const downloadCSV = (name: string, headers: string[], rows: (string | number)[][]) => {
    const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
    const csv = [headers, ...rows].map(r => r.map(esc).join(',')).join('\n');
    const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };

  const exportKeywordsCSV = () => downloadCSV(
    `키워드발굴_${currentSeed || 'result'}.csv`,
    ['키워드', '월간검색량', 'PC검색량', '모바일검색량', '월평균클릭', '경쟁강도', '기회점수', '등급', '쿠팡링크'],
    displayKeywords.map(k => [k.keyword, k.monthlyVolume, k.monthlyPcVolume, k.monthlyMobileVolume, k.monthlyClicks, k.compIdx, k.opportunityScore, k.grade, coupangSearchUrl(k.keyword)]),
  );

  const exportProductsCSV = () => downloadCSV(
    `쿠팡분석_${activeKeyword || 'products'}.csv`,
    ['순위', '상품명', '가격', '평점', '리뷰수', '리뷰증가/일', '배송유형', '기회점수', '등급', '쿠팡링크'],
    displayProducts.map(p => [
      p.rank, p.productName, p.productPrice, p.rating, p.reviewCount,
      p.reviewGrowthPerDay ?? '', p.deliveryType === 'rocket' ? '로켓' : p.deliveryType === 'jet' ? '판매자로켓' : '일반',
      p.calculated.opportunityScore, p.calculated.grade, p.productUrl,
    ]),
  );


  const verdictText: Record<Market['entryVerdict'], { label: string; desc: string; color: string }> = {
    Excellent: { label: '진입 기회 높음', desc: '로켓 비중이 낮고 경쟁이 약한 시장', color: 'text-positive' },
    Good: { label: '진입 가능', desc: '로켓과 일반 셀러가 공존하는 시장', color: 'text-accent' },
    Fair: { label: '진입 주의', desc: '로켓 비중이 높은 편 — 차별화 필요', color: 'text-caution' },
    Bad: { label: '진입 비추천', desc: '쿠팡 직매입(로켓)이 장악한 시장', color: 'text-critical' },
  };

  // ─── 렌더 ───────────────────────────────────────────────────────────────────
  return (
    <div className="min-h-screen bg-ground text-ink">
      {/* 사진으로 1688 상품 찾기 — 결과 창 */}
      <AliSearchHost pickLabel="원가로 넣고 마진 보기" onPick={(t, _item, cny) => { if (t.id) pick1688Cost(t.id, cny); }} />
      {/* 1688 소싱처(중달이) 팝업 — 추천인 코드 복사 + 이동 */}
      <AnimatePresence>
        {referralModal && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={() => setReferralModal(null)}
              className="fixed inset-0 z-[80] bg-ground/70 backdrop-blur-sm" />
            <motion.div initial={{ scale: 0.96, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.96, opacity: 0 }}
              role="dialog" aria-modal="true"
              className="fixed inset-0 z-[90] m-auto h-fit w-[92%] max-w-[440px] overflow-hidden rounded-panel border border-line bg-paper shadow-overlay">
              <div className="flex items-start justify-between gap-4 px-7 pb-2 pt-7">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-widest text-accent">1688 소싱처</p>
                  <h3 className="mt-1.5 text-[19px] font-semibold text-ink">중달이로 이동합니다</h3>
                </div>
                <button onClick={() => setReferralModal(null)} className="rounded-full p-1.5 text-ink-3 transition-all hover:bg-paper-2 hover:text-ink">
                  <X className="h-5 w-5" />
                </button>
              </div>
              <div className="flex flex-col gap-4 px-7 pb-6 pt-2">
                <p className="text-[14px] leading-relaxed text-ink-2">중달이 회원가입 시 추천인 코드를 넣어주세요.</p>
                <div className="flex items-center justify-between gap-3 rounded-card border border-accent-line bg-accent-soft px-5 py-4">
                  <span className="text-[22px] font-bold tracking-wide text-ink">{JUNGDARI_REFERRAL_CODE}</span>
                  <button
                    type="button"
                    onClick={copyReferralCode}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-control bg-accent px-4 text-[13.5px] font-bold text-ground transition-opacity hover:opacity-90"
                  >
                    {referralModal.copied ? <><Check className="h-4 w-4" />복사됨</> : <><Copy className="h-4 w-4" />hoonpro05 복사</>}
                  </button>
                </div>
                {referralModal.blocked && (
                  <p className="rounded-control border border-caution/40 bg-caution-soft px-3 py-2 text-[13px] leading-relaxed text-ink">
                    브라우저가 새 창을 막았습니다. 주소창 오른쪽의 팝업 차단 아이콘에서 hoonproai.com을 허용하거나, 여기서{' '}
                    <a href="https://jungdari.com" target="_blank" rel="noreferrer" className="font-semibold text-accent underline underline-offset-2">중달이 열기</a>
                    를 눌러주세요.
                  </p>
                )}
              </div>
              <div className="flex gap-2 border-t border-line px-7 pb-7 pt-4">
                <button onClick={() => setReferralModal(null)} className="flex-1 rounded-card bg-paper-2 py-3 text-[13.5px] font-semibold text-ink transition-all hover:bg-line">닫기</button>
                <button onClick={go1688} className="flex-1 rounded-card bg-accent py-3 text-[13.5px] font-bold text-ground transition-all hover:bg-accent-hover">
                  중달이로 이동
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
      <main className="mx-auto max-w-[1240px] px-6 py-8 flex flex-col gap-6 bg-paper">

        {/* 헤더 라인 */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2 px-4 py-2 bg-accent-soft rounded-card">
            <KeyRound className="w-4 h-4 text-accent" />
            <span className="text-sm font-semibold text-accent">황금 키워드 발굴 + 쿠팡 실데이터 분석</span>
          </div>
          <p className="text-[11px] text-ink-3 font-semibold hidden md:block">
            쿠팡 실시간 수집 데이터 기반
          </p>
          <div className="flex items-center gap-2 ml-auto">
            <button onClick={() => { setSelectedProduct(null); setCalcOpen(true); }}
              className="flex items-center gap-1.5 rounded-control border border-line px-3 py-1.5 text-[12px] font-medium text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
              <Calculator className="w-3.5 h-3.5" />마진 계산기
            </button>
          </div>
        </div>

        <ExtInstallBanner />

        {/* 주간 소싱 브리핑 — 다음 달 시즌 키워드 중 기회점수 상위 */}
        {briefing?.items?.length > 0 && (
          <div className="rounded-panel border border-accent-line bg-accent-soft p-5">
            <p className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-widest text-accent">
              <Zap className="h-3.5 w-3.5" />
              이번 주 추천 소싱 키워드 TOP {briefing.items.length}
            </p>
            <p className="mb-3 text-[12px] text-ink-2">
              <b className="text-ink">{briefing.month}월 판매</b>를 준비할 키워드 중 검색량·경쟁·계절성 기준 상위입니다.
              {briefing.leadMonths > 1 && <> 대표님 리드타임({briefing.leadMonths}개월 앞)에 맞춰 잡았습니다.</>}
              {' '}누르면 바로 쿠팡 분석이 실행됩니다.
            </p>
            <div className="flex gap-2 flex-wrap">
              {briefing.items.map((it: any) => (
                <button key={it.keyword} onClick={() => fetchProducts(it.keyword, it.monthlyVolume)}
                  className="group flex items-center gap-2 rounded-control border border-line bg-paper px-3 py-2 text-left transition-colors hover:border-accent">
                  <span className="text-[13px] font-semibold text-ink group-hover:text-accent">{it.keyword}</span>
                  <span className="text-[11px] tabular-nums text-ink-3">{Number(it.monthlyVolume).toLocaleString()}</span>
                  {Array.isArray(it.peakMonths) && it.peakMonths.length > 0 && it.peakMonths.length <= 4 && (
                    <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent">{it.peakMonths.join('·')}월 피크</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 월별 시즌 키워드 — 소싱은 판매 1~2개월 전에 시작해야 함 */}
        {(() => {
          const curMonth = new Date().getMonth() + 1;
          const recMonth1 = (curMonth % 12) + 1;
          const recMonth2 = (recMonth1 % 12) + 1;
          return (
            <div className="bg-paper rounded-panel p-5 border border-line">
              <p className="text-[10px] font-semibold uppercase tracking-widest text-ink-2 mb-1 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-accent" />
                월별 시즌 키워드 — 그 달에 잘 팔리는 시즌 상품
              </p>
              <p className="mb-3 text-[12px] text-ink-2">
                소싱→입고→판매까지 1~2개월 걸립니다. 지금은 {curMonth}월이니 <b className="text-accent">{recMonth1}월·{recMonth2}월 판매 상품</b>을 준비할 때입니다.
              </p>
              <div className="flex gap-2 flex-wrap">
                {Array.from({ length: 12 }, (_, i) => i + 1).map(m => {
                  const isRec = m === recMonth1 || m === recMonth2;
                  return (
                    <button key={m} onClick={() => fetchMonthKeywords(m)} disabled={loading}
                      className={`relative rounded-control border px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-50 ${
                        activeMonth === m
                          ? 'border-ink bg-ink text-paper'
                          : isRec
                            ? 'border-accent-line bg-accent-soft text-accent hover:border-accent'
                            : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'
                      }`}>
                      {m}월{isRec && activeMonth !== m ? ' ✓' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {/* 쿠팡 대표 카테고리 (시드 없이 추천 키워드) */}
        <div className="bg-paper rounded-panel p-5 border border-line">
          <p className="text-[10px] font-semibold uppercase tracking-widest text-ink-2 mb-3 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-accent" />
            쿠팡 대표 카테고리 — 찾을 상품이 떠오르지 않으면 카테고리만 눌러도 추천 키워드가 나옵니다
          </p>
          <div className="flex gap-2 flex-wrap">
            {KW_CATEGORIES.map(cat => (
              <button key={cat} onClick={() => fetchCategoryKeywords(cat)} disabled={loading}
                className={`rounded-control border px-3 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-50 ${
                  activeKwCategory === cat
                    ? 'border-ink bg-ink text-paper'
                    : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'
                }`}>
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* 검색바 */}
        <div className="flex flex-col items-stretch gap-2.5 rounded-card border-2 border-accent bg-paper p-3 shadow-[0_6px_20px_-10px_rgba(37,99,235,0.45)] sm:flex-row sm:items-center">
          <div className="flex-1 relative">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-accent" />
            <input
              type="text"
              value={seedInput}
              onChange={e => setSeedInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && fetchKeywords(seedInput)}
              placeholder="찾고 싶은 상품 입력 (예: 캠핑의자) — 연관 황금 키워드를 찾아드립니다"
              className="w-full rounded-control border border-line bg-paper py-3 pl-12 pr-4 text-[15px] font-medium text-ink outline-none transition-colors placeholder:font-normal placeholder:text-ink-3 focus:border-accent focus:ring-2 focus:ring-accent-soft"
            />
          </div>
          <button
            onClick={() => fetchKeywords(seedInput)}
            disabled={loading}
            className="flex items-center justify-center gap-2 rounded-control bg-accent px-7 py-3 text-[14px] font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            {loading ? <Loader2 className="animate-spin w-5 h-5" /> : <Sparkles className="w-5 h-5" />}
            키워드 발굴
          </button>
          {displayKeywords.length > 0 && (
            <button onClick={exportKeywordsCSV} className="flex items-center justify-center rounded-control border border-line px-3.5 py-2.5 text-ink-2 transition-colors hover:border-line-strong hover:text-ink" title="CSV로 저장">
              <Download className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* 심층 확장 경로 */}
        {seedTrail.length > 1 && (
          <div className="flex items-center gap-1.5 flex-wrap text-xs font-semibold text-ink-2">
            <Home className="w-3.5 h-3.5 text-ink-3" />
            {seedTrail.map((s, i) => (
              <React.Fragment key={s}>
                {i > 0 && <ChevronRight className="w-3 h-3 text-ink-3" />}
                <button onClick={() => fetchKeywords(s, 'trail')}
                  className={`px-2.5 py-1 rounded-control transition-all ${
                    s === currentSeed ? 'bg-accent text-paper' : 'bg-paper-2 hover:bg-accent-soft hover:text-accent'
                  }`}>
                  {s}
                </button>
              </React.Fragment>
            ))}
          </div>
        )}

        {error && (
          <div className="bg-critical-soft border border-critical/30 rounded-card p-4 text-critical text-sm font-semibold whitespace-pre-wrap">{error}</div>
        )}

        {/* 시드 키워드 요약 */}
        {seedStat && !loading && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-card border border-line bg-paper p-5">
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">"{seedStat.keyword}" 월간 검색량</p>
              <p className="text-[26px] font-semibold tracking-tight tabular-nums text-ink">{seedStat.monthlyVolume.toLocaleString()}</p>
              <p className="mt-1 text-[12px] text-ink-3">PC {seedStat.monthlyPcVolume.toLocaleString()} · 모바일 {seedStat.monthlyMobileVolume.toLocaleString()}</p>
            </div>
            <div className="rounded-card border border-line bg-paper p-5">
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">월평균 클릭수</p>
              <p className="text-[26px] font-semibold tracking-tight tabular-nums text-ink">{seedStat.monthlyClicks.toLocaleString()}</p>
              <p className="mt-1 text-[12px] text-ink-3">광고 클릭 기준 실측치</p>
            </div>
            <div className="rounded-card border border-line bg-paper p-5">
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">광고 경쟁도</p>
              <span className={`${BADGE_BASE} mt-1 ${compStyle(seedStat.compIdx)}`}>{seedStat.compIdx}</span>
              <p className="mt-2 text-[12px] text-ink-3">평균 노출 광고 {seedStat.adDepth}개</p>
            </div>
            <div className="rounded-card border border-line bg-paper p-5">
              <div className="flex items-center justify-between mb-1">
                <p className="text-[10px] font-semibold uppercase tracking-widest text-ink-2">기회점수</p>
              </div>
              <div className="flex items-center gap-3">
                <p className="text-[26px] font-semibold tracking-tight tabular-nums text-ink">{seedStat.opportunityScore}</p>
                <span className={`${BADGE_BASE} ${gradeStyle(seedStat.grade)}`}>{seedStat.grade}</span>
              </div>
              <button onClick={() => fetchProducts(seedStat.keyword, seedStat.monthlyVolume)}
                className="mt-2 text-[11px] font-semibold text-accent hover:text-accent-hover flex items-center gap-1">
                쿠팡 상품 분석 <ChevronRight className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}

        {/* 키워드 테이블 */}
        {loading ? (
          <div className="bg-paper rounded-panel border border-line p-12 flex flex-col items-center gap-4 text-ink-3">
            <Loader2 className="w-10 h-10 animate-spin text-accent" />
            <p className="text-sm font-semibold">훈프로AI 연관 키워드를 수집 중...</p>
          </div>
        ) : displayKeywords.length > 0 ? (
          <div className="bg-paper rounded-panel border border-line overflow-hidden">
            <div className="p-5 border-b border-line flex items-center gap-3 flex-wrap">
              <h3 className="text-sm font-semibold text-ink">
                {activeMonth
                    ? <>{activeMonth}월 시즌 추천 키워드 <span className="text-accent">{displayKeywords.length}개</span></>
                    : activeKwCategory
                      ? <>"{activeKwCategory}" 추천 키워드 <span className="text-accent">{displayKeywords.length}개</span></>
                      : <>연관 황금 키워드 <span className="text-accent">{displayKeywords.length}개</span></>}
              </h3>
              {cached && (
                <span className="text-[10px] font-semibold text-ink-3 flex items-center gap-1"><RefreshCw className="w-3 h-3" />캐시 데이터</span>
              )}
              <div className="flex items-center gap-1.5 ml-auto flex-wrap">
                <div className="flex items-center gap-1 bg-paper-2 rounded-control px-2 py-1">
                  <Search className="w-3 h-3 text-ink-3" />
                  <input
                    type="text"
                    value={kwFilter}
                    onChange={e => setKwFilter(e.target.value)}
                    placeholder="키워드 검색"
                    className="w-24 bg-transparent text-[12px] font-medium text-ink outline-none"
                  />
                  {kwFilter && (
                    <button type="button" onClick={() => setKwFilter('')} className="text-ink-3 hover:text-ink" title="지우기">
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1 bg-paper-2 rounded-control px-2 py-1.5">
                  <span className="text-[11px] text-ink-3">등급</span>
                  <select value={gradeFilter} onChange={e => setGradeFilter(e.target.value as any)}
                    className="cursor-pointer bg-transparent text-[12px] font-medium text-ink outline-none">
                    <option value="all">전체</option>
                    <option value="Great">Great</option>
                    <option value="Good">Good</option>
                    <option value="Normal">Normal</option>
                    <option value="Bad">Bad</option>
                  </select>
                </div>
                <div className="flex items-center gap-1 bg-paper-2 rounded-control px-2 py-1.5">
                  <span className="text-[11px] text-ink-3">경쟁</span>
                  <select value={compFilter} onChange={e => setCompFilter(e.target.value as any)}
                    className="cursor-pointer bg-transparent text-[12px] font-medium text-ink outline-none">
                    <option value="all">전체</option>
                    <option value="낮음">낮음</option>
                    <option value="중간">중간</option>
                    <option value="높음">높음</option>
                  </select>
                </div>
                <div className="flex items-center gap-1 bg-paper-2 rounded-control px-2 py-1">
                  <span className="text-[11px] text-ink-3">검색량 ≥</span>
                  <input type="number" value={minVolume} onChange={e => setMinVolume(e.target.value)}
                    className="w-16 bg-transparent text-[12px] font-medium tabular-nums text-ink outline-none" />
                </div>
                <div className="flex items-center gap-1 bg-paper-2 rounded-control px-2 py-1.5">
                  <ArrowUpDown className="w-3 h-3 text-ink-3" />
                  <select value={effectiveSort} onChange={e => setSortKey(e.target.value as any)}
                    className="cursor-pointer bg-transparent text-[12px] font-medium text-ink outline-none">
                    {seedForRelevance && <option value="relevance">검색어 관련도순</option>}
                    <option value="opportunityScore">기회점수순</option>
                    <option value="monthlyVolume">검색량순</option>
                    <option value="monthlyClicks">클릭수순</option>
                    <option value="competition">경쟁 낮은순</option>
                  </select>
                </div>
              </div>
            </div>
            {(
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    {/* 머리글과 본문의 칸 수가 같아야 한다. 예전에 ★ 버튼 칸을
                        지우면서 본문 td만 빠지고 머리글의 빈 th가 남아, 키워드가
                        40px짜리 칸에 갇혀 한 글자씩 세로로 쪼개졌다. */}
                    <tr className="border-b border-line text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">
                      <th className="px-3 py-2.5 text-left">키워드</th>
                      <th className="px-4 py-2.5 text-right">월간 검색량</th>
                      <th className="hidden px-4 py-2.5 text-right md:table-cell">월평균 클릭</th>
                      <th className="px-4 py-2.5 text-center">경쟁강도</th>
                      <th className="w-36 px-4 py-2.5 text-left">기회점수</th>
                      <th className="px-4 py-2.5 text-center">등급</th>
                      <th className="px-4 py-2.5 text-right">분석</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayKeywords.slice(0, 100).map(k => (
                      <React.Fragment key={k.keyword}>
                      <tr
                        className={`group border-b border-line transition-colors last:border-b-0 ${
                          activeKeyword === k.keyword ? 'bg-accent-soft' : 'hover:bg-paper-2'
                        }`}
                      >
                        <td className="whitespace-nowrap px-3 py-2.5 text-[13px] font-medium text-ink">
                          {k.keyword}
                          {seedStat && k.keyword === seedStat.keyword && (
                            <span className="ml-2 rounded-full bg-accent-soft px-2 py-0.5 text-[10.5px] font-semibold text-accent">검색어</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">
                          <span className="text-[13px] font-semibold text-ink">{k.monthlyVolume.toLocaleString()}</span>
                          <span className="mt-0.5 block text-[11px] text-ink-3">PC {k.monthlyPcVolume.toLocaleString()} · MO {k.monthlyMobileVolume.toLocaleString()}</span>
                        </td>
                        <td className="hidden px-4 py-2.5 text-right text-[13px] tabular-nums text-ink-2 md:table-cell">{k.monthlyClicks.toLocaleString()}</td>
                        <td className="px-4 py-2.5 text-center">
                          <span className={`${BADGE_BASE} ${compStyle(k.compIdx)}`}>{k.compIdx}</span>
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2.5">
                            <div className="h-1 flex-1 overflow-hidden rounded-full bg-line">
                              <div className="h-full rounded-full bg-ink" style={{ width: `${k.opportunityScore}%` }} />
                            </div>
                            <span className="w-6 text-right text-[13px] font-semibold tabular-nums text-ink">{k.opportunityScore}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-center">
                          <span className={`${BADGE_BASE} ${gradeStyle(k.grade)}`}>{k.grade}</span>
                        </td>
                        <td className="px-4 py-2.5">
                          {/* 주 동작만 채우고 나머지는 조용하게 — 행 위에 올렸을 때 또렷해진다 */}
                          <div className="flex items-center justify-end gap-1 whitespace-nowrap">
                            <button onClick={() => fetchProducts(k.keyword, k.monthlyVolume)}
                              title="쿠팡 상품·리뷰 실데이터 분석"
                              className="flex items-center gap-1 rounded-control bg-ink px-2.5 py-1.5 text-[11px] font-semibold text-paper transition-opacity hover:opacity-90">
                              <LayoutDashboard className="h-3 w-3" />쿠팡 분석
                            </button>
                            <button onClick={() => fetchKeywords(k.keyword, 'drill')}
                              title="이 키워드로 다시 찾기"
                              className="flex items-center gap-1 rounded-control border border-line px-2.5 py-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
                              <TrendingUp className="h-3 w-3" />확장
                            </button>
                            <button onClick={() => fetchTrend(k.keyword)}
                              title="최근 3년 월별 검색 트렌드 (계절성)"
                              className={`flex items-center gap-1 rounded-control border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                                openTrend === k.keyword
                                  ? 'border-accent bg-accent-soft text-accent'
                                  : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'
                              }`}>
                              {trendLoading === k.keyword ? <Loader2 className="h-3 w-3 animate-spin" /> : <BarChart3 className="h-3 w-3" />}트렌드
                            </button>
                            <a href={coupangSearchUrl(k.keyword)} target="_blank" rel="noopener noreferrer"
                              title="쿠팡에서 이 키워드 검색 결과 직접 확인"
                              className="rounded-control border border-line px-2.5 py-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
                              쿠팡
                            </a>
                            <a href={naverShopUrl(k.keyword)} target="_blank" rel="noopener noreferrer"
                              title="네이버쇼핑에서 직접 확인"
                              className="rounded-control border border-line px-2.5 py-1.5 text-[11px] font-medium text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
                              N쇼핑
                            </a>
                          </div>
                        </td>
                      </tr>
                      {openTrend === k.keyword && (() => {
                        const t = trendMap[k.keyword];
                        if (!t) return null;
                        const avg: number[] = Array.isArray(t.monthlyAvg) ? t.monthlyAvg : [];
                        const maxAvg = Math.max(...avg, 1);
                        const peaks: number[] = Array.isArray(t.peakMonths) ? t.peakMonths : [];
                        const flatDemand = peaks.length === 0 || peaks.length > 4 || (t.seasonality > 0 && t.seasonality < 1.4);
                        const firstPeak = peaks[0] || 0;
                        // 데이터랩 값은 구간 내 상대지수(최고=100)라 바닥이 0이 아니다.
                        // 0부터 그린 막대는 모두 비슷한 키가 되어 차이가 안 보인다.
                        // 그래서 연평균 기준선을 함께 긋고, 가장 높은 달과 낮은 달만
                        // 숫자를 붙인다. 열두 개 전부에 숫자를 달면 아무도 안 읽는다.
                        const positives = avg.filter(v => v > 0);
                        const mean = positives.length ? positives.reduce((a, b) => a + b, 0) / positives.length : 0;
                        const hiIdx = avg.indexOf(Math.max(...avg));
                        const loIdx = positives.length ? avg.indexOf(Math.min(...positives)) : -1;
                        const pctOfMean = (v: number) => (mean > 0 ? Math.round((v / mean) * 100) : 0);
                        const CHART_H = 96;   // 막대 영역 높이
                        const BAR_MAX = 76;   // 숫자 라벨 자리를 위로 남긴다
                        const barH = (v: number) => Math.max((v / maxAvg) * BAR_MAX, v > 0 ? 3 : 1);
                        const prepA = firstPeak ? ((firstPeak - 3 + 12) % 12) + 1 : 0;
                        const prepB = firstPeak ? ((firstPeak - 2 + 12) % 12) + 1 : 0;
                        return (
                          <tr className="border-b border-line bg-paper-2/60 last:border-b-0">
                            <td colSpan={8} className="px-5 py-4">
                              {t.error ? (
                                <p className="text-[12px] text-critical">{t.error}</p>
                              ) : t.insufficient || avg.length === 0 ? (
                                <p className="text-[12px] text-ink-3">검색량이 적어 트렌드 데이터가 없는 키워드입니다.</p>
                              ) : (
                                <div className="flex flex-col gap-3 md:flex-row md:items-end md:gap-6">
                                  <div className="flex-1">
                                    <div className="mb-1.5 flex items-center gap-2 flex-wrap">
                                      <p className="text-[11px] font-semibold text-ink-2">최근 3년 월별 검색 트렌드</p>
                                      {flatDemand ? (
                                        <span className={`${BADGE_BASE} border-line-strong bg-paper text-ink-2`}>연중 고른 수요</span>
                                      ) : (
                                        <span className={`${BADGE_BASE} border-accent/35 bg-accent-soft text-accent`}>매년 {peaks.join('·')}월 피크</span>
                                      )}
                                    </div>
                                    <p className="mb-2.5 text-[11px] leading-relaxed text-ink-3">
                                      가장 많은 달 <b className="text-ink-2">{hiIdx + 1}월</b> (연평균의 {pctOfMean(avg[hiIdx])}%)
                                      {loIdx >= 0 && <> · 가장 적은 달 <b className="text-ink-2">{loIdx + 1}월</b> (연평균의 {pctOfMean(avg[loIdx])}%)</>}
                                      {t.seasonality >= 1.4 && <> · 피크월이 바닥월의 <b className="text-ink-2">{t.seasonality}배</b></>}
                                    </p>
                                    <div className="relative flex items-end gap-[3px]" style={{ height: `${CHART_H}px` }}>
                                      {/* 연평균 기준선 — 이 선을 넘는 달이 성수기다 */}
                                      {mean > 0 && (
                                        <div
                                          className="pointer-events-none absolute inset-x-0 z-0 border-t border-line-strong"
                                          style={{ bottom: `${barH(mean)}px` }}
                                        />
                                      )}
                                      {avg.map((v, i) => (
                                        <div
                                          key={i}
                                          className="relative z-10 flex h-full flex-1 flex-col justify-end"
                                          title={`${i + 1}월 · 상대지수 ${v} · 연평균의 ${pctOfMean(v)}%`}
                                        >
                                          {(i === hiIdx || i === loIdx) && (
                                            <span className="mb-1 text-center text-[9px] leading-none tabular text-ink-2">{Math.round(v)}</span>
                                          )}
                                          <div
                                            className={`w-full rounded-t-[4px] ${!flatDemand && peaks.includes(i + 1) ? 'bg-accent' : 'bg-accent/30'}`}
                                            style={{ height: `${barH(v)}px` }}
                                          />
                                        </div>
                                      ))}
                                    </div>
                                    <div className="mt-1 flex gap-[3px]">
                                      {avg.map((_, i) => (
                                        <span
                                          key={i}
                                          className={`flex-1 text-center text-[9px] leading-none ${!flatDemand && peaks.includes(i + 1) ? 'font-semibold text-accent' : 'text-ink-3'}`}
                                        >
                                          {i + 1}
                                        </span>
                                      ))}
                                    </div>
                                    <p className="mt-2 text-[10px] leading-relaxed text-ink-3">
                                      막대는 3년치 월평균 상대지수입니다. 100 = 검색이 가장 많았던 달. 가로선은 연평균입니다.
                                    </p>
                                  </div>
                                  {!flatDemand && firstPeak > 0 && (
                                    <p className="shrink-0 rounded-control border border-accent-line bg-accent-soft px-3 py-2 text-[12px] font-medium text-accent">
                                      {firstPeak}월 피크 → <b>{prepA}~{prepB}월에 소싱 시작</b> 추천
                                    </p>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })()}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

          </div>
        ) : !seedStat && !error && !activeKeyword && (
          <div className="flex flex-col items-center justify-center py-20 text-ink-3">
            <KeyRound className="w-16 h-16 mb-6 opacity-20" />
            <h2 className="text-xl font-semibold">황금 키워드 찾기를 시작하세요</h2>
            <p className="text-sm mt-2 font-medium text-center leading-relaxed">
              찾고 싶은 상품을 검색하거나, 위의 쿠팡 대표 카테고리를 눌러 추천 키워드를 받아보세요.<br />
              검색량은 많고 경쟁은 적은 키워드를 찾은 뒤 [쿠팡 분석]으로 실제 리뷰·로켓 비중까지 확인합니다
            </p>
          </div>
        )}

        {/* ══════════ 쿠팡 상품 분석 ══════════ */}
        <div ref={productsRef}>
          {(activeKeyword || prodLoading || prodError) && (
            <div className="flex flex-col gap-5">
              {prodError && (
                <div className="bg-critical-soft border border-critical/30 rounded-card p-4 text-critical text-sm font-semibold whitespace-pre-wrap">{prodError}</div>
              )}
              {!prodLoading && activeKeyword && (prodPaused || manualOpen) && (
                <SearchPastePanel keyword={activeKeyword} onHtml={submitPastedSearch}
                  title={prodPaused ? undefined : `"${activeKeyword}" 최신 검색 결과로 다시 분석하기`} />
              )}
              {prodDebug && !prodLoading && (
                <div className="bg-paper-2 border border-line rounded-card p-4">
                  <p className="text-[10px] font-semibold text-ink-2 mb-1">파싱 진단 — 결과가 이상하면 이 내용을 공유해주세요</p>
                  <pre className="text-[10px] text-ink-2 whitespace-pre-wrap break-all font-mono">{prodDebug}</pre>
                </div>
              )}

              {prodLoading ? (
                <div className="bg-paper rounded-panel border border-line p-12 flex flex-col items-center gap-4 text-ink-3">
                  <Loader2 className="w-10 h-10 animate-spin text-critical" />
                  <p className="text-sm font-semibold">"{activeKeyword}" 쿠팡 검색 결과를 실시간 수집하는 중... (5~20초)</p>
                </div>
              ) : market && (
                <>
                  {/* 시장 요약 */}
                  <div className="bg-paper rounded-panel p-6 border border-line">
                    <div className="flex items-center justify-between mb-5 flex-wrap gap-2">
                      <h3 className="text-base font-semibold text-ink">
                        "{activeKeyword}" <span className="text-ink-3 font-semibold">쿠팡 시장 분석</span>
                        <a href={coupangSearchUrl(activeKeyword!)} target="_blank" rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 ml-3 text-[11px] font-semibold text-critical hover:text-critical">
                          쿠팡에서 보기 <ExternalLink className="w-3 h-3" />
                        </a>
                      </h3>
                      {/* 같은 키워드를 다시 조회하면 결과가 달라진다. 그때 무엇을 보고
                          판단했는지 남겨야 나중에 비교할 수 있다. */}
                      <SaveToWorksButton
                        kind="sourcing"
                        title={activeKeyword || '소싱 검색'}
                        label="이 검색 결과 저장"
                        payload={() => ({
                          keyword: activeKeyword,
                          seed: currentSeed,
                          market,
                          // 화면에 보이는 상위 40개까지만. 전체를 담으면 보관함이 금방 무거워진다
                          products: products.slice(0, 40),
                          myProducts: myProducts.slice(0, 20),
                          searchedAt: new Date().toISOString(),
                        })}
                      />
                      <div className="flex items-center gap-2 flex-wrap">
                        {(() => {
                          const s = seasonalitySummary(trendMap[activeKeyword || '']);
                          if (!s) return null;
                          return (
                            <span className={`${BADGE_BASE} ${s.prep ? 'border-accent/35 bg-accent-soft text-accent' : 'border-line-strong bg-paper-2 text-ink-2'}`}>
                              {s.label}{s.prep ? ` · ${s.prep}` : ''}
                            </span>
                          );
                        })()}
                        <span className={`text-xs font-semibold ${verdictText[market.entryVerdict].color}`}>
                          {verdictText[market.entryVerdict].label} · {verdictText[market.entryVerdict].desc}
                        </span>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                      <div className="bg-paper-2 rounded-card p-4 border border-line">
                        <p className="text-[10px] font-semibold uppercase tracking-widest text-ink-2 mb-2">배송 유형 (상위 {market.totalOnPage}개)</p>
                        <div className="flex h-2.5 w-full rounded-full overflow-hidden bg-line mb-2">
                          <div style={{ width: `${(market.rocketCount / market.totalOnPage) * 100}%` }} className="h-full bg-critical" />
                          <div style={{ width: `${(market.jetCount / market.totalOnPage) * 100}%` }} className="h-full bg-caution" />
                          <div style={{ width: `${(market.generalCount / market.totalOnPage) * 100}%` }} className="h-full bg-positive" />
                        </div>
                        <div className="flex justify-between text-[10px] font-semibold">
                          <span className="text-critical">로켓 {market.rocketCount}</span>
                          <span className="text-caution">판매자로켓 {market.jetCount}</span>
                          <span className="text-positive">일반 {market.generalCount}</span>
                        </div>
                      </div>
                      <div className="bg-paper-2 rounded-card p-4 border border-line">
                        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">리뷰 진입장벽</p>
                        <p className="text-xl font-semibold text-accent">중앙값 {market.medianReviews.toLocaleString()}</p>
                        <p className="mt-1 text-[12px] text-ink-3">1위 상품 리뷰 {market.maxReviews.toLocaleString()}개</p>
                      </div>
                      <div className="bg-paper-2 rounded-card p-4 border border-line">
                        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">평균 판매가</p>
                        <p className="text-xl font-semibold text-caution">{(shownPrice?.avg ?? market.avgPrice).toLocaleString()}원</p>
                        <p className="mt-1 text-[12px] text-ink-3">{(shownPrice?.min ?? market.minPrice).toLocaleString()} ~ {(shownPrice?.max ?? market.maxPrice).toLocaleString()}원{shownPrice ? ` · 아래 ${shownPrice.count}개 기준` : ''}</p>
                        {/* 세트가 섞인 시장은 표시가가 체감가와 다르다. 2종 세트 41,200원은 낱개 20,600원이다 */}
                        {(market.setRatio ?? 0) >= 20 && (market.unitMedianPrice ?? 0) > 0 && (
                          <p className="mt-1 text-[11.5px] text-accent">
                            세트 {market.setRatio}% · 낱개 {market.unitMedianPrice!.toLocaleString()}원
                          </p>
                        )}
                      </div>
                    </div>

                    {/* 검색량·경쟁까지 봤으면 다음 질문은 "그래서 얼마 남나"다.
                        내 실제 정산 비율로 원가 상한을 낸다 — 경쟁사는 못 하는 계산이다. */}
                    <div className="mt-4 flex flex-col gap-3">
                      {/* 이 키워드를 전에도 본 적 있으면 그 사이 무엇이 달라졌는지 짚어 준다 */}
                      {/* 새 상품을 찾는 것만큼이나 "내 시장이 지금 어떤가"를 보러 온다 */}
                      {myProducts.length > 0 && (
                        <div className="rounded-card border border-accent-line bg-accent-soft p-4">
                          <p className="mb-2 text-[12px] font-semibold text-accent">
                            이 키워드에 내 상품 {myProducts.length}개가 있습니다
                          </p>
                          <div className="flex flex-col gap-1.5">
                            {myProducts.map(m => (
                              <div key={m.productId} className="flex flex-wrap items-baseline gap-x-2 text-[12px]">
                                <span className="min-w-0 flex-1 truncate text-ink" title={m.productName}>{m.productName}</span>
                                <span className="shrink-0 font-semibold tabular-nums text-ink">
                                  {m.rank}위{m.isAd && <span className="ml-1 font-normal text-caution">광고</span>}
                                </span>
                              </div>
                            ))}
                          </div>
                          <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
                            위 목록의 경쟁 상품과 나란히 보시면 무엇이 다른지 알 수 있습니다.
                          </p>
                        </div>
                      )}
                      <MarketChanges keyword={activeKeyword ?? ""} />
                    </div>
                  </div>

                  {/* 필터 */}
                  <div className="flex items-center gap-3 flex-wrap">
                    <button onClick={() => setGemMode(v => !v)}
                      title="리뷰 30~1000개(수요 검증)이면서 로켓·브랜드가 아닌 상품만 — 진입 가능한 검증 시장"
                      className={`rounded-control border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                        gemMode ? 'border-ink bg-ink text-paper' : 'border-line text-ink-2 hover:border-line-strong hover:text-ink'
                      }`}>
                      💎 숨은 보석
                    </button>
                    <div className="flex items-center gap-1.5 bg-paper rounded-card p-1 border border-line">
                      {([
                        { v: 'all', label: '전체' },
                        { v: 'general', label: '일반배송' },
                        { v: 'jet', label: '판매자로켓' },
                        { v: 'rocket', label: '로켓' },
                      ] as const).map(f => (
                        <button key={f.v} onClick={() => setRocketFilter(f.v)}
                          className={`px-3 py-1.5 rounded-control text-xs font-semibold ${rocketFilter === f.v ? 'bg-ink-2 text-paper' : 'text-ink-2'}`}>
                          {f.label}
                        </button>
                      ))}
                    </div>
                    <div className="flex items-center gap-1.5 bg-paper rounded-card px-3 py-1.5 border border-line">
                      <span className="text-[11px] text-ink-3">가격</span>
                      <input type="number" value={prodMinPrice} onChange={e => setProdMinPrice(e.target.value)} placeholder="최소"
                        className="w-16 bg-transparent text-[12px] font-medium tabular-nums text-ink outline-none" />
                      <span className="text-ink-3">~</span>
                      <input type="number" value={prodMaxPrice} onChange={e => setProdMaxPrice(e.target.value)} placeholder="최대"
                        className="w-16 bg-transparent text-[12px] font-medium tabular-nums text-ink outline-none" />
                    </div>
                    <button onClick={() => setExcludeBrands(v => !v)}
                      title="브랜드 상품(나이키·네파 등)을 목록에서 숨기거나 표시"
                      className={`px-3 py-2 rounded-card text-xs font-semibold border  transition-all ${
                        excludeBrands ? 'bg-ink-2 text-paper border-ink' : 'bg-paper text-ink-2 border-line'
                      }`}>
                      브랜드 제외 {excludeBrands ? 'ON' : 'OFF'}
                    </button>
                    <div className="flex items-center gap-2 bg-paper rounded-card px-3 py-1.5 border border-line">
                      <ArrowUpDown className="w-3.5 h-3.5 text-ink-3" />
                      <select value={prodSort} onChange={e => setProdSort(e.target.value as any)}
                        className="cursor-pointer bg-transparent text-[12px] font-medium text-ink outline-none">
                        <option value="rank">쿠팡 순위순</option>
                        <option value="opportunityScore">기회점수순</option>
                        <option value="reviewCount">리뷰 많은순</option>
                        <option value="priceAsc">가격 낮은순</option>
                      </select>
                    </div>
                    <button type="button" onClick={() => openAliSaved()}
                      className="ml-auto flex items-center gap-2 rounded-card border border-line px-4 py-2 text-xs font-semibold text-ink-2 transition-all hover:border-line-strong hover:text-ink">
                      <Bookmark className="w-3.5 h-3.5" />저장한 1688 상품
                    </button>
                    <button onClick={exportProductsCSV}
                      className="flex items-center gap-2 px-4 py-2 bg-positive hover:bg-positive text-paper rounded-card text-xs font-semibold transition-all">
                      <Download className="w-3.5 h-3.5" />CSV 저장
                    </button>
                    {morePages && (
                      <span className="text-[10px] font-semibold text-ink-3 flex items-center gap-1">
                        <RefreshCw className="w-3 h-3 animate-spin" />2페이지를 이어서 읽는 중…
                      </span>
                    )}
                    {servedFrom !== 'fresh' && (
                      <span className="text-[10px] font-semibold text-ink-3 flex items-center gap-1">
                        <RefreshCw className="w-3 h-3" />{COUPANG_AUTO_PAUSED
                          ? `받아 둔 결과${capturedAt ? ` · ${new Date(capturedAt).toLocaleDateString('ko-KR')}` : ''}`
                          : servedFrom === 'stale' ? '수집 실패로 이전 데이터 표시 중' : '캐시 데이터 (24시간)'}
                      </span>
                    )}
                    {COUPANG_AUTO_PAUSED && !manualOpen && (
                      <button type="button" onClick={() => { setManualOpen(true); setTimeout(() => productsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }}
                        className="text-[11px] font-semibold text-accent hover:underline">최신 화면으로 다시 분석</button>
                    )}
                  </div>

                  {/* 상품 그리드 */}
                  {displayProducts.length > 0 && <CategoryMix current={shownCategories} refreshKey={shownCategories.length} />}
                  <WingStatsBar keyword={activeKeyword ?? ''} products={displayProducts} stats={wingStats} view={productView} onView={changeProductView} onSaved={() => void reloadWingStats()} />
                  {typeMix && productView !== 'rank' && (
                    <div className="mb-4 rounded-card border border-line bg-paper p-4">
                      <p className="mb-2 text-[12.5px] font-semibold text-ink">검색 · 광고 노출 비중 <span className="font-normal text-ink-3">(추정)</span></p>
                      <div className="mb-2 flex h-3 w-full overflow-hidden rounded-full bg-line">
                        <div style={{ width: `${typeMix.search}%` }} className="h-full bg-positive" />
                        <div style={{ width: `${typeMix.ad}%` }} className="h-full bg-critical" />
                      </div>
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] font-semibold">
                        <span className="text-positive">검색 {typeMix.search}%</span>
                        <span className="text-critical">광고 {typeMix.ad}%</span>
                        <span className="ml-auto text-[11px] font-normal text-ink-3">
                          상위 {typeMix.total}개 중 광고 자리 {typeMix.adSlots}개
                          {typeMix.adClickShare != null && <> · 광고 자리 상품의 클릭 비중 <b className="font-semibold text-ink-2">{typeMix.adClickShare}%</b></>}
                          {' '}· 윗자리일수록 많이 보인다고 보고 계산한 추정치
                        </span>
                      </div>
                    </div>
                  )}
                  {displayProducts.length > 0 && productView === 'rank' ? (
                    <KeywordInsight<Product>
                      keyword={activeKeyword ?? ''}
                      products={displayProducts}
                      stats={wingStats}
                      keywords={displayKeywords}
                      volume={[seedStat, ...displayKeywords].find(k => k?.keyword === activeKeyword)?.monthlyVolume ?? null}
                      onCalc={(p: Product) => openCalcForProduct(p)}
                      onReview={(p: Product) => fetchReviewAnalysis(p)}
                      onKeyword={k => { const hit = displayKeywords.find(x => x.keyword === k); void fetchProducts(k, hit?.monthlyVolume); }}
                    />
                  ) : displayProducts.length > 0 && productView === 'table' ? (
                    <ProductTable<Product>
                      products={displayProducts}
                      stats={wingStats}
                      rankAdded={rankAdded}
                      onReview={(p: Product) => fetchReviewAnalysis(p)}
                      onSource={(p: Product) => findOn1688(p)}
                      onCalc={(p: Product) => openCalcForProduct(p)}
                      onRank={async (p: Product) => {
                        if (!activeKeyword) return;
                        const ok = await addRankWatch(activeKeyword, p.productId, p.productName);
                        if (ok) setRankAdded(prev => ({ ...prev, [p.productId]: true }));
                      }}
                    />
                  ) : displayProducts.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6">
                      {displayProducts.map(product => (
                        <div key={product.productId}
                          className="group bg-paper rounded-card border border-line overflow-hidden flex flex-col">
                          <a href={cleanCoupangUrl(product.productUrl, product.productId)} target="_blank" rel="noopener noreferrer"
                            className="group/ali relative aspect-square overflow-hidden bg-paper-2 cursor-pointer block">
                            <AliFindButton image={product.productImage} name={product.productName} price={product.productPrice} id={product.productId} />
                            {product.productImage
                              ? <img src={product.productImage} alt={product.productName} loading="lazy"
                                  className="w-full h-full object-cover transition-transform group-hover:scale-110" />
                              : <div className="w-full h-full flex items-center justify-center text-ink-3"><Search className="w-10 h-10" /></div>}
                            <div className="absolute top-3 right-3 flex flex-col gap-2 items-end">
                              {/* 쿠팡 검색은 카테고리를 안 가린다. "검정치마"에 밴드 3집 CD가 섞여 들어온다 */}
                              {product.offCategory && (
                                <div className="rounded-control bg-ink/85 px-2 py-0.5 text-[9px] font-semibold text-paper backdrop-blur"
                                  title={`상품명에 "${product.offCategory.matched}"가 있어 ${product.offCategory.label}으로 보입니다. 점수 순위에서 내렸습니다`}>
                                  {product.offCategory.label}?
                                </div>
                              )}
                              <div className={`${BADGE_BASE} bg-paper/90 backdrop-blur ${gradeStyle(product.calculated.grade)}`}>
                                {product.calculated.grade}
                              </div>
                              {product.deliveryType === 'rocket' && (
                                <div className="px-2 py-0.5 bg-critical text-paper text-[8px] font-semibold rounded uppercase flex items-center gap-1">
                                  <Rocket className="w-2.5 h-2.5" />로켓
                                </div>
                              )}
                              {product.deliveryType === 'jet' && (
                                <div className="px-2 py-0.5 bg-caution text-paper text-[8px] font-semibold rounded uppercase flex items-center gap-1">
                                  <Rocket className="w-2.5 h-2.5" />판매자로켓
                                </div>
                              )}
                              {product.deliveryType === 'general' && (
                                <div className="px-2 py-0.5 bg-positive text-paper text-[8px] font-semibold rounded uppercase flex items-center gap-1">
                                  <Store className="w-2.5 h-2.5" />일반배송
                                </div>
                              )}
                              {product.isBrand && (
                                <div className="px-2 py-0.5 bg-ink-2 text-paper text-[8px] font-semibold rounded uppercase">브랜드</div>
                              )}
                            </div>
                            <div className="absolute top-3 left-3 px-2 py-1 bg-ink/70 text-paper text-[10px] font-semibold rounded-control backdrop-blur-sm">
                              {product.isAd
                                ? <>광고 {product.rank}위{product.organicRank ? <span className="ml-1 font-medium text-ink-2">· 검색 {product.organicRank}위</span> : null}</>
                                : <>노출 {product.rank}위</>}
                            </div>
                          </a>
                          <div className="p-5 flex-1 flex flex-col">
                            <h3 className="font-semibold text-[14px] text-ink line-clamp-2 mb-2 h-10 leading-snug">{product.productName}</h3>
                            <div className="flex items-center gap-1.5 mb-3 flex-wrap">
                              <span title={SALES_TYPE[salesTypeOf(product)].hint} className={`inline-flex items-center px-2 py-0.5 rounded-control text-[10px] font-semibold ${SALES_TYPE[salesTypeOf(product)].cls}`}>
                                {SALES_TYPE[salesTypeOf(product)].label}
                              </span>
                              {product.reviewCount > 0 ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-control bg-positive-soft text-positive text-[10px] font-semibold ring-1 ring-positive/20">
                                  <Star className="w-3 h-3 fill-emerald-500 text-positive" />
                                  {product.rating.toFixed(1)} · 리뷰 {product.reviewCount.toLocaleString()}
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-control bg-paper-2 text-ink-3 text-[10px] font-semibold ring-1 ring-line">리뷰 없음</span>
                              )}
                              {product.reviewGrowthPerDay !== null && product.reviewGrowthPerDay > 0 && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-control bg-accent-soft text-accent text-[10px] font-semibold ring-1 ring-accent/20"
                                  title={`최근 ${product.obsDays}일 관측 기준 리뷰 증가 속도 (판매속도 지표)`}>
                                  <Zap className="w-3 h-3" />+{product.reviewGrowthPerDay}/일
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 mb-3">
                              <span className={`${BADGE_BASE} ${gradeStyle(product.calculated.grade)}`}
                                title={product.calculated.fitScore != null
                                  ? `수요·진입난이도·가격에 대표님의 최근 60일 실적(가격대·판매 창구·세트 구성)까지 반영한 점수입니다. 시장 자체 점수는 ${product.calculated.marketScore}점입니다`
                                  : '수요검증(리뷰)·진입용이성(배송유형)·가격적합도 종합 (0~100)'}>
                                기회지수 {product.calculated.opportunityScore}
                                {product.calculated.fitScore != null && <span className="ml-1 font-normal opacity-70">내 기준</span>}
                              </span>
                              <span className={`px-2 py-0.5 rounded-control text-[10px] font-semibold ring-1 ${
                                product.deliveryType === 'rocket' ? 'bg-critical-soft text-critical ring-critical/20' : 'bg-positive-soft text-positive ring-positive/20'
                              }`}>
                                {product.deliveryType === 'rocket' ? '로켓 직접경쟁' : '셀러 진입 가능'}
                              </span>
                            </div>
                            <WingStatLine stat={wingStats[product.productId]} listPrice={product.productPrice} />
                            {/* 숫자만 있으면 왜 Great인지 알 수 없어 믿기 어렵다. 세 축을 한 줄씩 말한다 */}
                            {(product.setCount ?? 1) > 1 && (
                              <p className="mb-1.5 text-[11px] text-accent">
                                {product.setCount}종 세트 · 낱개 {product.unitPrice?.toLocaleString()}원
                              </p>
                            )}
                            {product.calculated.reasons?.length > 0 && (
                              <ul className="mb-3 flex flex-col gap-0.5">
                                {product.calculated.reasons.map(r => (
                                  <li key={r} className="text-[10.5px] leading-snug text-ink-3">· {r}</li>
                                ))}
                              </ul>
                            )}
                            <div className="flex flex-col gap-1.5 mb-4">
                              <span className="text-lg font-semibold text-accent">{product.productPrice.toLocaleString()}원</span>
                              <div className="flex items-center gap-2">
                                <span className="text-[10px] text-ink-3 font-semibold">예상 1688원가:</span>
                                <input type="number" value={product.estimated1688Price || ''}
                                  onChange={e => {
                                    const newPrice = Number(e.target.value);
                                    setProducts(prev => prev.map(p => p.productId === product.productId ? { ...p, estimated1688Price: newPrice } : p));
                                    const saved = JSON.parse(localStorage.getItem('1688prices') || '{}');
                                    saved[product.productId] = newPrice;
                                    localStorage.setItem('1688prices', JSON.stringify(saved));
                                  }}
                                  className="w-16 px-2 py-0.5 text-[11px] font-semibold text-caution bg-caution-soft border border-caution/30 rounded-control outline-none focus:ring-1 ring-caution"
                                  placeholder="0"
                                />
                                <span className="text-[10px] text-caution font-semibold">¥</span>
                                {/* 예전에는 여기에 '마진 N%'를 띄웠는데 수수료 12%·배송비 3,000원이
                                    코드에 박힌 값이라 아래 손익 계산기와 다른 답을 냈다. 위안 가격만
                                    받아 두고 계산은 실측 비율을 쓰는 한 곳에서 한다. */}
                              </div>
                            </div>
                            <div className="flex flex-col gap-2 mt-auto">
                              <div className="flex gap-2">
                                <button onClick={() => fetchReviewAnalysis(product)}
                                  title="실제 리뷰를 수집해 불만·니즈·공략 포인트를 AI로 분석"
                                  className="flex-1 rounded-card border border-line py-2 text-[11px] font-semibold text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
                                  리뷰 분석
                                </button>
                                <button
                                  onClick={async () => {
                                    if (!activeKeyword) return;
                                    const ok = await addRankWatch(activeKeyword, product.productId, product.productName);
                                    if (ok) setRankAdded(prev => ({ ...prev, [product.productId]: true }));
                                  }}
                                  disabled={!activeKeyword || rankAdded[product.productId]}
                                  title={`"${activeKeyword}" 검색 결과에서 이 상품의 순위를 매일 자동 기록`}
                                  className="flex-1 rounded-card border border-line py-2 text-[11px] font-semibold text-ink-2 transition-colors hover:border-line-strong hover:text-ink disabled:opacity-60">
                                  {rankAdded[product.productId] ? '✓ 순위 추적 중' : '순위 추적'}
                                </button>
                              </div>
                              <div className="flex gap-2">
                                <button onClick={() => findOn1688(product)}
                                  title="이 상품 사진으로 1688에서 같은 상품 찾기"
                                  className="flex-1 py-3 bg-accent-soft rounded-card text-[11px] font-semibold text-accent flex items-center justify-center gap-2 hover:bg-accent-soft transition-colors">
                                  1688 찾기
                                </button>
                                <button onClick={() => openCalcForProduct(product)}
                                  className="flex-1 py-3 bg-ink text-paper rounded-card text-[11px] font-semibold flex items-center justify-center gap-2 hover:bg-ink-2 transition-colors">
                                  <Calculator className="w-3 h-3" />마진 분석
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center py-16 text-ink-3">
                      <Search className="w-12 h-12 mb-4 opacity-20" />
                      <p className="text-sm font-semibold">필터 조건에 맞는 상품이 없습니다</p>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* ══════════ 마진 계산 모달 ══════════ */}
        <AnimatePresence>
          {calcOpen && (
            <>
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                onClick={() => setCalcOpen(false)}
                className="fixed inset-0 z-[80] bg-ink/50 backdrop-blur-sm" />
              <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
                className="fixed inset-0 m-auto z-[90] w-[94%] max-w-[680px] h-fit max-h-[90vh] bg-paper rounded-panel border border-line shadow-overlay overflow-y-auto">
                <div className="sticky top-0 z-10 flex justify-end bg-paper/90 px-4 pt-3 backdrop-blur">
                  <button onClick={() => setCalcOpen(false)} className="rounded-full p-1.5 text-ink-3 transition-all hover:bg-paper-2 hover:text-ink-2" aria-label="닫기">
                    <X className="h-5 w-5" />
                  </button>
                </div>
                <div className="px-4 pb-5 sm:px-6">
                  <SourcingProfit
                    avgPrice={shownPrice?.avg ?? market?.avgPrice ?? 0}
                    product={selectedProduct}
                    monthlySales={selectedProduct ? wingStats[selectedProduct.productId]?.sales28 ?? null : null}
                    category={selectedProduct ? wingStats[selectedProduct.productId]?.category ?? null : null}
                    keyword={activeKeyword ?? ''}
                  />
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>

        {/* ══════════ 상품 리뷰 분석 모달 ══════════ */}
        <AnimatePresence>
          {reviewTarget && (
            <>
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                onClick={() => { if (!reviewLoading) setReviewTarget(null); }}
                className="fixed inset-0 z-[80] bg-ink/50 backdrop-blur-sm" />
              <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
                className="fixed inset-0 m-auto z-[90] w-[92%] max-w-[620px] h-fit max-h-[88vh] bg-paper rounded-panel border border-line shadow-overlay overflow-y-auto">
                <div className="flex items-start justify-between gap-4 px-7 pt-6 pb-2">
                  <div className="min-w-0">
                    <p className="text-[11px] font-semibold uppercase tracking-widest text-accent">Review Intelligence</p>
                    <h3 className="mt-1 truncate text-lg font-semibold text-ink">{reviewTarget.productName}</h3>
                  </div>
                  <button onClick={() => setReviewTarget(null)} className="rounded-full p-1.5 text-ink-3 transition-all hover:bg-paper-2 hover:text-ink-2">
                    <X className="h-5 w-5" />
                  </button>
                </div>
                <div className="px-7 pb-6 pt-2">
                  {reviewLoading ? (
                    <div className="flex flex-col items-center gap-3 py-10 text-ink-3">
                      <Loader2 className="h-8 w-8 animate-spin text-accent" />
                      <p className="text-sm font-semibold">실제 리뷰를 수집해 훈프로AI가 분석하는 중... (10~30초)</p>
                    </div>
                  ) : (
                    <>
                      {!reviewData?.paused && <ReviewSummaryView data={reviewData} />}
                      <ReviewPasteSlot data={reviewData} product={reviewTarget.productUrl || reviewTarget.productId} name={reviewTarget.productName} onResult={setReviewData} />
                      <div className="mt-4 border-t border-line pt-4">
                        <SaveReviewButton data={reviewData} />
                      </div>
                    </>
                  )}
                </div>
              </motion.div>
            </>
          )}
        </AnimatePresence>



      </main>
    </div>
  );
}
