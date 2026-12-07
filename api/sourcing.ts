import { COUPANG_AUTO_PAUSED, COUPANG_PAUSED_MESSAGE } from "../src/lib/coupangPolicy.js";
import { parsePastedAnchors, pastedSearchKeyword, sameKeyword, shrinkPastedHtml, splitPastedReviews } from "../src/lib/coupangManual.js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { parseSet, medianUnitPrice } from "../src/lib/setProduct.js";
import { buildSellerProfile, sellerFit, blendScore, type SellerProfile } from "../src/lib/sellerFit.js";
import { detectOffCategory, scoreReasons } from "../src/lib/productRelevance.js";
import { DEFAULT_FEATURE_LIMITS, decideQuota, isDisabled, parseLimits, LIMIT_UNLIMITED } from "../src/lib/featureLimits.js";
import { createClient } from "@supabase/supabase-js";
import { runCron } from "../src/lib/cronHeartbeat.js";
import { emailFrom } from "../src/lib/emailFrom.js";
import { createHash, createHmac } from "crypto";
import jwt from "jsonwebtoken";
// ESM이라 상대 경로 import에는 확장자가 필요하다. 빠지면 함수가 통째로 죽는다.
import { tabDisabledMessage, featureHidden } from "../lib/feature-gate.js";
import { checkAccess, isTestAccount } from "../src/lib/accessGate.js";
import { runIn, selectIn } from "../src/lib/chunkedIn.js";
import { parseProductRef, productPageUrl } from "../src/lib/coupangUrl.js";
import { REVIEW_MAX_PAGES, REVIEW_PAGE_SIZE, describeJson, parseReviewJson, reviewApiUrl, type ReviewQueryOpts } from "../src/lib/coupangReview.js";

export const config = { maxDuration: 60 };

// ═══════════════════════════════════════════════════════════════════════════════
// 소싱 파인더 API v4
//
// 데이터 소스:
//  - 네이버 검색광고 API /keywordstool : 연관키워드 + 실제 월간검색량 + 광고경쟁도
//  - Bright Data Web Unlocker (실시간)  : 쿠팡 검색결과 페이지 1장 →
//      상품명·가격·평점·리뷰수·로켓여부·총 상품수 실데이터
//      (기존 스냅샷 배치 방식은 ~1시간 소요 → 실시간 동기 호출로 교체)
//
// 리뷰 수는 수집 시마다 sourcing_product_obs에 기록해 리뷰 증가속도(≒판매속도)를
// 시간이 지날수록 축적한다. 쿠팡 호출은 키워드당 24h 캐시로 비용을 억제한다.
//
// 엔드포인트: ?type=keywords&seed=… | ?type=products&keyword=…&volume=…
// ═══════════════════════════════════════════════════════════════════════════════

// ─── 환경변수 ────────────────────────────────────────────────────────────────
const NAVER_AD_API_KEY = (process.env.NAVER_AD_API_KEY || "").trim();
const NAVER_DATALAB_CLIENT_ID = (process.env.NAVER_DATALAB_CLIENT_ID || "").trim();
const NAVER_DATALAB_CLIENT_SECRET = (process.env.NAVER_DATALAB_CLIENT_SECRET || "").trim();
const NAVER_AD_SECRET_KEY = (process.env.NAVER_AD_SECRET_KEY || "").trim();
const NAVER_AD_CUSTOMER_ID = (process.env.NAVER_AD_CUSTOMER_ID || "").trim();
// 쿠팡 정책(2026-12-04)에 따라 서버 수집을 멈춘 동안에는 토큰이 없는 것처럼 둔다 — 수집 함수·크론이 모두 건너뛴다
const BRIGHTDATA_API_TOKEN = COUPANG_AUTO_PAUSED ? "" : (process.env.BRIGHTDATA_API_TOKEN || "").trim();
const BRIGHTDATA_UNLOCKER_ZONE = (process.env.BRIGHTDATA_UNLOCKER_ZONE || "web_unlocker1").trim();

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
    : null;

// ─── 캐시 (Supabase sourcing_cache 테이블, 실패해도 기능은 동작) ──────────────
interface CacheHit { payload: any; ageMs: number }

async function cacheGet(key: string): Promise<CacheHit | null> {
  if (!supabase) return null;
  try {
    const { data } = await supabase
      .from("sourcing_cache")
      .select("payload, created_at")
      .eq("cache_key", key)
      .maybeSingle();
    if (!data) return null;
    return { payload: data.payload, ageMs: Date.now() - new Date(data.created_at).getTime() };
  } catch {
    return null;
  }
}

