import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchXsGroup, xsFulfillment } from '../src/lib/rgFeeXs.js';
import { matchGroup, rgFee } from '../src/lib/rgFees.js';

const DAY = new Date('2026-11-29T03:00:00Z');

test('극소형 입출고비는 화면용 전체 표의 극소형 값과 같다', () => {
  for (const [cat, price] of [['패션의류잡화>남성패션>남성의류>스웨터/니트', 29800], ['패션의류잡화>여성패션>여성의류>티셔츠', 12900], ['패션의류잡화>남성패션>남성의류>티셔츠', 9900]] as const) {
    const key = matchGroup(cat);
    assert.ok(key, cat);
    const g = matchXsGroup(cat);
    assert.equal(`${g!.g1}/${g!.g2}`, key);
    const full = rgFee(key!, price, 0, DAY);
    const xs = xsFulfillment(cat, price, DAY);
    assert.equal(xs!.source, 'table');
    assert.equal(xs!.perUnit, Math.round(full!.fee * 1.1));
  }
});

test('카테고리를 모르면 같은 판매가에서 가장 흔한 값으로 잡는다', () => {
  const xs = xsFulfillment(null, 40000, DAY);
  assert.equal(xs!.source, 'typical');
  assert.equal(xs!.perUnit, Math.round(3850 * 1.1));
  assert.equal(xsFulfillment(null, 0, DAY), null);
});
