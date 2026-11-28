// 쇼크트리AI — 백그라운드.
// 1) 윙 쿠키가 있으면 여기서 바로 윙 검색을 부른다 (탭을 열 필요 없음).
// 2) 윙이 이 방식의 요청을 받아 주지 않으면(로그인 화면으로 돌리거나 거절),
//    열려 있는 윙 탭(없으면 뒤에서 하나 열어)에 같은 코드를 넣어 돌린다.
importScripts('wingSearch.js', 'adCollect.js', 'wingInsight.js');

const WING = 'https://wing.coupang.com';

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

// ── 로그인 상태 (화면 위 표시등용) ──
// 첫 화면을 열어 보고 로그인 화면으로 돌려보내는지로 가린다. 로그인 화면은 다른
// 주소(xauth 등)라 요청이 실패하거나 주소가 바뀐다. 연달아 묻는 것만 막게 5초 동안 기억한다.
async function loggedIn(base) {
  try {
    const res = await fetch(base + '/', { credentials: 'include', redirect: 'follow', cache: 'no-store' });
    if (!res.ok) return false;
    const u = new URL(res.url);
    return u.origin === base && !/login|signin|sso|auth/i.test(u.pathname);
  } catch { return false; }
}
// 광고센터는 첫 화면이 다른 주소를 거쳐 돌아오는 경우가 있어 위 방법만으로는 놓친다.
// 열려 있는 광고센터 탭 → 첫 화면 → 보고서 API 순으로 하나라도 통하면 로그인으로 본다.
async function adsLoggedIn() {
  try {
    const tabs = await chrome.tabs.query({ url: ADS + '/*' });
    if (tabs.some(t => { try { return !/login|signin/i.test(new URL(t.url).pathname); } catch { return false; } })) return true;
  } catch { /* 다음 방법으로 */ }
  if (await loggedIn(ADS)) return true;
  try {
    const res = await fetch(ADS + '/marketing-reporting/v2/graphql', {
      method: 'POST', credentials: 'include', cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: '*/*' }, body: JSON.stringify({ query: '{__typename}' }),
    });
    // 로그인이 풀렸으면 401·403, 로그인돼 있으면 200(또는 질의 오류 400)
    return res.status === 200 || res.status === 400;
  } catch { return false; }
}
let statusCache = { at: 0, value: null };
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'status') return;
  (async () => {
    if (!statusCache.value || Date.now() - statusCache.at > 5000) {
      const [wing, ads] = await Promise.all([loggedIn(WING), adsLoggedIn()]);
      statusCache = { at: Date.now(), value: { wing, ads } };
    }
    sendResponse(statusCache.value);
  })();
  return true; // 비동기로 답한다
});

// ── 쿠팡 검색 결과 (소싱AI '쿠팡 분석') ──
// 서버가 대신 읽으면 쿠팡이 자주 막고 느리다. 판매자 본인의 크롬으로 검색 화면을 읽어
// 그대로 넘긴다. 바로 읽기가 안 되면 뒤에서 탭을 잠깐 열어 읽고 닫는다.
const SHOP = 'https://www.coupang.com';
const looksLikeSearch = html => typeof html === 'string' && html.length >= 20000 && /\/vp\/products\/\d+/.test(html);