async function cacheSet(key: string, payload: any): Promise<void> {
  if (!supabase) return;
  try {
    await supabase
      .from("sourcing_cache")
      .upsert({ cache_key: key, payload, created_at: new Date().toISOString() });
  } catch {
    /* 캐시 실패는 무시 */
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 네이버 검색광고 API (키워드 도구)
// ═══════════════════════════════════════════════════════════════════════════════
function parseQcCnt(v: any): number {
  if (typeof v === "number") return v;
  const s = String(v ?? "");
  if (s.includes("<")) return 5; // "< 10" → 보수적으로 5
  return parseInt(s.replace(/[^0-9]/g, ""), 10) || 0;
}

async function callKeywordTool(hintKeywords: string[]): Promise<{ ok: boolean; list?: any[]; error?: string }> {
  const timestamp = String(Date.now());
  const path = "/keywordstool";
  const signature = createHmac("sha256", NAVER_AD_SECRET_KEY)
    .update(`${timestamp}.GET.${path}`)
    .digest("base64");
  // 키워드도구는 공백 포함 키워드를 거부하므로 공백 제거, 힌트는 최대 5개
  const hints = hintKeywords.map(k => k.replace(/\s+/g, "")).filter(Boolean).slice(0, 5);
  const url = `https://api.searchad.naver.com${path}?hintKeywords=${encodeURIComponent(hints.join(","))}&showDetail=1`;
  try {
    const res = await fetch(url, {
      headers: {
        "X-Timestamp": timestamp,
        "X-API-KEY": NAVER_AD_API_KEY,
        "X-Customer": NAVER_AD_CUSTOMER_ID,
        "X-Signature": signature,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, error: `네이버 검색광고 API 오류 (HTTP ${res.status}) ${body.slice(0, 200)}` };
    }
    const data = await res.json();
    return { ok: true, list: Array.isArray(data.keywordList) ? data.keywordList : [] };
  } catch (e: any) {
    return { ok: false, error: e?.message || "네이버 검색광고 API 호출 실패" };
  }
}

// 힌트는 호출당 최대 5개 — 초과분은 나눠 호출해 병합하고 중복 연관 키워드를 제거
async function callKeywordToolMerged(hints: string[]): Promise<{ ok: boolean; list: any[]; error?: string }> {
  const chunks: string[][] = [];
  for (let i = 0; i < hints.length; i += 5) chunks.push(hints.slice(i, i + 5));
  const merged: any[] = [];
  let err = "";
  for (const chunk of chunks) {
    const r = await callKeywordTool(chunk);
    if (r.ok) merged.push(...(r.list || []));
    else err = r.error || "네이버 검색광고 API 호출 실패";
  }
  const seen = new Set<string>();
  const list = merged.filter(item => {
    const k = String(item?.relKeyword || "");
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { ok: list.length > 0, list, error: err };
}

// 브랜드/유통사 키워드 제외 목록 (소싱 불가 키워드) — 소문자·공백 제거 기준 부분일치.
// 일반 명사와 겹치는 토큰(예: 캐리어, 레이저, 보스, 대상)은 오탐 방지를 위해 제외했음.
const BRAND_EXCLUDE = [
  // 스포츠/글로벌 패션
  "나이키", "nike", "아디다스", "adidas", "뉴발란스", "newbalance", "푸마", "puma", "리복", "reebok",
  "아식스", "asics", "미즈노", "mizuno", "휠라", "fila", "챔피언", "언더아머", "underarmour",
  "카파", "kappa", "폴로", "polo", "라코스테", "lacoste", "타미힐피거", "tommyhilfiger",
  "캘빈클라인", "calvinklein", "게스", "guess", "리바이스", "levis", "버버리", "burberry",
  "구찌", "gucci", "샤넬", "chanel", "루이비통", "louisvuitton", "프라다", "prada", "디올", "dior",
  "몽클레르", "moncler", "스톤아일랜드", "스케쳐스", "skechers", "크록스", "crocs", "반스", "vans",
  "컨버스", "converse", "뉴에라", "newera", "스투시", "stussy", "커버낫", "covernat", "널디", "nerdy",
  "mlb", "nba", "데상트", "descente", "르꼬끄", "험멜", "hummel", "프로스펙스", "prospecs",
  // 국내 패션/SPA
  "유니클로", "uniqlo", "스파오", "spao", "탑텐", "topten", "지오다노", "giordano", "폴햄", "polham",
  "빈폴", "beanpole", "헤지스", "hazzys", "웨스트우드", "westwood", "프로젝트엠", "projectm",
  "티비제이", "에잇세컨즈", "8seconds", "지프", "jeep", "내셔널지오그래픽", "nationalgeographic",
  "코닥", "kodak", "말본", "malbon", "타이틀리스트", "titleist", "캘러웨이", "callaway",
  "테일러메이드", "taylormade", "오클리", "oakley", "레이밴", "rayban", "젠틀몬스터",
  // 아웃도어/캠핑
  "노스페이스", "northface", "컬럼비아", "columbia", "디스커버리", "discovery", "아이더", "eider",
  "블랙야크", "blackyak", "코오롱", "kolon", "밀레", "millet", "네파", "nepa", "케이투",
  "몽벨", "montbell", "콜핑", "kolping", "트렉스타", "treksta", "레드페이스", "redface", "센터폴",
  "아크테릭스", "arcteryx", "파타고니아", "patagonia", "살로몬", "salomon", "마무트", "mammut",
  "호카", "hoka", "코베아", "kovea", "헬리녹스", "helinox", "스노우피크", "snowpeak",
  "콜맨", "coleman", "노르디스크", "nordisk", "미니멀웍스", "카즈미", "kazmi", "네이처하이크", "naturehike",
  // 뷰티
  "설화수", "헤라", "라네즈", "이니스프리", "미샤", "에뛰드", "클리오", "아이오페", "닥터지",
  "메디힐", "토리든", "라운드랩", "아누아", "닥터자르트", "바닐라코", "에스티로더", "랑콤", "lancome",
  "키엘", "kiehl", "록시땅", "loccitane", "아벤느", "avene", "라로슈포제", "세타필", "cetaphil", "아모레",
  // 식품
  "오뚜기", "농심", "삼양", "풀무원", "비비고", "씨제이", "해태", "롯데", "오리온", "동원",
  "청정원", "샘표", "정관장", "종근당", "광동제약", "코카콜라", "펩시", "델몬트", "서울우유",
  "매일유업", "남양유업", "네스프레소", "nespresso", "스타벅스", "starbucks", "로얄캐닌", "royalcanin",
  // 주방/생활
  "락앤락", "locknlock", "쿠쿠", "cuckoo", "쿠첸", "테팔", "tefal", "해피콜", "키친아트",
  "휘슬러", "fissler", "쿠진아트", "cuisinart", "스탠리", "stanley", "써모스", "thermos",
  "조지루시", "도루코", "크리넥스", "유한킴벌리", "깨끗한나라",
  // 가전/디지털
  "삼성", "samsung", "엘지", "lg전자", "애플", "apple", "아이폰", "iphone", "갤럭시", "galaxy",
  "샤오미", "xiaomi", "필립스", "philips", "소니", "sony", "파나소닉", "panasonic", "다이슨", "dyson",
  "로지텍", "logitech", "razer", "벤큐", "benq", "마샬", "marshall", "브리츠", "britz",
  "벨킨", "belkin", "앤커", "anker", "샌디스크", "sandisk", "캐논", "canon", "니콘", "nikon",
  "레노버", "lenovo", "에이수스", "asus", "위니아", "딤채", "신일전자",
  // 유통/플랫폼/행사
  "다이소", "daiso", "이케아", "ikea", "코스트코", "costco", "이마트", "emart", "홈플러스",
  "쿠팡", "coupang", "지마켓", "gmarket", "11번가", "옥션", "auction", "티몬", "위메프",
  "무신사", "musinsa", "올리브영", "oliveyoung", "알리익스프레스", "aliexpress", "테무", "temu",
  "감사제", "빅세일", "브랜드위크", "브랜드데이",
];

function isBrandKeyword(keyword: string): boolean {
  const norm = keyword.toLowerCase().replace(/\s+/g, "");
  return BRAND_EXCLUDE.some(b => norm.includes(b));
}

const COMP_SCORE: Record<string, number> = { 낮음: 15, 중간: 50, 높음: 85 };

function scoreKeyword(kw: any) {
  const pc = parseQcCnt(kw.monthlyPcQcCnt);
  const mobile = parseQcCnt(kw.monthlyMobileQcCnt);
  const volume = pc + mobile;
  const clicks = Math.round((Number(kw.monthlyAvePcClkCnt) || 0) + (Number(kw.monthlyAveMobileClkCnt) || 0));
  const compIdx: string = kw.compIdx || "중간";
  const compScore = COMP_SCORE[compIdx] ?? 50;
  const adDepth = Number(kw.plAvgDepth) || 0; // 평균 노출 광고 수 — 상업적 경쟁 시그널
  const volumeScore = Math.min(100, Math.round(Math.log10(volume + 1) * 25));
  const adDepthScore = Math.min(100, Math.round(adDepth * 6.7));
  const competition = Math.min(100, Math.round(compScore * 0.7 + adDepthScore * 0.3));
  const opportunityScore = Math.max(0, Math.min(100, Math.round(volumeScore * 0.55 + (100 - competition) * 0.45)));
  const grade =
    opportunityScore >= 72 && volume >= 1000 ? "Great"
    : opportunityScore >= 60 ? "Good"
    : opportunityScore >= 45 ? "Normal"
    : "Bad";
  return {
    keyword: String(kw.relKeyword || ""),
    monthlyPcVolume: pc,
    monthlyMobileVolume: mobile,
    monthlyVolume: volume,
    monthlyClicks: clicks,
    compIdx,
    adDepth,
    volumeScore,
    competition,
    opportunityScore,
    grade,
  };
}

// 쿠팡 대표 카테고리별 시드 키워드 (시드 없이 카테고리 클릭만으로 추천 키워드 제공)
// keywordstool은 호출당 힌트 5개까지 허용 — 5개의 연관 키워드가 합쳐져 반환된다.
const CATEGORY_SEEDS: Record<string, string[]> = {
  "여성패션": ["원피스", "블라우스", "여성가디건", "롱스커트", "여성슬랙스"],
  "남성패션": ["남자반팔티", "남자슬랙스", "맨투맨", "남자셔츠", "남자반바지"],
  "뷰티": ["수분크림", "선크림", "클렌징폼", "마스크팩", "립밤"],
  "출산/유아": ["아기옷", "젖병", "기저귀가방", "아기장난감", "유아식기"],
  "식품": ["견과류", "곤약젤리", "누룽지", "캡슐커피", "간편식"],
  "주방용품": ["프라이팬", "밀폐용기", "주방수납", "조리도구", "텀블러"],
  "생활용품": ["욕실용품", "세탁바구니", "제습제", "옷걸이", "슬리퍼"],
  "홈인테리어": ["무드등", "커튼", "러그", "수납장", "벽선반"],
  "가전디지털": ["무선이어폰", "보조배터리", "가습기", "무선청소기", "휴대폰거치대"],
  "스포츠/레저": ["요가매트", "캠핑의자", "등산가방", "자전거용품", "낚시용품"],
  "자동차용품": ["차량용방향제", "차량용거치대", "세차용품", "차량수납", "차량용충전기"],
  "완구/취미": ["보드게임", "퍼즐", "프라모델", "인형", "물감세트"],
  "문구/오피스": ["다이어리", "볼펜", "데스크정리", "파일철", "스티커"],
  "헬스/건강": ["폼롤러", "마사지볼", "무릎보호대", "닭가슴살", "단백질쉐이크"],
  "반려동물": ["강아지장난감", "고양이용품", "펫방석", "강아지옷", "강아지급식기"],
};

// 카테고리별 관련성 어휘 — 네이버 키워드도구는 힌트와 무관한 인기 광고 키워드
// (예: 여성패션 시드에 블루투스이어폰)를 섞어 주므로, 결과 키워드가 시드 또는
// 아래 어휘 중 하나를 포함할 때만 통과시킨다.
const CATEGORY_VOCAB: Record<string, string[]> = {
  "여성패션": ["원피스", "블라우스", "가디건", "스커트", "치마", "슬랙스", "팬츠", "바지", "니트", "티셔츠", "셔츠", "자켓", "재킷", "코트", "패딩", "후드", "맨투맨", "조끼", "레깅스", "나시", "여성", "여자", "빅사이즈"],
  "남성패션": ["남자", "남성", "맨투맨", "셔츠", "슬랙스", "반팔", "긴팔", "티셔츠", "후드", "자켓", "코트", "패딩", "바지", "청바지", "조끼", "니트", "반바지", "정장", "넥타이", "벨트"],
  "뷰티": ["크림", "세럼", "에센스", "로션", "토너", "스킨", "클렌징", "폼", "팩", "선크림", "립", "틴트", "쿠션", "파운데이션", "섀도", "마스카라", "향수", "헤어", "바디", "미스트", "앰플", "필링", "밤"],
  "출산/유아": ["아기", "유아", "신생아", "젖병", "기저귀", "분유", "이유식", "아동", "키즈", "출산", "임산부", "유모차", "카시트", "턱받이", "쪽쪽이", "장난감", "물티슈"],
  "식품": ["견과", "젤리", "누룽지", "커피", "간편식", "즉석", "곤약", "쌀", "라면", "과자", "스낵", "음료", "두유", "고기", "닭", "소고기", "돼지", "과일", "김치", "반찬", "밀키트", "시리얼", "꿀", "잼", "빵", "떡"],
  "주방용품": ["프라이팬", "팬", "냄비", "밀폐용기", "용기", "수납", "조리", "주방", "텀블러", "컵", "그릇", "접시", "수저", "젓가락", "칼", "도마", "믹서", "주전자", "보온", "보냉", "식기", "수세미", "행주"],
  "생활용품": ["욕실", "세탁", "제습", "옷걸이", "슬리퍼", "수건", "타월", "휴지", "청소", "세제", "방향제", "탈취", "정리함", "바구니", "매트", "커버", "빨래", "건조대", "우산", "면봉", "화장지", "위생"],
  "홈인테리어": ["무드등", "조명", "커튼", "러그", "카페트", "수납장", "선반", "액자", "쿠션", "이불", "베개", "침구", "매트리스", "토퍼", "블라인드", "스탠드", "화분", "인테리어", "거울", "시계", "디퓨저", "캔들"],
  "가전디지털": ["이어폰", "헤드폰", "충전기", "보조배터리", "가습기", "청소기", "케이블", "거치대", "스피커", "키보드", "마우스", "모니터", "선풍기", "히터", "공기청정기", "드라이기", "면도기", "전기", "무선", "워치", "태블릿", "노트북", "카메라"],
  "스포츠/레저": ["요가", "매트", "캠핑", "등산", "자전거", "낚시", "헬스", "운동", "골프", "수영", "배드민턴", "테니스", "축구", "농구", "러닝", "트레킹", "텐트", "타프", "침낭", "스포츠", "레저"],
  "자동차용품": ["차량", "자동차", "차량용", "세차", "블랙박스", "네비", "타이어", "와이퍼", "주차", "트렁크", "핸들", "시트", "카"],
  "완구/취미": ["보드게임", "퍼즐", "프라모델", "인형", "물감", "장난감", "레고", "블록", "피규어", "색칠", "뜨개", "자수", "미니어처", "드론", "게임", "취미"],
  "문구/오피스": ["다이어리", "볼펜", "펜", "노트", "파일", "스티커", "데스크", "오피스", "문구", "형광펜", "샤프", "지우개", "메모", "포스트잇", "클립", "가위", "테이프", "달력", "플래너", "북"],
  "헬스/건강": ["폼롤러", "마사지", "보호대", "닭가슴살", "단백질", "프로틴", "쉐이크", "홍삼", "비타민", "영양제", "유산균", "오메가", "루테인", "콜라겐", "다이어트", "헬스", "찜질", "파스", "안마", "건강"],
  "반려동물": ["강아지", "고양이", "펫", "반려", "애견", "캣", "사료", "배변", "하네스", "목줄", "스크래처", "캣타워", "급식기", "급수기", "동물"],
};

// 월별 시즌 시드 — "그 달에 잘 팔리는" 키워드 기준.
// 소싱→입고→판매까지 1~2개월 걸리므로 UI는 기본으로 다음 달을 선택해 보여준다.
const MONTH_SEEDS: Record<number, string[]> = {
  1: ["방한용품", "다이어리", "홈트용품", "가습기", "설선물세트", "핫팩", "기모바지", "전기요", "목도리", "수면잠옷"],
  2: ["발렌타인초콜릿", "졸업선물", "신학기가방", "새학기문구", "환절기영양제", "꽃다발", "입학선물", "필통", "노트북가방", "텀블러"],
  3: ["신학기용품", "화이트데이선물", "봄원피스", "미세먼지마스크", "봄맞이청소용품", "봄자켓", "공기청정기", "운동화", "도시락통", "트렌치코트"],
  4: ["피크닉용품", "캠핑용품", "등산의류", "선크림", "봄자켓", "돗자리", "나들이가방", "캠핑테이블", "자외선차단모자", "원피스"],
  5: ["어버이날선물", "어린이날선물", "캠핑의자", "선풍기", "여름원피스", "카네이션", "홍삼선물세트", "키즈장난감", "반팔티", "샌들"],
  6: ["선풍기", "쿨매트", "제습기", "래쉬가드", "장마우산", "냉감이불", "서큘레이터", "여름슬리퍼", "모기장", "넥쿨러"],
  7: ["물놀이용품", "수영복", "휴가용품", "모기퇴치기", "아이스박스", "캠핑선풍기", "튜브", "비치타올", "여행용파우치", "샌들"],
  8: ["신학기가방", "쿨링용품", "책상정리용품", "가을가디건", "환절기이불", "학용품세트", "노트북받침대", "물통", "실내화", "백팩"],
  9: ["추석선물세트", "가을가디건", "트렌치코트", "등산복", "환절기영양제", "니트", "가을이불", "캠핑난로", "가을운동화", "홍삼"],
  10: ["할로윈의상", "가을캠핑용품", "전기장판", "가을부츠", "무릎담요", "니트원피스", "핫팩", "가습기", "히터", "등산스틱"],
  11: ["김장용품", "패딩", "전기히터", "수능선물", "방한용품", "김치통", "기모레깅스", "목도리", "온수매트", "장갑"],
  12: ["크리스마스선물", "트리장식", "연말파티용품", "목도리", "핫팩", "방한부츠", "새해달력", "무드등", "장식전구", "니트"],
};

// 월별 관련성 어휘 (CATEGORY_VOCAB과 같은 용도)
const MONTH_VOCAB: Record<number, string[]> = {
  1: ["방한", "다이어리", "홈트", "가습기", "설", "선물세트", "핫팩", "히터", "장갑", "목도리", "내복", "수면", "기모"],
  2: ["발렌타인", "초콜릿", "졸업", "신학기", "새학기", "문구", "책가방", "환절기", "입학", "꽃다발"],
  3: ["신학기", "입학", "화이트데이", "봄", "미세먼지", "마스크", "청소", "원피스", "황사", "사탕"],
  4: ["피크닉", "캠핑", "등산", "선크림", "봄", "자외선", "나들이", "돗자리", "자켓"],
  5: ["어버이날", "어린이날", "카네이션", "선물", "캠핑", "선풍기", "여름", "원피스", "스승"],
  6: ["선풍기", "쿨", "냉감", "제습", "래쉬가드", "장마", "우산", "여름", "아이스", "모기"],
  7: ["물놀이", "수영", "휴가", "모기", "아이스", "쿨", "여름", "캠핑", "튜브", "비치", "샌들"],
  8: ["신학기", "새학기", "가을", "쿨", "책상", "정리", "이불", "환절기", "가디건", "책가방"],
  9: ["추석", "선물세트", "가을", "가디건", "트렌치", "등산", "환절기", "긴팔", "니트"],
  10: ["할로윈", "가을", "캠핑", "전기장판", "부츠", "담요", "단풍", "등산", "니트", "기모"],
  11: ["김장", "패딩", "히터", "수능", "방한", "장갑", "전기", "난방", "내복", "목도리", "기모"],
  12: ["크리스마스", "트리", "연말", "파티", "목도리", "핫팩", "선물", "장갑", "방한", "새해", "달력"],
};

// 결과 키워드가 시드/어휘 중 하나를 포함하는지 (공백·대소문자 무시)
const buildRelevanceCheck = (tokens: string[]) => {
  const norm = tokens.map(t => t.toLowerCase().replace(/\s+/g, "")).filter(Boolean);
  return (kw: string) => {
    const k = kw.toLowerCase().replace(/\s+/g, "");
    return norm.some(t => k.includes(t));
  };
};

// ═══════════════════════════════════════════════════════════════
// 상품등록AI — 검색어(태그) 20개 자동 채우기
//
// 쿠팡 검색창에 '남자 니트'를 치면 '남자 니트 가을' '남자 니트 라운드'처럼
// 연관 검색어가 뜬다. 그게 곧 소비자가 실제로 치는 조합이라 태그의 답안지다.
// 시드 키워드 몇 개로 자동완성을 긁고, 모자라면 네이버 키워드도구의 연관
// 키워드(검색량 순)로 채운다. 결과는 12시간 캐시 — 같은 시드를 여러 번 긁지 않는다.
// ═══════════════════════════════════════════════════════════════

/** 자동완성 응답은 JSONP일 때도, 순수 JSON일 때도 있다. 문자열이든 {keyword}든 전부 뽑는다 */
function extractSuggestions(body: string): string[] {
  const text = String(body || "").trim();
  if (!text) return [];
  let json = text;
  const jsonp = text.match(/^[\w$.]+\s*\((?<inner>[\s\S]*)\)\s*;?\s*$/);
  if (jsonp?.groups?.inner) json = jsonp.groups.inner;
  let parsed: any;
  try { parsed = JSON.parse(json); } catch { return []; }
  const out: string[] = [];
  const walk = (v: any, depth: number) => {
    if (depth > 4 || out.length > 60) return;
    if (typeof v === "string") { if (v.length <= 40) out.push(v); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, depth + 1)); return; }
    if (v && typeof v === "object") {
      for (const key of ["keyword", "query", "text", "value", "name", "suggest", "suggestion"]) {
        if (typeof v[key] === "string") { out.push(v[key]); return; }
      }
      Object.values(v).forEach(x => walk(x, depth + 1));
    }
  };
  walk(parsed, 0);
  return out;
}

async function coupangAutocomplete(keyword: string, userId: string | null): Promise<string[]> {
  if (!BRIGHTDATA_API_TOKEN) return [];
  const url = `https://www.coupang.com/np/search/autoComplete?keyword=${encodeURIComponent(keyword)}`;
  const r = await fetchViaUnlocker(url, 1, 2, { userId, feature: "listing-tag-suggest" }, { Referer: "https://www.coupang.com/", Accept: "application/json, text/javascript, */*" }, 1500);
  const list = r.ok && r.html ? extractSuggestions(r.html) : [];
  // 자동완성이 비면 왜 비었는지 남긴다 — 주소가 바뀐 것인지, 막힌 것인지, 정말 없는 것인지 (공개 검색어뿐이다)
  if (list.length === 0) console.warn("[태그] 쿠팡 자동완성 0건", { keyword, ok: r.ok, status: r.status, len: r.html?.length ?? 0, error: String(r.error ?? "").slice(0, 100), head: String(r.html ?? r.snippet ?? "").slice(0, 160) });
  return list;
}

/** 태그로 쓸 수 있게 다듬는다: 기호 제거, 공백 정리, 2~25자, 중복(띄어쓰기 무시) 제거 */
function normalizeTags(list: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const t = String(raw || "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
    if (t.length < 2 || t.length > 25) continue;
    const key = t.replace(/\s+/g, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

async function handleTagSuggest(req: VercelRequest, res: VercelResponse, decoded: any) {
  const seeds = normalizeTags(
    Array.isArray(req.body?.seeds) ? req.body.seeds.map(String) : String(req.query.seeds ?? "").split(","),
    8,
  );
  // 상품을 가리키는 말들 (태그AI가 보낸다: 맨투맨·라운드넥 …). 있으면 이 말을 품은 검색어만 남긴다 —
  // '남자'·'겨울' 같은 꾸밈말만 겹치는 엉뚱한 검색어(남자기모바지)를 거르려는 것이다.
  const cores = normalizeTags(Array.isArray(req.body?.cores) ? req.body.cores.map(String) : [], 8).map(c => c.replace(/\s+/g, ""));
  if (seeds.length === 0) return res.status(400).json({ error: "시드 키워드가 필요합니다." });
  if (typeof req.query.ext === "string" && req.query.ext) console.warn("[태그] 확장프로그램 자동완성 실패 → 서버 수집", { seeds: seeds.slice(0, 3), ext: req.query.ext.slice(0, 300) });
  const want = Math.min(30, Math.max(5, Number(req.body?.limit ?? req.query.limit) || 20));
  const exclude = new Set(normalizeTags(Array.isArray(req.body?.exclude) ? req.body.exclude.map(String) : [], 100).map(t => t.replace(/\s+/g, "")));

  const cacheKey = `tags:v2:${seeds.map(s => s.replace(/\s+/g, "")).sort().join("|")}:${cores.join(",")}`;
  const cached = await cacheGet(cacheKey);
  let pool: Array<{ keyword: string; source: "coupang" | "naver"; volume: number }>;
  if (cached && cached.ageMs < 12 * 3600 * 1000) {
    pool = cached.payload.pool;
  } else {
    pool = [];
    // 1) 쿠팡 자동완성 — 시드 그대로 + 시드 뒤에 한 글자씩 붙여 더 긴 조합을 끌어낸다
    const probes = [...new Set(seeds)].slice(0, 8);
    const results = await Promise.all(probes.map(p => coupangAutocomplete(p, decoded?.userId ?? null)));
    const coupangList = normalizeTags(results.flat(), 80);
    coupangList.forEach(k => pool.push({ keyword: k, source: "coupang", volume: 0 }));
    // 2) 네이버 키워드도구 — 검색량이 있는 연관 키워드로 보충
    const naver = await callKeywordToolMerged(seeds.slice(0, 5));
    if (naver.ok) {
      for (const kw of naver.list) {
        const keyword = String(kw?.relKeyword ?? "").trim();
        if (!keyword) continue;
        const volume = parseQcCnt(kw.monthlyPcQcCnt) + parseQcCnt(kw.monthlyMobileQcCnt);
        pool.push({ keyword, source: "naver", volume });
      }
    }
    // 시드 단어를 하나라도 품은 것만 — 키워드도구가 섞어 주는 엉뚱한 인기 키워드를 거른다
    const seedTokens = [...new Set(seeds.flatMap(s => s.split(" ")).filter(t => t.length >= 2))];
    const related = (k: string) => (cores.length > 0 ? cores : seedTokens).some(t => k.replace(/\s+/g, "").includes(t));
    pool = pool.filter(p => related(p.keyword));
    if (pool.length > 0) await cacheSet(cacheKey, { pool });
  }

  // 쿠팡 자동완성(실제 소비자 조합)을 먼저, 그다음 네이버 검색량 순. 이미 넣은 태그는 뺀다.
  const ordered = [
    ...pool.filter(p => p.source === "coupang"),
    ...pool.filter(p => p.source === "naver").sort((a, b) => b.volume - a.volume),
  ].filter(p => !exclude.has(p.keyword.replace(/\s+/g, "")));
  const tags = normalizeTags(ordered.map(p => p.keyword), want);
  const coupangCount = tags.filter(t => pool.some(p => p.source === "coupang" && p.keyword === t)).length;
  return res.status(200).json({
    tags,
    seeds,
    sources: { coupang: coupangCount, naver: tags.length - coupangCount },
    cached: Boolean(cached && cached.ageMs < 12 * 3600 * 1000),
  });
}

/**
 * 태그AI — 쿠팡 자동완성 후보 가운데 이 상품과 관계없는 것을 거른다.
 *
 * 자동완성은 친 말 뒤에 무엇이든 이어 붙인다. '남자 라운드넥'을 치면 '남자 라운드넥 가디건'·
 * '남자 겨울 라운드넥잠옷'도 나온다. 글자가 겹치는지만으로는 못 거른다 — 맨투맨을 파는데
 * 가디건·잠옷·팬츠 검색어를 태그로 달면 엉뚱한 손님만 온다. 그래서 상품명과 후보를 함께
 * 보여주고 "이 상품을 찾는 사람이 칠 말인가"를 묻는다. 묻는 데 실패하면 거르지 않고 그대로 돌려준다.
 */
async function handleTagFilter(req: VercelRequest, res: VercelResponse, decoded: any) {
  const name = String(req.body?.name ?? "").trim().slice(0, 120);
  const candidates = normalizeTags(Array.isArray(req.body?.candidates) ? req.body.candidates.map(String) : [], 80);
  if (!name || candidates.length === 0) return res.status(400).json({ error: "상품명과 후보가 필요합니다." });
  const apiKey = (process.env.OPENAIAPIKEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return res.status(200).json({ kept: candidates, removed: [], filtered: false });
  const model = String(process.env.OPENAI_TEXT_MODEL || "gpt-4.1-mini");
  const prompt = `쿠팡에 올릴 상품의 검색어(태그)를 고릅니다.

[상품명]
${name}

[후보 검색어]
${candidates.map((c, i) => `${i + 1}. ${c}`).join("\n")}

이 상품을 사려는 사람이 실제로 칠 만한 검색어만 남기세요. 아래에 해당하면 뺍니다.
- 다른 품목을 찾는 말 (상품명에 없는 품목: 예를 들어 맨투맨 상품인데 가디건·잠옷·팬츠·바지·점퍼·니트·후리스)
- 상품과 맞지 않는 속성 (겨울 상품인데 여름·반팔, 남성 상품인데 여성 등)
- 다른 브랜드 이름이 든 말
- 상품명만으로는 맞는지 알 수 없는 용도·소재 (작업용, 벌룬핏 등 상품명에 근거가 없는 것)
상품명에 있는 품목·대상·계절·형태를 가리키는 말, 그리고 그 품목의 흔한 다른 이름(맨투맨=스웻셔츠=긴팔티)은 남깁니다.

반드시 아래 JSON만 반환: {"keep":[남길 후보의 번호들]}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0, response_format: { type: "json_object" } }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    await logCost(decoded?.userId ?? null, "tag-filter", model, { inputTokens: data?.usage?.prompt_tokens, outputTokens: data?.usage?.completion_tokens });
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || "{}");
    const keep = new Set<number>((Array.isArray(parsed.keep) ? parsed.keep : []).map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= candidates.length));
    // 한 개도 안 남겼으면 답이 잘못된 것으로 보고 거르지 않는다
    if (keep.size === 0) return res.status(200).json({ kept: candidates, removed: [], filtered: false });
    return res.status(200).json({
      kept: candidates.filter((_, i) => keep.has(i + 1)),
      removed: candidates.filter((_, i) => !keep.has(i + 1)),
      filtered: true,
    });
  } catch (e: any) {
    console.warn("[태그] 관계없는 검색어 거르기 실패 — 그대로 돌려줌", { detail: String(e?.message ?? e).slice(0, 120) });
    return res.status(200).json({ kept: candidates, removed: [], filtered: false });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 1688 상품명(중국어)을 한국어로 옮긴다 — '사진으로 1688 찾기' 결과를 읽기 쉽게.
 * 번역은 덤이라 실패해도 오류를 내지 않고 빈 값을 돌려준다.
 */
async function handleAliTranslate(req: VercelRequest, res: VercelResponse, decoded: any) {
  const titles: string[] = (Array.isArray(req.body?.titles) ? req.body.titles : []).slice(0, 60).map((t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 120));
  const empty = titles.map(() => "");
  if (titles.length === 0) return res.status(200).json({ ko: [] });
  const apiKey = (process.env.OPENAIAPIKEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return res.status(200).json({ ko: empty });
  const cacheKey = `alitr:v1:${createHash("sha1").update(titles.join("\n")).digest("hex")}`;
  const cached = await cacheGet(cacheKey);
  if (cached && Array.isArray(cached.payload?.ko) && cached.payload.ko.length === titles.length) return res.status(200).json({ ko: cached.payload.ko });
  const model = String(process.env.OPENAI_TEXT_MODEL || "gpt-4.1-mini");
  const prompt = `중국 도매 사이트(1688)의 상품명을 한국어로 옮깁니다. 한국 온라인 쇼핑몰에서 쓰는 자연스러운 말로, 짧게(40자 안쪽) 옮기세요. 꾸밈말(爆款·跨境·厂家直销·批发 등)은 빼고 무엇인지(품목·소재·특징)만 남깁니다. 번호와 순서를 그대로 지키세요.

${titles.map((t, i) => `${i + 1}. ${t}`).join("\n")}

반드시 아래 JSON만 반환: {"ko":["1번 번역","2번 번역", ...]} (항목 수 ${titles.length}개)`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0, response_format: { type: "json_object" } }),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    await logCost(decoded?.userId ?? null, "ali-translate", model, { inputTokens: data?.usage?.prompt_tokens, outputTokens: data?.usage?.completion_tokens });
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || "{}");
    const list: unknown[] = Array.isArray(parsed.ko) ? parsed.ko : [];
    // 개수가 어긋나면 어느 상품의 번역인지 알 수 없다 — 쓰지 않는다
    if (list.length !== titles.length) return res.status(200).json({ ko: empty });
    const ko = list.map(v => String(v ?? "").trim().slice(0, 80));
    await cacheSet(cacheKey, { ko });
    return res.status(200).json({ ko });
  } catch (e: any) {
    console.warn("[1688] 상품명 번역 실패", { detail: String(e?.message ?? e).slice(0, 120), count: titles.length });
    return res.status(200).json({ ko: empty });
  } finally {
    clearTimeout(timer);
  }
}

async function handleKeywords(req: VercelRequest, res: VercelResponse) {
  const seed = typeof req.query.seed === "string" ? req.query.seed.trim() : "";
  const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
  const monthRaw = typeof req.query.month === "string" ? parseInt(req.query.month, 10) : 0;
  const month = monthRaw >= 1 && monthRaw <= 12 ? monthRaw : 0;
  if (!seed && !category && !month) return res.status(400).json({ error: "seed 키워드, category 또는 month가 필요합니다." });
  if (category && !CATEGORY_SEEDS[category]) return res.status(400).json({ error: "지원하지 않는 카테고리입니다." });
  if (!NAVER_AD_API_KEY || !NAVER_AD_SECRET_KEY || !NAVER_AD_CUSTOMER_ID) {
    return res.status(500).json({
      error:
        "네이버 검색광고 API 키가 설정되지 않았습니다. Vercel 환경변수에 NAVER_AD_API_KEY, NAVER_AD_SECRET_KEY, NAVER_AD_CUSTOMER_ID를 등록해주세요. (searchad.naver.com → 도구 → API 사용관리에서 무료 발급)",
    });
  }

  // 시드 자체가 브랜드 검색이면 브랜드 필터를 끈다 (예: "나이키 운동화")
  const seedIsBrand = !category && !month && isBrandKeyword(seed);
  const applyBrandFilter = (payload: any) =>
    seedIsBrand ? payload : {
      ...payload,
      keywords: (payload.keywords || []).filter((k: any) => !isBrandKeyword(k.keyword)),
    };

  // 카테고리/월별 모드: 키워드도구가 섞어 주는 무관한 인기 키워드 제거
  // (캐시에는 원본을 두고 응답 시 필터 — 어휘를 고쳐도 캐시 무효화가 필요 없다)
  const relevanceTokens = month
    ? [...MONTH_SEEDS[month], ...(MONTH_VOCAB[month] || [])]
    : category
      ? [...CATEGORY_SEEDS[category], ...(CATEGORY_VOCAB[category] || [])]
      : null;
  const applyFilters = (payload: any) => {
    let out = applyBrandFilter(payload);
    if (relevanceTokens) {
      const isRelevant = buildRelevanceCheck(relevanceTokens);
      const filtered = (out.keywords || []).filter((k: any) => isRelevant(k.keyword));
      // 과필터로 결과가 너무 줄면 원본 유지 (없는 것보단 낫다)
      if (filtered.length >= 15) out = { ...out, keywords: filtered };
    }
    return out;
  };

  const hints = month ? MONTH_SEEDS[month] : category ? CATEGORY_SEEDS[category] : [seed];
  const cacheKey = month ? `kwmon:${month}` : category ? `kwcat:${category}` : `kw:${seed.replace(/\s+/g, "")}`;
  const ttlMs = (category || month ? 24 : 12) * 3600 * 1000;

  const cached = await cacheGet(cacheKey);
  if (cached && cached.ageMs < ttlMs) {
    return res.status(200).json({ ...applyFilters(cached.payload), cached: true });
  }

  const merged = await callKeywordToolMerged(hints);
  if (!merged.ok) {
    if (cached) return res.status(200).json({ ...applyFilters(cached.payload), cached: true, stale: true });
    return res.status(502).json({ error: merged.error || "연관 키워드가 없습니다." });
  }
  const list = merged.list;

  const seedNorm = seed.replace(/\s+/g, "");
  const scoredAll = list.map(scoreKeyword).filter(k => k.keyword);
  const seedStat = category || month ? null : scoredAll.find(k => k.keyword.replace(/\s+/g, "") === seedNorm) || null;
  const related = scoredAll
    .filter(k => category || month || k.keyword.replace(/\s+/g, "") !== seedNorm)
    .sort((a, b) => b.opportunityScore - a.opportunityScore || b.monthlyVolume - a.monthlyVolume)
    .slice(0, 200);

  const payload = { seed: month ? `${month}월 시즌` : category || seed, category: category || null, month: month || null, seedStat, keywords: related };
  await cacheSet(cacheKey, payload); // 캐시에는 원본 저장, 필터는 응답 시 적용
  return res.status(200).json(applyFilters(payload));
}

// ═══════════════════════════════════════════════════════════════════════════════
// 네이버 데이터랩 검색어 트렌드 — 월별 계절성 분석
// ratio는 요청 구간 내 상대값(최고점=100)이므로 계절성(어느 달에 뜨는지) 판단 전용.
// 절대 검색량은 검색광고 API 값을 그대로 쓴다.
// ═══════════════════════════════════════════════════════════════════════════════

function analyzeSeasonality(keyword: string, series: { period: string; ratio: number }[]) {
  const byMonth: number[][] = Array.from({ length: 12 }, () => []);
  series.forEach(({ period, ratio }) => {
    const m = parseInt(String(period).slice(5, 7), 10);
    if (m >= 1 && m <= 12) byMonth[m - 1].push(ratio);
  });
  const monthlyAvg = byMonth.map(list => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0));
  const maxAvg = Math.max(...monthlyAvg);
  const positives = monthlyAvg.filter(v => v > 0);
  const minAvg = positives.length ? Math.min(...positives) : 0;
  // 피크: 최고 월 평균의 85% 이상인 달들
  const peakMonths = monthlyAvg
    .map((v, i) => ({ m: i + 1, v }))
    .filter(x => maxAvg > 0 && x.v >= maxAvg * 0.85)
    .map(x => x.m);
  // 계절성 강도: 피크월/바닥월 비율 (1.0 = 계절성 없음)
  const seasonality = minAvg > 0 ? Math.round((maxAvg / minAvg) * 10) / 10 : 0;
  return { keyword, series, monthlyAvg: monthlyAvg.map(v => Math.round(v * 10) / 10), peakMonths, seasonality };
}

// 데이터랩 트렌드 조회 (7일 캐시, 5개씩 나눠 호출) — handleTrend와 브리핑이 공용
async function getTrendData(keywords: string[]): Promise<{ trends: any[]; error?: string }> {
  const TTL = 7 * 24 * 3600 * 1000;
  const results: Record<string, any> = {};
  const missing: string[] = [];
  for (const kw of keywords) {
    const cached = await cacheGet(`trend:${kw.replace(/\s+/g, "")}`);
    if (cached && cached.ageMs < TTL) results[kw] = { ...cached.payload, cached: true };
    else missing.push(kw);
  }

  let lastError = "";
  if (missing.length > 0) {
    // 지난달 말까지 만 3년치 월별 데이터
    const now = new Date();
    const end = new Date(now.getFullYear(), now.getMonth(), 0);
    const start = new Date(end.getFullYear() - 3, end.getMonth() + 1, 1);
    const fmtDate = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    for (let i = 0; i < missing.length; i += 5) {
      const batch = missing.slice(i, i + 5);
      const dlRes = await fetch("https://openapi.naver.com/v1/datalab/search", {
        method: "POST",
        headers: {
          "X-Naver-Client-Id": NAVER_DATALAB_CLIENT_ID,
          "X-Naver-Client-Secret": NAVER_DATALAB_CLIENT_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          startDate: fmtDate(start),
          endDate: fmtDate(end),
          timeUnit: "month",
          keywordGroups: batch.map(kw => ({ groupName: kw, keywords: [kw] })),
        }),
      });
      if (!dlRes.ok) {
        const text = await dlRes.text().catch(() => "");
        // 원문은 로그에만 남긴다. 화면에 그대로 띄우면 구독자에게는 영문
        // JSON 덩어리일 뿐이고, 고칠 수 있는 사람은 운영자뿐이다.
        console.error("[데이터랩] 호출 실패", { status: dlRes.status, detail: text.slice(0, 300) });
        lastError = dlRes.status === 401
          ? "트렌드 조회 권한이 거부되었습니다. 관리자에게 문의해주세요."
          : "트렌드를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.";
        continue;
      }
      const data = await dlRes.json().catch(() => null);
      for (const group of data?.results || []) {
        const series = (group.data || []).map((d: any) => ({ period: String(d.period), ratio: Number(d.ratio) || 0 }));
        const analyzed = analyzeSeasonality(String(group.title), series);
        results[analyzed.keyword] = analyzed;
        await cacheSet(`trend:${analyzed.keyword.replace(/\s+/g, "")}`, analyzed);
      }
      // 검색량이 너무 적으면 데이터랩 결과에서 아예 빠진다 — 데이터 부족으로 표기
      for (const kw of batch) {
        if (!results[kw]) results[kw] = { keyword: kw, series: [], monthlyAvg: [], peakMonths: [], seasonality: 0, insufficient: true };
      }
    }
  }
  return { trends: keywords.map(kw => results[kw]).filter(Boolean), error: lastError || undefined };
}

async function handleTrend(req: VercelRequest, res: VercelResponse, isAdmin = false) {
  const raw = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
  if (!raw) return res.status(400).json({ error: "keyword가 필요합니다." });
  if (!NAVER_DATALAB_CLIENT_ID || !NAVER_DATALAB_CLIENT_SECRET) {
    console.error("[데이터랩] 키 미설정 — NAVER_DATALAB_CLIENT_ID / NAVER_DATALAB_CLIENT_SECRET");
    return res.status(500).json({
      error: isAdmin
        ? "데이터랩 키가 설정되지 않았습니다. Vercel 환경변수 NAVER_DATALAB_CLIENT_ID, NAVER_DATALAB_CLIENT_SECRET을 등록해주세요."
        : "트렌드 기능이 아직 준비되지 않았습니다. 관리자에게 문의해주세요.",
    });
  }
  const keywords = raw.split(",").map(k => k.trim()).filter(Boolean).slice(0, 5);
  const { trends, error } = await getTrendData(keywords);
  if (trends.length === 0 && error) return res.status(502).json({ error });
  return res.status(200).json({ trends });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 주간 소싱 브리핑 — 다음 달 시즌 키워드 중 기회점수 상위 10개 (7일 캐시)
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * 몇 달 뒤를 준비할 것인가.
 *
 * 예전에는 무조건 '다음 달'이었다. 그런데 중국 소싱이면 입고까지 28일이 걸리고
 * 상세페이지·검수에 2주가 더 든다. 다음 달 키워드를 지금 보면 이미 늦는다.
 * 연동 설정에 저장한 리드타임을 그대로 쓴다.
 */
async function briefingLeadMonths(userId: string | undefined): Promise<number> {
  if (!supabase || !userId) return 1;
  try {
    const { data } = await supabase
      .from("coupang_accounts").select("lead_time_days").eq("user_id", userId).maybeSingle();
    const lead = Number(data?.lead_time_days);
    if (!Number.isFinite(lead) || lead <= 0) return 1;
    // 리드타임 + 준비 2주를 달 수로 올림. 국내 사입(3~7일)이면 1달, 중국(28일)이면 2달.
    return Math.min(4, Math.max(1, Math.ceil((lead + 14) / 30)));
  } catch {
    return 1;
  }
}

/** 이미 끝난 행사 키워드 — 그 달이 끝나기 전이라도 날짜가 지나면 준비할 것이 없다 */
const ENDED_EVENTS: Array<{ word: RegExp; month: number; day: number }> = [
  { word: /수능/, month: 11, day: 15 },
  { word: /빼빼로/, month: 11, day: 11 },
  { word: /할로윈/, month: 10, day: 31 },
  { word: /발렌타인/, month: 2, day: 14 },
  { word: /화이트데이/, month: 3, day: 14 },
  { word: /어린이날/, month: 5, day: 5 },
  { word: /어버이날|카네이션/, month: 5, day: 8 },
  { word: /크리스마스|성탄/, month: 12, day: 25 },
];
/** 그 키워드의 행사가 올해 이미 지났는가 (지난 뒤 석 달 동안은 추천하지 않는다) */
function eventEnded(keyword: string, now = new Date()): boolean {
  const kst = new Date(now.getTime() + 9 * 3600_000);
  const m = kst.getUTCMonth() + 1, d = kst.getUTCDate();
  return ENDED_EVENTS.some(e => {
    if (!e.word.test(keyword)) return false;
    const monthsAfter = (m - e.month + 12) % 12;
    return monthsAfter === 0 ? d > e.day : monthsAfter <= 3;
  });
}

async function handleBriefing(_req: VercelRequest, res: VercelResponse, decoded?: any) {
  const now = new Date();
  const lead = await briefingLeadMonths(decoded?.userId);
  const targetMonth = ((now.getMonth() + lead) % 12) + 1;
  // v3: 회원이 분석한 키워드·판매 데이터를 쓰지 않는다. 추천은 공개 자료(네이버 검색광고 키워드 도구·데이터랩)로만 만든다.
  // v2는 회원들이 분석한 키워드를 "검색 판매 %"와 함께 추천에 올려, 다른 회원이 무엇을 찾아봤는지가 드러났다 (2026-12-01 내림)
  const cacheKey = `briefing:v3:${targetMonth}`;
  const cached = await cacheGet(cacheKey);
  if (cached && cached.ageMs < 24 * 3600 * 1000) {
    return res.status(200).json({ ...cached.payload, cached: true });
  }

  // 시즌 키워드 확보 — kwmon 캐시가 있으면 재사용, 없으면 새로 수집해 캐시도 채워준다
  let list: any[] | null = null;
  const kwCache = await cacheGet(`kwmon:${targetMonth}`);
  if (kwCache && kwCache.ageMs < 24 * 3600 * 1000) {
    list = kwCache.payload?.keywords || null;
  } else if (NAVER_AD_API_KEY && NAVER_AD_SECRET_KEY && NAVER_AD_CUSTOMER_ID) {
    const merged = await callKeywordToolMerged(MONTH_SEEDS[targetMonth]);
    if (merged.ok) {
      const scoredAll = merged.list.map(scoreKeyword).filter(k => k.keyword)
        .sort((a, b) => b.opportunityScore - a.opportunityScore || b.monthlyVolume - a.monthlyVolume)
        .slice(0, 200);
      list = scoredAll;
      await cacheSet(`kwmon:${targetMonth}`, { seed: `${targetMonth}월 시즌`, category: null, month: targetMonth, seedStat: null, keywords: scoredAll });
    }
  }
  // 지난 추천이 남아 있으면 그 목록이라도 쓴다 (네이버가 잠깐 안 될 때)
  if ((!list || list.length === 0) && kwCache?.payload?.keywords?.length) list = kwCache.payload.keywords;
  if (!list || list.length === 0) return res.status(502).json({ error: "시즌 키워드를 불러오지 못했습니다." });

  const norm = (k: string) => String(k).toLowerCase().replace(/\s+/g, "");
  const isRelevant = buildRelevanceCheck([...MONTH_SEEDS[targetMonth], ...(MONTH_VOCAB[targetMonth] || [])]);
  const seen = new Set<string>();
  const candidates = list
    .filter((k: any) => !isBrandKeyword(k.keyword) && isRelevant(k.keyword) && k.monthlyVolume >= 300 && !eventEnded(k.keyword, now))
    .sort((a: any, b: any) => b.opportunityScore - a.opportunityScore || b.monthlyVolume - a.monthlyVolume)
    .filter((k: any) => { const n = norm(k.keyword); if (seen.has(n)) return false; seen.add(n); return true; })
    .slice(0, 30);

  // 계절성 검증 — 데이터랩 실패해도 브리핑 자체는 제공
  const trendByKw: Record<string, any> = {};
  if (NAVER_DATALAB_CLIENT_ID && NAVER_DATALAB_CLIENT_SECRET) {
    try {
      const { trends } = await getTrendData(candidates.map((p: any) => p.keyword));
      for (const t of trends) trendByKw[t.keyword] = t;
    } catch { /* 트렌드 실패 무시 */ }
  }
  // 성수기가 뚜렷한데(피크가 네 달 이하) 그 피크가 준비하는 달에서 한 달 넘게 떨어져 있으면 뺀다.
  // (11·12월 피크인 핫팩은 1월 준비에도 남고, 지난 행사는 eventEnded가 따로 뺀다)
  const near = (m: number) => { const d = Math.abs(m - targetMonth) % 12; return Math.min(d, 12 - d) <= 1; };
  const inSeason = (p: any) => {
    const peaks: number[] = (trendByKw[p.keyword]?.peakMonths || []).map(Number);
    return peaks.length === 0 || peaks.length > 4 || peaks.some(near);
  };

  const items = candidates.filter(inSeason).map((p: any) => {
    const t = trendByKw[p.keyword];
    return { ...p, peakMonths: t?.peakMonths || [], seasonality: t?.seasonality || 0 };
  }).slice(0, 10);
  // 몇 달 앞을 보고 있는지 밝힌다. 리드타임에 따라 달라지므로 화면이 설명해야 한다.
  const payload = { month: targetMonth, leadMonths: lead, generatedAt: new Date().toISOString(), items };
  await cacheSet(cacheKey, payload);
  return res.status(200).json(payload);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 쿠팡 상품 분석 — Bright Data Web Unlocker (실시간)
// ═══════════════════════════════════════════════════════════════════════════════

// ─── 원가 기록 ────────────────────────────────────────────────
// 소싱AI는 Bright Data(건당 과금)와 OpenAI(리뷰 요약)를 쓴다.
// 지금까지 이 비용이 어디에도 기록되지 않아, 가장 인기 있는 기능의
// 원가를 볼 수 없었다. api_calls에 남겨 관리자 비용 현황에서 집계한다.
const UNIT_COST_USD: Record<string, number> = {
  // 실제 요금제에 맞게 환경변수로 조정한다 (Bright Data는 플랜별로 단가가 다르다)
  "brightdata-unlocker": Number(process.env.BRIGHTDATA_COST_PER_CALL || 0.0015),
  "resend-email": Number(process.env.RESEND_COST_PER_EMAIL || 0.0004),
};

const TOKEN_PRICING: Record<string, { input: number; output: number }> = {
  "gpt-4.1-mini": { input: 0.40, output: 1.60 },
  "gpt-4.1": { input: 2.00, output: 8.00 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },
  "gpt-4o": { input: 2.50, output: 10.00 },
};

/** 외부 유료 호출 1건을 기록한다. 실패해도 기능 흐름은 막지 않는다. */
async function logCost(
  userId: string | null,
  feature: string,
  model: string,
  opts: { inputTokens?: number; outputTokens?: number; units?: number } = {},
): Promise<void> {
  if (!supabase) return;
  const inTok = Math.max(0, Number(opts.inputTokens) || 0);
  const outTok = Math.max(0, Number(opts.outputTokens) || 0);

  let cost = 0;
  const unit = UNIT_COST_USD[model];
  if (unit !== undefined) {
    cost = unit * Math.max(1, Number(opts.units) || 1);
  } else {
    const price = TOKEN_PRICING[model];
    if (price) cost = (inTok * price.input + outTok * price.output) / 1_000_000;
  }

  try {
    await supabase.from("api_calls").insert({
      user_id: userId,
      feature,
      model,
      input_tokens: inTok,
      output_tokens: outTok,
      cost_usd: cost,
    });
  } catch { /* 원가 기록 실패는 무시 */ }
}

/**
 * Bright Data 한 번 호출의 시간 상한.
 *
 * 처음엔 25초로 뒀는데, 리뷰가 많은 상품은 응답이 25~80초 걸려(과금 기록의
 * 간격으로 확인) 전부 끊겼다. 리뷰가 적은 상품만 되던 이유다. 함수 상한이
 * 300초라 재시도 횟수와 곱해 그 안에 들도록 각 호출의 횟수를 맞춘다.
 */
const UNLOCKER_TIMEOUT_MS = 60_000;

/**
 * 쿠팡 검색 주소 — 사람이 검색창에 쳤을 때 브라우저가 여는 것과 같은 모양.
 *
 * 예전에는 정렬·개수를 붙였다(&sorter=scoreDesc&listSize=60). 2026-11-28 밤부터 그 주소는 한국
 * 주소로 나가도 403·빈 화면이 왔고, 같은 시각 이 모양은 바로 정상 화면(2MB)이 왔다. 쿠팡이 그
 * 덧붙임을 자동 수집의 표시로 거르는 것으로 보인다. 한 쪽은 36개다.
 */
function coupangSearchUrl(keyword: string, page = 1): string {
  return `https://www.coupang.com/np/search?component=&q=${encodeURIComponent(keyword)}&channel=user${page > 1 ? `&page=${page}` : ""}`;
}

async function fetchViaUnlocker(
  targetUrl: string,
  retries = 2,
  minSize = 20000,
  cost: { userId: string | null; feature: string } = { userId: null, feature: "sourcing-unlocker" },
  // 쿠팡의 리뷰 조각 엔드포인트는 상품 페이지 안에서만 불리는 주소라,
  // Referer가 없으면 빈 조각을 돌려주는 때가 있다. 필요한 곳에서만 넣는다.
  extraHeaders?: Record<string, string>,
  // 재시도 간격. 기본값은 일시적인 오류를 넘기려는 짧은 간격이고, 차단이
  // 의심될 때는 부르는 쪽에서 훨씬 길게 준다. 연달아 두드리면 더 막힌다.
  backoffMs = 1500,
  timeoutMs = UNLOCKER_TIMEOUT_MS,
  // 나가는 나라를 고정한다 (예: "kr"). 쿠팡은 해외 주소에서 온 요청을 더 자주 막는다
  country?: string,
  // 실패했을 때 응답 본문을 조금 남긴다. 예전에는 길이만 알려주고 내용은
  // 버려서, "len=177"만 보고는 쿠팡이 막은 것인지 Bright Data가 거절한 것인지
  // 구분할 수가 없었다. 화면에는 관리자에게만 보여주고 로그에는 늘 남긴다.
): Promise<{ ok: boolean; html?: string; error?: string; status?: number; snippet?: string }> {
  // 쿠팡은 한국 주소에서 나가게 한다. 나라를 정하지 않으면 해외 주소로 나가는데, 쿠팡이 그걸
  // 막은 화면을 주고 Bright Data는 'expect_element'로 버려 빈 응답이 된다. 한국 주소로 바꾸자
  // 같은 시각에 바로 2MB짜리 정상 화면이 왔다 (2026-11-28, 핫팩·오버핏맨투맨).
  const useCountry = country ?? (/^https:\/\/([a-z0-9-]+\.)?coupang\.com\//i.test(targetUrl) ? "kr" : undefined);
  let lastError = "Bright Data 호출 실패";
  let lastStatus: number | undefined;
  let lastSnippet: string | undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, backoffMs * attempt));
    // 응답이 안 오면 여기서 끊는다. 상한이 없으면 Bright Data가 매달릴 때 함수가
    // 5분(maxDuration)까지 붙들려 화면이 그대로 멈춘다 — 리뷰 분석이 그랬다.
    // 끊고 다시 부르는 편이 훨씬 빨리 온다.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch("https://api.brightdata.com/request", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${BRIGHTDATA_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          zone: BRIGHTDATA_UNLOCKER_ZONE,
          url: targetUrl,
          format: "raw",
          ...(useCountry ? { country: useCountry } : {}),
          ...(extraHeaders && Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
        }),
        signal: ctrl.signal,
      });
      // 응답을 받은 시점에 과금된다 — 재시도도 각각 1건으로 기록한다
      await logCost(cost.userId, cost.feature, "brightdata-unlocker");

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        lastStatus = res.status;
        lastSnippet = body.slice(0, 300);
        lastError = `Bright Data Unlocker 오류 (HTTP ${res.status}) ${body.slice(0, 300)}`;
        if (res.status >= 500 || res.status === 429) continue; // 일시 오류는 재시도
        return { ok: false, error: lastError, status: lastStatus, snippet: lastSnippet };
      }
      const html = await res.text();
      // 빈/불완전 응답은 일시 오류로 간주하고 재시도 (정상 페이지는 수백 KB 이상)
      if (!html || html.length < minSize) {
        // 빈 응답이 쿠팡 탓인지 Bright Data 탓인지는 응답 머리말에만 적혀 있다 (x-brd-error 등).
        // 예전에는 버려서 '빈 응답'이라는 것밖에 몰랐다. 이름이 x-로 시작하는 것만 남긴다.
        if (!html) {
          const brd: Record<string, string> = {};
          res.headers.forEach((v, k) => { if (/^x-/i.test(k)) brd[k] = String(v).slice(0, 160); });
          console.warn("[Bright Data] 빈 응답", { target: targetUrl.slice(0, 90), attempt, headers: brd });
        }
        lastStatus = res.status;
        lastSnippet = (html || "").slice(0, 300);
        // "A global adaptive rate limit has been applied" — Bright Data가 잠깐 쉬라는 것이다. 바로 다시 부르면 또 걸린다
        if (html && /rate limit/i.test(html) && attempt < retries) await new Promise(r => setTimeout(r, 5000));
        lastError = html
          ? `Bright Data 응답이 비정상적으로 작습니다 (len=${html.length}). 잠시 후 다시 시도해주세요.`
          : "쿠팡이 빈 응답을 돌려줬습니다 (차단으로 보입니다). 잠시 후 다시 시도해주세요.";
        continue;
      }
      return { ok: true, html };
    } catch (e: any) {
      lastError = e?.name === "AbortError"
        ? `Bright Data가 ${Math.round(timeoutMs / 1000)}초 안에 응답하지 않았습니다.`
        : e?.message || "Bright Data 호출 실패";
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastError, status: lastStatus, snippet: lastSnippet };
}

function pick(re: RegExp, s: string): string {
  const m = s.match(re);
  return m ? m[1] : "";
}

function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

interface ParsedProduct {
  productId: string;
  productName: string;
  productPrice: number;
  productUrl: string;
  productImage: string;
  rating: number;
  reviewCount: number;
  deliveryType: "rocket" | "jet" | "general";
  /** 검색 화면에 보이는 자리 (광고 포함). 첫 번째로 나온 자리다 */
  rank: number;
  /** 그 첫 자리가 광고 자리였는가 */
  isAd: boolean;
  /** 광고를 뺀 자연 순위. 광고로만 나왔으면 null */
  organicRank?: number | null;
}

// 광고 자리 표시. 쿠팡은 마크업을 자주 바꾼다 — 클래스 이름(AdMark_, ad-badge),
// 링크의 광고 유입 표시(sourceType=srp_product_ads, adId=), 내장 JSON의 isAd.
// 하나라도 걸리면 광고다. 잡히는 게 없으면 parseCoupangSearch가 첫 블록의
// 마크업을 로그에 남겨 다음 표시를 찾을 수 있게 한다.
const AD_MARK_RE = /AdMark_|ad-badge|AdBadge|adBadge|sponsored|srp_product_ads|[?&]adId=|"adId"\s*:|isAd["']?\s*:\s*true|data-is-ad="true"/i;

/**
 * 광고를 뺀 자연 순위 목록. 광고 자리로 먼저 나왔어도 자연 자리가 있으면 들어간다.
 *
 * organicRank가 생기기 전에 캐시된 결과(24시간)에는 그 값이 없다. 그걸 그대로
 * 거르면 전부 빠져 화면이 텅 비고 순위도 전부 '없음'이 된다 — 실제로 그랬다.
 * 값이 하나도 없으면 예전 규칙(광고가 아닌 순서)으로 돌아간다.
 */
function organicList<T extends { isAd: boolean; organicRank?: number | null }>(products: T[]): T[] {
  const hasRank = products.some(p => p.organicRank !== undefined);
  if (!hasRank) return products.filter(p => !p.isAd);
  return products
    .filter(p => p.organicRank !== null && p.organicRank !== undefined)
    .sort((a, b) => (a.organicRank as number) - (b.organicRank as number));
}

/**
 * 검색 결과 뒤쪽을 앞쪽에 이어 붙인다. 자리(rank)와 자연 순위(organicRank)는 쪽 안에서 1부터
 * 다시 세므로 앞쪽의 끝 번호만큼 밀어 준다. 앞쪽에 이미 나온 상품은 건너뛴다.
 */
function mergeSearchPages(first: ParsedProduct[], next: ParsedProduct[]): ParsedProduct[] {
  const seen = new Set(first.map(p => p.productId));
  const rankOff = first.reduce((m, p) => Math.max(m, p.rank || 0), 0);
  const orgOff = first.reduce((m, p) => Math.max(m, p.organicRank ?? 0), 0);
  const out = [...first];
  for (const p of next) {
    if (seen.has(p.productId)) continue;
    seen.add(p.productId);
    out.push({ ...p, rank: (p.rank || 0) + rankOff, ...(p.organicRank !== undefined ? { organicRank: p.organicRank === null ? null : p.organicRank + orgOff } : {}) });
  }
  return out;
}

function detectDelivery(s: string): ParsedProduct["deliveryType"] {
  const lower = s.toLowerCase();
  if (/logorocketmerchant|merchant_?rocket|seller_?rocket|판매자로켓|rocket_?growth|로켓그로스/.test(lower)) return "jet";
  if (/logo_rocket|rocket_logo|rocketbadge|badge\.rocket|로켓배송|rocket-fresh|logorocketfresh|rocket_wow|로켓와우|"rocket"|rocketdelivery/.test(lower)) return "rocket";
  // 배지 이름은 자주 바뀐다. 이미지·클래스·대체글 속성 안에 rocket/로켓이 있으면
  // 로켓이다. 로켓그로스 상품도 구매자 화면에는 로켓배송 배지로 보이므로 여기서
  // 잡힌다. 상품명(텍스트)에 든 '로켓'은 속성이 아니라 걸리지 않는다.
  if (/(?:src|srcset|alt|class|title|aria-label)="[^"]*(?:rocket|로켓)/.test(lower)) return "rocket";
  if (/>\s*로켓(?:배송|와우|프레시|설치|직구)?\s*</.test(s)) return "rocket";
  return "general";
}

function cleanImageUrl(url: string): string {
  if (!url) return "";
  return url.startsWith("//") ? "https:" + url : url;
}

// ⓪ schema.org Product JSON — 쿠팡 신형 페이지에 포함된 표준 상품 구조화 데이터.
//    스크립트 태그 종류와 무관하게 HTML 전체에서 {"@type":"Product"...} 객체를
//    중괄호 균형 스캔으로 직접 추출한다 (마크업 변경에 가장 강함).
function extractBalancedJson(s: string, startIdx: number): string | null {
  let depth = 0, inStr = false, esc = false;
  const limit = Math.min(s.length, startIdx + 30000);
  for (let i = startIdx; i < limit; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") { depth--; if (depth === 0) return s.slice(startIdx, i + 1); }
    }
  }
  return null;
}

