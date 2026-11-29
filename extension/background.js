// 쇼크트리AI — 백그라운드.
// 1) 윙 쿠키가 있으면 여기서 바로 윙 검색을 부른다 (탭을 열 필요 없음).
// 2) 윙이 이 방식의 요청을 받아 주지 않으면(로그인 화면으로 돌리거나 거절),
//    열려 있는 윙 탭(없으면 뒤에서 하나 열어)에 같은 코드를 넣어 돌린다.
importScripts('wingSearch.js', 'adCollect.js', 'wingInsight.js', 'siteRead.js');

const WING = 'https://wing.coupang.com';
const SHOP = 'https://www.coupang.com';

async function wingCookie(name) {
  try { const c = await chrome.cookies.get({ url: WING, name }); return c ? c.value : ''; } catch { return ''; }
}

async function hasWingSession() {
  try { const all = await chrome.cookies.getAll({ domain: 'coupang.com' }); return all.length > 0; } catch { return false; }
}

async function runInWingTab(items) {
  let tabs = await chrome.tabs.query({ url: WING + '/*' });
  let tab = tabs.find(t => t.status === 'complete') || tabs[0];
  let opened = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url: WING + '/', active: false });
    opened = true;
    await new Promise(resolve => {
      const done = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
      chrome.tabs.onUpdated.addListener(done);
      setTimeout(resolve, 20000);
    });
  }
  try {
    const t = await chrome.tabs.get(tab.id);
    if (!t.url || !t.url.startsWith(WING)) return { rows: [], missed: 0, stopped: 'login' };
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: 'MAIN', func: hoonproWingSearchAll, args: [items, '', '', null],
    });
    return res && res.result ? res.result : { rows: [], missed: 0, stopped: 'endpoint' };
  } finally {
    if (opened) { try { await chrome.tabs.remove(tab.id); } catch { /* 무시 */ } }
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'wing-stats') return;
  port.onMessage.addListener(async msg => {
    const items = Array.isArray(msg.items) ? msg.items.slice(0, 60) : [];
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    if (items.length === 0) return send({ kind: 'error', message: '조회할 상품이 없습니다.' });
    if (!(await hasWingSession())) return send({ kind: 'error', message: '쿠팡 윙에 로그인돼 있지 않습니다. 같은 브라우저에서 wing.coupang.com에 로그인한 뒤 다시 눌러주세요.' });

    // 찾은 줄은 열 개쯤 모일 때마다 먼저 넘긴다 — 화면이 다 끝나기를 기다리지 않고 채운다
    self.__hoonproProgress = (i, total, found, fresh) => { send({ kind: 'progress', done: i, total, found }); if (fresh && fresh.length) send({ kind: 'rows', rows: fresh }); };
    send({ kind: 'progress', done: 0, total: items.length, found: 0, mode: 'direct' });
    let result = await hoonproWingSearchAll(items, WING, await wingCookie('XSRF-TOKEN'), '__hoonproProgress');

    // 직접 호출이 처음부터 막혔으면 윙 탭 안에서 다시 시도
    if (result.rows.length === 0 && result.stopped) {
      send({ kind: 'progress', done: 0, total: items.length, found: 0, mode: 'tab' });
      result = await runInWingTab(items);
    }
    if (result.stopped === 'login') return send({ kind: 'error', message: '윙 로그인이 풀려 있습니다. wing.coupang.com에 다시 로그인한 뒤 눌러주세요.' });
    if (result.rows.length === 0 && result.stopped === 'blocked') return send({ kind: 'error', message: `윙이 요청을 거절했습니다 (HTTP ${result.status}). 로그인이 풀렸거나 일시 차단입니다. 잠시 뒤 다시 시도해 주세요.` });
    if (result.rows.length === 0 && result.stopped) return send({ kind: 'error', message: `윙 검색이 응답하지 않습니다 (HTTP ${result.status ?? '?'}). 쿠팡이 화면을 바꿨을 수 있습니다.` });
    send({ kind: 'done', rows: result.rows, missed: result.missed, partial: Boolean(result.stopped) });
  });
});

// ── 광고센터 광고비 보고서 ──
const ADS = 'https://advertising.coupang.com';

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ad-report') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const days = [30, 90, 180, 365].includes(Number(msg.days)) ? Number(msg.days) : 30;
    let tabs = await chrome.tabs.query({ url: ADS + '/*' });
    let tab = tabs.find(t => t.status === 'complete') || tabs[0];
    let opened = false;
    try {
      if (!tab) {
        send({ kind: 'progress', step: '광고센터를 여는 중' });
        tab = await chrome.tabs.create({ url: ADS + '/', active: false });
        opened = true;
        await new Promise(resolve => {
          const done = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
          chrome.tabs.onUpdated.addListener(done);
          setTimeout(resolve, 25000);
        });
        await new Promise(r => setTimeout(r, 1500)); // 로그인 화면으로 튕기는지 볼 시간
      }
      const t = await chrome.tabs.get(tab.id);
      if (!t.url || !t.url.startsWith(ADS)) return send({ kind: 'error', message: '광고센터에 로그인돼 있지 않습니다. 같은 크롬에서 advertising.coupang.com에 로그인한 뒤 다시 눌러주세요.' });
      send({ kind: 'progress', step: '광고센터에서 보고서를 만드는 중 (최대 3분)' });
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: hoonproAdCollect, args: [days] });
      const r = res && res.result;
      if (!r) return send({ kind: 'error', message: '광고센터에서 응답을 받지 못했습니다.' });
      if (r.error) return send({ kind: 'error', message: r.error });
      send({ kind: 'done', ...r });
    } catch (e) {
      send({ kind: 'error', message: '광고센터 작업 중 오류: ' + (e && e.message ? e.message : String(e)) });
    } finally {
      if (opened && tab) { try { await chrome.tabs.remove(tab.id); } catch { /* 무시 */ } }
    }
  });
});

