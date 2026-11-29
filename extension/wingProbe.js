// 윙 정산 진단 — 쿠팡 윙 화면 안에서 돈다 (진단을 켠 동안에만 넣는다).
// 사람이 윙에서 로켓그로스 정산·입출고비 화면을 여는 동안, 화면이 어떤 주소를 어떤 모양으로 불렀는지만 적는다.
// 값(쿠키·토큰·금액·상품명·주문번호·업체코드)은 적지 않는다 — 주소의 경로(긴 숫자는 #로 가림), 항목 이름,
// 자료형·길이, 응답의 생김새(키 이름)뿐이다. 이 기록으로 "입출고비 실제 청구액 가져오기"를 만든다.
(function () {
  if (window.__hpWingProbe) return;
  window.__hpWingProbe = true;
  // 값 그대로 적어도 되는 항목 (쪽 번호·정렬 같은 설정값). 나머지는 자료형과 길이만 적는다
  var PLAIN = /^(page|size|pageSize|pageNumber|pageNo|perPage|limit|offset|sort|sortBy|order|orderBy|type|unit|tab|locale|dateType|searchType|periodType|viewType|format|fileType)$/i;
  var mask = function (s) { return String(s).replace(/\d{5,}/g, '#').replace(/[0-9a-f]{8}-[0-9a-f-]{20,}/gi, '#').replace(/[^\x00-\x7F]+/g, '~'); };
  var ENUM_KEY = /(type|status|state|code|kind|mode|method|unit|locale|result|reason|category)$/i;
  var kind = function (v, k) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'arr' + v.length + (v.length ? '<' + kind(v[0]) + '>' : '');
    if (typeof v === 'string') {
      // 날짜는 값 대신 생김새만 (숫자를 d로 바꾼다) — 어떤 모양으로 보내야 하는지 알려고
      if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v)) return 'date<' + v.replace(/\d/g, 'd') + '>';
      // 대문자 낱말로만 된 짧은 값은 정해진 선택지 이름이다 (예: PAYMENT, WAREHOUSING_SHIPPING) — 사람·상품 정보가 아니라 그대로 적는다
      // (항목 이름이 type·status 같은 것일 때만 — 대문자로 된 상표·상품명이 섞여 들지 않게)
      if (k && ENUM_KEY.test(k) && /^[A-Z]{2,}(_[A-Z]+)*$/.test(v) && v.length <= 40) return 'enum<' + v + '>';
      return /^\d{8}$/.test(v) ? 'ymd8' : /^\d{10,13}$/.test(v) ? 'digits' + v.length : 's' + v.length;
    }
    if (typeof v === 'object') return 'obj';
    return typeof v;
  };
  var keyName = function (k) { k = String(k); return /^\d{4,}$/.test(k) ? '#' : k.length > 32 || /^eyJ/.test(k) ? 'k' + k.length : k; };
  var keysOf = function (o) {
    var out = [];
    try { Object.keys(o).slice(0, 30).forEach(function (k) { var v = o[k]; out.push(keyName(k) + ':' + (PLAIN.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).length <= 20 ? mask(v) : kind(v, k))); }); } catch (e) { /* 못 읽으면 비워 둔다 */ }
    return out.join(',');
  };
  var parseMaybe = function (s) { try { var j = JSON.parse(s); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } };
  var query = function (x) {
    var q = [];
    x.searchParams.forEach(function (v, k) {
      var inner = parseMaybe(v);
      q.push(keyName(k) + '=' + (inner ? '{' + keysOf(inner) + '}' : PLAIN.test(k) && v.length <= 20 ? mask(v) : kind(v, k)));
    });
    return q.slice(0, 30).join('&');
  };
  var bodyShape = function (b) {
    try {
      if (!b) return '';
      if (typeof FormData !== 'undefined' && b instanceof FormData) {
        var f = [];
        b.forEach(function (v, k) { f.push(keyName(k) + ':' + (typeof v === 'string' ? kind(v) : 'file')); });
        return 'form[' + f.slice(0, 25).join(',') + ']';
      }
      if (typeof Blob !== 'undefined' && b instanceof Blob) return 'blob(' + b.type + ')';
      if (typeof b === 'string') {
        var j = parseMaybe(b);
        if (j) {
          // 한 단계 안쪽까지 본다 (검색 조건이 안쪽 객체에 들어 있는 경우가 많다)
          var parts = [];
          Object.keys(j).slice(0, 30).forEach(function (k) { var v = j[k]; parts.push(keyName(k) + ':' + (v && typeof v === 'object' && !Array.isArray(v) ? '{' + keysOf(v) + '}' : PLAIN.test(k) && String(v).length <= 20 ? mask(v) : kind(v, k))); });
          return 'json{' + parts.join(',') + '}';
        }
        var p = new URLSearchParams(b), u = [];
        p.forEach(function (v, k) { u.push(keyName(k) + ':' + kind(v)); });
        return u.length ? 'urlenc[' + u.slice(0, 25).join(',') + ']' : 's' + b.length;
      }
      return typeof b;
    } catch (e) { return '?'; }
  };
  // 응답의 생김새 — 키 이름과 자료형만 (값 없음)
  var shape = function (text) {
    try {
      var j = JSON.parse(String(text || '').trim());
      var d = function (n, depth, k) {
        if (n === null) return 'null';
        if (Array.isArray(n)) return '[' + n.length + (n.length ? ':' + d(n[0], depth + 1, k) : '') + ']';
        if (typeof n === 'object') return depth > 5 ? '{}' : '{' + Object.keys(n).slice(0, 40).map(function (key) { return keyName(key) + ':' + d(n[key], depth + 1, key); }).join(',') + '}';
        return typeof n === 'string' ? kind(n, k) : typeof n;
      };
      return d(j, 0).slice(0, 2400);
    } catch (e) { return 'notjson:' + String(text || '').length; }
  };
  var seen = {};
  var send = function (rec) { try { window.postMessage({ hpWingRec: true, rec: rec }, location.origin); } catch (e) { /* 진단은 실패해도 화면은 계속 간다 */ } };
  var here = function () { return mask(location.pathname).slice(0, 80); };
  var record = function (how, method, url, status, ctype, body, text, extra) {
    try {
      var x = new URL(url, location.href);
      if (/\.(js|css|png|jpe?g|gif|webp|svg|woff2?|ttf|ico|map)$/i.test(x.pathname)) return;
      if (/log|track|beacon|sentry|analytics|gtm|pixel|rum|metric/i.test(x.host + x.pathname) && how !== 'link') return;
      // 정산과 상관없는 것들 — 보안 점검, 공통 틀, 첫 화면의 카드 (이것들이 기록 칸을 다 채웠다, 2026-11 첫 진단)
      if (how === 'xhr' || how === 'fetch') {
        if (/icg-in\.com$|^ljc\.|fullstory\.com$/i.test(x.host)) return;
        if (/^\/winglayout\/|\/home-?cards?\/|\/card\/|\/homecard\/|\/cards\/|nudg|\/graphql$/i.test(x.pathname)) return;
        if (/^(\/[A-Za-z0-9_-]{2,12}){6,}$/.test(x.pathname) && !/tenants|api/i.test(x.pathname)) return;
        if (location.pathname === '/') return;
      }
      var path = mask(x.pathname);
      var r = text == null ? (extra || '') : shape(text);
      // 같은 주소라도 응답의 생김새가 다르면 따로 담는다 (빈 목록 다음에 온 찬 목록을 놓치지 않게)
      var key = how + method + x.host + path + '|' + r.length + r.slice(0, 200);
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] > 1) return;
      send({ how: how, m: method, u: x.host + path, q: query(x), s: status, c: String(ctype || '').slice(0, 60), b: bodyShape(body), r: r, at: here() });
    } catch (e) { /* 위와 같다 */ }
  };

  var origFetch = window.fetch;
  if (origFetch) window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var method = (init && init.method) || (input && input.method) || 'GET';
    var body = init && init.body;
    return origFetch.apply(this, arguments).then(function (res) {
      try {
        var ct = res.headers.get('content-type') || '';
        var file = res.headers.get('content-disposition') ? 'file' : '';
        if (/json/i.test(ct)) res.clone().text().then(function (t) { record('fetch', method, url, res.status, ct, body, t.length < 4000000 ? t : null, file); }).catch(function () { record('fetch', method, url, res.status, ct, body, null, file); });
        else record('fetch', method, url, res.status, ct, body, null, file);
      } catch (e) { /* 기록 실패는 넘어간다 */ }
      return res;
    });
  };
  var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__hpW = { m: m, u: String(u) }; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    var x = this;
    x.addEventListener('loadend', function () {
      try {
        var info = x.__hpW || {}, ct = x.getResponseHeader('content-type') || '', t = null;
        var file = x.getResponseHeader('content-disposition') ? 'file' : '';
        if (/json/i.test(ct)) { try { if (x.responseType === '' || x.responseType === 'text') t = x.responseText; else if (x.responseType === 'json') t = JSON.stringify(x.response); } catch (e) { t = null; } }
        record('xhr', info.m || 'GET', info.u || '', x.status, ct, body, t && t.length < 4000000 ? t : null, file + (x.responseType ? ' rt=' + x.responseType : ''));
      } catch (e) { /* 위와 같다 */ }
    });
    return XS.apply(this, arguments);
  };
  // 파일 내려받기 — 링크를 누르거나 새 창을 여는 방식도 적는다 (주소의 경로와 항목 이름만)
  document.addEventListener('click', function (ev) {
    try {
      var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a) return;
      var href = a.getAttribute('href') || '';
      if (/^(javascript:|#|blob:|data:)/i.test(href)) { if (a.hasAttribute('download')) send({ how: 'link', m: 'GET', u: href.split(':')[0] + ':', q: '', s: 0, c: '', b: 'download-attr', r: '', at: here() }); return; }
      if (a.hasAttribute('download') || /download|excel|xlsx?|csv|export/i.test(href)) record('link', 'GET', href, 0, '', null, null, a.hasAttribute('download') ? 'download-attr' : '');
    } catch (e) { /* 위와 같다 */ }
  }, true);
  var WO = window.open;
  window.open = function (u) { try { if (u) record('open', 'GET', String(u), 0, '', null, null, ''); } catch (e) { /* 위와 같다 */ } return WO.apply(this, arguments); };
  document.addEventListener('submit', function (ev) {
    try { var f = ev.target; if (f && f.action) record('form', (f.method || 'GET').toUpperCase(), f.action, 0, '', new FormData(f), null, ''); } catch (e) { /* 위와 같다 */ }
  }, true);
  // 어떤 화면을 거쳤는지 (주소의 경로만) 와 그 안에 든 다른 화면(iframe)의 주소
  var lastPage = '';
  var page = function () {
    try {
      var x = new URL(location.href);
      var frames = [];
      document.querySelectorAll('iframe[src]').forEach(function (f) { try { var u = new URL(f.src, location.href); frames.push(u.host + mask(u.pathname).slice(0, 60)); } catch (e) { /* 주소가 아니다 */ } });
      var sig = x.pathname + '|' + frames.join(',');
      if (sig === lastPage) return;
      lastPage = sig;
      send({ how: 'page', m: window.top === window ? 'top' : 'frame', u: x.host + mask(x.pathname), q: query(x), s: 0, c: '', b: frames.length ? 'frames=' + frames.slice(0, 6).join(' ') : '', r: '', at: mask(x.hash).slice(0, 60) });
      setTimeout(labels, 2500);
    } catch (e) { /* 위와 같다 */ }
  };
  // 화면의 이름표만 적는다 — 표 머리글, 버튼·탭 이름, 화면에 박혀 온 자료의 키 이름. 표 안의 값은 적지 않는다.
  var lastLabels = '';
  var label = function (el) { return (el.textContent || '').replace(/\s+/g, ' ').trim(); };
  var noValue = function (t) { return t.length >= 1 && t.length <= 24 && !/\d{3,}/.test(t); };
  function labels() {
    try {
      if (location.pathname === '/') return;
      var th = [], bt = [], emb = [];
      document.querySelectorAll('th, [role=columnheader]').forEach(function (e) { var t = label(e); if (noValue(t) && th.indexOf(t) < 0 && th.length < 60) th.push(t); });
      document.querySelectorAll('button, [role=tab], [role=button], a[download]').forEach(function (e) { var t = label(e); if (noValue(t) && bt.indexOf(t) < 0 && bt.length < 40) bt.push(t); });
      document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__').forEach(function (e) { if (emb.length < 3) emb.push((e.id || 'json') + ':' + shape(e.textContent).slice(0, 700)); });
      var sig = th.join('|') + '#' + bt.join('|');
      if (sig === lastLabels || (!th.length && !bt.length && !emb.length)) return;
      lastLabels = sig;
      send({ how: 'labels', m: window.top === window ? 'top' : 'frame', u: location.host + mask(location.pathname), q: 'tables=' + document.querySelectorAll('table').length + ',rows=' + document.querySelectorAll('tbody tr').length, s: 0, c: '', b: 'th=' + th.join('|'), r: 'btn=' + bt.join('|') + (emb.length ? ' emb=' + emb.join(' ; ') : ''), at: here() });
    } catch (e) { /* 위와 같다 */ }
  }
  setInterval(labels, 5000);
  // 누른 버튼의 이름 — 어느 버튼이 어느 요청을 부르는지 맞춰 보려고
  document.addEventListener('click', function (ev) {
    try {
      var b = ev.target && ev.target.closest ? ev.target.closest('button, [role=button], [role=tab], a') : null;
      var t = b ? label(b) : '';
      if (b && noValue(t)) send({ how: 'click', m: b.tagName, u: location.host + mask(location.pathname), q: '', s: 0, c: '', b: t, r: '', at: here() });
    } catch (e) { /* 위와 같다 */ }
  }, true);
  ['pushState', 'replaceState'].forEach(function (fn) {
    var orig = history[fn];
    history[fn] = function () { var r = orig.apply(this, arguments); setTimeout(page, 800); return r; };
  });
  window.addEventListener('popstate', function () { setTimeout(page, 800); });
  window.addEventListener('hashchange', function () { setTimeout(page, 800); });
  if (document.readyState === 'complete') page(); else window.addEventListener('load', function () { setTimeout(page, 500); });
  setInterval(page, 4000);
})();