function isProductType(t: any): boolean {
  return t === "Product" || (Array.isArray(t) && t.includes("Product"));
}

function parseJsonLd(html: string): ParsedProduct[] {
  const products: ParsedProduct[] = [];
  const seen = new Set<string>();

  const pushProduct = (node: any) => {
    if (!node || typeof node !== "object" || !isProductType(node["@type"])) return;
    const url = String(node.url ?? "");
    const productId = pick(/\/vp\/products\/(\d+)/, url);
    const name = String(node.name ?? "").trim();
    const price = numFrom(node.offers?.price, node.offers?.lowPrice, node.offers?.highPrice);
    if (!productId || !name || price <= 0 || seen.has(productId)) return;
    seen.add(productId);
    const agg = node.aggregateRating || {};
    products.push({
      productId,
      productName: name,
      productPrice: price,
      productUrl: url.startsWith("http") ? url : `https://www.coupang.com/vp/products/${productId}`,
      productImage: cleanImageUrl(String(node.image ?? "")),
      rating: Number(agg.ratingValue) || 0,
      reviewCount: numFrom(agg.ratingCount, agg.reviewCount),
      deliveryType: "general", // enrichFromHtmlBlocks에서 후보정
      rank: products.length + 1,
      isAd: false,
    });
  };

  const collect = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (node["@type"] === "ItemList" && Array.isArray(node.itemListElement)) {
      node.itemListElement.forEach((e: any) => collect(e?.item ?? e));
      return;
    }
    if (node["@graph"]) { collect(node["@graph"]); return; }
    pushProduct(node);
  };

  // (a) 정식 ld+json 스크립트
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try { collect(JSON.parse(m[1])); } catch { /* 잘못된 JSON 블록은 무시 */ }
  }

  // (b) 스크립트 태그와 무관하게 HTML 전체에서 Product 객체 직접 스캔
  if (products.length < 5) {
    for (const m of html.matchAll(/\{\s*"@type"\s*:\s*"Product"/g)) {
      if (products.length >= 200) break;
      const objStr = extractBalancedJson(html, m.index!);
      if (!objStr) continue;
      try { pushProduct(JSON.parse(objStr)); } catch { /* 개별 객체 파싱 실패 무시 */ }
    }
  }
  return products;
}

// JSON에 없는 배송유형/광고 여부(+누락된 리뷰)를 상품 li 블록에서 productId 매칭으로 보강
function enrichFromHtmlBlocks(products: ParsedProduct[], html: string): void {
  const blocks = html.split(/<li[^>]*class="[^"]*ProductUnit_productUnit__/).slice(1);
  // 같은 상품이 광고 자리와 자연 자리에 둘 다 나올 수 있다. 광고 블록만 잡아 두면
  // 자연 자리가 있는 상품까지 광고로 찍힌다 — 자연 블록이 있으면 그걸 쓴다.
  const byId = new Map<string, string>();
  for (const b of blocks) {
    const pid = pick(/\/vp\/products\/(\d+)/, b);
    if (!pid) continue;
    const prev = byId.get(pid);
    if (!prev || (AD_MARK_RE.test(prev) && !AD_MARK_RE.test(b))) byId.set(pid, b);
  }
  for (const p of products) {
    const b = byId.get(p.productId);
    if (!b) continue;
    p.deliveryType = detectDelivery(b);
    p.isAd = AD_MARK_RE.test(b);
    if (p.reviewCount === 0 && /rating/i.test(b)) {
      const rc = parseInt((pick(/ProductRating_ratingCount__[^"]*"[^>]*>[\s\S]{0,30}?([\d,]+)/, b) || pick(/\(\s*([\d,]+)\s*\)/, b)).replace(/,/g, ""), 10) || 0;
      if (rc > 0) p.reviewCount = rc;
      const starPct = parseFloat(pick(/width:\s*([\d.]+)%/, b)) || 0;
      if (p.rating === 0 && starPct > 0 && starPct <= 100) p.rating = Math.round((starPct / 20) * 10) / 10;
    }
  }
}