// ── 연결 상태 (화면 위 표시등용) ──
// 초록 = 지금 이 크롬에 그 화면이 열려 있고 로그인돼 있다. 탭을 닫으면 회색이다.
// 로그인이 남아 있는지만 보면 화면을 꺼 둔 채로도 초록이라 헷갈린다. 로그인 화면은
// 다른 주소(xauth 등)로 넘어가므로, 탭의 주소가 그 사이트 안에 있으면 로그인된 것이다.
async function openAndLoggedIn(base) {
  try {
    const tabs = await chrome.tabs.query({ url: base + '/*' });
    return tabs.some(t => { try { const u = new URL(t.url); return u.origin === base && !/login|signin|sso/i.test(u.pathname); } catch { return false; } });
  } catch { return false; }
}
let statusCache = { at: 0, value: null };
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'status') return;
  (async () => {
    if (!statusCache.value || Date.now() - statusCache.at > 2000) {
      const [wing, ads, shop] = await Promise.all([openAndLoggedIn(WING), openAndLoggedIn(ADS), openAndLoggedIn(SHOP)]);
      statusCache = { at: Date.now(), value: { wing, ads, shop } };
    }
    sendResponse(statusCache.value);
  })();
  return true; // 비동기로 답한다
});

// ── 쿠팡 검색 결과 (소싱AI '쿠팡 분석') ──
// 서버가 대신 읽으면 쿠팡이 자주 막고 느리다. 판매자 본인의 크롬으로 검색 화면을 읽어
// 그대로 넘긴다. 바로 읽기가 안 되면 뒤에서 탭을 잠깐 열어 읽고 닫는다.
const looksLikeSearch = html => typeof html === 'string' && html.length >= 20000 && /\/vp\/products\/\d+/.test(html);

const waitLoaded = (tabId, ms) => new Promise(resolve => {
  const done = (id, info) => { if (id === tabId && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
  chrome.tabs.onUpdated.addListener(done);
  setTimeout(() => { chrome.tabs.onUpdated.removeListener(done); resolve(); }, ms);
});

// 쿠팡 탭 하나를 찾는다. 없으면 뒤에서 쿠팡 첫 화면을 하나 열어 두고 그대로 둔다 (다음에도 쓴다).
// 창을 띄웠다 닫는 대신, 열려 있는 쿠팡 화면 안에서 조용히 읽기 위해서다 — 사용자의 화면은 바뀌지 않는다.
async function shopTab(why) {
  const tabs = await chrome.tabs.query({ url: SHOP + '/*' });
  let tab = tabs.find(t => t.status === 'complete') || tabs[0];
  if (tab) return tab.id;
  why.push('opened');
  tab = await chrome.tabs.create({ url: SHOP + '/', active: false });
  await waitLoaded(tab.id, 15000);
  await new Promise(r => setTimeout(r, 1500));
  return tab.id;
}
// 쿠팡 탭 안에서 같은 사이트 주소들을 읽는다. 그 화면이 보내는 요청이라 쿠키·출처가 사람이 쓸 때와 같다.
async function fetchInShop(tabId, urls, referrer) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', args: [urls, referrer || ''],
    func: async (list, ref) => {
      const out = [];
      for (const u of list) {
        try {
          const opt = { credentials: 'include', headers: { accept: 'text/html,application/json,text/plain,*/*' } };
          if (ref) opt.referrer = ref;
          const r = await fetch(u, opt);
          const t = await r.text();
          out.push({ status: r.status, text: t });
        } catch (e) { out.push({ status: 0, text: '' }); }
      }
      return out;
    },
  });
  return (res && res.result) || [];
}
const isBlockPage = r => r.status === 403 || /사용권한이 없습니다|Access Denied/i.test(String(r.text || '').slice(0, 20000));

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coupang-search') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const keyword = String(msg.keyword || '').trim().slice(0, 100);
    if (!keyword) return send({ kind: 'error', message: '검색어가 없습니다.', reason: 'nokeyword' });
    // 사람이 검색창에 쳤을 때 열리는 주소 그대로. 정렬·개수(&sorter=…&listSize=60)를 붙인 주소는
    // 쿠팡이 403으로 거절했다 — 서버 수집에서 같은 시각 이 모양만 통하는 것을 확인했다.
    // 2쪽부터는 사람이 아래쪽 번호를 눌렀을 때처럼 쪽 번호만 붙인다 (1.3.8부터, 최대 5쪽)
    const page = Math.min(5, Math.max(1, Math.round(Number(msg.page) || 1)));
    const url = SHOP + '/np/search?component=&q=' + encodeURIComponent(keyword) + '&channel=user' + (page > 1 ? '&page=' + page : '');
    // 왜 못 읽었는지 짧게 남긴다 (상태·길이만, 화면 내용은 남기지 않는다) — 고칠 수 있게
    const why = [];
    try {
      const tabId = await shopTab(why);
      // 뒤쪽은 앞쪽 검색 화면에서 넘어온 것처럼 출처를 밝힌다
      const [r] = await fetchInShop(tabId, [url], page > 1 ? SHOP + '/np/search?component=&q=' + encodeURIComponent(keyword) + '&channel=user' : undefined);
      if (!r) return send({ kind: 'error', reason: why.concat('noresult').join(',') });
      // 쿠팡이 막았으면 더 두드리지 않는다 — 다시 부를수록 차단이 길어진다
      if (isBlockPage(r)) return send({ kind: 'error', reason: why.concat('blocked:' + r.status).join(',') });
      if (!looksLikeSearch(r.text)) return send({ kind: 'error', reason: why.concat('intab:' + r.status + ' len=' + String(r.text || '').length).join(',') });
      send({ kind: 'done', html: r.text, mode: 'intab', page, reason: why.join(',') });
    } catch (e) {
      send({ kind: 'error', message: '쿠팡 검색 중 오류', reason: why.concat('err:' + String((e && e.message) || e).slice(0, 80)).join(',') });
    }
  });
});

