/**
 * 코칭AI — 질문(과 판매 상품)이 어느 상품군 이야기인지 짐작한다.
 *
 * 강의 자료는 의류 예시가 많다. 그대로 찾아 답하면 주방용품을 묻는 사람에게도 착용샷·사이즈표 이야기가 간다.
 * 상품군을 알면 (1) 의류에만 해당하는 자료를 뒤로 미루고 (2) 원리를 그 상품군에 맞는 말로 옮겨 답하게 할 수 있다.
 */
export interface QaCategory { key: string; label: string; words: RegExp; /** 의류에서 이 상품군으로 옮길 때 바꿔 말할 것 */ translate: string }

export const QA_CATEGORIES: QaCategory[] = [
  { key: 'food', label: '식품·건강식품', words: /식품|간식|과자|커피|차|음료|견과|건강식품|영양제|비타민|홍삼|단백질|프로틴|밀키트|소스|양념|김치|쌀|과일|떡|젤리|유산균/, translate: '착용샷·사이즈 → 섭취·조리 장면, 원재료·영양성분·유통기한·보관법, 식품 표시사항과 인증' },
  { key: 'beauty', label: '뷰티·화장품', words: /화장품|뷰티|스킨|로션|크림|세럼|앰플|선크림|마스크팩|클렌징|샴푸|린스|트리트먼트|바디|향수|네일|립|쿠션|파운데이션|미용/, translate: '착용샷 → 사용 전후·텍스처 컷, 사이즈 → 용량, 성분·피부 타입·사용법, 화장품 표시 의무사항' },
  { key: 'kitchen', label: '주방용품', words: /주방|프라이팬|냄비|도마|칼|수저|식기|그릇|컵|텀블러|밀폐용기|보관용기|조리|에어프라이어|주전자|행주|수세미/, translate: '착용샷 → 실제 조리·사용 장면, 사이즈 → 용량·지름·호환 화구, 소재(스테인리스·코팅)·세척법' },
  { key: 'living', label: '생활·인테리어', words: /생활용품|수납|정리함|청소|세제|욕실|수건|휴지|방향제|인테리어|조명|무드등|커튼|러그|매트|쿠션|이불|베개|침구|가구|선반|행거|빨래/, translate: '착용샷 → 실제 공간 연출컷, 사이즈 → 실측 치수·설치 공간, 소재·관리법·구성품' },
  { key: 'digital', label: '가전·디지털', words: /가전|전자|충전기|케이블|이어폰|헤드폰|스피커|보조배터리|거치대|키보드|마우스|모니터|노트북|태블릿|스마트폰|폰케이스|케이스|선풍기|히터|가습기|청소기|드라이기|전기/, translate: '착용샷 → 사용 장면·연결 예시, 사이즈 → 규격·호환 기종, KC 인증·정격·A/S·사용 설명' },
  { key: 'baby', label: '출산·유아동', words: /유아|아기|아동|키즈|신생아|기저귀|젖병|이유식|유모차|카시트|장난감|완구|교구/, translate: '안전 인증(KC)·사용 연령·소재 안전성을 앞에, 사용 장면은 보호자 시점으로' },
  { key: 'pet', label: '반려동물', words: /반려|강아지|고양이|애견|애묘|펫|사료|간식|배변|하네스|목줄|캣타워|스크래처/, translate: '착용샷 → 반려동물 사용 장면, 사이즈 → 체중·견종별 크기, 원료·급여량' },
  { key: 'sports', label: '스포츠·레저·캠핑', words: /캠핑|텐트|등산|낚시|골프|자전거|헬스|요가|운동기구|덤벨|폼롤러|수영|스키|아웃도어|차박/, translate: '착용샷 → 실제 사용 현장, 사이즈 → 무게·수납 크기·하중, 내구성·방수 등 성능' },
  { key: 'car', label: '자동차용품', words: /자동차|차량|차량용|블랙박스|방향제|세차|시트커버|핸들커버|트렁크/, translate: '사용 장면 → 차 안 장착 컷, 사이즈 → 호환 차종·장착 방식' },
  { key: 'stationery', label: '문구·사무', words: /문구|필기|볼펜|노트|다이어리|스티커|사무용품|파일|데스크/, translate: '착용샷 → 사용 장면, 구성·수량·규격' },
  { key: 'fashion', label: '의류·패션잡화', words: /의류|옷|티셔츠|반팔|긴팔|니트|맨투맨|후드|셔츠|바지|청바지|슬랙스|원피스|스커트|자켓|재킷|코트|패딩|가디건|레깅스|속옷|잠옷|양말|신발|운동화|슬리퍼|가방|모자|목도리|장갑|벨트|액세서리|주얼리|시계|사이즈표|착용샷|모델컷/, translate: '' },
];

/** 강의 자료가 의류 이야기인지 가늠하는 말 (자료를 고를 때 뒤로 미루는 데 쓴다) */
export const FASHION_WORDS = /의류|옷|티셔츠|반팔|긴팔|니트|맨투맨|후드|바지|원피스|코디|사이즈표|착용|모델컷|핏|기장|어깨|가슴단면|총장|컬러칩|S\/M\/L|프리사이즈/g;

/** 글에서 상품군을 고른다. 여럿이 걸리면 가장 많이 걸린 것. 못 고르면 null */
export function detectQaCategory(...texts: Array<string | null | undefined>): QaCategory | null {
  const text = texts.filter(Boolean).join(' ');
  if (!text.trim()) return null;
  let best: QaCategory | null = null, bestN = 0;
  for (const c of QA_CATEGORIES) {
    const n = (text.match(new RegExp(c.words.source, 'g')) || []).length;
    if (n > bestN) { best = c; bestN = n; }
  }
  return best;
}

/** 이 자료가 의류 위주인가 (의류 낱말이 세 번 넘게 나오고 상품군 낱말은 없을 때) */
export function isFashionHeavy(content: string, cat: QaCategory | null): boolean {
  const n = (content.match(FASHION_WORDS) || []).length;
  if (n < 3) return false;
  return !(cat && cat.key !== 'fashion' && new RegExp(cat.words.source).test(content));
}