// ① 신형 마크업 (2024~ CSS 모듈: li.ProductUnit_productUnit__*)
function parseProductUnits(html: string): ParsedProduct[] {
  const products: ParsedProduct[] = [];
  const blocks = html.split(/<li[^>]*class="[^"]*ProductUnit_productUnit__/).slice(1);
  let rank = 0;
  for (const block of blocks) {
    const href = pick(/href="(\/vp\/products\/[^"]+)"/, block);
    const productId = pick(/\/vp\/products\/(\d+)/, href || block) || pick(/data-id="(\d+)"/, block);
    if (!productId) continue;
    const name = stripTags(pick(/ProductUnit_productName__[^"]*"[^>]*>([\s\S]*?)<\/div>/, block))
      || stripTags(pick(/<img[^>]+alt="([^"]{4,200})"/, block));
    const price = parseInt(stripTags(pick(/Price_priceValue__[^"]*"[^>]*>([\s\S]*?)<\/strong>/, block)).replace(/[^0-9]/g, ""), 10)
      || parseInt(pick(/"price"\s*:\s*"?([\d,]+)/, block).replace(/,/g, ""), 10) || 0;
    if (!name || price <= 0) continue;
    const starPct = parseFloat(pick(/ProductRating_star__[^"]*"[^>]*width:\s*([\d.]+)%/, block)) || 0;
    const rating = starPct > 0 ? Math.round((starPct / 20) * 10) / 10 : 0;
    const reviewCount = parseInt(pick(/ProductRating_ratingCount__[^"]*"[^>]*>[\s\S]{0,30}?([\d,]+)/, block).replace(/,/g, ""), 10) || 0;
    const image = cleanImageUrl(pick(/<img[^>]+src="([^"]*coupangcdn[^"]+)"/, block) || pick(/<img[^>]+src="([^"]+)"/, block));
    const isAd = AD_MARK_RE.test(block);
    rank += 1;
    products.push({
      productId,
      productName: name,
      productPrice: price,
      productUrl: href ? `https://www.coupang.com${href.replace(/&amp;/g, "&")}` : `https://www.coupang.com/vp/products/${productId}`,
      productImage: image,
      rating,
      reviewCount,
      deliveryType: detectDelivery(block),
      rank,
      isAd,
    });
  }
  return products;
}

// ② 구형 마크업 (li.search-product)
function parseLegacyMarkup(html: string): ParsedProduct[] {
  const products: ParsedProduct[] = [];
  const blocks = html.split(/<li[^>]*class="search-product[\s"]/).slice(1);
  let rank = 0;
  for (const block of blocks) {
    const href = pick(/href="(\/vp\/products\/[^"]+)"/, block);
    const productId = pick(/data-product-id="(\d+)"/, block) || pick(/\/vp\/products\/(\d+)/, href || block);
    if (!productId) continue;
    const name = stripTags(pick(/class="name"[^>]*>([\s\S]*?)<\//, block));
    const price = parseInt(pick(/class="price-value"[^>]*>([\d,]+)/, block).replace(/,/g, ""), 10) || 0;
    if (!name || price <= 0) continue;
    const rating = parseFloat(pick(/class="rating"[^>]*>([\d.]+)/, block)) || 0;
    const reviewCount = parseInt(pick(/class="rating-total-count"[^>]*>\s*\(?\s*([\d,]+)/, block).replace(/,/g, ""), 10) || 0;
    const image = cleanImageUrl(pick(/<img[^>]+(?:data-img-src|src)="([^"]+thumbnail[^"]+)"/, block) || pick(/<img[^>]+src="([^"]+)"/, block));
    const isAd = AD_MARK_RE.test(block) || /search-product__ad-badge/i.test(block);
    rank += 1;
    products.push({
      productId,
      productName: name,
      productPrice: price,
      productUrl: href ? `https://www.coupang.com${href.replace(/&amp;/g, "&")}` : `https://www.coupang.com/vp/products/${productId}`,
      productImage: image,
      rating,
      reviewCount,
      deliveryType: detectDelivery(block),
      rank,
      isAd,
    });
  }
  return products;
}

// ③ 내장 JSON (__NEXT_DATA__ 등) — 상품 배열을 재귀 탐색으로 발굴
function numFrom(...vals: any[]): number {
  for (const v of vals) {
    if (typeof v === "number" && v > 0) return v;
    if (typeof v === "string") {
      const n = parseInt(v.replace(/[^0-9]/g, ""), 10);
      if (n > 0) return n;
    }
  }
  return 0;
}

function parseEmbeddedJson(html: string): ParsedProduct[] {
  const scripts: string[] = [];
  const nextData = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nextData) scripts.push(nextData[1]);
  for (const s of scripts) {
    let root: any;
    try { root = JSON.parse(s); } catch { continue; }
    const candidates: any[][] = [];
    const walk = (node: any, depth: number) => {
      if (depth > 25 || node === null || typeof node !== "object") return;
      if (Array.isArray(node)) {
        const good = node.filter(x => x && typeof x === "object" && (x.productId ?? x.id) && (x.productName ?? x.title ?? x.name));
        if (good.length >= 3) candidates.push(good);
        for (const v of node) walk(v, depth + 1);
      } else {
        for (const k of Object.keys(node)) walk(node[k], depth + 1);
      }
    };
    walk(root, 0);
    if (candidates.length === 0) continue;
    candidates.sort((a, b) => b.length - a.length);
    const items = candidates[0];
    const products: ParsedProduct[] = [];
    let rank = 0;
    for (const it of items) {
      const productId = String(it.productId ?? it.id ?? "");
      const name = String(it.productName ?? it.title ?? it.name ?? "").trim();
      const price = numFrom(it.salePrice, it.salesPrice, it.price, it.discountedPrice, it.finalPrice,
        it.priceInfo?.salePrice, it.price?.salePrice, it.price?.value, it.unitPrice);
      if (!productId || !name || price <= 0) continue;
      const itStr = JSON.stringify(it);
      rank += 1;
      products.push({
        productId,
        productName: name,
        productPrice: price,
        productUrl: typeof it.productUrl === "string" && it.productUrl.startsWith("http")
          ? it.productUrl
          : `https://www.coupang.com/vp/products/${productId}`,
        productImage: cleanImageUrl(String(it.imageUrl ?? it.image ?? it.thumbnailUrl ?? it.imagePath ?? "")),
        rating: Number(it.ratingAverage ?? it.rating ?? it.ratingScore ?? 0) || 0,
        reviewCount: numFrom(it.ratingCount, it.reviewCount, it.ratingTotalCount),
        deliveryType: detectDelivery(itStr),
        rank,
        isAd: Boolean(it.isAd || it.adId || it.adProduct),
      });
    }
    if (products.length > 0) return products;
  }
  return [];
}

/**
 * 검색결과 총 건수. 쿠팡이 2025년 가을 검색 페이지를 갈면서 예전 "검색결과 N건"
 * 문구가 사라져 한 달 넘게 0으로만 잡혔다(경쟁 강도 칸이 "총 ?개"). 여러 표기를
 * 차례로 보고, 그래도 없으면 페이지 번호 × 페이지당 60개로 어림한다.
 * 어림값은 totalCountEstimated=true로 돌려 화면에 "약"을 붙인다.
 */
function parseTotalCount(html: string): { totalCount: number; estimated: boolean } {
  const patterns = [
    /검색결과[\s\S]{0,120}?([\d,]{2,12})\s*[건개]/,
    /총\s*<[^>]+>([\d,]+)<[^>]+>\s*[건개]/,
    /([\d,]{2,12})\s*개의?\s*(?:상품|검색\s*결과)/,
    /"(?:totalCount|searchResultCount|totalProductCount|productTotalCount|totalResults|resultCount|total_count)"\s*:\s*"?(\d{1,9})"?/,
    /"total"\s*:\s*(\d{2,9})\s*,\s*"(?:page|size|products|list)/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    const n = m ? parseInt(m[1].replace(/,/g, ""), 10) : 0;
    if (n > 0) return { totalCount: n, estimated: false };
  }
  // 페이지네이션 어림: page=N 링크 중 가장 큰 N (한 쪽 36개 기준)
  let maxPage = 0;
  for (const m of html.matchAll(/[?&]page=(\d{1,4})\b/g)) maxPage = Math.max(maxPage, parseInt(m[1], 10) || 0);
  if (maxPage === 0) for (const m of html.matchAll(/"(?:totalPage|totalPages|lastPage|pageCount)"\s*:\s*(\d{1,4})/g)) maxPage = Math.max(maxPage, parseInt(m[1], 10) || 0);
  if (maxPage > 1) return { totalCount: maxPage * 36, estimated: true };
  return { totalCount: 0, estimated: false };
}

function parseCoupangSearch(html: string): { products: ParsedProduct[]; totalCount: number; totalCountEstimated: boolean; diagnostics: string } {
  const { totalCount, estimated: totalCountEstimated } = parseTotalCount(html);

  // 상품 li 블록을 먼저 본다. 화면에 보이는 순서 그대로이고, 같은 상품이 광고
  // 자리와 자연 자리에 두 번 나오면 둘 다 남는다. schema.org JSON은 상품을 하나로
  // 합쳐 버려서, 광고로 먼저 나온 상품의 자연 순위가 사라졌다 — 순위추적이
  // "광고 포함 순위"를 보여 주던 원인이다. 블록이 충분히 안 잡히면 JSON으로 간다.
  let strategy = "productUnit";
  let products = parseProductUnits(html);
  if (products.length < 20) {
    const ld = parseJsonLd(html);
    if (ld.length > products.length) {
      enrichFromHtmlBlocks(ld, html);
      products = ld;
      strategy = "jsonld";
    }
  }
  if (products.length === 0) { products = parseLegacyMarkup(html); strategy = "legacy"; }
  if (products.length === 0) { products = parseEmbeddedJson(html); strategy = "nextData"; }

  // 자연 순위를 매기고, 같은 상품은 첫 자리 하나로 합친다. 첫 자리가 광고였고
  // 뒤에 자연 자리가 있으면 그 자연 순위를 함께 남긴다.
  let organicCounter = 0;
  const merged = new Map<string, ParsedProduct>();
  for (const p of products) {
    const organicRank = p.isAd ? null : ++organicCounter;
    const prev = merged.get(p.productId);
    if (!prev) {
      merged.set(p.productId, { ...p, organicRank });
    } else if (prev.organicRank === null && organicRank !== null) {
      prev.organicRank = organicRank;
    }
  }
  products = [...merged.values()];

  // 배지 목록을 남긴다 — 로켓·광고 배지 이름이 바뀌면 여기서 드러난다.
  // 배지·로고로 보이는 이미지의 파일 이름과 대체글만, 상품 이미지는 제외.
  if (products.length >= 20) {
    const badges = new Map<string, number>();
    for (const m of html.matchAll(/<img[^>]+>/g)) {
      const tag = m[0];
      if (!/badge|logo|rocket|로켓|ad_|_ad\b|delivery/i.test(tag)) continue;
      const src = (tag.match(/src="([^"]+)"/)?.[1] ?? "").split("?")[0].split("/").pop() ?? "";
      const alt = tag.match(/alt="([^"]*)"/)?.[1] ?? "";
      const key = `${src}|${alt}`.slice(0, 80);
      badges.set(key, (badges.get(key) ?? 0) + 1);
    }
    const rocket = products.filter(p => p.deliveryType !== "general").length;
    console.log("coupang search badges —", {
      products: products.length, rocket, ads: products.filter(p => p.isAd).length,
      badges: [...badges.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => `${k}×${n}`),
    });
  }

  // 광고 표시가 하나도 안 잡히면 마크업이 바뀐 것일 수 있다. 첫 블록의 태그
  // 구조만(글자·주소 값 없이) 남겨 다음 표시를 찾을 단서로 삼는다.
  const adCount = products.filter(p => p.isAd).length;
  if (products.length >= 20 && adCount === 0) {
    const firstBlock = (html.split(/<li[^>]*class="[^"]*ProductUnit_productUnit__/)[1] || "").slice(0, 6000);
    const skeleton = firstBlock
      .replace(/>[^<]*</g, "><")
      .replace(/(src|srcset|href|style|alt|title)="[^"]*"/g, '$1="…"')
      .slice(0, 1500);
    const census = ["광고", "AdMark", "ad-badge", "sponsored", "srp_product_ads", "adId", "isAd", "korePlacement"]
      .map(t => `${t}=${(html.match(new RegExp(t, "g")) || []).length}`).join(" ");
    console.log("coupang search markup — 광고 0건", { strategy, products: products.length, census, skeleton });
  }

  const count = (re: RegExp) => (html.match(re) || []).length;
  let diagnostics = "";
  if (products.length < 5) {
    const idx = html.search(/\{\s*"@type"\s*:\s*"Product"/);
    const excerpt = idx >= 0
      ? html.slice(idx, idx + 500).replace(/\s+/g, " ")
      : (() => { const i2 = html.indexOf("/vp/products/"); return i2 >= 0 ? html.slice(Math.max(0, i2 - 250), i2 + 250).replace(/\s+/g, " ") : html.slice(0, 300); })();
    diagnostics =
      `전략=${strategy}, 상품=${products.length}개 — htmlLen=${html.length}, ` +
      `ldScript=${count(/type="application\/ld\+json"/g)}, ProductJSON=${count(/\{\s*"@type"\s*:\s*"Product"/g)}, ` +
      `ProductUnit=${count(/ProductUnit_productUnit__/g)}, vp링크=${count(/\/vp\/products\/\d+/g)}, ` +
      `차단여부=${/access denied|보안 확인|captcha/i.test(html)}\n[구조 샘플] ${excerpt.slice(0, 450)}`;
  }
  return { products, totalCount, totalCountEstimated, diagnostics };
}

// ─── 리뷰 증가속도 (관측 기록 기반) ───────────────────────────────────────────
// 쿠팡 검색 1페이지는 60개다. 이보다 한참 적게 긁힌 회차는 파싱이 막힌 것이라
// 경쟁 분석 스냅샷으로 쓰지 않는다. (캐시 판정에 쓰는 5개보다 높게 잡은 이유는,
// 5개짜리 표를 "1페이지 경쟁 상품"이라고 보여주면 오히려 오해를 주기 때문이다)
const FULL_SNAPSHOT_MIN = 20;
// 쿠팡 검색 화면 한 쪽에 보이는 상품 수. 우리는 한 번에 60개를 긁지만, 판매자가
// "몇 페이지에 있나"를 물을 때 기준은 구매자가 실제로 보는 화면이다.
const SEARCH_PAGE_SIZE = 36;

async function recordObservations(keyword: string, products: ParsedProduct[]): Promise<void> {
  if (!supabase || products.length === 0) return;
  try {
    // 한 번의 수집에는 같은 snapshot_at을 넣는다. 행마다 now()가 찍히면
    // 마이크로초가 어긋나 "이번 수집분"을 한 덩어리로 골라낼 수 없다.
    //
    // 다만 스냅샷으로 인정하는 건 파싱이 온전할 때뿐이다. 경쟁 분석 화면은
    // 가장 최근 snapshot_at 하나만 보여주므로, 쿠팡이 막아 3개만 긁힌 회차가
    // 60개짜리 스냅샷을 밀어내면 화면이 "1페이지 경쟁 상품 3개"가 된다.
    // 리뷰 증가속도 히스토리는 몇 개든 쌓아야 하므로 그쪽은 그대로 둔다.
    const isFullPage = products.length >= FULL_SNAPSHOT_MIN;
    const snapshotAt = isFullPage ? new Date().toISOString() : null;
    await supabase.from("sourcing_product_obs").insert(
      products.map(p => ({
        product_id: p.productId,
        keyword,
        review_count: p.reviewCount,
        price: p.productPrice,
        // 아래는 경쟁 분석용 — 이미 파싱해 놓고 버리던 값들이라 수집 비용이 늘지 않는다
        product_name: p.productName ? p.productName.slice(0, 300) : null,
        rank: p.rank,
        is_ad: p.isAd,
        organic_rank: p.organicRank ?? null,
        rating: p.rating || null,
        delivery_type: p.deliveryType,
        snapshot_at: snapshotAt,
      })),
    );
  } catch {
    /* 관측 기록 실패는 무시 */
  }
}

// ─── 관심 상품 순위 추적 (내 상품 + 소싱AI에서 담은 경쟁 상품) ────────────────────────────────────────────────────────
// 이 키워드를 순위 추적 중인 상품이 있으면, 방금 파싱한 검색 결과에서 순위를 찾아 기록
async function recordRankObservations(keyword: string, parsed: ParsedProduct[]): Promise<void> {
  if (!supabase || parsed.length === 0) return;
  try {
    const { data: watches } = await supabase
      .from("sourcing_rank_watch")
      .select("product_id")
      .eq("keyword", keyword);
    if (!watches || watches.length === 0) return;
    const organic = organicList(parsed);
    const pids = [...new Set(watches.map(w => String(w.product_id)))];
    const rows = pids.map(pid => {
      const organicIdx = organic.findIndex(p => p.productId === pid);
      const found = parsed.find(p => p.productId === pid);
      return {
        keyword,
        product_id: pid,
        rank: organicIdx >= 0 ? organicIdx + 1 : null,
        rank_with_ads: found ? found.rank : null,
        price: found ? found.productPrice : null,
      };
    });
    await supabase.from("sourcing_rank_obs").insert(rows);
    // URL만으로 등록되어 상품명이 없는 항목은 수집 결과에서 이름을 채워준다
    for (const pid of pids) {
      const found = parsed.find(p => p.productId === pid);
      if (found?.productName) {
        await supabase.from("sourcing_rank_watch")
          .update({ product_name: found.productName.slice(0, 200) })
          .eq("product_id", pid)
          .is("product_name", null);
      }
    }
  } catch { /* 순위 기록 실패는 무시 */ }
}

// 지금 즉시 순위 확인: 최근 캐시가 있으면 캐시로, 없으면 실시간 수집(사용 한도 포함) 후 기록
/**
 * 키워드 검색 결과를 가져온다 (캐시 우선, 없으면 실시간 수집).
 *
 * 순위 확인과 키워드 조회가 같은 일을 하므로 한 곳에 둔다. 여기서 갈라지면
 * 한쪽에만 캐시나 한도 처리가 붙어 조용히 어긋난다.
 */
async function fetchSearchProducts(keyword: string, decoded: any): Promise<{
  products: ParsedProduct[] | null; error?: string; remaining?: number | null;
}> {
  const cacheKey = `cp:v5:${keyword.replace(/\s+/g, "")}`;
  const cached = await cacheGet(cacheKey);
  let products: ParsedProduct[] | null = null;
  let remaining: number | null = null;

  if (cached && cached.ageMs < 3 * 3600 * 1000) {
    products = cached.payload?.products || null;
  } else {
    if (!BRIGHTDATA_API_TOKEN) return { products: null, error: "Bright Data 미설정" };
    // 신규 수집은 쿠팡 분석과 동일하게 일일 한도에 포함
    if (!decoded?.isAdmin && supabase) {
      try {
        const today = kstToday();
        const limit = (await isTestAccount(supabase, decoded.userId)) ? LIMIT_UNLIMITED : (await loadLimits()).rank;
        const rpc = await supabase.rpc("increment_feature_usage", {
          p_user_id: decoded.userId, p_date: today, p_feature: "rank", p_limit: limit,
        });
        const d = decideQuota(limit, rpc);
        if (!d.allow) {
          if (d.kind === "error") {
            console.error("[한도] rank 집계 실패", { userId: decoded.userId, rpcError: String((rpc as any)?.error?.message ?? "") });
            return { products: null, error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요." };
          }
          return { products: null, error: d.kind === "disabled"
            ? "순위 확인은 현재 제공하지 않습니다."
            : `순위 확인은 하루 ${limit}회까지입니다. 내일 새벽 자동 수집 시 기록됩니다.` };
        }
        remaining = d.remaining;
      } catch (e: any) {
        console.error("[한도] rank 집계 예외", { userId: decoded.userId, detail: e?.message });
        return { products: null, error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요." };
      }
    }
    const url = coupangSearchUrl(keyword);
    // 1쪽 2회(≤120초) + 뒤 쪽 두 묶음 1회씩(≤120초) = 300초 안
    const result = await fetchViaUnlocker(url, 1, 20000, { userId: decoded?.userId ?? null, feature: "rank-check" });
    if (result.ok) {
      const p = parseCoupangSearch(result.html!);
      if (p.products.length > 0) {
        products = p.products;
        if (p.products.length >= 5) await cacheSet(cacheKey, { products: p.products, totalCount: p.totalCount });
        await recordObservations(keyword, p.products);
      }
    }
    if (!products && cached) products = cached.payload?.products || null;
  }

  if (!products || products.length === 0) {
    // 캐시로도 못 채웠으니 결과를 못 준 것이다. 세 것을 되돌린다.
    await refundQuota(decoded?.userId, "rank");
    return { products: null, error: "검색 결과를 수집하지 못했습니다. 잠시 후 다시 시도해주세요.", remaining };
  }
  await recordRankObservations(keyword, products);
  return { products, remaining };
}

/**
 * 검색 결과 2페이지 이후를 가져온다.
 *
 * 1페이지(60개)에 없다고 "순위 없음"이라고 답하면, 이제 막 시작해 80위쯤 있는
 * 판매자에게는 아무 정보도 주지 못한다. 순위가 낮을수록 그 숫자가 더 필요하다.
 *
 * 다만 한 페이지가 Bright Data 호출 1건이라 실제 비용이 든다. 찾으면 즉시 멈추고,
 * 페이지마다 일일 한도를 따로 센다 — 한 번 확인에 5배를 쓰면서 1회로 세면
 * 한도가 비용을 막는 구실을 못 한다.
 */
async function fetchSearchPage(keyword: string, page: number, decoded: any, cachedOnly = false): Promise<{
  products: ParsedProduct[] | null;
  /** 왜 멈췄는지. "한도에 걸려 그만둔 것"과 "결과가 거기서 끝난 것"은 전혀 다른 말이다. need는 보관된 것이 없어 화면(확장프로그램)이 읽어 와야 한다는 뜻 */
  stop?: "limit" | "error" | "need";
  /** 이 페이지를 세고 난 뒤 남은 횟수. 깊은 조회는 페이지마다 한도를 쓴다 */
  remaining?: number | null;
}> {
  const cacheKey = `cp:v5:${keyword.replace(/\s+/g, "")}:p${page}`;
  const cached = await cacheGet(cacheKey);
  if (cached && cached.ageMs < 3 * 3600 * 1000) return { products: cached.payload?.products || null };
  if (cachedOnly) return { products: null, stop: "need" };
  if (!BRIGHTDATA_API_TOKEN) return { products: null, stop: "error" };

  let remaining: number | null = null;
  if (!decoded?.isAdmin && supabase) {
    try {
      const limit = (await isTestAccount(supabase, decoded.userId)) ? LIMIT_UNLIMITED : (await loadLimits()).rank;
      const rpc = await supabase.rpc("increment_feature_usage", {
        p_user_id: decoded.userId, p_date: kstToday(), p_feature: "rank", p_limit: limit,
      });
      const d = decideQuota(limit, rpc);
      if (!d.allow) {
        // 심층 확장은 페이지마다 한 번씩 센다. 셈이 안 되면 여기서 멈춘다 —
        // 한 번 훑을 때 검색 페이지를 최대 다섯 장까지 넘기고 장마다 돈이 나간다.
        if (d.kind === "error") {
          console.error("[한도] rank(심층) 집계 실패", { userId: decoded.userId, rpcError: String((rpc as any)?.error?.message ?? "") });
        }
        return { products: null, stop: "limit", remaining: 0 };
      }
      remaining = d.remaining;
    } catch (e: any) {
      console.error("[한도] rank(심층) 집계 예외", { userId: decoded.userId, detail: e?.message });
      return { products: null, stop: "limit", remaining: 0 };
    }
  }

  const url = coupangSearchUrl(keyword, page);
  const result = await fetchViaUnlocker(url, 0, 20000, { userId: decoded?.userId ?? null, feature: "rank-check-deep" });
  if (!result.ok) {
    // 이 페이지를 세고 돈까지 썼는데 결과가 없다. 세 것을 되돌린다.
    await refundQuota(decoded?.userId, "rank");
    return { products: null, stop: "error", remaining };
  }
  const parsed = parseCoupangSearch(result.html!);
  // 결과가 없으면 거기가 끝이다 — 이건 실패가 아니라 정상 종료다
  if (parsed.products.length === 0) return { products: [], remaining };
  if (parsed.products.length >= 5) await cacheSet(cacheKey, { products: parsed.products, totalCount: parsed.totalCount });
  return { products: parsed.products, remaining };
}

/** 한 번에 훑을 최대 페이지 수. 60 × 5 = 300위까지 본다 */
const RANK_MAX_PAGES = 5;

async function checkRankNow(keyword: string, productId: string, decoded: any, deep = true, cachedOnly = false): Promise<{
  /** 보관된 화면만 볼 때(cachedOnly), 다음에 읽어 와야 할 쪽 번호 */
  needPage?: number;
  rankChecked: boolean;
  currentRank?: number | null;
  error?: string;
  remaining?: number | null;
  /** 몇 위까지 훑었는지. 못 찾았을 때 "N위 밖"이라고 정확히 말하기 위한 값 */
  searchedTo?: number;
  /** 끝까지 못 보고 중간에 멈췄으면 그 이유. "300위 밖"과 "여기까지밖에 못 봤다"는 다른 말이다 */
  stoppedBy?: "limit" | "error";
}> {
  if (cachedOnly) {
    // 확장프로그램이 읽어 보관해 둔 화면만 본다 — 없으면 그 쪽을 읽어 오라고 답한다 (외부 수집·한도 없음)
    const c = await cacheGet(`cp:v5:${keyword.replace(/\s+/g, "")}`);
    if (!(c && c.ageMs < 3 * 3600 * 1000 && c.payload?.products?.length)) return { rankChecked: false, needPage: 1 };
  }
  const r = await fetchSearchProducts(keyword, decoded);
  if (!r.products) return { rankChecked: false, error: r.error, remaining: r.remaining };

  // 자연 순위는 광고를 뺀 목록에서의 자리다. 페이지를 이어 붙여도 같은 규칙으로 센다.
  const organic = organicList(r.products);
  let idx = organic.findIndex(p => p.productId === productId);
  if (idx >= 0) {
    return { rankChecked: true, currentRank: idx + 1, remaining: r.remaining, searchedTo: organic.length };
  }
  if (!deep) return { rankChecked: true, currentRank: null, remaining: r.remaining, searchedTo: organic.length };

  // 1페이지에 없으면 뒤 페이지를 이어서 본다. 찾는 즉시 멈춘다.
  const all = [...organic];
  let stoppedBy: "limit" | "error" | undefined;
  let needPage: number | undefined;
  // 깊은 조회는 페이지마다 한도를 쓴다. 1페이지 시점의 남은 횟수를 그대로 돌려주면
  // 5회를 쓰고도 1회만 쓴 것처럼 보인다 — 마지막으로 확인한 값으로 갱신한다.
  let remaining = r.remaining ?? null;
  // 두 쪽씩 한꺼번에 부른다. 한 쪽씩 기다리면 5쪽까지 다섯 배 걸린다. 한꺼번에
  // 다 부르면 2쪽에 있는 상품에도 5쪽치 비용이 나가므로 둘씩 끊는다 — 시간은
  // 절반, 헛돈은 최대 한 쪽.
  const RANK_PARALLEL = cachedOnly ? 1 : 2;
  for (let page = 2; page <= RANK_MAX_PAGES; page += RANK_PARALLEL) {
    const pages = Array.from({ length: Math.min(RANK_PARALLEL, RANK_MAX_PAGES - page + 1) }, (_, i) => page + i);
    const batch = await Promise.all(pages.map(pg => fetchSearchPage(keyword, pg, decoded, cachedOnly)));
    let ended = false;
    for (const more of batch) {
      if (typeof more.remaining === "number") remaining = more.remaining;
      if (more.stop === "need") { needPage = page; ended = true; break; }
      if (more.stop) { stoppedBy = more.stop; ended = true; break; }   // 한도에 걸렸거나 수집에 실패했다
      if (!more.products || more.products.length === 0) { ended = true; break; }   // 결과가 거기서 끝났다
      all.push(...organicList(more.products));
    }
    idx = all.findIndex(p => p.productId === productId);
    if (idx >= 0) {
      return { rankChecked: true, currentRank: idx + 1, remaining, searchedTo: all.length };
    }
    if (ended) break;
  }
  if (needPage) return { rankChecked: false, needPage, remaining, searchedTo: all.length };
  return { rankChecked: true, currentRank: null, remaining, searchedTo: all.length, stoppedBy };
}

async function handleRankWatch(req: VercelRequest, res: VercelResponse, decoded: any) {
  if (!supabase) return res.status(500).json({ error: "서버 저장소가 설정되지 않았습니다." });
  const action = typeof req.query.action === "string" ? req.query.action : "list";
  const userId = decoded.userId;

  if (action === "add") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    const productId = parseProductRef(req.query.product).productId;
    if (!keyword || !productId) {
      return res.status(400).json({ error: "키워드와 상품 URL(또는 상품번호)이 필요합니다. URL 예: https://www.coupang.com/vp/products/123456" });
    }
    const { count } = await supabase
      .from("sourcing_rank_watch")
      .select("*", { count: "exact", head: true })
      .eq("user_id", userId);
    if ((count || 0) >= 20) return res.status(400).json({ error: "순위 추적은 최대 20개까지 등록할 수 있습니다." });
    const productName = typeof req.query.name === "string" ? req.query.name.trim().slice(0, 200) : "";
    const { error } = await supabase
      .from("sourcing_rank_watch")
      .upsert({ user_id: userId, keyword, product_id: productId, product_name: productName || null });
    if (error) return res.status(500).json({ error: "순위 추적 등록 실패 (Supabase에 sourcing_rank_watch 테이블을 생성했는지 확인해주세요)" });
    // 등록 즉시 현재 순위를 실시간으로 확인해 기록 (캐시 없으면 지금 수집)
    const now = await checkRankNow(keyword, productId, decoded);
    return res.status(200).json({ ok: true, productId, ...now });
  }

  // 확장프로그램이 판매자 브라우저로 읽은 검색 화면 한 쪽을 받아 보관한다. 뒤이은 "지금 확인"·쿠팡 분석이
  // 이것을 쓴다 — 서버가 따로 수집하지 않아 빠르고, 외부 비용·일일 한도가 들지 않는다.
  if (COUPANG_AUTO_PAUSED && action === "page-put") return res.status(200).json({ ok: false, paused: true });
  if (COUPANG_AUTO_PAUSED && action === "check") return res.status(503).json({ error: COUPANG_PAUSED_MESSAGE, paused: true });
  if (action === "page-put") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    const page = Math.min(RANK_MAX_PAGES, Math.max(1, Math.round(Number(req.query.page) || 1)));
    const html = typeof req.body?.html === "string" && req.body.html.length >= 20000 && req.body.html.length <= 4_000_000 ? (req.body.html as string) : "";
    if (!keyword || !html) return res.status(400).json({ error: "keyword와 html이 필요합니다." });
    const p = parseCoupangSearch(html);
    // 뒤쪽은 결과가 끝나 비어 있을 수 있다 (정상). 1쪽이 비면 화면을 못 읽은 것이다
    if (page === 1 && p.products.length < 5) {
      console.warn("[순위] 브라우저 수집 파싱 실패", { keyword, page, len: html.length, diagnostics: p.diagnostics.slice(0, 300) });
      return res.status(200).json({ ok: false });
    }
    const key = `cp:v5:${keyword.replace(/\s+/g, "")}`;
    await cacheSet(page === 1 ? key : `${key}:p${page}`, { products: p.products, totalCount: p.totalCount, ...(page === 1 ? { totalCountEstimated: p.totalCountEstimated } : {}) });
    if (page === 1) { await recordObservations(keyword, p.products); await recordRankObservations(keyword, p.products); }
    console.info("[순위] 브라우저 수집", { keyword, page, products: p.products.length, len: html.length });
    return res.status(200).json({ ok: true, page, products: p.products.length });
  }

  // 지금 확인: 기존 추적 항목의 순위를 즉시 갱신
  if (action === "check") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    const productId = typeof req.query.product === "string" ? req.query.product.trim() : "";
    if (!keyword || !productId) return res.status(400).json({ error: "keyword와 product가 필요합니다." });
    const cachedOnly = req.query.cached === "1";
    const now = await checkRankNow(keyword, productId, decoded, true, cachedOnly);
    if (!now.rankChecked && now.needPage) return res.status(200).json({ needPage: now.needPage, searchedTo: now.searchedTo ?? 0 });
    if (!now.rankChecked) return res.status(502).json({ error: now.error || "순위 확인 실패" });
    // 판매자가 묻는 건 순위이기도 하고 "몇 페이지에 있나"이기도 하다.
    // 쿠팡 검색 화면은 한 쪽에 36개다 — 우리가 긁는 60개가 아니라 구매자가 보는 화면이 기준이다.
    const page = typeof now.currentRank === "number" && now.currentRank > 0
      ? Math.ceil(now.currentRank / SEARCH_PAGE_SIZE)
      : null;
    return res.status(200).json({ ...now, page });
  }

  if (action === "remove") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    const productId = typeof req.query.product === "string" ? req.query.product.trim() : "";
    await supabase.from("sourcing_rank_watch").delete()
      .eq("user_id", userId).eq("keyword", keyword).eq("product_id", productId);
    return res.status(200).json({ ok: true });
  }

  // 경쟁 분석: 이 키워드 검색 결과의 최신 스냅샷 — "내 위에 누가 있나"
  //
  // 순위 추적은 "내가 몇 위인지"까지만 답한다. 순위를 올리려면 그다음 질문에
  // 답해야 한다 — 위에 있는 상품들은 얼마에 팔고, 리뷰가 몇 개이고, 로켓인가.
  // 검색 결과 60개를 이미 파싱하고 있으므로 추가 수집 비용은 없다.
  // 키워드 하나로 "내 상품이 지금 몇 위인가 + 그 상품이 얼마나 팔렸나"를 한 번에.
  // 순위는 옵션이 아니라 상품 단위로 매겨지므로 매출도 상품 단위로 합쳐야 짝이 맞는다.
  // 옵션별로 흩어 놓으면 "이 키워드가 내게 얼마를 벌어 주나"에 답할 수 없다.
  if (action === "keyword-lookup") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    if (!keyword) return res.status(400).json({ error: "키워드를 입력해주세요." });
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 180);

    const found = await fetchSearchProducts(keyword, decoded);
    if (!found.products) return res.status(200).json({ keyword, error: found.error, items: [] });

    // 내 상품의 노출상품ID → 옵션ID. 등록상품과 발주서 두 곳에서 모은다 —
    // 상품 상세에 노출상품ID가 안 오는 계정이 있어 한쪽만 보면 연결이 끊긴다.
    const vendorItemsByProduct = new Map<string, Set<string>>();
    const nameByProduct = new Map<string, string>();
    const link = (pid: any, vid: any, name?: any) => {
      const p = String(pid ?? "").trim();
      const v = String(vid ?? "").trim();
      if (!p || !v) return;
      const set = vendorItemsByProduct.get(p) ?? new Set<string>();
      set.add(v);
      vendorItemsByProduct.set(p, set);
      if (name && !nameByProduct.has(p)) nameByProduct.set(p, String(name));
    };
    const [itemRows, orderRows] = await Promise.all([
      supabase.from("coupang_items").select("vendor_item_id, product_id, product_name").eq("user_id", userId).limit(3000),
      supabase.from("coupang_orders_daily").select("vendor_item_id, product_id, product_name").eq("user_id", userId)
        .gte("order_date", kstAddDays(kstToday(), -days)).limit(3000),
    ]);
    for (const r of itemRows.data ?? []) link(r.product_id, r.vendor_item_id, r.product_name);
    for (const r of orderRows.data ?? []) link(r.product_id, r.vendor_item_id, r.product_name);

    // 검색 결과에서 내 상품만 골라낸다
    const organic = organicList(found.products);
    const mine = found.products.filter(p => vendorItemsByProduct.has(String(p.productId)));

    // 매출은 옵션 단위로 쌓이므로 상품 단위로 되접는다
    const allVids = [...new Set(mine.flatMap(p => [...(vendorItemsByProduct.get(String(p.productId)) ?? [])]))];
    const salesByVendorItem = new Map<string, { qty: number; amount: number }>();
    if (allVids.length > 0) {
      const { data: sales } = await supabase
        .from("coupang_sales_daily")
        .select("vendor_item_id, quantity, sales_amount")
        .eq("user_id", userId)
        .in("vendor_item_id", allVids)
        .gte("sale_date", kstAddDays(kstToday(), -days))
        .limit(5000);
      for (const r of sales ?? []) {
        const v = String(r.vendor_item_id);
        const cur = salesByVendorItem.get(v) ?? { qty: 0, amount: 0 };
        cur.qty += Number(r.quantity) || 0;
        cur.amount += Number(r.sales_amount) || 0;
        salesByVendorItem.set(v, cur);
      }
    }

    const items = mine.map(p => {
      const pid = String(p.productId);
      const vids = [...(vendorItemsByProduct.get(pid) ?? [])];
      let qty = 0;
      let amount = 0;
      for (const v of vids) {
        const s = salesByVendorItem.get(v);
        if (s) { qty += s.qty; amount += s.amount; }
      }
      const organicIdx = organic.findIndex(o => o.productId === pid);
      const rank = organicIdx >= 0 ? organicIdx + 1 : null;
      return {
        productId: pid,
        productName: p.productName || nameByProduct.get(pid) || `상품 ${pid}`,
        rank,
        // 쿠팡 검색 화면은 한 쪽에 36개를 보여준다. 판매자가 "몇 페이지에 있나"를
        // 물을 때 기준은 우리가 긁어 온 60개가 아니라 구매자가 보는 화면이다.
        page: rank === null ? null : Math.ceil(rank / SEARCH_PAGE_SIZE),
        rankWithAds: p.rank ?? null,
        isAd: p.isAd === true,
        price: p.productPrice ?? null,
        optionCount: vids.length,
        quantity: qty,
        salesAmount: amount,
      };
    }).sort((a, b) => (a.rank ?? 9999) - (b.rank ?? 9999));

    return res.status(200).json({
      keyword,
      days,
      items,
      // 내 상품이 하나도 안 걸리면 "왜 없지?"가 첫 질문이다. 몇 개를 훑었는지 밝힌다.
      scanned: found.products.length,
      remaining: found.remaining ?? null,
    });
  }

  // 시장 변화 — 이미 쌓아 둔 관측 기록에서 "지난번 대비 무엇이 달라졌나"를 낸다.
  //
  // 같은 키워드를 다시 볼 때 눈으로 비교하기는 어렵다. 가격을 내린 경쟁 상품과
  // 새로 들어온 상품은 지금 시장에서 벌어지는 일을 그대로 보여주는 신호인데,
  // 데이터는 이미 있고 화면에만 없었다.
  if (action === "changes") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    if (!keyword) return res.status(400).json({ error: "keyword가 필요합니다." });

    const { data: rows } = await supabase
      .from("sourcing_product_obs")
      .select("product_id, product_name, rank, price, review_count, is_ad, delivery_type, captured_at")
      .eq("keyword", keyword)
      .order("captured_at", { ascending: true })
      .limit(4000);

    // 관측일이 하루뿐이면 비교할 대상이 없다. 없는 걸 지어내지 않는다.
    const days = [...new Set((rows ?? []).map(r => String(r.captured_at).slice(0, 10)))].sort();
    if (days.length < 2) {
      return res.status(200).json({
        keyword, days: days.length,
        hint: "one-day",
        priceChanges: [], newcomers: [], surging: [], gone: [],
      });
    }

    const latestDay = days[days.length - 1];
    const prevDay = days[days.length - 2];

    // 하루에 여러 번 수집될 수 있어 상품별로 그날 마지막 관측을 쓴다
    const pick = (day: string) => {
      const m = new Map<string, any>();
      for (const r of rows ?? []) {
        if (String(r.captured_at).slice(0, 10) !== day) continue;
        m.set(String(r.product_id), r);
      }
      return m;
    };
    const now = pick(latestDay);
    const before = pick(prevDay);

    // 두 관측 사이의 날수. 리뷰 증가를 하루치로 환산하는 데 쓴다.
    const spanDays = Math.max(1, Math.round((Date.parse(latestDay) - Date.parse(prevDay)) / 86400000));

    const priceChanges: any[] = [];
    const newcomers: any[] = [];
    // 리뷰는 빨리 느는데 순위가 안 오르는 상품 — 광고로 밀고 있다는 신호다.
    // 자연 순위가 그대로인데 판매가 늘고 있다면 그 판매는 광고에서 왔을 가능성이 크다.
    const surging: any[] = [];
    for (const [pid, cur] of now) {
      const old = before.get(pid);
      if (!old) {
        newcomers.push({
          productId: pid,
          productName: cur.product_name,
          rank: cur.rank,
          price: cur.price,
          reviewCount: cur.review_count,
          isAd: cur.is_ad === true,
          deliveryType: cur.delivery_type,
        });
        continue;
      }
      // 리뷰 증가 ≒ 판매속도. 순위 변화와 함께 봐야 의미가 생긴다.
      const reviewsAdded = (Number(cur.review_count) || 0) - (Number(old.review_count) || 0);
      const rankFrom = old.rank ?? null;
      const rankTo = cur.rank ?? null;
      if (reviewsAdded >= 3) {
        const stalled = rankFrom !== null && rankTo !== null && rankTo >= rankFrom;
        surging.push({
          productId: pid,
          productName: cur.product_name,
          reviewsAdded,
          perDay: Math.round((reviewsAdded / spanDays) * 10) / 10,
          rankFrom, rankTo,
          isAd: cur.is_ad === true,
          // 순위가 그대로인데 리뷰가 는다 = 광고로 판매를 만들고 있다
          adSuspect: stalled,
        });
      }

      const from = Number(old.price) || 0;
      const to = Number(cur.price) || 0;
      if (from > 0 && to > 0 && from !== to) {
        priceChanges.push({
          productId: pid,
          productName: cur.product_name,
          priceFrom: from,
          priceTo: to,
          // 내림이 음수. 값을 그대로 두고 화면이 방향을 판단한다.
          changePct: Math.round(((to - from) / from) * 1000) / 10,
          rankFrom: old.rank ?? null,
          rankTo: cur.rank ?? null,
          deliveryType: cur.delivery_type,
        });
      }
    }
    // 사라진 상품 — 60위 밖으로 밀렸거나 판매를 접었다
    const gone = [...before.keys()]
      .filter(pid => !now.has(pid))
      .map(pid => {
        const r = before.get(pid);
        return { productId: pid, productName: r.product_name, rank: r.rank ?? null };
      });

    // 많이 내린 순. 가격을 내리고 순위가 오른 상품이 지금 무슨 일이 벌어지는지 말해 준다.
    priceChanges.sort((a, b) => a.changePct - b.changePct);
    newcomers.sort((a, b) => (a.rank ?? 9999) - (b.rank ?? 9999));
    surging.sort((a, b) => b.perDay - a.perDay);

    return res.status(200).json({
      keyword,
      from: prevDay,
      to: latestDay,
      days: days.length,
      priceChanges: priceChanges.slice(0, 20),
      newcomers: newcomers.slice(0, 20),
      surging: surging.slice(0, 10),
      gone: gone.slice(0, 20),
    });
  }

  if (action === "competitors") {
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
    if (!keyword) return res.status(400).json({ error: "keyword가 필요합니다." });

    // 내가 이 키워드로 추적 중인 상품 — 표에서 강조하고 요약의 기준이 된다
    const { data: mine } = await supabase
      .from("sourcing_rank_watch")
      .select("product_id")
      .eq("user_id", userId)
      .eq("keyword", keyword);
    const myIds = new Set((mine ?? []).map(m => String(m.product_id)));

    const { data: rows } = await supabase
      .from("sourcing_product_obs")
      .select("product_id, product_name, rank, is_ad, price, review_count, rating, delivery_type, snapshot_at")
      .eq("keyword", keyword)
      .not("snapshot_at", "is", null)
      .order("snapshot_at", { ascending: false })
      .limit(300);

    if (!rows || rows.length === 0) {
      return res.status(200).json({ keyword, capturedAt: null, products: [], summary: null });
    }

    // 가장 최근 수집분만 남긴다. 여러 회차가 섞이면 같은 상품이 여러 번 나온다.
    const latest = rows[0].snapshot_at;
    const snap = rows
      .filter(r => r.snapshot_at === latest && typeof r.rank === "number")
      .sort((a, b) => (a.rank as number) - (b.rank as number));

    // 요약은 페이지 전체(60개)로 낸다. 표시용으로 자르기 전에 계산해야 한다.
    // 40개로 먼저 자르면 41~60위에 있는 내 상품이 "1페이지 안에 없습니다"로
    // 나오고, 광고 개수도 실제보다 적게 센다.
    const all = snap.map(r => ({
      productId: String(r.product_id),
      productName: r.product_name ?? "",
      rank: r.rank as number,
      isAd: Boolean(r.is_ad),
      price: Number(r.price) || 0,
      reviewCount: Number(r.review_count) || 0,
      rating: r.rating === null || r.rating === undefined ? null : Number(r.rating),
      deliveryType: (r.delivery_type as string) || "general",
      isMine: myIds.has(String(r.product_id)),
    }));

    // 요약은 광고를 뺀 오가닉 상위 10개로 낸다. 광고는 돈으로 산 자리라
    // "이 자리에 가려면 무엇이 필요한가"의 답이 되지 못한다.
    const organic = all.filter(p => !p.isAd);
    const top = organic.slice(0, 10);
    const me = all.find(p => p.isMine) ?? null;

    // 표는 40행까지만 보낸다. 내 상품이 그 밖에 있으면 잘리지 않게 끼워 넣는다.
    const products = all.slice(0, 40);
    if (me && !products.some(p => p.isMine)) products.push(me);
    const median = (xs: number[]) => {
      const v = xs.filter(n => n > 0).sort((a, b) => a - b);
      if (v.length === 0) return null;
      const m = Math.floor(v.length / 2);
      return v.length % 2 ? v[m] : Math.round((v[m - 1] + v[m]) / 2);
    };
    const rocketShare = top.length > 0
      ? Math.round((top.filter(p => p.deliveryType !== "general").length / top.length) * 100)
      : null;

    return res.status(200).json({
      keyword,
      capturedAt: latest,
      products,
      summary: top.length === 0 ? null : {
        topCount: top.length,
        medianPrice: median(top.map(p => p.price)),
        medianReviews: median(top.map(p => p.reviewCount)),
        rocketShare,
        adCount: all.filter(p => p.isAd).length,
        pageCount: all.length,
        me: me && {
          rank: me.rank,
          price: me.price,
          reviewCount: me.reviewCount,
          isAd: me.isAd,
          deliveryType: me.deliveryType,
        },
      },
    });
  }

  // list: 등록 목록 + 각 항목의 최근 순위 이력
  const { data: watches, error } = await supabase
    .from("sourcing_rank_watch")
    .select("keyword, product_id, product_name, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false });
  if (error) return res.status(500).json({ error: "순위 추적 목록 조회 실패 (sourcing_rank_watch 테이블 생성 필요)" });
  if (!watches || watches.length === 0) return res.status(200).json({ watches: [] });

  // 최신순으로 읽어야 이력이 쌓여 2,000행을 넘어도 최근 기록이 잘리지 않는다
  const { data: obs } = await supabase
    .from("sourcing_rank_obs")
    .select("keyword, product_id, rank, rank_with_ads, price, captured_at")
    .in("product_id", watches.map(w => w.product_id))
    .order("captured_at", { ascending: false })
    .limit(2000);

  const result = watches.map(w => {
    const history = (obs || [])
      .filter(o => o.keyword === w.keyword && o.product_id === w.product_id)
      .slice(0, 30)
      .reverse(); // 화면 표시는 과거→최신 순
    const latest = history[history.length - 1] || null;
    const prev = history.length >= 2 ? history[history.length - 2] : null;

    // 기록된 순위만 모아 최고·최저를 낸다. 60위 밖(null)은 "몇 위"가 아니므로
    // 최저 순위로 세면 안 된다. 대신 몇 번이나 밖으로 밀렸는지를 따로 센다.
    const ranked = history.map(o => o.rank).filter((r): r is number => typeof r === 'number');
    const outCount = history.filter(o => o.rank === null).length;

    // 가격은 순위와 함께 봐야 뜻이 생긴다 — 값을 내렸는데 순위가 그대로면
    // 마진만 깎은 것이다.
    const prices = history.map(o => o.price).filter((v): v is number => typeof v === 'number' && v > 0);
    const firstPrice = prices.length > 0 ? prices[0] : null;
    const lastPrice = prices.length > 0 ? prices[prices.length - 1] : null;

    return {
      ...w,
      history,
      latestRank: latest ? latest.rank : undefined,
      // 광고 포함 노출 순서. 광고를 돌리는 셀러에게는 "실제로 몇 번째에 보이나"가
      // 오가닉 순위보다 중요할 때가 많다.
      latestAdRank: latest ? latest.rank_with_ads ?? null : null,
      latestAt: latest ? latest.captured_at : null,
      delta: latest && prev && latest.rank !== null && prev.rank !== null ? prev.rank - latest.rank : null,
      best: ranked.length > 0 ? Math.min(...ranked) : null,
      worst: ranked.length > 0 ? Math.max(...ranked) : null,
      outCount,
      records: history.length,
      price: lastPrice,
      priceDelta: firstPrice !== null && lastPrice !== null && firstPrice !== lastPrice ? lastPrice - firstPrice : null,
    };
  });
  return res.status(200).json({ watches: result });
}