// ── 쿠팡 리뷰 (리뷰 분석) ──
// 쇼크트리 서버가 알려준 리뷰 주소들을 판매자 크롬으로 읽어 응답 원문(JSON 문자열)을 그대로 넘긴다.
// 바로 읽기가 안 되면 그 상품 페이지를 뒤에서 잠깐 열어 그 안에서 읽는다 (쿠팡은 상품 페이지에서 온 요청만 받는 때가 있다).
const isReviewUrl = u => typeof u === 'string' && u.startsWith(SHOP + '/next-api/review?');
const looksLikeReviews = t => typeof t === 'string' && t.length > 100 && /^\s*[\[{]/.test(t);

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coupang-reviews') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const urls = (Array.isArray(msg.urls) ? msg.urls : []).filter(isReviewUrl).slice(0, 6);
    const referer = typeof msg.referer === 'string' && msg.referer.startsWith(SHOP + '/vp/products/') ? msg.referer : '';
    if (urls.length === 0) return send({ kind: 'error', reason: 'nourls' });
    const why = [];
    try {
      // 열려 있는 쿠팡 탭 안에서 읽는다. 리뷰 주소는 상품 화면에서 온 요청만 받는 때가 있어 출처를 상품 주소로 밝힌다
      const mode = 'intab';
      const tabId = await shopTab(why);
      const got = await fetchInShop(tabId, urls, referer);
      if (got.some(isBlockPage)) return send({ kind: 'error', reason: why.concat('blocked').join(',') });
      const pages = got.map(r => r.text).filter(looksLikeReviews);
      if (pages.length === 0) why.push('intab:' + got.map(r => r.status + '/' + String(r.text || '').length).join(' ').slice(0, 60));
      if (pages.length === 0) return send({ kind: 'error', reason: why.join(',') || 'empty' });
      send({ kind: 'done', pages, mode, reason: why.join(',') });
    } catch (e) {
      send({ kind: 'error', reason: why.concat('err:' + String((e && e.message) || e).slice(0, 80)).join(',') });
    }
  });
});

// ── 윙 판매분석 파일 (정산의 로켓그로스 취소 반영) ──
// 윙 비즈니스 인사이트를 열고 가로채기 코드를 넣는다. 판매자가 날짜를 고르고 [다운로드]를
// 누르면 그 파일을 받아 쇼크트리로 넘긴다. 화면이 새로 열리면 코드를 다시 넣는다.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'wing-insight') return;
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  port.onMessage.addListener(async () => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const back = port.sender && port.sender.tab ? port.sender.tab.id : null;
    try {
      const tabs = await chrome.tabs.query({ url: WING + '/*' });
      let tab = tabs.find(t => t.url && t.url.indexOf('/business-insight') >= 0);
      if (tab) await chrome.tabs.update(tab.id, { active: true });
      else tab = await chrome.tabs.create({ url: WING + '/tenants/business-insight/sales-analysis', active: true });
      send({ kind: 'progress', step: '윙 화면에서 날짜를 고르고 [다운로드]를 눌러주세요 (3분 안에)' });
      const until = Date.now() + 180000;
      let last = null;
      while (alive && Date.now() < until) {
        await new Promise(r => setTimeout(r, 1500));
        let t;
        try { t = await chrome.tabs.get(tab.id); } catch { return send({ kind: 'error', message: '윙 탭이 닫혔습니다. 다시 눌러주세요.' }); }
        if (!t.url || !t.url.startsWith(WING)) { send({ kind: 'progress', step: '윙에 로그인해 주세요. 로그인하면 이어서 진행합니다.' }); continue; }
        if (t.status !== 'complete') continue;
        try {
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: hoonproWingInsightHook });
          const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => window.__hpInsight || null });
          last = res && res.result;
        } catch { continue; }
        if (last && last.file) {
          if (back != null) { try { await chrome.tabs.update(back, { active: true }); } catch { /* 탭이 없으면 그대로 둔다 */ } }
          return send({ kind: 'done', base64: last.file, url: last.url, contentType: last.ctype, requests: last.requests || [] });
        }
      }
      if (alive) send({ kind: 'error', message: '3분 안에 파일을 받지 못했습니다. 윙 판매분석에서 [다운로드]를 눌렀는지 확인하고 다시 눌러주세요.', requests: (last && last.requests) || [] });
    } catch (e) {
      send({ kind: 'error', message: '윙 판매분석 작업 중 오류: ' + (e && e.message ? e.message : String(e)) });
    }
  });
});

// ── 쿠팡 자동완성 (태그AI) ──
let acTemplate = null; // 알아낸 자동완성 주소 ({K} 자리에 검색어). 서비스 워커가 살아 있는 동안 기억한다

// 쿠팡 탭 안에서 돈다. 검색창에 글자를 넣고, 그 직후 화면이 부른 주소 가운데 그 글자가 든 것을 찾는다.
// 값은 돌려주지 않고 주소 틀만 돌려준다. 못 찾으면 무엇을 봤는지(경로만) 적어 준다.
async function hoonproFindAutocomplete(keyword) {
  var input = document.querySelector('input[name="q"], #headerSearchKeyword, input[type="search"], input[placeholder*="검색"], input[title*="검색"]');
  if (!input) return { why: 'noinput at=' + location.pathname.slice(0, 30) };
  var enc = encodeURIComponent(keyword), plus = enc.replace(/%20/g, '+');
  var before = performance.getEntriesByType('resource').length;
  var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  var type = function (v) {
    input.focus(); setter.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: v.slice(-1) || 'Backspace' }));
  };
  type(keyword);
  var hit = null, seen = [];
  for (var i = 0; i < 16 && !hit; i++) {
    await new Promise(function (r) { setTimeout(r, 300); });
    var list = performance.getEntriesByType('resource').slice(before);
    seen = list.map(function (e) { try { return new URL(e.name).pathname.slice(0, 50); } catch (x) { return ''; } });
    for (var j = 0; j < list.length; j++) {
      var n = list[j].name;
      if (n.indexOf(enc) >= 0) { hit = n.split(enc).join('{K}'); break; }
      if (n.indexOf(plus) >= 0) { hit = n.split(plus).join('{K}'); break; }
    }
  }
  type(''); input.blur();
  if (!hit) return { why: 'nohit new=' + seen.length + ' ' + seen.slice(0, 4).join('|') };
  try { if (new URL(hit.replace('{K}', 'x')).origin !== location.origin) return { why: 'offsite ' + new URL(hit.replace('{K}', 'x')).host }; } catch (e) { return { why: 'badurl' }; }
  return { template: hit };
}

