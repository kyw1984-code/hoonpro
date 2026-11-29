import { record } from './harness.mjs';
import { sourcingMocks, fakeToken, TOKEN_KEY, SEED } from './mocks.mjs';

// 1688 결과에 넣을 그림 — 밖으로 못 나가는 환경이라 그 자리에서 그린다
const tile = (label, hue) => 'data:image/svg+xml;utf8,' + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="hsl(${hue} 45% 88%)"/><rect x="95" y="70" width="110" height="150" rx="14" fill="hsl(${hue} 40% 52%)"/><rect x="80" y="205" width="140" height="16" rx="6" fill="hsl(${hue} 35% 36%)"/><text x="150" y="268" font-family="sans-serif" font-size="20" text-anchor="middle" fill="hsl(${hue} 30% 30%)">${label}</text></svg>`);
const aliItems = [
  ['户外折叠椅 便携式露营椅 超轻', '21.8', '永康市户外用品厂', '浙江 金华', '5820', '9'],
  ['露营椅子 折叠月亮椅 靠背', '24.5', '义乌市乐途户外', '浙江 金华', '3140', '6'],
  ['超轻铝合金折叠椅 钓鱼椅', '19.9', '宁波晨光休闲用品', '浙江 宁波', '2210', '11'],
  ['户外休闲椅 加宽加厚 带扶手', '32.0', '永康市户外用品厂', '浙江 金华', '1650', '9'],
  ['便携折叠椅 靠背椅 沙滩椅', '18.6', '广州市悦野户外', '广东 广州', '980', '4'],
  ['露营躺椅 可调节 午休椅', '45.0', '佛山市顺德区家具厂', '广东 佛山', '760', '7'],
  ['儿童折叠椅 小号露营椅', '15.2', '义乌市乐途户外', '浙江 金华', '540', '6'],
  ['蝴蝶椅 户外折叠 帆布', '27.9', '台州市黄岩休闲', '浙江 台州', '430', '5'],
].map(([title, price, company, location, sold, years], i) => ({ id: String(680000000000 + i * 137), title, image: tile('1688', 20 + i * 40), price, company, location, sold, moq: '', years }));
const aliKo = ['야외 접이식 의자 휴대용 캠핑의자 초경량', '캠핑의자 접이식 문체어 등받이', '초경량 알루미늄 접이식 의자 낚시의자', '야외 릴렉스 체어 와이드 팔걸이', '휴대용 접이식 등받이 의자 비치체어', '캠핑 리클라이너 각도조절 낮잠의자', '어린이 접이식 캠핑의자 소형', '버터플라이 체어 야외 접이식 캔버스'];

const wingSaved = {};
const mocks = async (r) => {
  const { path, q } = r;
  if (path === '/api/sourcing' && q.type === 'ali-translate') return { ko: aliKo };
  if (path === '/api/coupang' && q.action === 'ext-capture') return { ok: true, count: 0 };
  // 확장프로그램이 읽어 온 판매 데이터는 저장했다가 다시 읽는다 — 화면이 그렇게 돈다
  if (path === '/api/coupang' && q.action === 'wing-stats') return { stats: wingSaved };
  if (path === '/api/coupang' && q.action === 'wing-stats-save') {
    const rows = r.body?.rows ?? r.body?.stats ?? [];
    for (const x of rows) wingSaved[x.productId] = { itemId: x.itemId, pv28: x.pv28, sales28: x.sales28, salePrice: x.salePrice ?? null, category: x.category ?? null, sponsored: null };
    return { ok: true, saved: rows.length };
  }
  if (path === '/api/coupang' && q.action === 'wing-category-mix') return { rows: [], categories: [] };
  const res = await sourcingMocks(r);
  return res === undefined && path === '/api/coupang' ? {} : res;
};

// 확장프로그램이 하는 일을 흉내 낸다: 윙 판매 데이터는 상품마다 조금씩 채워 주고, 1688은 2초 뒤 결과를 준다
const handlers = `{
  'wing-stats': (d, reply) => {
    const items = d.items || [];
    const rows = items.map((it, i) => {
      const pv = 9800 - i * 620 + (i % 3) * 240;
      const sales = Math.max(12, Math.round(pv * (0.031 - i * 0.0012)));
      return { productId: it.productId, itemId: it.itemId, pv28: pv, sales28: sales, salePrice: null, category: '스포츠/레저>캠핑>캠핑가구>캠핑의자' };
    });
    const step = 4;
    for (let n = step; n < rows.length + step; n += step) {
      const upto = Math.min(n, rows.length);
      reply({ kind: 'progress', done: upto, total: rows.length, found: upto, mode: 'search' }, 350 * (n / step));
      reply({ kind: 'rows', rows: rows.slice(n - step, upto) }, 350 * (n / step) + 20);
    }
    reply({ kind: 'done', rows, missed: 0, partial: false }, 350 * Math.ceil(rows.length / step) + 400);
  },
  'ali-image-search': (d, reply) => {
    reply({ kind: 'progress', step: '1688에서 사진으로 찾는 중…' }, 100);
    reply({ kind: 'done', items: ${JSON.stringify(aliItems)}, mode: 'upload', reason: '', diag: [] }, 2200);
  },
}`;

await record({
  name: 'sourcing-guide',
  title: '쇼크트리 소싱AI',
  subtitle: '키워드 발굴 · 쿠팡 시장 분석 · 1688 원가 찾기',
  token: fakeToken(), tokenKey: TOKEN_KEY,
  mocks,
  ext: { version: '1.4.3', handlers },
  async run(h) {
    h.steps(11);
    await h.goto('/?tab=sourcing');
    await h.titleCard();

    await h.cap('먼저 화면 위 <b>표시등</b>을 봅니다. 확장프로그램을 설치하고 쿠팡 · 쿠팡윙에 로그인해 두면 초록이 됩니다');
    await h.spot('header >> text=확장프로그램', 2600, 14).catch(async () => { await h.sleep(2600); });

    await h.cap('검색창에 <b>찾고 싶은 상품</b>을 넣고 Enter를 누릅니다', 900);
    await h.type('input[placeholder*="찾고 싶은"]', SEED, { delay: 90 });
    await h.page.keyboard.press('Enter');
    await h.sleep(1600);
    await h.overlay();

    await h.cap('연관 키워드마다 <b>검색량 · 경쟁강도 · 기회점수</b>가 나옵니다. 검색량은 많고 경쟁은 적은 쪽이 좋습니다');
    await h.scroll('table', { after: 700 });
    await h.spot('tbody tr:nth-child(2)', 2600, 6).catch(async () => { await h.sleep(2600); });

    await h.cap('키워드를 골랐으면 <b>쿠팡 분석</b>을 누릅니다. 내 크롬으로 쿠팡 검색 결과를 읽어 몇 초면 끝납니다');
    await h.click('tbody tr:nth-child(2) button:has-text("쿠팡 분석")', { after: 2000 });
    await h.sleep(600);

    await h.cap('상품은 <b>실제 쿠팡 순위대로</b> 나옵니다. 이제 [데이터 가져오기]로 경쟁 상품의 판매 데이터를 받습니다');
    await h.scroll('button:has-text("데이터 가져오기")', { after: 800, offset: 220 });
    await h.click('button:has-text("데이터 가져오기")', { after: 2600 });

    await h.cap('상품마다 최근 28일 <b>클릭수 · 판매량 · 전환율 · 월 매출</b>이 채워집니다');
    await h.spot('table >> nth=-1', 2800, 4).catch(async () => { await h.sleep(2800); });

    await h.cap('<b>랭킹</b> 보기로 바꾸면 Top 경쟁상품과 검색 · 광고 비중을 한 화면에서 봅니다');
    await h.click('button:has-text("랭킹")', { after: 1500 });
    await h.sleep(1800);
    await h.click('button:has-text("표")', { after: 900 }).catch(() => {});

    await h.cap('마음에 드는 상품의 <b>1688 찾기</b>를 누릅니다. 사진의 돋보기를 눌러도 같습니다');
    await h.click('button:has-text("1688 찾기")', { after: 3200 });

    await h.cap('그 사진과 <b>같은 · 비슷한 상품</b>이 여러 업체 것으로 나옵니다. 위안 가격과 원화 환산, 한국어 상품명이 함께 보입니다');
    await h.sleep(3000);
    await h.click('button:has-text("가격 낮은 순")', { after: 1200 }).catch(() => {});
    await h.sleep(900);

    await h.cap('<b>원가로 넣고 마진 보기</b>를 누르면 그 가격으로 마진 계산이 바로 열립니다');
    await h.click('button:has-text("원가로 넣고 마진 보기")', { after: 2200 });
    await h.sleep(2200);

    await h.cap('막히는 것이 있으면 화면 위 <b>사용 방법</b> 버튼으로 이 안내를 다시 볼 수 있습니다');
    await h.sleep(2400);
  },
});