async function searchInTab(url, why) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await new Promise(resolve => {
      const done = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
      chrome.tabs.onUpdated.addListener(done);
      setTimeout(resolve, 15000);
    });
    // 상품 목록이 늦게 그려지는 경우를 위해 몇 번 다시 읽는다
    let last = 'empty';
    for (let i = 0; i < 6; i++) {
      try {
        const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => document.documentElement.outerHTML });
        const html = res && res.result;
        if (looksLikeSearch(html)) return html;
        last = 'len=' + (typeof html === 'string' ? html.length : 'none');
      } catch (e) { last = 'script:' + String((e && e.message) || e).slice(0, 60); }
      await new Promise(r => setTimeout(r, 1000));
    }
    try { const t = await chrome.tabs.get(tab.id); last += ' at=' + new URL(t.url).pathname.slice(0, 30); } catch { /* 무시 */ }
    why.push('tab:' + last);
    return null;
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch { /* 이미 닫혔다 */ }
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'coupang-search') return;
  port.onMessage.addListener(async msg => {
    const send = m => { try { port.postMessage(m); } catch { /* 페이지가 닫혔다 */ } };
    const keyword = String(msg.keyword || '').trim().slice(0, 100);
    if (!keyword) return send({ kind: 'error', message: '검색어가 없습니다.', reason: 'nokeyword' });
    const url = SHOP + '/np/search?q=' + encodeURIComponent(keyword) + '&channel=user&sorter=scoreDesc&listSize=60';
    // 왜 못 읽었는지 짧게 남긴다 (주소·상태만, 화면 내용은 남기지 않는다) — 고칠 수 있게
    const why = [];
    try {
      let html = null;
      // 바로 읽기는 8초만 기다린다. 쿠팡이 대답 없이 붙들면 탭 방식까지 못 가고 시간이 다 간다
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(url, { credentials: 'include', cache: 'no-store', headers: { accept: 'text/html,application/xhtml+xml' }, signal: ctrl.signal });
        if (res.ok) { const t = await res.text(); if (looksLikeSearch(t)) html = t; else why.push('direct:len=' + t.length); }
        else why.push('direct:' + res.status);
      } catch (e) { why.push('direct:' + (e && e.name === 'AbortError' ? 'timeout' : 'fail')); }
      finally { clearTimeout(timer); }
      let mode = 'direct';
      if (!html) { mode = 'tab'; html = await searchInTab(url, why); }
      if (!html) return send({ kind: 'error', message: '쿠팡 검색 화면을 읽지 못했습니다.', reason: why.join(',') });
      send({ kind: 'done', html, mode, reason: why.join(',') });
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
    const getDirect = async u => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(u, { credentials: 'include', cache: 'no-store', headers: { accept: 'application/json, text/plain, */*' }, signal: ctrl.signal });
        if (!res.ok) { why.push('direct:' + res.status); return null; }
        const t = await res.text();
        if (!looksLikeReviews(t)) { why.push('direct:len=' + t.length); return null; }
        return t;
      } catch (e) { why.push('direct:' + (e && e.name === 'AbortError' ? 'timeout' : 'fail')); return null; }
      finally { clearTimeout(timer); }
    };
    try {
      // 첫 쪽이 되면 나머지도 같은 길로 한꺼번에
      const first = await getDirect(urls[0]);
      let pages = [], mode = 'direct';
      if (first) {
        const rest = await Promise.all(urls.slice(1).map(getDirect));
        pages = [first].concat(rest.filter(Boolean));
      } else if (referer) {
        mode = 'tab';
        const tab = await chrome.tabs.create({ url: referer, active: false });
        try {
          await new Promise(resolve => {
            const done = (id, info) => { if (id === tab.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
            chrome.tabs.onUpdated.addListener(done);
            setTimeout(resolve, 15000);
          });
          const [res] = await chrome.scripting.executeScript({
            target: { tabId: tab.id }, world: 'MAIN', args: [urls],
            func: async list => {
              const out = [];
              for (const u of list) {
                try {
                  const r = await fetch(u, { credentials: 'include', headers: { accept: 'application/json, text/plain, */*' } });
                  out.push(r.ok ? await r.text() : 'status:' + r.status);
                } catch (e) { out.push('fail'); }
              }
              return out;
            },
          });
          const got = (res && res.result) || [];
          pages = got.filter(looksLikeReviews);
          if (pages.length === 0) why.push('tab:' + got.map(t => String(t).slice(0, 12)).join('/').slice(0, 60));
        } finally {
          try { await chrome.tabs.remove(tab.id); } catch { /* 이미 닫혔다 */ }
        }
      }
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