async function loadReviewVelocity(productIds: string[]): Promise<Map<string, { perDay: number; days: number }>> {
  const map = new Map<string, { perDay: number; days: number }>();
  if (!supabase || productIds.length === 0) return map;
  try {
    // 최신순으로 읽는다. 오름차순에 상한을 두면 돌아오는 3000줄이 가장
    // 오래된 것들이라, 관측이 쌓일수록 '마지막'이 과거의 어느 날에 멈춘다.
    // 상품 55개를 매일 한 줄씩 90일 보관하면 두 달째부터 리뷰증가속도가
    // 그 자리에 얼어붙고, 리뷰가 계속 늘어도 화면은 모른다.
    const { data } = await supabase
      .from("sourcing_product_obs")
      .select("product_id, review_count, captured_at")
      .in("product_id", productIds)
      .order("captured_at", { ascending: false })
      .limit(3000);
    if (!data) return map;
    const first = new Map<string, { count: number; at: number }>();
    const last = new Map<string, { count: number; at: number }>();
    // 최신순이므로 처음 만나는 것이 '마지막', 마지막에 만나는 것이 '처음'이다
    for (const row of data) {
      const at = new Date(row.captured_at).getTime();
      if (!last.has(row.product_id)) last.set(row.product_id, { count: row.review_count, at });
      first.set(row.product_id, { count: row.review_count, at });
    }
    for (const [pid, f] of first) {
      const l = last.get(pid)!;
      const days = (l.at - f.at) / 86400000;
      if (days >= 2) {
        const delta = Math.max(0, l.count - f.count);
        map.set(pid, { perDay: Math.round((delta / days) * 10) / 10, days: Math.round(days) });
      }
    }
  } catch {
    /* 속도 계산 실패는 무시 */
  }
  return map;
}

