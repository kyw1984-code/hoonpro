import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePastedAnchors, pastedSearchKeyword, sameKeyword, shrinkPastedHtml, splitPastedReviews } from '../src/lib/coupangManual';

test('붙여 넣은 HTML: 긴 style은 지우고 별점 너비만 남긴다, 쿠팡 주소는 짧게', () => {
  const html = '<!--StartFragment--><style>.a{}</style><li class="ProductUnit_productUnit__x" style="color: rgb(0,0,0); font: 12px &quot;a&quot;">'
    + '<a href="https://www.coupang.com/vp/products/123?itemId=1&amp;q=%EB%AA%A9%EB%8F%84%EB%A6%AC" style="display:block">'
    + '<div class="ProductRating_star__y" style="width: 90%; height: 3px"></div><svg><path d="M0"/></svg>'
    + '<img src="data:image/png;base64,AAAA" alt="x"><script>var a=1</script><script type="application/ld+json">{"a":1}</script></a></li>';
  const s = shrinkPastedHtml(html);
  assert.ok(!s.includes('rgb(0,0,0)'));
  assert.ok(s.includes('style="width: 90%"'));
  assert.ok(s.includes('href="/vp/products/123?'));
  assert.ok(!s.includes('<svg') && !s.includes('var a=1') && !s.includes('base64'));
  assert.ok(s.includes('application/ld+json'));
  assert.ok(s.includes('ProductUnit_productUnit__x'));
});

test('붙여 넣은 화면의 검색어를 상품 링크에서 읽는다', () => {
  const kw = encodeURIComponent('여성 목도리');
  const html = `<a href="/vp/products/1?itemId=2&amp;q=${kw}&amp;rank=1">a</a><a href="/vp/products/2?q=${kw}">b</a><a href="/vp/products/3?q=other">c</a>`;
  assert.equal(pastedSearchKeyword(html), '여성 목도리');
  assert.equal(pastedSearchKeyword('<a href="/vp/products/1">a</a>'), '');
  assert.ok(sameKeyword('여성 목도리', '여성목도리'));
  assert.ok(!sameKeyword('목도리', '장갑'));
});

test('이름표가 바뀌어도 상품 링크 기준으로 읽는다', () => {
  const item = (id: number, name: string, body: string, extra = '') =>
    `<a href="/vp/products/${id}?itemId=9&amp;q=x${extra}"><img src="https://thumbnail.coupangcdn.com/${id}.jpg" alt="${name}"><div>${body}</div></a>`;
  const html = '<ul>'
    + item(11, '겨울 울 목도리 남녀공용', '<del>25,000원</del> <b>19,900원</b> (100g당 1,990원) 로켓배송 <span>(1,234)</span>')
    + item(22, '캐시미어 머플러 선물용', '<b>32,000원</b> <span>(87)</span>', '&amp;adId=77')
    + item(33, '가격 없는 상품 이름입니다', '품절')
    + '</ul>';
  const p = parsePastedAnchors(html);
  assert.equal(p.length, 2);
  assert.deepEqual([p[0].productId, p[0].productPrice, p[0].reviewCount, p[0].deliveryType, p[0].isAd, p[0].rank], ['11', 19900, 1234, 'rocket', false, 1]);
  assert.deepEqual([p[1].productId, p[1].productPrice, p[1].reviewCount, p[1].deliveryType, p[1].isAd, p[1].rank], ['22', 32000, 87, 'general', true, 2]);
  assert.equal(p[0].productUrl, 'https://www.coupang.com/vp/products/11?itemId=9&q=x');
});

test('복사한 리뷰 글을 날짜 줄 기준으로 나눈다', () => {
  const raw = [
    '김*수', '2026.11.30', '판매자: 어떤상점', '겨울 목도리, 그레이', '색이 사진과 같고 따뜻합니다. 보풀이 조금 일어나요.', '3명에게 도움 됨', '도움이 돼요', '도움안돼요', '신고하기',
    '이*영', '2026.11.28', '판매자: 어떤상점', '배송이 빨랐고 포장이 깔끔했어요. 길이가 생각보다 짧습니다.', '도움이 돼요',
  ].join('\n');
  const r = splitPastedReviews(raw);
  assert.equal(r.length, 2);
  assert.ok(r[0].text.includes('보풀이 조금 일어나요'));
  assert.ok(!r[0].text.includes('이*영') && !r[0].text.includes('도움이 돼요') && !r[0].text.includes('판매자'));
  assert.ok(r[1].text.startsWith('배송이 빨랐고'));
});

test('날짜 없이 본문만 복사했으면 빈 줄로 나눈다', () => {
  const r = splitPastedReviews('따뜻하고 좋아요 재구매 의사 있습니다\n\n생각보다 얇아서 아쉬워요 한겨울엔 무리\n\n짧음');
  assert.equal(r.length, 2);
});
