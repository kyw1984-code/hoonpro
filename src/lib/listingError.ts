/**
 * 쿠팡이 상품 등록을 거절하며 돌려준 말을 "어디를 고치면 되는지"로 바꾼다.
 *
 * 쿠팡의 거절 사유는 항목 이름이 영어(returnZipCode, vendorUserId …)이거나 코드가 섞여 있어
 * 처음 파는 사람은 어느 칸 이야기인지 알기 어렵다. 원문은 그대로 두고, 알아볼 수 있는 것만 풀이를 붙인다.
 */
const RULES: Array<[RegExp, string]> = [
  [/vendorUserId|업체\s*사용자|wing\s*id/i, '기본 설정의 [윙 로그인 ID]가 쿠팡 윙 아이디와 다릅니다. 윙에 로그인할 때 쓰는 아이디를 그대로 적어주세요.'],
  [/outboundShippingPlace|출고지/i, '기본 설정의 [출고지]를 다시 골라주세요. 윙 → 판매자정보 → 출고지/반품지 관리에 등록돼 있고 "사용"이어야 합니다.'],
  [/returnCenter|returnZipCode|returnAddress|returnCharge|반품지/i, '기본 설정의 [반품지] 또는 반품 배송비를 확인해주세요. 반품지는 윙에 등록돼 있어야 합니다.'],
  [/remoteArea|도서\s*산간|제주/i, '[제주·도서산간 배송 가능]을 끄거나, 윙의 출고지에 제주·도서산간 추가 배송비를 먼저 설정해주세요.'],
  [/deliveryCharge|freeShipOverAmount|배송비/i, '[배송 · 반품]의 배송비 종류와 금액을 확인해주세요. 조건부 무료는 배송비와 기준 금액이 모두 있어야 합니다.'],
  [/deliveryCompany|택배사/i, '기본 설정의 [택배사]를 확인해주세요. 출고지에 등록된 택배사와 같아야 합니다.'],
  [/displayCategoryCode|카테고리/i, '카테고리가 맞지 않습니다. [카테고리 찾기]를 다시 누르거나, 윙에서 확인한 노출 카테고리 코드를 직접 적어주세요.'],
  [/notice|고시/i, '[상품정보 제공고시]에 빈 칸이나 맞지 않는 항목이 있습니다. 모르는 칸은 "상세페이지 참조"로 채워주세요.'],
  [/certification|인증|KC/i, '[인증정보]를 확인해주세요. 인증 대상 카테고리는 인증 종류와 번호가 있어야 합니다. 대상이 아니면 "인증·신고 대상 아님"을 고르세요.'],
  [/requiredDocument|구비\s*서류/i, '이 카테고리는 구비서류가 필요합니다. 이 상품은 윙에서 서류를 첨부해 등록해주세요.'],
  [/attribute|옵션|구매\s*옵션/i, '[옵션]을 확인해주세요. 이 카테고리의 필수 옵션 항목(색상·사이즈 등)과 값이 모두 있어야 하고, 같은 조합이 두 번 있으면 안 됩니다.'],
  [/originalPrice|salePrice|가격|price/i, '[판매가 · 정가]를 확인해주세요. 정가는 판매가보다 같거나 커야 하고, 가격은 10원 단위입니다.'],
  [/maximumBuy|재고|수량/i, '[재고] 또는 인당 최대구매수량을 확인해주세요.'],
  [/image|이미지|vendorPath/i, '[이미지]를 확인해주세요. 대표 이미지는 정사각형 1000px 이상, 10MB 이하의 JPG·PNG여야 합니다.'],
  [/contents|상세\s*설명/i, '[상세페이지 이미지]를 확인해주세요. 이미지를 다시 올려 보세요.'],
  [/searchTag|검색어|태그/i, '[검색 태그]를 확인해주세요. 20개까지, 한 개에 20자까지이고 기호는 쓸 수 없습니다.'],
  [/sellerProductName|displayProductName|상품명/i, '[상품명]을 확인해주세요. 100자까지이고, 기호나 홍보 문구(무료배송·최저가 등)는 거절될 수 있습니다.'],
  [/brand|브랜드/i, '[브랜드]를 확인해주세요. 남의 상표는 쓸 수 없습니다. 없으면 비워 두세요.'],
  [/금지|금칙|prohibit|forbidden word/i, '쿠팡이 금지한 말이 들어 있습니다. 상품명·검색 태그에서 과장·의약 효능·타 브랜드 표현을 빼주세요.'],
  [/HTTP 40[13]|권한|unauthori|access key|signature/i, '쿠팡 API 연동 권한 문제입니다. 정산AI의 쿠팡 연동(업체코드·Access Key·Secret Key)과 윙의 OPEN API 사용 설정을 확인해주세요.'],
  [/timeout|일시적|temporar|HTTP 5\d\d/i, '쿠팡 쪽이 잠시 응답하지 못했습니다. 몇 분 뒤 다시 눌러 보세요. 적은 내용은 그대로 남아 있습니다.'],
];

/** 거절 원문에서 고칠 곳을 찾아 한국어 안내로 돌려준다 (못 알아보면 빈 배열) */
export function explainListingError(raw: string | null | undefined): string[] {
  const text = String(raw ?? '');
  if (!text) return [];
  const out: string[] = [];
  for (const [re, tip] of RULES) if (re.test(text) && !out.includes(tip)) out.push(tip);
  return out.slice(0, 4);
}
