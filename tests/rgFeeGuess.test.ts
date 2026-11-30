import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickGroup } from '../src/lib/rgFees.js';
import { xsFulfillment } from '../src/lib/rgFeeXs.js';

test('쿠팡 카테고리가 요금표에 있으면 그것으로 고른다', () => {
  assert.deepEqual(pickGroup('패션의류잡화>남성패션>남성의류>스웨터/니트', ['남자 니트']), { key: '의류/남성의류', by: 'category' });
});

test('카테고리가 없거나 요금표에 없으면 키워드·상품명으로 짐작한다', () => {
  const cases: Array<[string | null, string, string, string]> = [
    ['가구/홈데코>원예/가드닝>꽃>프리저브드플라워', '프리저브드 플라워', '프리저브드 플라워 꽃다발', '홈/홈데코'],
    [null, '무드등', '실리콘 LED 무드등 취침등 수면등, 병아리', '홈/홈데코'],
    [null, '남자 니트', '남자 가을 겨울 니트티 긴팔 라운드 2종 세트', '의류/남성의류'],
    [null, '캠핑의자', '초경량 접이식 캠핑의자', '스포츠/레저/아웃도어/캠핑'],
    [null, '수면잠옷', '여성 수면잠옷 세트', '의류/속옷/잠옷'],
    [null, '원피스', '롱원피스 3종세트', '의류/여성의류'],
  ];
  for (const [cat, kw, name, want] of cases) assert.deepEqual(pickGroup(cat, [kw, name]), { key: want, by: 'guess' }, kw);
});

test('짐작할 말이 없으면 고르지 않는다', () => {
  assert.equal(pickGroup(null, ['zzz', 'qqq']), null);
  assert.equal(pickGroup(null, []), null);
});

test('정산의 입출고비도 카테고리를 모르면 상품명으로 묶음을 짐작한다', () => {
  const day = new Date('2026-11-29T03:00:00Z');
  const fee = xsFulfillment(null, 29900, day, '데일리 라운드넥 니트 티셔츠');
  assert.equal(fee!.source, 'guess');
  assert.equal(fee!.group, '의류/캐주얼의류');
  assert.equal(xsFulfillment(null, 29900, day, '')!.source, 'typical');
});

test('경로에 품목이 있으면 낱말 겹침보다 먼저다 — 머플러가 패션신발이 되지 않는다', async () => {
  const { matchGroup } = await import('../src/lib/rgFees');
  assert.equal(matchGroup('패션의류잡화>유니섹스/남녀공용 패션>공용 잡화>머플러/스카프/숄>남녀공용넥워머'), '악세서리/기타 악세서리');
  assert.equal(matchGroup('패션의류잡화>여성패션>여성신발>스니커즈'), '신발/패션신발');
  assert.equal(matchGroup('패션의류잡화>여성패션>의류>니트/스웨터'), '의류/여성의류');
});