// ─── 점수 산출 (실데이터) ─────────────────────────────────────────────────────
function scoreProducts(
  parsed: ParsedProduct[], keywordVolume: number, totalCount: number, searchKeyword = "",
  sellerProfile: SellerProfile | null = null, totalCountEstimated = false,
  /** 네이버쇼핑 건수는 쿠팡보다 훨씬 커서 판정 기준(1.5 / 10)에 넣으면 전부 감점된다 — 표시만 한다 */
  adjustVerdictByCompetition = true,
) {
  const organic = organicList(parsed);
  // 검색 키워드 자체가 브랜드면 브랜드 표시를 하지 않는다 (의도적 브랜드 조사)
  const searchTargetsBrand = isBrandKeyword(searchKeyword);
  const total = organic.length;
  const rocketCount = organic.filter(p => p.deliveryType === "rocket").length;
  const jetCount = organic.filter(p => p.deliveryType === "jet").length;
  const generalCount = total - rocketCount - jetCount;
  const rocketRatio = total > 0 ? Math.round((rocketCount / total) * 100) : 0;

  const reviews = organic.map(p => p.reviewCount).sort((a, b) => a - b);
  const medianReviews = reviews.length ? reviews[Math.floor(reviews.length / 2)] : 0;
  const maxReviews = reviews.length ? reviews[reviews.length - 1] : 0;
  const prices = organic.map(p => p.productPrice);
  const avgPrice = prices.length ? Math.round(prices.reduce((s, v) => s + v, 0) / prices.length) : 0;

  const competitionRate =
    keywordVolume > 0 && totalCount > 0 ? Math.round((totalCount / keywordVolume) * 100) / 100 : null;

  // 목록에는 광고 자리로만 나온 상품도 넣는다. 빼면 "광고로 파는 상품"이 통째로 사라져
  // 검색·광고 비중이 늘 검색 100%로 나온다. 시장 통계(리뷰·가격·로켓 비중)는 위에서
  // 광고를 뺀 목록으로 이미 냈으므로 달라지지 않는다.
  const organicSet = new Set(organic);
  const listed = [...organic, ...parsed.filter(p => !organicSet.has(p))];
  const scored = listed.map(p => {
    // 수요 검증: 리뷰 수 로그 스케일 (30개 → 37, 300개 → 62, 3천개 → 87)
    const demandScore = Math.min(100, Math.round(Math.log10(p.reviewCount + 1) * 25));
    // 진입 용이성: 로켓(직매입) 직접경쟁 여부
    const entryEase = p.deliveryType === "rocket" ? 15 : p.deliveryType === "jet" ? 55 : 80;
    // 2종 세트 41,200원과 단품 20,000원은 낱개로 보면 거의 같은 값이다.
    // 세트를 모르고 비교하면 가격 위에 얹은 것이 전부 어긋난다.
    const set = parseSet(p.productName, p.productPrice);
    const price = set.unitPrice;
    const priceFit =
      price >= 15000 && price < 40000 ? 100
      : price >= 40000 && price < 90000 ? 80
      : price >= 8000 && price < 15000 ? 55
      : price >= 90000 && price < 250000 ? 50
      : 25;
    const opportunityScore = Math.round(demandScore * 0.45 + entryEase * 0.35 + priceFit * 0.2);
    const grade =
      opportunityScore >= 68 && p.reviewCount >= 30 ? "Great"
      : opportunityScore >= 55 ? "Good"
      : opportunityScore >= 40 ? "Normal"
      : "Bad";
    const isBrand = !searchTargetsBrand && isBrandKeyword(p.productName);
    // 쿠팡 검색은 카테고리를 가리지 않는다. "검정치마"에 밴드 3집 CD가 섞여 들어오고,
    // 그런 상품은 리뷰가 많아 수요 점수가 높고 로켓이 아니라 진입 점수도 높다.
    // 즉 잘못된 방향으로 후한 점수를 받아 소싱 후보 맨 위에 올라온다.
    const offCategory = detectOffCategory(p.productName, searchKeyword);
    const reasons = scoreReasons({
      reviewCount: p.reviewCount, deliveryType: p.deliveryType,
      productPrice: price, demandScore, entryEase, priceFit,
    });

    // 지금까지의 점수는 누가 쓰든 같다 — 즉 경쟁자도 같은 답을 본다.
    // 정산AI가 아는 이 판매자의 실적을 얹어 "내가 이미 잘 파는 것과 닮은 시장"을
    // 위로 올린다. 다만 기회점수를 덮지는 않는다(0.7 대 0.3).
    const fit = sellerProfile ? sellerFit(
      { productPrice: price, deliveryType: p.deliveryType, productName: p.productName },
      sellerProfile,
    ) : null;
    const finalScore = fit ? blendScore(opportunityScore, fit.score) : opportunityScore;
    const finalGrade =
      finalScore >= 68 && p.reviewCount >= 30 ? "Great"
      : finalScore >= 55 ? "Good"
      : finalScore >= 40 ? "Normal"
      : "Bad";

    return {
      ...p, isBrand, offCategory,
      setCount: set.count,
      unitPrice: set.unitPrice,
      calculated: {
        demandScore, entryEase, priceFit,
        opportunityScore: finalScore,
        /** 적합도를 빼기 전의 시장 자체 점수 */
        marketScore: opportunityScore,
        grade: finalGrade,
        reasons: fit ? [...reasons, `내 가게 기준 ${fit.score}점 — ${fit.reason}`] : reasons,
        fitScore: fit ? fit.score : null,
      },
    };
  });

  // 다른 상품군은 지우지 않고 아래로 내린다. 지우면 규칙이 틀렸을 때
  // 판매자가 "왜 이게 없지"를 확인할 방법이 없다.
  scored.sort((a, b) => {
    const off = Number(Boolean(a.offCategory)) - Number(Boolean(b.offCategory));
    if (off !== 0) return off;
    return b.calculated.opportunityScore - a.calculated.opportunityScore || a.rank - b.rank;
  });

  // 시장 판정: 로켓 비중 기본 + 경쟁강도(상품수/검색량)로 보정
  let verdictLevel = rocketRatio <= 25 ? 3 : rocketRatio <= 45 ? 2 : rocketRatio <= 65 ? 1 : 0;
  if (competitionRate !== null && adjustVerdictByCompetition) {
    if (competitionRate >= 10) verdictLevel = Math.max(0, verdictLevel - 1);
    else if (competitionRate <= 1.5) verdictLevel = Math.min(3, verdictLevel + 1);
  }
  const entryVerdict = (["Bad", "Fair", "Good", "Excellent"] as const)[verdictLevel];

  // 세트가 섞인 시장에서는 표시가 평균이 실제 체감가와 다르다. 낱개 중앙값을 함께 준다.
  const unitMedian = medianUnitPrice(
    organic.map(o => ({ productName: o.productName, productPrice: o.productPrice })),
  );

  const market = {
    unitMedianPrice: unitMedian,
    setRatio: organic.length > 0
      ? Math.round((organic.filter(o => parseSet(o.productName, o.productPrice).count > 1).length / organic.length) * 100)
      : 0,
    totalOnPage: total,
    rocketCount,
    jetCount,
    generalCount,
    rocketRatio,
    totalProducts: totalCount,
    totalProductsEstimated: totalCountEstimated,
    keywordVolume,
    competitionRate,
    medianReviews,
    maxReviews,
    avgPrice,
    minPrice: prices.length ? Math.min(...prices) : 0,
    maxPrice: prices.length ? Math.max(...prices) : 0,
    entryVerdict,
  };
  return { products: scored, market };
}

// 기능별 일일 한도 — 값의 뜻과 기본값은 src/lib/featureLimits.ts에 있다.
// (예전에는 여기에 기본값을 복사해 뒀고, 그러다 inquiry가 빠진 채로 굳었다)
let limitCache: { at: number; value: Record<string, number> } | null = null;

async function loadLimits(): Promise<Record<string, number>> {
  if (limitCache && Date.now() - limitCache.at < 60_000) return limitCache.value;
  if (!supabase) return DEFAULT_FEATURE_LIMITS;
  try {
    const { data } = await supabase
      .from("app_config").select("value").eq("key", "feature_limits").maybeSingle();
    const merged = parseLimits(data?.value);
    limitCache = { at: Date.now(), value: merged };
    return merged;
  } catch {
    return DEFAULT_FEATURE_LIMITS;
  }
}

// 한도는 KST 자정에 초기화된다
/**
 * 결과를 못 받은 호출의 한도를 되돌린다.
 *
 * 한도는 부르기 전에 차감한다. 먼저 세지 않으면 같은 순간 여러 번 눌러 상한을
 * 넘길 수 있기 때문이다. 문제는 그다음이다. 쿠팡이 차단 페이지를 주거나 중계가
 * 끊겨 아무 결과도 못 받았는데 한도는 이미 깎여 있었다.
 *
 * 검색이 막히면 세 번 시도하고 셋 다 실패한다. 사용자는 결과를 못 받고 다시
 * 누른다. 예순 번 누르면 그날 몫이 전부 사라지고, 그동안 백여든 번의 유료
 * 호출이 나갔고, 손에 쥔 것은 없다. 돈을 낸 기능을 돈을 낸 사람이 못 쓰게 된다.
 *
 * 캐시된 값으로 답한 경우는 되돌리지 않는다. 결과를 받았기 때문이다.
 */
async function refundQuota(userId: string | null | undefined, feature: string): Promise<void> {
  if (!supabase || !userId) return;
  try {
    const { error } = await supabase.rpc("refund_feature_usage", {
      p_user_id: userId, p_date: kstToday(), p_feature: feature,
    });
    if (error) console.error("[한도] 되돌리기 실패", { feature, userId, detail: error.message });
  } catch (e: any) {
    // 되돌리기 실패가 응답을 막지는 않는다. 사용자는 이미 실패를 보고 있다.
    console.error("[한도] 되돌리기 예외", { feature, userId, detail: e?.message });
  }
}

function kstToday(): string {
  return new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
}