// 쿠팡 검색창에 글자를 칠 때 뜨는 추천 검색어를, 열려 있는 쿠팡 탭 안에서 읽는다.
// 자동완성 주소는 쿠팡이 바꾼 적이 있어 후보를 차례로 두드려 보고, 통하는 것을 나머지에 쓴다.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coupang-autocomplete') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const keywords = (Array.isArray(msg.keywords) ? msg.keywords : []).map(k => String(k || '').trim().slice(0, 40)).filter(Boolean).slice(0, 14);
    if (keywords.length === 0) return send({ kind: 'error', reason: 'nokeywords' });
    const usable = r => r && r.status === 200 && /^\s*([\[{]|[\w$.]+\s*\()/.test(String(r.text || '')) && String(r.text).length > 20;
    const why = [];
    try {
      const tabId = await shopTab(why);
      // 자동완성 주소를 쿠팡 화면에서 직접 알아낸다. 주소를 짐작해 두드리면 쿠팡이 바꿀 때마다 깨진다
      // (짐작한 세 주소가 전부 404였다). 검색창에 글자를 넣어 쿠팡 화면이 스스로 부르는 주소를 보고 따라 쓴다.
      if (!acTemplate) {
        const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args: [keywords[0]], func: hoonproFindAutocomplete });
        const found = res && res.result;
        if (found && found.template) acTemplate = found.template;
        else return send({ kind: 'error', reason: why.concat('find:' + String((found && found.why) || 'none').slice(0, 200)).join(',') });
      }
      const urlOf = k => acTemplate.split('{K}').join(encodeURIComponent(k));
      const items = []; const ep = 'auto';
      for (let i = 0; i < keywords.length; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 250 + Math.floor(Math.random() * 200)));
        const [r] = await fetchInShop(tabId, [urlOf(keywords[i])]);
        if (r && isBlockPage(r)) { why.push('blocked:' + r.status); break; }
        if (usable(r)) items.push({ keyword: keywords[i], text: String(r.text).slice(0, 20000) });
        else if (i === 0) { why.push('first:' + (r ? r.status + '/' + String(r.text || '').length : 'none')); acTemplate = null; break; }
      }
      if (items.length === 0) return send({ kind: 'error', reason: why.join(',') || 'empty' });
      send({ kind: 'done', items, ep, reason: why.join(',') });
    } catch (e) {
      send({ kind: 'error', reason: why.concat('err:' + String((e && e.message) || e).slice(0, 80)).join(',') });
    }
  });
});

// ── 1688 연결 진단 ──
// "대표 이미지로 1688 유사 상품 찾기"를 만들려면 1688 화면이 이미지 검색 때 어떤 주소를 부르는지 알아야 한다.
// 진단을 켠 3분 동안만 1688 화면에 기록기를 넣고, 사람이 이미지 검색을 한 번 하면 그때 오간 요청의
// 주소·항목 이름·응답의 생김새만 모아 돌려준다. 값(쿠키·토큰·이미지·상품 내용)은 모으지 않는다.
const ALI_MATCH = ['https://*.1688.com/*'];
let aliRecs = null;
let aliItems = null; // 이미지 검색을 맡긴 동안 aliResults.js가 찾은 상품 목록
// 이미지 검색 화면에서 온 목록만 받는다 — 1688 첫 화면의 추천 상품(사진과 관계없는 것)을 결과로 잘못 읽은 적이 있다
const ALI_SEARCH_PAGE = /image-search|youyuan/i;
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'ali-rec' && aliRecs && aliRecs.length < 120 && msg.rec) aliRecs.push(msg.rec);
  if (msg && msg.type === 'ali-items' && aliItems && Array.isArray(msg.items) && msg.items.length > aliItems.length
    && sender && sender.tab && ALI_SEARCH_PAGE.test(sender.tab.url || '')) aliItems = msg.items.slice(0, 60);
});
async function aliUnregister() {
  try { await chrome.scripting.unregisterContentScripts({ ids: ['hp-ali-probe', 'hp-ali-relay', 'hp-ali-results'] }); } catch { /* 넣은 적이 없다 */ }
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ali-probe') return;
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  port.onMessage.addListener(async () => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const back = port.sender && port.sender.tab ? port.sender.tab.id : null;
    try {
      await aliUnregister();
      aliRecs = [];
      await chrome.scripting.registerContentScripts([
        { id: 'hp-ali-relay', matches: ALI_MATCH, js: ['aliRelay.js'], runAt: 'document_start', allFrames: true },
        { id: 'hp-ali-probe', matches: ALI_MATCH, js: ['aliProbe.js'], runAt: 'document_start', world: 'MAIN', allFrames: true },
      ]);
      const tab = await chrome.tabs.create({ url: 'https://www.1688.com/', active: true });
      send({ kind: 'progress', step: '1688 화면에서 검색창의 카메라 버튼으로 상품 사진을 올려 이미지 검색을 한 번 해 주세요 (3분 안에)' });
      const until = Date.now() + 180000;
      let resultAt = 0;
      while (alive && Date.now() < until) {
        await new Promise(r => setTimeout(r, 1500));
        // 이미지 검색 결과로 보이는 요청이 잡히고 12초가 지나면 끝낸다 (뒤따르는 요청까지 담으려고)
        if (!resultAt && aliRecs.some(r => /image/i.test(r.u + r.q) && /search|offer|youyuan/i.test(r.u + r.q))) resultAt = Date.now();
        if (resultAt && Date.now() - resultAt > 12000) break;
        send({ kind: 'progress', step: resultAt ? '이미지 검색을 확인했습니다. 마무리하는 중…' : '1688에서 이미지 검색을 기다리는 중… (기록 ' + aliRecs.length + '건)' });
      }
      const requests = aliRecs.slice();
      aliRecs = null;
      await aliUnregister();
      if (back != null) { try { await chrome.tabs.update(back, { active: true }); } catch { /* 탭이 없으면 그대로 둔다 */ } }
      void tab;
      send({ kind: 'done', requests, found: Boolean(resultAt) });
    } catch (e) {
      aliRecs = null;
      await aliUnregister();
      send({ kind: 'error', message: '1688 진단 중 오류: ' + (e && e.message ? e.message : String(e)) });
    }
  });
});

