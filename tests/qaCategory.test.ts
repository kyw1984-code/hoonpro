import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectQaCategory, isFashionHeavy } from '../src/lib/qaCategory.js';

test('질문에서 상품군을 고른다', () => {
  assert.equal(detectQaCategory('프라이팬 상세페이지는 어떻게 구성하나요?')?.key, 'kitchen');
  assert.equal(detectQaCategory('홍삼 영양제 썸네일 팁 알려주세요')?.key, 'food');
  assert.equal(detectQaCategory('여자 니트 사이즈표는 어디에 넣나요')?.key, 'fashion');
  assert.equal(detectQaCategory('강아지 하네스 광고 어떻게 돌려요')?.key, 'pet');
  assert.equal(detectQaCategory('광고비는 얼마가 적당한가요'), null);
});
test('질문에 없으면 판매 상품에서 고른다', () => {
  const seller = '· 이익 상위: 스테인리스 냄비 세트(120,000원), 실리콘 도마(80,000원)';
  assert.equal((detectQaCategory('광고비는 얼마가 적당한가요') ?? detectQaCategory(seller))?.key, 'kitchen');
});
test('의류 위주 자료를 가려낸다 — 그 상품군 말이 함께 있으면 남긴다', () => {
  const kitchen = detectQaCategory('프라이팬');
  assert.equal(isFashionHeavy('티셔츠 착용샷과 사이즈표, 모델컷, 핏을 순서대로 넣습니다', kitchen), true);
  assert.equal(isFashionHeavy('썸네일은 흰 배경에 상품을 크게, 글자는 넣지 않습니다', kitchen), false);
  assert.equal(isFashionHeavy('의류는 착용샷과 사이즈표, 주방용품은 프라이팬 사용 장면을 넣습니다 모델컷', kitchen), false);
});