/** 한국 날짜에 일수를 더한다 (음수면 과거) */
function kstAddDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function handleProducts(req: VercelRequest, res: VercelResponse, decoded: any) {
  const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
  const keywordVolume = Number(req.query.volume) || 0;
  if (!keyword) return res.status(400).json({ error: "keyword가 필요합니다." });
  // 확장프로그램이 판매자 브라우저에서 읽어 온 쿠팡 검색 화면. 판매자 본인의 접속이라
  // 차단이 거의 없고 몇 초면 온다. 있으면 이것부터 쓰고, 못 읽으면 아래 수집으로 넘어간다.
  // 수집을 멈춘 동안에는 확장프로그램이 보낸 화면도 받지 않는다 (예전 화면을 열어 둔 브라우저가 계속 보내지 않게)
  const browserHtml = !COUPANG_AUTO_PAUSED && req.method === "POST" && typeof req.body?.html === "string"
    && req.body.html.length >= 20000 && req.body.html.length <= 4_000_000 ? (req.body.html as string) : null;
  const browserProbe = !COUPANG_AUTO_PAUSED && req.query.browser === "1";
  if (typeof req.query.ext === "string" && req.query.ext) console.warn("[소싱] 확장프로그램 수집 실패 → 서버 수집", { keyword, ext: req.query.ext.slice(0, 300) });
  if (!COUPANG_AUTO_PAUSED && !BRIGHTDATA_API_TOKEN && !browserHtml && !browserProbe) {
    return res.status(500).json({
      error:
        "Bright Data API 토큰이 설정되지 않았습니다. Vercel 환경변수에 BRIGHTDATA_API_TOKEN을 등록하고, brightdata.com 대시보드에서 Web Unlocker 존을 만든 뒤 존 이름을 BRIGHTDATA_UNLOCKER_ZONE에 등록해주세요.",
    });
  }

  const cacheKey = `cp:v5:${keyword.replace(/\s+/g, "")}`;
  const cached = await cacheGet(cacheKey);
  let parsed: { products: ParsedProduct[]; totalCount: number; totalCountEstimated?: boolean } | null = null;
  let servedFrom: "fresh" | "cache" | "stale" = "fresh";
  let parseDebug = "";

  let remaining: number | null = null;
  // 회원이 쿠팡에서 직접 검색해 본 화면을 복사해 붙여 넣은 것 (src/lib/coupangManual.ts). 쇼크트리는 쿠팡에 요청을 보내지 않는다.
  // 붙여 넣은 결과는 그 회원 것으로만 둔다 — 다른 검색어의 화면을 잘못 붙여도 남의 화면에 섞이지 않게
  const manualKey = `cpm:v1:${String(decoded?.userId ?? "")}:${keyword.replace(/\s+/g, "")}`;
  const manualRaw = req.method === "POST" && req.body?.manual === true && typeof req.body?.html === "string" ? (req.body.html as string) : null;
  let capturedAt: string | null = null;
  if (manualRaw !== null) {
    if (manualRaw.length < 2000 || manualRaw.length > 4_200_000) return res.status(400).json({ error: "붙여 넣은 내용이 너무 짧거나 깁니다. 쿠팡 검색 결과 화면에서 Ctrl+A로 전체를 고른 뒤 Ctrl+C로 복사해 주세요." });
    const html = shrinkPastedHtml(manualRaw);
    const detected = pastedSearchKeyword(html);
    if (detected && !sameKeyword(detected, keyword)) {
      return res.status(400).json({ error: `붙여 넣은 화면은 "${detected.slice(0, 40)}" 검색 결과입니다. "${keyword}" 검색 결과 화면을 복사해 주세요.`, detectedKeyword: detected.slice(0, 60) });
    }
    const p = parseCoupangSearch(html);
    let list = p.products;
    let how = "기본";
    if (list.length < 5) {
      const loose = parsePastedAnchors(html);
      if (loose.length > list.length) {
        let organic = 0;
        const seen = new Set<string>();
        list = loose.filter(x => !seen.has(x.productId) && seen.add(x.productId)).map(x => ({ ...x, organicRank: x.isAd ? null : ++organic }));
        how = "링크";
      }
    }
    // 내용은 남기지 않고 개수만 남긴다 (붙여 넣은 화면에는 회원의 로그인 정보가 섞여 있을 수 있다)
    console.info("[소싱] 직접 붙여넣기", { keyword, len: manualRaw.length, shrunk: html.length, products: list.length, how, matched: Boolean(detected) });
    if (list.length < 5) {
      return res.status(422).json({ error: "붙여 넣은 내용에서 상품 목록을 찾지 못했습니다. 쿠팡 검색 결과 화면에서 Ctrl+A(전체 선택) → Ctrl+C(복사)한 뒤 다시 붙여 넣어 주세요. 계속 안 되면 [화면 저장 파일 올리기]를 써 보세요." });
    }
    parsed = { products: list, totalCount: p.totalCount, totalCountEstimated: p.totalCountEstimated };
    await cacheSet(manualKey, parsed);
    capturedAt = new Date().toISOString();
    // 검색어가 확인된 화면만 순위·리뷰 기록에 쓴다
    if (detected) {
      await recordObservations(keyword, list);
      await recordRankObservations(keyword, list);
    }
  }
  const mineHit = parsed ? null : await cacheGet(manualKey);
  if (parsed) {
    /* 방금 붙여 넣은 것 */
  } else if (mineHit?.payload?.products?.length && (!cached || mineHit.ageMs <= cached.ageMs)) {
    // 내가 붙여 넣은 것이 공용 결과보다 새것이면 그것을 보여 준다
    parsed = mineHit.payload;
    servedFrom = mineHit.ageMs < 24 * 3600 * 1000 ? "cache" : "stale";
    capturedAt = new Date(Date.now() - mineHit.ageMs).toISOString();
  } else if (cached && cached.ageMs < 24 * 3600 * 1000) {
    parsed = cached.payload;
    servedFrom = "cache";
  } else if (COUPANG_AUTO_PAUSED) {
    // 새로 수집하지 않는다. 받아 둔 것이 있으면 오래됐더라도 그것을 보여 주고, 없으면 까닭을 알린다
    if (!cached?.payload?.products?.length) return res.status(503).json({ error: COUPANG_PAUSED_MESSAGE, paused: true });
    parsed = cached.payload;
    servedFrom = "stale";
    capturedAt = new Date(Date.now() - cached.ageMs).toISOString();
  } else if (browserProbe) {
    // 새로 받아야 한다 — 화면이 확장프로그램으로 읽어서 다시 보낸다. 한도는 쓰지 않는다
    return res.status(200).json({ keyword, needHtml: true });
  }
  if (!parsed && browserHtml) {
    const p = parseCoupangSearch(browserHtml);
    if (p.products.length >= 5) {
      parsed = { products: p.products, totalCount: p.totalCount, totalCountEstimated: p.totalCountEstimated };
      // 어느 길로 받았는지 남긴다 — 서버 수집과 구분하려고
      console.info("[소싱] 브라우저 수집", { keyword, products: p.products.length, len: browserHtml.length });
      await cacheSet(cacheKey, parsed);
      await recordObservations(keyword, p.products);
      await recordRankObservations(keyword, p.products);
    } else {
      // 못 읽은 이유를 남긴다 — 쿠팡이 화면을 바꿨거나 로그인·확인 화면이 온 경우
      console.warn("[소싱] 브라우저 수집 파싱 실패 → 서버 수집으로", { keyword, len: browserHtml.length, diagnostics: p.diagnostics.slice(0, 400) });
    }
  }
  if (!parsed) {
    if (!BRIGHTDATA_API_TOKEN) return res.status(502).json({ error: "쿠팡 검색 결과를 읽지 못했습니다. 잠시 후 다시 시도해주세요." });
    // 신규 수집(외부 비용 발생)만 일일 사용 한도에 포함 — 캐시 조회는 무료
    if (!decoded?.isAdmin && supabase) {
      try {
        const today = kstToday();
        const limit = (await isTestAccount(supabase, decoded.userId)) ? LIMIT_UNLIMITED : (await loadLimits()).sourcing;
        const rpc = await supabase.rpc("increment_feature_usage", {
          p_user_id: decoded.userId,
          p_date: today,
          p_feature: "sourcing",
          p_limit: limit,
        });
        const d = decideQuota(limit, rpc);
        if (!d.allow) {
          if (d.kind === "disabled") return res.status(403).json({ error: "소싱 분석은 현재 제공하지 않습니다.", disabled: true });
          if (d.kind === "exceeded") return res.status(429).json({ error: `소싱 분석은 하루 ${limit}회까지입니다. 내일 다시 이용해주세요. (이미 분석했던 키워드는 캐시로 계속 조회됩니다)` });
          console.error("[한도] sourcing 집계 실패", { userId: decoded.userId, rpcError: String((rpc as any)?.error?.message ?? "") });
          return res.status(503).json({ error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.", retryable: true });
        }
        remaining = d.remaining;
      } catch (e: any) {
        console.error("[한도] sourcing 집계 예외", { userId: decoded.userId, detail: e?.message });
        return res.status(503).json({ error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.", retryable: true });
      }
    }
    const url = coupangSearchUrl(keyword);
    // 쿠팡이 빈 응답을 돌려주는 때(차단)가 몰려서 온다. 1.5초 간격 세 번으로는
    // 같은 차단에 세 번 부딪힐 뿐이라, 3·6·9초로 벌려 네 번 부른다.
    // 검색 화면은 보통 10초 안에 온다. 한 번에 60초씩 기다리면 막힌 호출 하나가 화면을
    // 통째로 붙든다 — 20초에 끊고 다시 부른다.
    // 한국 주소로 나가면 화면이 2MB쯤 되고 받는 데 20초 넘게 걸리는 때가 있다 — 45초까지 기다린다.
    // 세 번까지 부른다 (함수 상한 300초 안: 45초 × 3 + 쉬는 시간).
    const result = await fetchViaUnlocker(url, 2, 20000, { userId: decoded?.userId ?? null, feature: "sourcing-products" }, undefined, 3000, 45_000);
    if (result.ok) {
      const p = parseCoupangSearch(result.html!);
      parseDebug = p.diagnostics;
      if (p.products.length > 0) {
        parsed = { products: p.products, totalCount: p.totalCount, totalCountEstimated: p.totalCountEstimated };
        // 불완전 파싱(5개 미만)은 캐시하지 않아 재시도가 가능하도록 함
        if (p.products.length >= 5) await cacheSet(cacheKey, parsed);
        await recordObservations(keyword, p.products); // 리뷰속도 히스토리 축적
        await recordRankObservations(keyword, p.products); // 순위 추적 기록
      } else if (cached) {
        // 이전 데이터를 보여주더라도 왜 새로 못 받았는지는 남긴다. 안 남기면
        // "수집 실패로 이전 데이터 표시 중"만 보이고 원인을 알 길이 없다.
        console.error("[소싱] 파싱 실패 → 이전 데이터 표시", { keyword, diagnostics: p.diagnostics.slice(0, 600) });
        parsed = cached.payload;
        servedFrom = "stale";
      } else {
        // 결과를 못 받았으니 한도를 되돌린다
        await refundQuota(decoded?.userId, "sourcing");
        return res.status(502).json({ error: `쿠팡 페이지 파싱 실패. ${p.diagnostics}` });
      }
    } else if (cached) {
      console.error("[소싱] 수집 실패 → 이전 데이터 표시", { keyword, status: result.status, error: String(result.error ?? "").slice(0, 300) });
      parsed = cached.payload;
      servedFrom = "stale";
    } else {
      console.error("[소싱] 수집 실패", { keyword, status: result.status, error: String(result.error ?? "").slice(0, 300), snippet: String(result.snippet ?? "").slice(0, 200) });
      await refundQuota(decoded?.userId, "sourcing");
      return res.status(502).json({ error: result.error });
    }
  }

  if (!parsed || parsed.products.length === 0) {
    return res.status(200).json({ keyword, products: [], market: null, error: "검색 결과가 없습니다." });
  }

  // 확장프로그램이 2쪽도 읽어 보관해 두었으면 이어 붙인다 (36개 → 72개쯤). 시장을 더 넓게 본다.
  let pages = 1;
  if (req.query.pages === "2") {
    const p2 = await cacheGet(`${cacheKey}:p2`);
    if (p2 && p2.ageMs < 24 * 3600 * 1000 && Array.isArray(p2.payload?.products) && p2.payload.products.length > 0) {
      parsed = { ...parsed, products: mergeSearchPages(parsed.products, p2.payload.products) };
      pages = 2;
    }
  }

  // 정산AI가 아는 이 판매자의 실적으로 "내 가게와 닮은 시장"을 가린다
  const sellerProfile = await loadSellerProfile(decoded?.userId);
  const { products, market } = scoreProducts(parsed.products, keywordVolume, parsed.totalCount, keyword, sellerProfile, parsed.totalCountEstimated === true);
  const velocity = await loadReviewVelocity(products.map(p => p.productId));
  const withVelocity = products.map(p => {
    const v = velocity.get(p.productId);
    return { ...p, reviewGrowthPerDay: v ? v.perDay : null, obsDays: v ? v.days : null };
  });

  // 분석했다는 것 자체가 관심의 표시다. ★를 따로 누르게 하지 않고 여기서 등록한다.
  await autoTrackKeyword(decoded?.userId, keyword);

  // 이 키워드에 내 상품이 이미 있나, 몇 위인가. 새 상품을 찾는 것만큼이나
  // "내 시장이 지금 어떤가"를 보러 오는 일이 많다.
  const mine = await findMyProducts(decoded?.userId, withVelocity);

  return res.status(200).json({
    keyword, products: withVelocity, market, servedFrom, pages,
    ...(capturedAt ? { capturedAt } : {}),
    ...(manualRaw !== null ? { manual: true } : {}),
    ...(mine.length > 0 ? { myProducts: mine } : {}),
    ...(remaining !== null ? { remaining } : {}),
    ...(parseDebug ? { parseDebug } : {}),
  });
}

/**
 * 검색 결과에 내 상품이 있나.
 *
 * 쿠팡 노출상품ID로 맞춘다. 이름으로 맞추면 비슷한 상품명에 잘못 걸린다.
 * 등록상품과 발주서 두 곳에서 모으는 이유는 상품 상세에 노출상품ID가 안 오는
 * 계정이 있어서다 — 한쪽만 보면 연결이 끊긴다.
 */
async function findMyProducts(
  userId: string | undefined,
  products: { productId: string; productName: string; rank: number; isAd: boolean }[],
): Promise<{ productId: string; productName: string; rank: number; isAd: boolean }[]> {
  if (!supabase || !userId || products.length === 0) return [];
  try {
    const ids = products.map(p => String(p.productId));
    const [itemRes, orderRes] = await Promise.all([
      supabase.from("coupang_items").select("product_id").eq("user_id", userId).in("product_id", ids),
      supabase.from("coupang_orders_daily").select("product_id").eq("user_id", userId).in("product_id", ids),
    ]);
    const mineIds = new Set<string>();
    for (const r of itemRes.data ?? []) if (r.product_id) mineIds.add(String(r.product_id));
    for (const r of orderRes.data ?? []) if (r.product_id) mineIds.add(String(r.product_id));
    if (mineIds.size === 0) return [];
    return products
      .filter(p => mineIds.has(String(p.productId)))
      .map(p => ({ productId: p.productId, productName: p.productName, rank: p.rank, isAd: p.isAd }));
  } catch {
    return [];   // 못 찾아도 분석 결과는 그대로 보여준다
  }
}

/** 판매자 프로필을 뽑는 기간. 너무 길면 지난 시즌 상품이 섞이고, 짧으면 표본이 모자란다 */
const SELLER_PROFILE_DAYS = 60;

/**
 * 정산AI 데이터로 이 판매자의 성격을 뽑는다 — 무엇을 얼마에, 어느 창구로, 세트로 파는가.
 *
 * 쿠팡을 연동하지 않았거나 판매가 적으면 null이다. 그때는 예전처럼 모두에게
 * 같은 점수를 쓴다. 근거 없는 보정은 없느니만 못하다.
 */
async function loadSellerProfile(userId: string | undefined): Promise<SellerProfile | null> {
  if (!supabase || !userId) return null;
  try {
    const from = kstAddDays(kstToday(), -SELLER_PROFILE_DAYS);
    const [salesRes, itemRes] = await Promise.all([
      supabase.from("coupang_sales_daily")
        .select("vendor_item_id, quantity, sales_amount, channel")
        .eq("user_id", userId).gte("sale_date", from).limit(5000),
      supabase.from("coupang_items")
        .select("product_name").eq("user_id", userId).limit(1000),
    ]);

    // 옵션별로 합쳐 개당 가격을 낸다. 행마다 보면 하루 한 개 팔린 것도 한 표가 된다.
    const byItem = new Map<string, { qty: number; amt: number; channel: string | null }>();
    for (const r of salesRes.data ?? []) {
      const id = String(r.vendor_item_id);
      const cur = byItem.get(id) ?? { qty: 0, amt: 0, channel: null };
      cur.qty += Number(r.quantity) || 0;
      cur.amt += Number(r.sales_amount) || 0;
      cur.channel = cur.channel ?? (r.channel ? String(r.channel) : null);
      byItem.set(id, cur);
    }
    const sold = [...byItem.values()]
      .filter(v => v.qty > 0)
      .map(v => ({ unitPrice: v.amt / v.qty, channel: v.channel }));

    const names = [...new Set((itemRes.data ?? []).map(i => String(i.product_name ?? "")).filter(Boolean))];
    return buildSellerProfile(sold, names, SELLER_PROFILE_DAYS);
  } catch {
    return null;   // 프로필을 못 뽑아도 분석 자체는 돌아야 한다
  }
}

/** 최근 이만큼만 자동 추적한다. 더 쌓이면 크론이 도는 키워드가 늘어 수집 비용이 함께 는다 */
const AUTO_TRACK_KEEP = 20;

/**
 * 분석한 키워드를 매일 자동 수집 대상에 넣는다.
 *
 * 예전에는 ★를 눌러야 등록됐는데 실제로는 아무도 누르지 않았다. 같은 키워드를
 * 열흘에 네 번 다시 분석하면서도 저장은 안 하니 시장 변화와 리뷰 증가 속도가
 * 통째로 죽어 있었다. 사람에게 동작을 하나 더 시켜서 될 일이 아니었다.
 *
 * 손으로 넣은 것(auto=false)은 건드리지 않는다. 자동으로 들어온 것만 오래된
 * 순서로 정리한다.
 */
async function autoTrackKeyword(userId: string | undefined, keyword: string): Promise<void> {
  if (!supabase || !userId || !keyword) return;
  try {
    const { data: existing } = await supabase
      .from("sourcing_favorites")
      .select("keyword, auto")
      .eq("user_id", userId)
      .eq("keyword", keyword)
      .maybeSingle();

    if (existing) {
      // 이미 있으면 '마지막으로 본 시각'만 새로 한다. 손으로 넣은 것을 auto로 덮지 않는다.
      await supabase
        .from("sourcing_favorites")
        .update({ last_seen_at: new Date().toISOString() })
        .eq("user_id", userId).eq("keyword", keyword);
      return;
    }

    await supabase.from("sourcing_favorites").insert({
      user_id: userId, keyword, auto: true, last_seen_at: new Date().toISOString(),
    });

    // 자동으로 들어온 것이 너무 많아지면 오래된 것부터 뺀다
    const { data: autos } = await supabase
      .from("sourcing_favorites")
      .select("keyword, last_seen_at")
      .eq("user_id", userId).eq("auto", true)
      .order("last_seen_at", { ascending: false });
    const stale = (autos ?? []).slice(AUTO_TRACK_KEEP).map(r => String(r.keyword));
    if (stale.length > 0) {
      await runIn(stale, chunk => supabase!.from("sourcing_favorites")
        .delete().eq("user_id", userId).eq("auto", true).in("keyword", chunk));
    }
  } catch {
    /* 추적 등록 실패가 분석 결과를 막지 않는다 */
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 경쟁상품 리뷰 분석 — 리뷰 수집 + GPT 요약 (불만/니즈 → 소싱·상세페이지 공략 포인트)
// ═══════════════════════════════════════════════════════════════════════════════

async function summarizeReviews(productName: string, reviews: { rating: number; text: string }[], userId: string | null = null): Promise<any> {
  const apiKey = (process.env.OPENAIAPIKEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return { error: "OpenAI API 키가 설정되지 않았습니다." };
  const model = String(process.env.OPENAI_TEXT_MODEL || "gpt-4.1-mini");
  const sample = reviews.slice(0, 30).map((r, i) => `${i + 1}. ${r.rating > 0 ? `[${r.rating}점] ` : ""}${r.text}`).join("\n");
  const prompt = `당신은 쿠팡 셀러 코치입니다. 아래는 경쟁 상품 "${productName}"의 실제 고객 리뷰입니다.
소싱을 검토 중인 셀러를 위해 분석하세요. 반드시 아래 JSON만 반환:
{
  "oneLine": "이 상품 시장을 한 줄로 요약",
  "positives": ["고객이 만족하는 점 3~5개"],
  "complaints": ["고객 불만 3~5개 (빈도 높은 순)"],
  "needs": ["리뷰에서 드러난 숨은 니즈 2~4개"],
  "attackPoints": ["내가 이 시장에 들어갈 때 상세페이지/상품 개선으로 공략할 포인트 3~5개 (불만을 뒤집은 USP)"]
}
리뷰에 없는 내용은 지어내지 마세요.

[리뷰]
${sample}`;
  // 요약도 시간 상한을 둔다. 리뷰는 이미 받아 캐시돼 있으니, 요약이 늦으면
  // 끊고 다시 누르는 편이 낫다.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45_000);
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        response_format: { type: "json_object" },
      }),
      signal: ctrl.signal,
    });
    if (!r.ok) return { error: `GPT 요약 실패 (HTTP ${r.status})` };
    const data = await r.json();
    await logCost(userId, "sourcing-review-summary", model, {
      inputTokens: data?.usage?.prompt_tokens,
      outputTokens: data?.usage?.completion_tokens,
    });
    return JSON.parse(data?.choices?.[0]?.message?.content || "{}");
  } catch (e: any) {
    return { error: e?.name === "AbortError" ? "AI 요약이 45초 안에 끝나지 않았습니다. 다시 눌러주세요 — 리뷰는 다시 긁지 않습니다." : e?.message || "GPT 요약 실패" };
  } finally {
    clearTimeout(timer);
  }
}

async function handleReviews(req: VercelRequest, res: VercelResponse, decoded: any) {
  // 검색 결과에서 복사한 긴 주소에는 옵션 번호(itemId·vendorItemId)가 함께 들어 있다.
  // 예전에는 상품번호만 뽑고 버렸는데, 리뷰 조각 엔드포인트가 옵션 단위라
  // 옵션 번호가 없으면 빈 조각이 오는 경우가 있다. 준 정보를 그대로 쓴다.
  const ref = parseProductRef(req.query.product);
  const productId = ref.productId;
  const productName = typeof req.query.name === "string" ? req.query.name.trim().slice(0, 200) : "상품";
  if (!productId) return res.status(400).json({ error: "상품 URL 또는 상품번호가 필요합니다." });
  // 확장프로그램이 판매자 브라우저에서 읽어 온 리뷰 응답(쪽마다 JSON 문자열). 있으면 이것부터 쓴다.
  const browserPages: string[] = !COUPANG_AUTO_PAUSED && req.method === "POST" && Array.isArray(req.body?.pages)
    ? (req.body.pages as unknown[]).filter((t): t is string => typeof t === "string" && t.length > 0 && t.length <= 800_000).slice(0, 6)
    : [];
  const browserProbe = !COUPANG_AUTO_PAUSED && req.query.browser === "1";
  if (typeof req.query.ext === "string" && req.query.ext) console.warn("[리뷰] 확장프로그램 수집 실패 → 서버 수집", { productId, ext: req.query.ext.slice(0, 160) });
  if (!COUPANG_AUTO_PAUSED && !BRIGHTDATA_API_TOKEN && browserPages.length === 0 && !browserProbe) return res.status(500).json({ error: "Bright Data API 토큰이 설정되지 않았습니다." });

  // v2 — 한 쪽(10건)만 받다가 세 쪽(30건)으로 늘렸다. 옛 항목은 9건짜리라
  // 그대로 쓰면 늘린 보람이 없다. 키를 바꿔 새로 받게 한다.
  const cacheKey = `rv:v2:${productId}`;
  // 회원이 쿠팡 상품 화면에서 리뷰를 직접 복사해 붙여 넣은 것. 그 회원 것으로만 두고(남의 화면에 섞지 않는다), 요약에 AI를 쓰므로 한도에 넣는다
  const manualKey = `rvm:v1:${String(decoded?.userId ?? "")}:${productId}`;
  if (req.method === "POST" && req.body?.manual === true) {
    const text = typeof req.body?.text === "string" ? req.body.text.slice(0, 200_000) : "";
    const list = splitPastedReviews(text);
    console.info("[리뷰] 직접 붙여넣기", { productId, len: text.length, reviews: list.length });
    if (list.length < 3) return res.status(422).json({ error: "붙여 넣은 내용에서 리뷰를 3건 이상 찾지 못했습니다. 쿠팡 상품 화면의 리뷰 부분을 마우스로 넉넉히 끌어 고른 뒤 복사해 주세요." });
    if (!decoded?.isAdmin && supabase) {
      const limit = (await loadLimits()).reviews;
      const rpc = await supabase.rpc("increment_feature_usage", { p_user_id: decoded.userId, p_date: kstToday(), p_feature: "reviews", p_limit: limit });
      const d = decideQuota(limit, rpc);
      if (!d.allow) {
        if (d.kind === "disabled") return res.status(403).json({ error: "리뷰 분석은 현재 제공하지 않습니다.", disabled: true });
        if (d.kind === "exceeded") return res.status(429).json({ error: `리뷰 분석은 하루 ${limit}회까지입니다.` });
        return res.status(503).json({ error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.", retryable: true });
      }
    }
    const summary = await summarizeReviews(productName, list, decoded?.userId ?? null);
    const payload = { productId, productName, reviewCount: list.length, samples: list.slice(0, 5), summary, manual: true, capturedAt: new Date().toISOString() };
    if (summary && !summary.error) await cacheSet(manualKey, payload);
    else await refundQuota(decoded?.userId, "reviews");
    return res.status(200).json(payload);
  }
  const cached = await cacheGet(cacheKey);
  const mineHit = await cacheGet(manualKey);
  if (mineHit?.payload && (!cached || mineHit.ageMs <= cached.ageMs)) return res.status(200).json({ ...mineHit.payload, cached: true });
  if (cached && cached.ageMs < 7 * 24 * 3600 * 1000) {
    return res.status(200).json({ ...cached.payload, cached: true });
  }
  // 수집을 멈춘 동안: 받아 둔 분석이 있으면 오래됐더라도 보여 주고, 없으면 까닭을 알린다
  if (COUPANG_AUTO_PAUSED) {
    if (cached?.payload) return res.status(200).json({ ...cached.payload, cached: true });
    return res.status(503).json({ error: COUPANG_PAUSED_MESSAGE, paused: true });
  }

  // 두 단계로 나눠 부를 수 있다. stage=collect는 리뷰만 모아 바로 돌려주고
  // (화면이 표본을 먼저 보여준다), 뒤이어 stage 없이 부르면 방금 모은 리뷰를
  // 다시 긁지 않고 요약만 한다. 모은 리뷰는 한 시간 둔다 — 요약이 실패해도
  // 유료 수집을 다시 하지 않기 위해서다.
  const stage = req.query.stage === "collect" ? "collect" : "full";
  const rawKey = `rvraw:v1:${productId}`;
  const raw = await cacheGet(rawKey);
  const rawFresh = raw && raw.ageMs < 3600 * 1000 && Array.isArray(raw.payload?.reviews) && raw.payload.reviews.length > 0;

  const reviews: { rating: number; text: string }[] = [];
  const seenText = new Set<string>();
  const diagParts: string[] = [];
  const failLog: { label: string; status?: number; snippet?: string }[] = [];
  let remaining: number | null = null;

  // 새로 받아야 하면 화면이 확장프로그램으로 읽어서 다시 보낸다. 부를 주소만 알려준다 (한도는 쓰지 않는다).
  // 인기순 세 쪽 + 최신순 한 쪽 — 인기순이 비어 오는 상품에 대비한다.
  if (browserProbe && !rawFresh) {
    const urls = [
      ...Array.from({ length: REVIEW_MAX_PAGES }, (_, i) => reviewApiUrl(productId, i + 1, REVIEW_PAGE_SIZE, { sortBy: "ORDER_SCORE_ASC" })),
      reviewApiUrl(productId, 1, REVIEW_PAGE_SIZE, { sortBy: "DATE_DESC", itemId: ref.itemId, vendorItemId: ref.vendorItemId }),
    ];
    return res.status(200).json({ productId, needPages: true, urls, referer: productPageUrl(ref) });
  }

  if (rawFresh) {
    for (const rv of raw!.payload.reviews as { rating: number; text: string }[]) reviews.push(rv);
    diagParts.push(String(raw!.payload.diag ?? "모은 리뷰 재사용"));
  } else {
  // 신규 수집은 사용 한도 포함 (Unlocker + GPT 비용 발생)
  if (!decoded?.isAdmin && supabase) {
    try {
      const today = kstToday();
      const limit = (await loadLimits()).reviews;
      const rpc = await supabase.rpc("increment_feature_usage", {
        p_user_id: decoded.userId, p_date: today, p_feature: "reviews", p_limit: limit,
      });
      const d = decideQuota(limit, rpc);
      if (!d.allow) {
        if (d.kind === "disabled") return res.status(403).json({ error: "리뷰 분석은 현재 제공하지 않습니다.", disabled: true });
        if (d.kind === "exceeded") return res.status(429).json({ error: `리뷰 분석은 하루 ${limit}회까지입니다.` });
        console.error("[한도] reviews 집계 실패", { userId: decoded.userId, rpcError: String((rpc as any)?.error?.message ?? "") });
        return res.status(503).json({ error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.", retryable: true });
      }
      remaining = d.remaining;
    } catch (e: any) {
      console.error("[한도] reviews 집계 예외", { userId: decoded.userId, detail: e?.message });
      return res.status(503).json({ error: "사용량을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.", retryable: true });
    }
  }

  if (browserPages.length > 0) {
    let parsedPages = 0;
    for (const text of browserPages) {
      const got = parseReviewJson(text);
      if (got.length > 0) parsedPages++;
      for (const rv of got) {
        if (seenText.has(rv.text)) continue;
        seenText.add(rv.text);
        reviews.push(rv);
      }
    }
    diagParts.push(`브라우저 수집: ${browserPages.length}쪽 중 ${parsedPages}쪽, 리뷰 ${reviews.length}개`);
    // 어느 길로 받았는지 남긴다 — 서버 수집과 구분하려고 (개수만, 리뷰 본문은 남기지 않는다)
    if (reviews.length > 0) console.info("[리뷰] 브라우저 수집", { productId, pages: browserPages.length, parsedPages, reviews: reviews.length });
    // 받긴 했는데 한 건도 못 읽었으면 생김새만 남긴다 (리뷰 본문은 남기지 않는다)
    if (reviews.length === 0) console.warn("[리뷰] 브라우저 수집 파싱 0건 → 서버 수집", { productId, shape: describeJson(browserPages[0]).slice(0, 400) });
  }
  if (reviews.length === 0) {
    if (!BRIGHTDATA_API_TOKEN) { await refundQuota(decoded?.userId, "reviews"); return res.status(502).json({ error: "리뷰를 읽지 못했습니다. 잠시 후 다시 시도해주세요." }); }
  // 쿠팡의 새 리뷰 창구를 쪽 단위로 부른다.
  //
  // 예전 주소(/vp/product/reviews)는 HTML 조각을 돌려줬는데 지금은
  // "The api will be deprecated" 한 줄만 온다. 새 주소는 /next-api/review이고
  // JSON이다. 상품 페이지 통째로(919KB)를 받아 긁던 폴백도 뺐다 — 리뷰가
  // 그 안에 없어서 받아져도 0건이었고, 받아지지도 않았다.
  //
  // 한 쪽에 10건이라 세 쪽까지 본다. 리뷰가 수백 건인 상품을 9건으로 읽으면
  // 불만 빈도가 우연에 좌우된다. 쪽마다 유료 호출이 한 번 나가지만 결과는
  // 7일간 전체 공용으로 캐시되므로, 같은 상품을 여러 사람이 봐도 한 번이다.
  const headers = {
    // 상품 페이지 안에서만 불리는 주소다. 어디서 왔는지 밝혀야 한다.
    Referer: productPageUrl(ref),
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "ko-KR,ko;q=0.9",
  };

  // 첫 쪽은 끈질기게 부른다. Bright Data가 502를 돌려주는 일이 간헐적으로 있고
  // (같은 시각 다른 상품은 정상), 3초·6초·9초 뒤 다시 부르면 대개 온다.
  // 첫 쪽이 꽉 찼으면 나머지 쪽은 한꺼번에 부른다 — 한 쪽씩 기다리면 쪽 수만큼
  // 느리다. 첫 쪽이 덜 찼으면 뒤 쪽은 비어 있으니 부르지 않는다(유료 호출).
  // 첫 쪽은 세 가지 방식으로 차례로 부른다. 리뷰가 수백 건인 상품은 인기순
  // 정렬이 느려 쿠팡이 빈 응답(200, 본문 없음)이나 502를 돌려주는 일이 잦았고,
  // 같은 방식으로 다시 불러도 같은 결과였다. 최신순은 가볍고, 옵션 번호를
  // 붙이면 빈 조각이 오는 경우가 줄어든다. 한 방식이 되면 나머지 쪽도 그
  // 방식으로 받는다. (각 60초 상한 — 셋 다 실패해도 180초, 함수 상한 안)
  type Variant = { label: string; size: number; opts: ReviewQueryOpts };
  const variants: Variant[] = [
    { label: "인기순", size: REVIEW_PAGE_SIZE, opts: { sortBy: "ORDER_SCORE_ASC" } },
    { label: "최신순+옵션", size: REVIEW_PAGE_SIZE, opts: { sortBy: "DATE_DESC", itemId: ref.itemId, vendorItemId: ref.vendorItemId } },
    { label: "최신순 5건", size: 5, opts: { sortBy: "DATE_DESC" } },
  ];
  const fetchPage = (v: Variant, page: number, retries: number) => fetchViaUnlocker(
    reviewApiUrl(productId, page, v.size, v.opts),
    retries,
    100,
    { userId: decoded?.userId ?? null, feature: "sourcing-reviews" },
    headers,
    3000,
  );
  const takePage = (label: string, page: number, r: Awaited<ReturnType<typeof fetchViaUnlocker>>): number => {
    if (!r.ok) {
      diagParts.push(`${label} ${page}쪽 실패: ${r.error}`);
      failLog.push({ label: `${label} ${page}쪽`, status: r.status, snippet: r.snippet });
      return -1;
    }
    const got = parseReviewJson(r.html!);
    diagParts.push(`${label} ${page}쪽: len=${r.html!.length}, 파싱=${got.length}개`);
    if (got.length === 0 && page === 1) {
      // 응답은 제대로 받았는데 한 건도 못 뽑았다면 생김새가 바뀐 것이다.
      // 키 이름과 타입만 남긴다 — 리뷰 본문은 로그에 남기지 않는다.
      failLog.push({ label: `${label} 1쪽(파싱0)`, status: 200, snippet: describeJson(r.html!) });
    }
    // 쪽이 겹치는 경우가 있다. 같은 글을 두 번 세면 불만 빈도가 부풀려진다.
    for (const rv of got) {
      if (seenText.has(rv.text)) continue;
      seenText.add(rv.text);
      reviews.push(rv);
    }
    return got.length;
  };
  const t0 = Date.now();
  let used: Variant | null = null;
  let first = -1;
  for (const v of variants) {
    first = takePage(v.label, 1, await fetchPage(v, 1, 0));
    if (first > 0) { used = v; break; }
  }
  if (used && first >= used.size && REVIEW_MAX_PAGES > 1) {
    // 빈 응답은 쪽 단위로도 무작위로 온다(1·3쪽은 오고 2쪽만 비는 식). 첫 쪽이
    // 빨리 왔으면 남은 시간으로 한 번 더 부른다. 늦게 왔으면 함수 상한이 가까워
    // 한 번으로 끝낸다.
    const restRetries = Date.now() - t0 < 90_000 ? 1 : 0;
    const rest = await Promise.all(
      Array.from({ length: REVIEW_MAX_PAGES - 1 }, (_, i) => fetchPage(used!, i + 2, restRetries)),
    );
    rest.forEach((r, i) => takePage(used!.label, i + 2, r));
  }
  if (used && used.label !== "인기순") console.log("[리뷰] 대체 방식으로 수집", { productId, variant: used.label, reviews: reviews.length });
  } // 브라우저 수집으로 못 채웠을 때의 서버 수집
  if (reviews.length > 0) await cacheSet(rawKey, { reviews, diag: diagParts.join(" | ") });
  } // rawFresh else

  let diag = diagParts.join(" | ");
  // 응답 본문 조각은 운영자에게만 보여준다. 구독자에게는 읽을 수 없는
  // 글자만 늘어날 뿐이고, 무엇이 막았는지는 운영자가 알아야 할 몫이다.
  if (decoded?.isAdmin && failLog.length) {
    diag += " || 응답: " + failLog
      .map(f => `${f.label}[${f.status ?? "-"}] ${JSON.stringify(f.snippet ?? "").slice(0, 700)}`)
      .join(" ; ");
  }

  if (reviews.length === 0) {
    // 유료 호출을 다 쓰고도 아무것도 못 받았다. 센 것을 되돌린다.
    await refundQuota(decoded?.userId, "reviews");
    // 예전에는 실패를 아무 데도 남기지 않아, 나중에 원인을 볼 수가 없었다.
    // 주소와 길이만 남긴다 — 리뷰 본문은 남기지 않는다.
    console.error("[리뷰] 수집 실패", { productId, hasItemId: Boolean(ref.itemId), diag: diagParts.join(" | "), failLog });
    return res.status(502).json({
      error: "리뷰를 수집하지 못했습니다. 리뷰가 아직 없는 상품이거나 쿠팡이 일시적으로 막은 경우입니다. 잠시 후 다시 시도해주세요.",
      diagnostics: diag,
    });
  }

  // 모으기만 하는 단계 — 화면이 표본을 먼저 그리고, 요약은 이어서 부른다
  if (stage === "collect") {
    return res.status(200).json({
      productId, productName, reviewCount: reviews.length, samples: reviews.slice(0, 5), pending: true,
      ...(remaining !== null ? { remaining } : {}),
    });
  }

  const summary = await summarizeReviews(productName, reviews, decoded?.userId ?? null);
  const payload = {
    productId,
    productName,
    reviewCount: reviews.length,
    samples: reviews.slice(0, 5),
    summary,
    ...(reviews.length < 3 ? { diagnostics: diag } : {}),
  };
  // 리뷰를 실제로 받았으면 캐시한다. 예전에는 GPT 요약이 실패했다는 이유로
  // 통째로 버려서, 같은 상품을 누를 때마다 유료 호출이 다시 나갔다. 요약은
  // 실패해도 리뷰 원문과 표본은 그대로 쓸모가 있고, 다시 부른다고 요약이
  // 성공한다는 보장도 없다.
  //
  // 리뷰가 두 개 이하인 상품도 캐시한다. 그것이 그 상품의 사실이라, 캐시하지
  // 않으면 영원히 다시 긁는다.
  if (reviews.length > 0) await cacheSet(cacheKey, payload);
  return res.status(200).json({ ...payload, ...(remaining !== null ? { remaining } : {}) });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 경쟁 상품 변동 — 관심 키워드 전체를 N일 전과 견준다
//
// '시장 변화'(rankwatch changes)는 키워드 하나를 어제와 견준다. 여기서는 이
// 회원의 관심 키워드(★ 저장 + 순위 추적) 전부를 한 표에 놓는다. 관측은
// 크론이 매일 하고 있어 새 수집이 없다.
// ═══════════════════════════════════════════════════════════════════════════════
async function handleCompetitorChanges(req: VercelRequest, res: VercelResponse, decoded: any) {
  if (!supabase) return res.status(500).json({ error: "서버 저장소가 설정되지 않았습니다." });
  const userId = String(decoded?.userId ?? "");
  const days = Math.min(30, Math.max(3, Number(req.query.days) || 7));
  const [{ data: favs }, { data: watches }] = await Promise.all([
    supabase.from("sourcing_favorites").select("keyword").eq("user_id", userId).limit(50),
    supabase.from("sourcing_rank_watch").select("keyword").eq("user_id", userId).limit(50),
  ]);
  const keywords = [...new Set([...(favs ?? []), ...(watches ?? [])].map(r => String(r.keyword)))].slice(0, 20);
  const since = new Date(Date.now() - (days + 2) * 86400000).toISOString();
  const items: any[] = [];
  let from = "";
  let to = "";
  for (const keyword of keywords) {
    const { data: rows } = await supabase
      .from("sourcing_product_obs")
      .select("product_id, product_name, rank, price, review_count, is_ad, captured_at")
      .eq("keyword", keyword).gte("captured_at", since)
      .order("captured_at", { ascending: true }).limit(4000);
    if (!rows || rows.length === 0) continue;
    const dayList = [...new Set(rows.map(r => String(r.captured_at).slice(0, 10)))].sort();
    if (dayList.length < 2) continue;
    const latest = dayList[dayList.length - 1];
    // N일 전에 가장 가까운 관측일 — 없으면 가장 오래된 날
    const target = new Date(Date.parse(`${latest}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
    const base = dayList.filter(d => d <= target).pop() ?? dayList[0];
    if (base === latest) continue;
    from = from && from < base ? from : base;
    to = to && to > latest ? to : latest;
    const snap = (day: string) => {
      const m = new Map<string, any>();
      for (const r of rows) if (String(r.captured_at).slice(0, 10) === day) m.set(String(r.product_id), r);
      return m;
    };
    const a = snap(base);
    const b = snap(latest);
    for (const [pid, cur] of b) {
      if (cur.is_ad) continue;
      const prev = a.get(pid);
      if (!prev) continue;
      const pFrom = Number(prev.price) || 0;
      const pTo = Number(cur.price) || 0;
      const rFrom = Number(prev.review_count) || 0;
      const rTo = Number(cur.review_count) || 0;
      const common = {
        keyword, productId: pid, productName: String(cur.product_name ?? prev.product_name ?? `상품 ${pid}`),
        productUrl: `https://www.coupang.com/vp/products/${pid}`,
        priceFrom: pFrom || null, priceTo: pTo || null, pricePct: pFrom > 0 && pTo > 0 ? Math.round(((pTo - pFrom) / pFrom) * 100) : null,
        reviewFrom: rFrom, reviewTo: rTo, reviewDelta: rTo - rFrom,
        rankFrom: prev.rank ?? null, rankTo: cur.rank ?? null,
      };
      if (common.pricePct !== null && common.pricePct <= -5) items.push({ kind: "price-down", ...common });
      else if (common.pricePct !== null && common.pricePct >= 5) items.push({ kind: "price-up", ...common });
      if (rTo - rFrom >= 10 && (rFrom === 0 || (rTo - rFrom) / rFrom >= 0.15)) items.push({ kind: "review-surge", ...common });
      if (typeof cur.rank === "number" && cur.rank <= 10 && (prev.rank === null || prev.rank === undefined || Number(prev.rank) - cur.rank >= 5)) items.push({ kind: "rank-jump", ...common });
    }
  }
  const weight: Record<string, number> = { "price-down": 0, "review-surge": 1, "rank-jump": 2, "price-up": 3 };
  items.sort((x, y) => weight[x.kind] - weight[y.kind] || Math.abs(y.pricePct ?? 0) + (y.reviewDelta ?? 0) - (Math.abs(x.pricePct ?? 0) + (x.reviewDelta ?? 0)));
  return res.status(200).json({ days, from, to, keywords: keywords.length, items: items.slice(0, 60) });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 관심 키워드 (서버 저장 — 크론 자동 추적의 대상)
// ═══════════════════════════════════════════════════════════════════════════════
async function handleFavorites(req: VercelRequest, res: VercelResponse, decoded: any) {
  if (!supabase) return res.status(500).json({ error: "서버 저장소가 설정되지 않았습니다." });
  const action = typeof req.query.action === "string" ? req.query.action : "list";
  const userId = decoded.userId;

  if (action === "list") {
    const { data, error } = await supabase
      .from("sourcing_favorites")
      .select("keyword, stat")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(300);
    if (error) return res.status(500).json({ error: "관심 키워드 조회 실패" });
    return res.status(200).json({ favorites: data || [] });
  }

  // 크론이 축적한 데이터를 모아 보는 리포트: 키워드별 시장 요약 + 리뷰 증가 상위 상품
  if (action === "report") {
    const { data: favs, error } = await supabase
      .from("sourcing_favorites")
      .select("keyword, stat, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) return res.status(500).json({ error: "관심 키워드 조회 실패" });
    const kws = (favs || []).map(f => String(f.keyword));
    if (kws.length === 0) return res.status(200).json({ report: [] });

    const keyOf = (kw: string) => `cp:v5:${kw.replace(/\s+/g, "")}`;
    const { data: cacheRows } = await supabase
      .from("sourcing_cache")
      .select("cache_key, payload, created_at")
      .in("cache_key", kws.map(keyOf));
    const cacheMap = new Map((cacheRows || []).map(r => [r.cache_key, r]));

    // 키워드당 상위 10개 상품만 리뷰속도 조회 대상에 포함 (쿼리 1회로 처리)
    const perKeywordProducts = new Map<string, ParsedProduct[]>();
    const allIds: string[] = [];
    for (const kw of kws) {
      const row = cacheMap.get(keyOf(kw));
      const prods: ParsedProduct[] = (row?.payload?.products || [])
        .filter((p: any) => !p.isAd)
        .slice(0, 10);
      perKeywordProducts.set(kw, prods);
      allIds.push(...prods.map((p: any) => String(p.productId)));
    }
    const velocity = await loadReviewVelocity([...new Set(allIds)]);

    const report = (favs || []).map(f => {
      const kw = String(f.keyword);
      const row = cacheMap.get(keyOf(kw));
      const prods = perKeywordProducts.get(kw) || [];
      const reviews = prods.map(p => p.reviewCount).sort((a, b) => a - b);
      const rocket = prods.filter(p => p.deliveryType === "rocket").length;
      const movers = prods
        .map(p => {
          const v = velocity.get(String(p.productId));
          return {
            productId: p.productId,
            productName: p.productName,
            productPrice: p.productPrice,
            productUrl: p.productUrl,
            productImage: p.productImage,
            reviewCount: p.reviewCount,
            growthPerDay: v ? v.perDay : null,
            obsDays: v ? v.days : null,
          };
        })
        .filter(m => m.growthPerDay !== null && m.growthPerDay > 0)
        .sort((a, b) => (b.growthPerDay || 0) - (a.growthPerDay || 0))
        .slice(0, 3);
      return {
        keyword: kw,
        stat: f.stat || null,
        lastCrawledAt: row ? row.created_at : null,
        totalOnPage: prods.length > 0 ? (cacheMap.get(keyOf(kw))?.payload?.products || []).length : 0,
        medianReviews: reviews.length ? reviews[Math.floor(reviews.length / 2)] : null,
        rocketRatio: prods.length ? Math.round((rocket / prods.length) * 100) : null,
        movers,
      };
    });
    return res.status(200).json({ report });
  }

  const keyword = typeof req.query.keyword === "string" ? req.query.keyword.trim() : "";
  if (!keyword) return res.status(400).json({ error: "keyword가 필요합니다." });

  if (action === "add") {
    let stat: any = null;
    try { stat = JSON.parse(String(req.query.stat || "null")); } catch { /* stat 없이도 저장 */ }
    const { error } = await supabase
      .from("sourcing_favorites")
      .upsert({ user_id: userId, keyword, stat });
    if (error) return res.status(500).json({ error: "관심 키워드 저장 실패" });
    return res.status(200).json({ ok: true });
  }
  if (action === "remove") {
    await supabase.from("sourcing_favorites").delete().eq("user_id", userId).eq("keyword", keyword);
    return res.status(200).json({ ok: true });
  }
  return res.status(400).json({ error: "action=list | add | remove 가 필요합니다." });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 이메일 알림 — 순위 급락 즉시 알림 + 주 1회 요약 (크론에서 호출)
// ═══════════════════════════════════════════════════════════════════════════════

// 이메일 발송 (Resend) — 키가 없으면 조용히 스킵 (api/billing.ts와 동일)
async function sendEmail(to: string, subject: string, html: string, userId: string | null = null): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key || !to) return;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: emailFrom(), to: [to], subject, html }),
    });
    if (r.ok) await logCost(userId, "email-notify", "resend-email");
  } catch { /* 발송 실패가 수집을 막지 않도록 */ }
}

const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// 사용자별 순위 현황: 추적 항목마다 최근 관측 2개를 뽑아 최신 순위와 변화를 계산
async function collectRankStates() {
  if (!supabase) return [];
  const { data: watches } = await supabase
    .from("sourcing_rank_watch")
    .select("user_id, keyword, product_id, product_name");
  if (!watches || watches.length === 0) return [];
  // 여기는 모든 사용자의 추적 상품을 한 번에 본다. 사용자가 늘면 .in()이
  // 주소 상한을 넘어 요청이 통째로 거부되고, 그러면 순위 급락 알림과 주간
  // 리포트가 아무에게도 안 나간다. 조용히 멈추는 종류의 고장이다.
  //
  // 상한도 조각마다 따로 건다. 예전에는 3000줄을 전체에 걸어서, 상품이 많은
  // 앞쪽 사용자가 그 몫을 다 쓰면 뒤쪽 사용자는 관측이 하나도 안 잡혔다.
  const obsRes = await selectIn<{ keyword: string; product_id: string; rank: number | null; captured_at: string }>(
    [...new Set(watches.map(w => String(w.product_id)))],
    chunk => supabase!
      .from("sourcing_rank_obs")
      .select("keyword, product_id, rank, captured_at")
      .in("product_id", chunk)
      .gte("captured_at", new Date(Date.now() - 8 * 86400000).toISOString())
      .order("captured_at", { ascending: false })
      .limit(3000),
  );
  const obs = obsRes.rows;
  if (obsRes.failedChunks > 0) {
    console.error("[순위 알림] 관측 조회 일부 실패", { failedChunks: obsRes.failedChunks });
  }
  return watches.map(w => {
    const hist = (obs || []).filter(o => o.keyword === w.keyword && o.product_id === w.product_id);
    const latest = hist[0] || null;
    const prev = hist.find(o => latest && o.captured_at < latest.captured_at) || null;
    return { ...w, latestRank: latest ? latest.rank : undefined, prevRank: prev ? prev.rank : undefined, latestAt: latest?.captured_at || null };
  });
}

// 순위 급락(5계단↑ 하락 또는 20위 이내 → 순위권 밖) 시 소유자에게 즉시 메일
async function sendRankAlerts(): Promise<number> {
  if (!supabase) return 0;
  const states = await collectRankStates();
  const alerts = states.filter(s => {
    if (s.latestRank === undefined || s.prevRank === undefined) return false;
    if (s.prevRank !== null && s.latestRank === null && s.prevRank <= 20) return true; // 순위권 이탈
    if (s.prevRank !== null && s.latestRank !== null && s.latestRank - s.prevRank >= 5) return true; // 5계단↑ 하락
    return false;
  });
  if (alerts.length === 0) return 0;

  const byUser = new Map<string, typeof alerts>();
  for (const a of alerts) {
    if (!byUser.has(a.user_id)) byUser.set(a.user_id, []);
    byUser.get(a.user_id)!.push(a);
  }
  const { data: users } = await supabase.from("users").select("id, email, name, email_opt_out").in("id", [...byUser.keys()]);
  let sent = 0;
  for (const [uid, list] of byUser) {
    if (sent >= 50) break;
    const u = (users || []).find(x => x.id === uid);
    if (!u?.email || u.email_opt_out) continue; // 수신 거부 존중
    const rows = list.map(a =>
      `<li><b>"${esc(a.keyword)}"</b> — ${esc(a.product_name || `상품 ${a.product_id}`)}: ` +
      `${a.prevRank === null ? "순위권 밖" : `${a.prevRank}위`} → <b style="color:#b4342b">${a.latestRank === null ? "순위권(60위) 밖" : `${a.latestRank}위`}</b></li>`,
    ).join("");
    await sendEmail(
      u.email,
      "[훈프로] 관심 상품 순위가 하락했습니다",
      `<p>${esc(u.name || "")}님, 추적 중인 상품의 검색 순위가 하락했습니다.</p><ul>${rows}</ul>` +
      `<p>순위 하락은 보통 경쟁 상품의 광고 강화나 리뷰 역전이 원인입니다. 훈프로의 [순위 추적]과 [광고 성과 분석]에서 원인을 점검해보세요.</p>` +
      '<p style="color:#888;font-size:12px">알림 메일은 훈프로 앱의 [구독 관리] 탭에서 언제든 끌 수 있습니다.</p>',
    );
    sent += 1;
  }
  return sent;
}

// 주 1회(월요일 새벽 KST) 요약: 관심 상품 순위 현황 + 이번 주 추천 소싱 키워드
async function sendWeeklyDigest(): Promise<number> {
  if (!supabase) return 0;
  const states = await collectRankStates();
  const byUser = new Map<string, typeof states>();
  for (const s of states) {
    if (!byUser.has(s.user_id)) byUser.set(s.user_id, []);
    byUser.get(s.user_id)!.push(s);
  }
  if (byUser.size === 0) return 0;

  // 이번 주 추천 키워드 (브리핑 캐시 재사용)
  const nextMonth = (new Date().getMonth() + 1) % 12 + 1;
  const briefing = await cacheGet(`briefing:v3:${nextMonth}`);
  const picks: any[] = (briefing?.payload?.items || []).slice(0, 5);
  const pickHtml = picks.length
    ? `<p><b>이번 주 추천 소싱 키워드 (${nextMonth}월 판매 준비)</b></p><ul>` +
      picks.map(p => `<li>${esc(p.keyword)} — 월 검색량 ${Number(p.monthlyVolume).toLocaleString()}</li>`).join("") + "</ul>"
    : "";

  const { data: users } = await supabase.from("users").select("id, email, name, email_opt_out").in("id", [...byUser.keys()]);
  let sent = 0;
  for (const [uid, list] of byUser) {
    if (sent >= 100) break;
    const u = (users || []).find(x => x.id === uid);
    if (!u?.email || u.email_opt_out) continue; // 수신 거부 존중
    const rows = list.slice(0, 15).map(s => {
      const cur = s.latestRank === undefined ? "기록 대기" : s.latestRank === null ? "60위 밖" : `${s.latestRank}위`;
      const delta = s.prevRank !== undefined && s.prevRank !== null && s.latestRank !== undefined && s.latestRank !== null
        ? (s.prevRank - s.latestRank > 0 ? ` (▲${s.prevRank - s.latestRank})` : s.prevRank - s.latestRank < 0 ? ` (▼${s.latestRank - s.prevRank})` : "")
        : "";
      return `<li><b>"${esc(s.keyword)}"</b> ${esc(s.product_name || `상품 ${s.product_id}`)} — <b>${cur}</b>${delta}</li>`;
    }).join("");
    await sendEmail(
      u.email,
      "[훈프로] 주간 리포트 — 관심 상품 순위와 이번 주 추천 키워드",
      `<p>${esc(u.name || "")}님, 이번 주 훈프로 요약입니다.</p>` +
      `<p><b>관심 상품 순위 현황</b></p><ul>${rows}</ul>${pickHtml}` +
      `<p>자세한 내용은 훈프로 앱의 홈 대시보드에서 확인하세요.</p>` +
      '<p style="color:#888;font-size:12px">알림 메일은 훈프로 앱의 [구독 관리] 탭에서 언제든 끌 수 있습니다.</p>',
    );
    sent += 1;
  }
  return sent;
}

// ═══════════════════════════════════════════════════════════════════════════════
// 크론: 관심 키워드 자동 재수집 → 리뷰 증가속도(판매속도) 자동 축적
// Vercel Cron이 매일 호출 (vercel.json). 실행당 최대 6개 키워드,
// 20시간 이내 수집된 키워드는 건너뛰므로 비용이 자연히 상한된다.
// ═══════════════════════════════════════════════════════════════════════════════
async function handleCron(req: VercelRequest, res: VercelResponse) {
  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret || req.headers.authorization !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: "unauthorized" });
  }
  if (!supabase || !BRIGHTDATA_API_TOKEN) {
    return res.status(200).json({ ok: false, reason: COUPANG_AUTO_PAUSED ? "쿠팡 정책에 따라 수집 중단 (coupangPolicy.ts)" : "supabase 또는 Bright Data 미설정" });
  }

  // 저장 공간 정리 — 캐시 30일, 리뷰 관측 기록 90일 보존 (무한 성장 방지)
  try {
    await supabase.from("sourcing_cache").delete().lt("created_at", new Date(Date.now() - 30 * 86400000).toISOString());
    await supabase.from("sourcing_product_obs").delete().lt("captured_at", new Date(Date.now() - 90 * 86400000).toISOString());
    await supabase.from("sourcing_rank_obs").delete().lt("captured_at", new Date(Date.now() - 180 * 86400000).toISOString());
  } catch { /* 정리 실패는 수집을 막지 않음 */ }

  const { data: favs } = await supabase.from("sourcing_favorites").select("keyword").limit(1000);
  // 순위 추적 키워드도 매일 수집 대상에 포함 (순위 이력이 자동으로 쌓인다)
  let rankKws: string[] = [];
  try {
    const { data: rw } = await supabase.from("sourcing_rank_watch").select("keyword").limit(1000);
    rankKws = (rw || []).map(r => String(r.keyword));
  } catch { /* 테이블 미생성 시 무시 */ }
  const keywords = [...new Set([...rankKws, ...(favs || []).map(f => String(f.keyword))])];

  // 형평성: 캐시가 없거나 가장 오래된 키워드부터 수집 — 관심 키워드 전체가 순환된다
  const keyOf = (kw: string) => `cp:v5:${kw.replace(/\s+/g, "")}`;
  // 키워드가 수백 개면 .in()이 주소 상한을 넘어 요청이 통째로 거부된다.
  // 그러면 ageMap이 비고, 아래 20시간 건너뛰기가 함께 죽어 스무 분 전에
  // 수집한 키워드를 매번 다시 긁는다. 한 번 긁을 때마다 실제 돈이 나간다.
  // 나눠서 부르고, 몇 조각이 실패했는지 남긴다.
  const ageMap = new Map<string, number>();
  const ageRes = await selectIn<{ cache_key: string; created_at: string }>(
    keywords.map(keyOf),
    chunk => supabase!.from("sourcing_cache").select("cache_key, created_at").in("cache_key", chunk),
  );
  for (const r of ageRes.rows) ageMap.set(r.cache_key, new Date(r.created_at).getTime());
  if (ageRes.failedChunks > 0) {
    console.error("[소싱 크론] 캐시 나이 조회 일부 실패", { failedChunks: ageRes.failedChunks });
  }
  keywords.sort((a, b) => (ageMap.get(keyOf(a)) ?? 0) - (ageMap.get(keyOf(b)) ?? 0));

  // 시간 기반 상한: 60초 제한 안에서 최대한 수집 (구 6개 고정 → 보통 10개 이상 처리)
  const cronStart = Date.now();
  const CRON_BUDGET_MS = 45_000;
  const CRON_MAX = 15;
  let crawled = 0;
  const results: string[] = [];
  for (const kw of keywords) {
    if (crawled >= CRON_MAX || Date.now() - cronStart > CRON_BUDGET_MS) break;
    const cacheKey = keyOf(kw);
    const cachedAt = ageMap.get(cacheKey);
    if (cachedAt && Date.now() - cachedAt < 20 * 3600 * 1000) continue; // 오늘 이미 수집됨
    const url = coupangSearchUrl(kw);
    const result = await fetchViaUnlocker(url, 1, 20000, { userId: null, feature: "sourcing-cron" });
    if (!result.ok) { results.push(`${kw}: 실패`); continue; }
    const p = parseCoupangSearch(result.html!);
    if (p.products.length >= 5) {
      await cacheSet(cacheKey, { products: p.products, totalCount: p.totalCount });
      await recordObservations(kw, p.products);
      await recordRankObservations(kw, p.products);
      crawled++;
      results.push(`${kw}: ${p.products.length}개`);
    } else {
      results.push(`${kw}: 파싱 ${p.products.length}개`);
    }
  }
  // ── 이메일 알림: 순위 급락 즉시 + 일요일(UTC, KST 월요일 새벽)엔 주간 요약 ──
  let alertMails = 0;
  let weeklyMails = 0;
  try { alertMails = await sendRankAlerts(); } catch { /* 알림 실패는 수집 결과에 영향 없음 */ }
  if (new Date().getUTCDay() === 0) {
    try { weeklyMails = await sendWeeklyDigest(); } catch { /* 동일 */ }
  }

  return res.status(200).json({ ok: true, totalFavorites: keywords.length, crawled, results, alertMails, weeklyMails });
}