// ── 1688 이미지 검색 (소싱AI 돋보기) ──
// 상품 사진으로 1688에서 같은·비슷한 상품을 찾는다. 중계 서버 없이 판매자 크롬으로 1688에 직접 묻는다.
//  1) 사진 주소를 붙인 1688 이미지 검색 화면을 뒤쪽 탭으로 연다
//  2) 결과가 안 나오면 사진을 내려받아 1688 화면의 사진 올리기 칸에 넣는다 (사람이 카메라 버튼으로 올리는 것과 같다)
// 화면이 받은 응답에서 상품 목록을 읽고(aliResults.js), 못 읽으면 화면에 그려진 상품 카드를 읽는다.
// 로그인·확인(슬라이드) 화면이 뜨면 그 탭을 앞으로 내고 사람에게 맡긴다 — 자동으로 넘기지 않는다.
const ALI_BLOCK = /login\.(1688|taobao)\.com|\/punish|sec\.1688\.com|\/_____tmd_____|member\/signin/i;

// 1688 화면 안에서 돈다: 그려진 상품 카드를 읽는다 (응답에서 못 읽었을 때)
function hoonproAliScrape() {
  var out = [], seen = {};
  var links = document.querySelectorAll('a[href*="detail.1688.com/offer/"], a[href*="offerId="], [data-offerid], [data-offer-id]');
  for (var i = 0; i < links.length && out.length < 60; i++) {
    var el = links[i], href = el.getAttribute('href') || '';
    var m = href.match(/offer\/(\d{6,})\.html/) || href.match(/offerId=(\d{6,})/);
    var id = m ? m[1] : (el.getAttribute('data-offerid') || el.getAttribute('data-offer-id') || '');
    if (!/^\d{6,}$/.test(id) || seen[id]) continue;
    var card = el;
    for (var up = 0; up < 6 && card.parentElement; up++) { if (card.querySelector('img') && /[¥￥]|\d+\.\d{2}/.test(card.textContent || '')) break; card = card.parentElement; }
    var img = card.querySelector('img');
    var src = img ? (img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '') : '';
    if (!src) continue;
    var text = (card.textContent || '').replace(/\s+/g, ' ');
    var pm = text.match(/[¥￥]\s*(\d+(?:\.\d+)?)/) || text.match(/(\d+\.\d{2})/);
    // 상품명은 이름에 title이 든 칸에서 읽는다 (링크의 title 속성은 채팅 안내 문구인 때가 있다)
    var tEl = card.querySelector('[class*="title"], [class*="Title"], [class*="subject"]');
    var title = ((tEl && tEl.textContent) || img.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
    if (/点此可以直接和卖家交流/.test(title)) title = '';
    seen[id] = 1;
    out.push({ id: id, title: title.slice(0, 120), image: src.replace(/^\/\//, 'https://').slice(0, 400), price: pm ? pm[1] : '', company: '', sold: '', moq: '', location: '' });
  }
  return { items: out, at: location.host + location.pathname.slice(0, 40), inputs: document.querySelectorAll('input[type=file]').length };
}

// 1688 화면 안에서 돈다: 사진(base64)을 1688에 올리고 사진 번호(imageId)를 받는다.
// 1688 화면이 카메라 버튼으로 사진을 올릴 때 쓰는 것과 같은 창구(화면에 실려 있는 lib.mtop)를 쓴다 — 서명은 그 도구가 붙인다.
async function hoonproAliPutImage(b64) {
  var m = window.lib && window.lib.mtop;
  if (!m || typeof m.request !== 'function') return { id: '', why: 'nomtop' };
  var keys = function (o) { try { return Object.keys(o || {}).slice(0, 12).join('/'); } catch (e) { return ''; } };
  try {
    var r = await m.request({ api: 'mtop.1688.imageService.putImage', v: '1.0', type: 'POST', dataType: 'json', timeout: 20000, data: { imageBase64: b64, appName: 'searchImageUpload', appKey: 'pc_tusou' } });
    var d = (r && r.data) || {};
    var id = d.imageId || (d.data && d.data.imageId) || (d.result && d.result.imageId) || '';
    return { id: String(id || ''), why: id ? '' : 'noid:' + keys(d) + '>' + keys(d.data || d.result) };
  } catch (e) {
    var ret = e && e.ret ? String(e.ret).slice(0, 60) : String((e && e.message) || e).slice(0, 60);
    return { id: '', why: 'err:' + ret };
  }
}

// 1688 화면 안에서 돈다: 사진(base64)을 사진 올리기 칸에 넣는다
async function hoonproAliUpload(b64, mime) {
  var bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  var file = new File([bytes], 'image.' + (mime.indexOf('png') >= 0 ? 'png' : 'jpg'), { type: mime });
  var find = function () {
    var list = document.querySelectorAll('input[type=file]');
    for (var i = 0; i < list.length; i++) { var a = list[i].getAttribute('accept') || ''; if (!a || /image|jpg|png/i.test(a)) return list[i]; }
    return null;
  };
  var input = find();
  if (!input) {
    // 카메라 버튼을 눌러야 칸이 생기는 화면이 있다
    var cam = document.querySelector('[class*="image-search"], [class*="imageSearch"], [class*="img-search"], [class*="camera"], [class*="search-by-image"], [class*="image-upload"]');
    if (cam) { cam.click(); await new Promise(function (r) { setTimeout(r, 800); }); input = find(); }
  }
  if (!input) return 'noinput';
  var dt = new DataTransfer(); dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return 'ok';
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ali-image-search') return;
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const imageUrl = String(msg.imageUrl || '');
    if (!/^https:\/\/[^\s]+$/.test(imageUrl) || imageUrl.length > 600) return send({ kind: 'error', reason: 'badurl' });
    const why = [];
    let tab = null;
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const finish = async (m, keepTab) => {
      // 검색 응답의 생김새(jsonp-res)와 화면 주소를 앞에 둔다 — 고칠 때 가장 먼저 볼 것
      const all = aliRecs || [];
      const diag = all.filter(r => r.how === 'jsonp-res' || r.how === 'page').concat(all.filter(r => r.how !== 'jsonp-res' && r.how !== 'page')).slice(0, 40);
      aliRecs = null; aliItems = null;
      await aliUnregister();
      if (tab && !keepTab) { try { await chrome.tabs.remove(tab.id); } catch { /* 이미 닫혔다 */ } }
      send(Object.assign({ diag, reason: why.join(',') }, m));
    };
    // 결과를 기다린다: 응답에서 읽은 목록이 있으면 그것, 없으면 화면의 상품 카드. 막는 화면이면 'blocked'
    const collect = async ms => {
      const until = Date.now() + ms;
      let last = null, reloaded = false;
      while (alive && Date.now() < until) {
        await wait(1200);
        let t;
        try { t = await chrome.tabs.get(tab.id); } catch { return 'closed'; }
        if (ALI_BLOCK.test(t.url || '')) return 'blocked';
        if (aliItems && aliItems.length >= 3) { await wait(1500); return aliItems.slice(); }
        if (t.status !== 'complete' || !ALI_SEARCH_PAGE.test(t.url || '')) continue;
        try {
          const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: hoonproAliScrape });
          last = r && r.result;
          if (last && last.items.length >= 3) {
            // 화면에는 결과가 있는데 응답을 하나도 못 봤다 — 읽는 도구가 이 화면에 안 실린 것이다.
            // 응답에서 읽어야 가격·업체가 정확하므로 화면을 한 번 다시 불러 본다
            if (!reloaded && aliRecs && aliRecs.length === 0) { reloaded = true; why.push('reload'); try { await chrome.tabs.reload(tab.id); } catch { /* 탭이 없다 */ } await wait(1500); continue; }
            return last.items;
          }
        } catch { /* 화면이 넘어가는 중 */ }
      }
      if (last) why.push('dom0@' + last.at + ' inputs=' + last.inputs);
      return null;
    };
    try {
      await aliUnregister();
      aliRecs = []; aliItems = [];
      await chrome.scripting.registerContentScripts([
        { id: 'hp-ali-relay', matches: ALI_MATCH, js: ['aliRelay.js'], runAt: 'document_start', allFrames: false },
        { id: 'hp-ali-probe', matches: ALI_MATCH, js: ['aliProbe.js'], runAt: 'document_start', world: 'MAIN', allFrames: false },
        { id: 'hp-ali-results', matches: ALI_MATCH, js: ['aliResults.js'], runAt: 'document_start', world: 'MAIN', allFrames: false },
      ]);
      // 1) 사진 주소를 붙여 연다
      send({ kind: 'progress', step: '1688에서 사진으로 찾는 중…' });
      // 사진 주소를 붙여 여는 길은 쓰지 않는다 — 1688은 바깥 사이트의 사진 주소로는 찾아 주지 않는다 (오류와 0건, 2026-11 확인).
      // 이미지 검색 화면만 열어 두고 바로 사진을 올린다.
      tab = await chrome.tabs.create({ url: 'https://s.1688.com/youyuan/index.htm?tab=imageSearch', active: false });
      await waitLoaded(tab.id, 15000); await wait(1200);
      let got = null;
      let mode = 'address';
      try { const t0 = await chrome.tabs.get(tab.id); if (ALI_BLOCK.test(t0.url || '')) got = 'blocked'; } catch { got = 'closed'; }
      // 2) 안 되면 사진을 올린다
      if (got === null && alive) {
        mode = 'upload';
        let b64 = '', mime = 'image/jpeg';
        try {
          const res = await fetch(imageUrl, { credentials: 'omit' });
          mime = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
          const buf = new Uint8Array(await res.arrayBuffer());
          if (!res.ok || buf.length < 500 || buf.length > 8000000) throw new Error('img:' + res.status + '/' + buf.length);
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
          b64 = btoa(bin);
        } catch (e) { why.push('fetchimg:' + String((e && e.message) || e).slice(0, 40)); }
        if (b64) {
          aliItems = [];
          // 2-1) 1688에 사진을 올려 사진 번호를 받고, 그 번호로 이미지 검색 화면을 연다
          let put = { id: '', why: 'err' };
          try { const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: hoonproAliPutImage, args: [b64] }); put = (r && r.result) || put; } catch (e) { put = { id: '', why: 'exec:' + String((e && e.message) || e).slice(0, 40) }; }
          if (!put.id && /^(exec|nomtop)/.test(put.why)) {
            // 화면이 제대로 안 열렸다 — 이미지 검색 화면을 다시 열고 한 번 더 올린다
            why.push('put1=' + put.why);
            try {
              await chrome.tabs.update(tab.id, { url: 'https://s.1688.com/youyuan/index.htm?tab=imageSearch' });
              await waitLoaded(tab.id, 15000); await wait(2500);
              const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: hoonproAliPutImage, args: [b64] }); put = (r && r.result) || put;
            } catch (e) { put = { id: '', why: 'exec:' + String((e && e.message) || e).slice(0, 40) }; }
          }
          why.push('put=' + (put.id ? 'ok' : put.why));
          if (/^[\w-]{4,40}$/.test(put.id)) {
            await chrome.tabs.update(tab.id, { url: 'https://s.1688.com/youyuan/index.htm?tab=imageSearch&imageId=' + encodeURIComponent(put.id) });
            await wait(1500);
            got = await collect(20000);
            if (got === null) why.push('id0');
          }
          // 2-2) 그래도 없으면 화면의 사진 올리기 칸에 넣어 본다
          if (got === null && alive) {
            let up = 'err';
            try { const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: hoonproAliUpload, args: [b64, mime] }); up = r && r.result; } catch (e) { up = 'err:' + String((e && e.message) || e).slice(0, 40); }
            why.push('upload=' + up);
            if (up === 'ok') got = await collect(18000);
          }
        }
      }
      if (got === 'blocked') {
        // 로그인·확인 화면 — 사람이 풀 수 있게 그 탭을 앞으로 낸다
        try { await chrome.tabs.update(tab.id, { active: true }); } catch { /* 탭이 없다 */ }
        why.push('blocked');
        return finish({ kind: 'error', reason0: 'blocked', message: '1688이 로그인 또는 확인(슬라이드)을 요구합니다. 열린 1688 탭에서 풀어 준 뒤 다시 눌러 주세요.' }, true);
      }
      if (got === 'closed') return finish({ kind: 'error', message: '1688 탭이 닫혔습니다. 다시 눌러 주세요.' }, true);
      if (!got || got.length === 0) return finish({ kind: 'error', message: '1688에서 결과를 읽지 못했습니다.' }, false);
      return finish({ kind: 'done', items: got.slice(0, 40), mode }, false);
    } catch (e) {
      why.push('err:' + String((e && e.message) || e).slice(0, 80));
      return finish({ kind: 'error', message: '1688 검색 중 오류가 났습니다.' }, false);
    }
  });
});

// ── 윙 정산 진단 ──
// 사람이 윙에서 로켓그로스 정산·입출고비 화면을 여는 동안, 화면이 부른 요청의 주소·항목 이름·응답 생김새만 모은다
// (값은 모으지 않는다 — wingProbe.js). 쇼크트리 화면에서 [기록 끝내기]를 누르거나 10분이 지나면 끝난다.
const WING_PROBE_MATCH = ['https://wing.coupang.com/*', 'https://advertising.coupang.com/*'];
let wingRecs = null;
let wingSeen = {};
chrome.runtime.onMessage.addListener(msg => {
  if (!msg || msg.type !== 'wing-rec' || !wingRecs || wingRecs.length >= 300 || !msg.rec) return;
  // 같은 요청은 화면을 여러 번 열어도 두 번까지만 담는다 (누른 버튼·이름표는 그대로 담는다)
  const r = msg.rec;
  if (r.how === 'xhr' || r.how === 'fetch' || r.how === 'page') {
    const key = r.how + r.m + r.u + '|' + String(r.r || '').length + String(r.r || '').slice(0, 200);
    wingSeen[key] = (wingSeen[key] || 0) + 1;
    if (wingSeen[key] > 2) return;
  }
  wingRecs.push(r);
});
async function wingProbeUnregister() {
  try { await chrome.scripting.unregisterContentScripts({ ids: ['hp-wing-probe', 'hp-wing-relay'] }); } catch { /* 넣은 적이 없다 */ }
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'wing-probe') return;
  let alive = true, stop = false, started = false;
  port.onDisconnect.addListener(() => { alive = false; });
  port.onMessage.addListener(async msg => {
    if (msg && msg.stop) { stop = true; return; }
    if (started) return;
    started = true;
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const back = port.sender && port.sender.tab ? port.sender.tab.id : null;
    try {
      await wingProbeUnregister();
      wingRecs = []; wingSeen = {};
      await chrome.scripting.registerContentScripts([
        { id: 'hp-wing-relay', matches: WING_PROBE_MATCH, js: ['wingRelay.js'], runAt: 'document_start', allFrames: true, persistAcrossSessions: false },
        { id: 'hp-wing-probe', matches: WING_PROBE_MATCH, js: ['wingProbe.js'], runAt: 'document_start', world: 'MAIN', allFrames: true, persistAcrossSessions: false },
      ]);
      await chrome.tabs.create({ url: (msg && msg.site === 'ads' ? 'https://advertising.coupang.com' : 'https://wing.coupang.com') + '/', active: true });
      const until = Date.now() + 600000;
      while (alive && !stop && Date.now() < until) {
        await new Promise(r => setTimeout(r, 1500));
        send({ kind: 'progress', step: '윙에서 기록하는 중… (' + wingRecs.length + '건)', count: wingRecs.length });
      }
      const requests = wingRecs.slice();
      wingRecs = null;
      await wingProbeUnregister();
      if (back != null) { try { await chrome.tabs.update(back, { active: true }); } catch { /* 탭이 없으면 그대로 둔다 */ } }
      send({ kind: 'done', requests });
    } catch (e) {
      wingRecs = null;
      await wingProbeUnregister();
      send({ kind: 'error', message: '윙 진단 중 오류: ' + (e && e.message ? e.message : String(e)) });
    }
  });
});