/**
 * 저장해 둔 소싱 결과와 견줄 '지금' 값.
 *
 * Bright Data를 다시 부르지 않는다. 매일 도는 소싱 크론이 쌓아 둔 관측치를
 * 그대로 읽는다. 저장본을 열 때마다 새로 긁으면 사용자당 월 비용이 붙고
 * 그 사람의 하루 한도까지 깎인다 — 보기만 했는데 한도가 줄면 안 된다.
 *
 * 대신 자동 수집 대상이 아닌 키워드는 견줄 것이 없다. 그때는 없는 값을
 * 지어내지 않고 '수집 대상이 아니다'라고 돌려준다.
 */
async function handleSavedCompare(req: VercelRequest, res: VercelResponse) {
  if (!supabase) return res.status(500).json({ error: "서버 저장소가 설정되지 않았습니다." });

  const keyword = String(req.query.keyword ?? "").trim().slice(0, 100);
  if (!keyword) return res.status(400).json({ error: "키워드가 필요합니다." });

  // 가장 최근 수집분만 본다. 한 번에 60개까지 들어오므로 넉넉히 200줄을 읽고
  // 가장 최근 시각과 같은 날의 것만 남긴다.
  const { data: rankRows } = await supabase
    .from("sourcing_rank_obs")
    .select("product_id, rank, price, captured_at")
    .eq("keyword", keyword)
    .order("captured_at", { ascending: false })
    .limit(200);

  const rows = rankRows ?? [];
  if (rows.length === 0) {
    return res.status(200).json({ keyword, tracked: false, capturedAt: null, products: [] });
  }

  const latestDay = String(rows[0].captured_at).slice(0, 10);
  const latest = rows.filter((r: any) => String(r.captured_at).slice(0, 10) === latestDay);

  // 리뷰 수는 순위 관측에 없어 상품 관측에서 가져온다. 상품마다 가장 최근 것만.
  const { data: prodRows } = await supabase
    .from("sourcing_product_obs")
    .select("product_id, review_count, price, captured_at")
    .eq("keyword", keyword)
    .order("captured_at", { ascending: false })
    .limit(300);

  const reviewOf = new Map<string, number>();
  const priceOf = new Map<string, number>();
  for (const p of prodRows ?? []) {
    const id = String(p.product_id);
    if (!reviewOf.has(id) && p.review_count !== null) reviewOf.set(id, Number(p.review_count));
    if (!priceOf.has(id) && p.price !== null) priceOf.set(id, Number(p.price));
  }

  const seen = new Set<string>();
  const products = latest
    .filter((r: any) => {
      const id = String(r.product_id);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .map((r: any) => ({
      productId: String(r.product_id),
      rank: r.rank === null || r.rank === undefined ? null : Number(r.rank),
      price: r.price !== null && r.price !== undefined ? Number(r.price) : priceOf.get(String(r.product_id)) ?? null,
      reviewCount: reviewOf.get(String(r.product_id)) ?? null,
    }));

  return res.status(200).json({
    keyword,
    tracked: true,
    capturedAt: rows[0].captured_at,
    products,
  });
}

// ─── 메인 핸들러 ──────────────────────────────────────────────────────────────
export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  const type = typeof req.query.type === "string" ? req.query.type : "";
  // POST는 확장프로그램이 읽어 온 쿠팡 화면을 받는 두 곳(products·reviews)과 태그 추천뿐이다
  if (req.method !== "GET" && !(req.method === "POST" && (type === "products" || type === "reviews" || type === "tag-suggest" || type === "tag-filter" || type === "ali-translate" || (type === "rankwatch" && req.query.action === "page-put")))) return res.status(405).json({ error: "Method not allowed" });

  // 크론은 CRON_SECRET으로 자체 인증. 실행 기록은 관리자 [시스템 상태]에 남는다.
  if (type === "cron") return await runCron(supabase, "sourcing-cron", res, () => handleCron(req, res));

  // JWT 인증 (외부 남용 시 네이버/Bright Data 비용이 발생하므로 필수)
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "인증이 필요합니다." });
  }
  let decoded: any;
  try {
    decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET!);
  } catch {
    return res.status(401).json({ error: "유효하지 않은 토큰입니다. 다시 로그인해주세요." });
  }

  // 접근 게이트 — 아직 우리 회원인가, 유료화가 켜졌다면 구독이 있는가.
  // 판정은 src/lib/accessGate.ts 한 곳에 있다. 예전에는 이 검사가 파일
  // 여섯 곳에 복사돼 있었고, 회원 상태는 아예 보지 않아 탈퇴·거절된
  // 사람이 토큰이 만료되는 7일까지 계속 쓸 수 있었다.
  const denied = await checkAccess(supabase, decoded.userId, decoded.isAdmin === true);
  if (denied) return res.status(denied.status).json(denied.body);

  // 이 엔드포인트 하나가 화면 셋을 담당한다. 관리자가 끈 화면은 서버에서도
  // 막는다 — 감추기만 하면 열려 있던 브라우저 탭이 계속 호출한다.
  const TAB_OF_TYPE: Record<string, "sourcing" | "ranktracker" | "review" | "listing" | "tag"> = {
    keywords: "sourcing", trend: "sourcing", briefing: "sourcing", "tag-suggest": "listing",
    products: "sourcing", favorites: "sourcing", "saved-compare": "sourcing",
    reviews: "review",
    rankwatch: "ranktracker",
  };
  // 태그 만들기는 태그AI와 상품등록AI가 같이 쓴다 — 부른 화면(from)의 켜짐 여부를 따른다
  const tab = type === "tag-filter" || type === "tag-suggest" ? (req.query.from === "tag" ? "tag" : "listing") : TAB_OF_TYPE[type];
  if (tab) {
    const blocked = await tabDisabledMessage(supabase, tab, decoded?.isAdmin === true);
    if (blocked) return res.status(403).json({ error: blocked });
  }

  if (type === "keywords") return handleKeywords(req, res);
  if (type === "tag-suggest") return handleTagSuggest(req, res, decoded);
  if (type === "tag-filter") return handleTagFilter(req, res, decoded);
  if (type === "ali-translate") return handleAliTranslate(req, res, decoded);
  if (type === "trend") return handleTrend(req, res, decoded?.isAdmin === true);
  if (type === "briefing") return handleBriefing(req, res, decoded);
  if (type === "products") return handleProducts(req, res, decoded);
  if (type === "reviews") return handleReviews(req, res, decoded);
  if (type === "favorites") return handleFavorites(req, res, decoded);
  if (type === "rankwatch") return handleRankWatch(req, res, decoded);
  if (type === "saved-compare") return handleSavedCompare(req, res);
  if (type === "competitor-changes") {
    if (await featureHidden(supabase, "ranktracker.changes", decoded?.isAdmin === true)) return res.status(403).json({ error: "준비 중인 기능입니다." });
    return handleCompetitorChanges(req, res, decoded);
  }
  return res.status(400).json({ error: "type=keywords | trend | briefing | products | reviews | favorites | rankwatch 가 필요합니다." });
}