// ── 범용 읽기 (윙 · 광고센터) ──
// 쇼크트리 화면이 준 읽기 주소들을 그 사이트 탭 안에서 차례로 읽어 돌려준다. 무엇을 읽어도 되는지는 siteRead.js가 정한다.
let siteReadAt = 0;
async function siteTab(base, why) {
  const ok = t => { try { const u = new URL(t.url); return u.origin === base && !/login|signin|sso|xauth/i.test(u.pathname); } catch { return false; } };
  const tabs = await chrome.tabs.query({ url: base + '/*' });
  let tab = tabs.find(t => t.status === 'complete' && ok(t)) || tabs.find(ok);
  if (tab) return tab.id;
  why.push('opened');
  tab = await chrome.tabs.create({ url: base + '/', active: false });
  await waitLoaded(tab.id, 20000);
  await new Promise(r => setTimeout(r, 1500));
  const t = await chrome.tabs.get(tab.id);
  return ok(t) ? tab.id : null;
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'site-read') return;
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const site = String(msg.site || '');
    const list = (Array.isArray(msg.requests) ? msg.requests : []).slice(0, 20);
    const why = [];
    try {
      // 쇼크트리 화면이 보낸 것만 받는다 (개발용 localhost 화면은 이 길을 쓰지 못한다)
      let from = '';
      try { from = new URL(port.sender.url).origin; } catch { /* 출처를 모른다 */ }
      if (!READ_ORIGINS.includes(from)) return send({ kind: 'error', reason: 'denied:origin', message: '읽을 수 없는 화면입니다.' });
      const checked = list.map(q => hoonproReadGuard(site, q && q.path, q && q.method, q && q.body));
      const bad = checked.find(c => c.deny);
      if (list.length === 0 || bad) return send({ kind: 'error', reason: 'denied:' + (bad ? bad.deny : 'empty'), message: '읽을 수 없는 주소입니다.' });
      // 서버가 서명한 요청만 읽는다 — 허용 목록은 서버에 있다
      for (const q of list) {
        if (!(await hoonproReadVerify(site, q.method, q.path, q.body || '', q.exp, q.sig))) return send({ kind: 'error', reason: 'denied:sign', message: '허용되지 않은 요청입니다.' });
      }
      if (!(await hoonproReadCount(site, checked.map(c => c.url)))) return send({ kind: 'error', reason: 'denied:daily', message: '오늘 읽을 수 있는 횟수를 넘었습니다. 내일 다시 해 주세요.' });
      const tabId = await siteTab(READ_SITES[site], why);
      if (tabId == null) return send({ kind: 'error', reason: 'login', message: (site === 'ads' ? '광고센터' : '쿠팡 윙') + '에 로그인돼 있지 않습니다. 같은 크롬에서 로그인한 뒤 다시 눌러주세요.' });
      const results = [];
      for (let i = 0; i < checked.length && alive; i++) {
        const gap = 700 - (Date.now() - siteReadAt);
        if (gap > 0) await new Promise(r => setTimeout(r, gap));
        siteReadAt = Date.now();
        const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: hoonproReadInPage, args: [checked[i].url, checked[i].method, (list[i] && list[i].body) || ''] });
        const got = (r && r.result) || { status: 0, error: 'noresult' };
        results.push(got);
        send({ kind: 'progress', done: i + 1, total: checked.length });
        // 로그인이 풀렸거나 막혔으면 더 두드리지 않는다
        if (got.login || got.status === 401 || got.status === 403 || got.status === 429) break;
      }
      send({ kind: 'done', results, reason: why.join(',') });
    } catch (e) {
      send({ kind: 'error', reason: why.concat('err:' + String((e && e.message) || e).slice(0, 80)).join(','), message: '읽는 중 오류가 났습니다.' });
    }
  });
});

// ── 쿠팡 상품 화면 읽기 (경쟁 상품 추적 · 상세 분석) ──
// 상품 화면 주소만 받는다. 열려 있는 쿠팡 탭 안에서 읽고, 막히면 더 두드리지 않는다.
const isProductUrl = u => typeof u === 'string' && /^https:\/\/www\.coupang\.com\/vp\/products\/\d+(\?[^#\s]{0,400})?$/.test(u);
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coupang-page') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const urls = (Array.isArray(msg.urls) ? msg.urls : []).filter(isProductUrl).slice(0, 3);
    if (urls.length === 0) return send({ kind: 'error', reason: 'nourls' });
    const why = [];
    try {
      const tabId = await shopTab(why);
      const pages = [];
      for (const u of urls) {
        const [r] = await fetchInShop(tabId, [u]);
        if (!r) { why.push('noresult'); break; }
        if (isBlockPage(r)) return send({ kind: 'error', reason: why.concat('blocked:' + r.status).join(','), pages });
        pages.push({ url: u, status: r.status, html: String(r.text || '').slice(0, 3000000) });
        if (urls.length > 1) await new Promise(res => setTimeout(res, 2500));
      }
      send({ kind: 'done', pages, reason: why.join(',') });
    } catch (e) {
      send({ kind: 'error', reason: why.concat('err:' + String((e && e.message) || e).slice(0, 80)).join(',') });
    }
  });
});

// ── 1688 상품 화면 읽기 (옵션별 가격 · 최소 주문 수량) ──
// 상품 번호 하나를 받아 그 상품 화면을 뒤쪽 탭으로 열고 화면 원문을 돌려준다. 로그인·확인 화면이면 그 탭을 앞으로 내고 사람에게 맡긴다.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ali-detail') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const id = String(msg.offerId || '');
    if (!/^\d{6,20}$/.test(id)) return send({ kind: 'error', reason: 'noid' });
    let tab = null;
    try {
      tab = await chrome.tabs.create({ url: 'https://detail.1688.com/offer/' + id + '.html', active: false });
      await waitLoaded(tab.id, 20000);
      await new Promise(r => setTimeout(r, 2000));
      const t = await chrome.tabs.get(tab.id);
      if (ALI_BLOCK.test(t.url || '')) {
        try { await chrome.tabs.update(tab.id, { active: true }); } catch { /* 탭이 없다 */ }
        tab = null;
        return send({ kind: 'error', reason: 'blocked', blocked: true, message: '1688이 로그인이나 확인을 요청했습니다. 열린 1688 탭에서 풀어 준 뒤 다시 눌러주세요.' });
      }
      const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => ({ html: document.documentElement.outerHTML.slice(0, 2500000), title: document.title.slice(0, 200) }) });
      const got = r && r.result;
      if (!got || !got.html) return send({ kind: 'error', reason: 'empty' });
      send({ kind: 'done', html: got.html, title: got.title });
    } catch (e) {
      send({ kind: 'error', reason: 'err:' + String((e && e.message) || e).slice(0, 80) });
    } finally {
      if (tab) { try { await chrome.tabs.remove(tab.id); } catch { /* 이미 닫혔다 */ } }
    }
  });
});
