// 1688 연결 진단 — 1688 화면 안에서 돈다 (진단을 켠 동안에만 넣는다).
// 사람이 1688에서 이미지 검색을 한 번 하는 동안, 화면이 어떤 주소를 어떤 모양으로 불렀는지만 적는다.
// 값(쿠키·토큰·서명·이미지·상품 내용)은 적지 않는다 — 주소의 경로, 항목 이름, 자료형·길이, 응답의 생김새(키 이름)뿐이다.
// 이 기록으로 "대표 이미지로 1688 유사 상품 찾기"를 만든다.
(function () {
  if (window.__hpAli) return;
  window.__hpAli = true;
  var INTEREST = /image|img|upload|mtop|search|offer|tusou|pailitao|similar|youyuan/i;
  // 값 그대로 적어도 되는 항목 (비밀이 아닌 설정값). 나머지는 자료형과 길이만 적는다
  var PLAIN = /^(api|v|type|dataType|jsv|appKey|appName|tab|timeout|beginPage|pageSize|sortType|searchScene|scene|method|ttid|preventFallback|valueType|H5Request|isSec|ecode)$/i;
  var kind = function (v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'arr' + v.length;
    if (typeof v === 'string') return 's' + v.length;
    if (typeof v === 'object') return 'obj';
    return typeof v;
  };
  var keysOf = function (o) {
    var out = [];
    try { Object.keys(o).slice(0, 25).forEach(function (k) { var v = o[k]; out.push(k + ':' + (PLAIN.test(k) && String(v).length <= 60 ? String(v) : kind(v))); }); } catch (e) { /* 못 읽으면 비워 둔다 */ }
    return out.join(',');
  };
  var parseMaybe = function (s) { try { var j = JSON.parse(s); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } };
  var query = function (x) {
    var q = [];
    x.searchParams.forEach(function (v, k) {
      var inner = (k === 'data' || k === 'params') ? parseMaybe(v) : null;
      q.push(k + '=' + (inner ? '{' + keysOf(inner) + '}' : PLAIN.test(k) && v.length <= 60 ? v : 's' + v.length));
    });
    return q.slice(0, 30).join('&');
  };
  var bodyShape = function (b) {
    try {
      if (!b) return '';
      if (typeof FormData !== 'undefined' && b instanceof FormData) {
        var f = [];
        b.forEach(function (v, k) { f.push(k + ':' + (typeof v === 'string' ? (parseMaybe(v) ? '{' + keysOf(parseMaybe(v)) + '}' : 's' + v.length) : 'file(' + (v.type || '?') + ',' + v.size + ')')); });
        return 'form[' + f.slice(0, 20).join(',') + ']';
      }
      if (typeof Blob !== 'undefined' && b instanceof Blob) return 'blob(' + b.type + ',' + b.size + ')';
      if (typeof b === 'string') {
        var j = parseMaybe(b);
        if (j) return 'json{' + keysOf(j) + '}';
        var p = new URLSearchParams(b), u = [];
        p.forEach(function (v, k) { var inner = k === 'data' ? parseMaybe(v) : null; u.push(k + ':' + (inner ? '{' + keysOf(inner) + '}' : 's' + v.length)); });
        return u.length ? 'urlenc[' + u.slice(0, 20).join(',') + ']' : 's' + b.length;
      }
      return typeof b;
    } catch (e) { return '?'; }
  };
  // 응답의 생김새 — 키 이름과 자료형만 (값 없음)
  var shape = function (text) {
    try {
      var t = String(text || '').trim();
      var m = t.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
      var j = JSON.parse(m ? m[1] : t);
      var d = function (n, depth) {
        if (n === null) return 'null';
        if (Array.isArray(n)) return '[' + n.length + (n.length ? ':' + d(n[0], depth + 1) : '') + ']';
        if (typeof n === 'object') return depth > 4 ? '{}' : '{' + Object.keys(n).slice(0, 14).map(function (k) { return k + ':' + d(n[k], depth + 1); }).join(',') + '}';
        return typeof n === 'string' ? 's' + n.length : typeof n;
      };
      return (m ? 'jsonp:' : '') + d(j, 0).slice(0, 900);
    } catch (e) { return 'notjson:' + String(text || '').length; }
  };
  var seen = {};
  var send = function (rec) { try { window.postMessage({ hpAliRec: true, rec: rec }, location.origin); } catch (e) { /* 진단은 실패해도 화면은 계속 간다 */ } };
  var record = function (how, method, url, status, ctype, body, text) {
    try {
      var x = new URL(url, location.href);
      if (!INTEREST.test(x.host + x.pathname + x.search)) return;
      if (/\.(js|css|png|jpe?g|gif|webp|svg|woff2?|ico)$/i.test(x.pathname)) return;
      var key = how + method + x.host + x.pathname + (x.searchParams.get('api') || '');
      seen[key] = (seen[key] || 0) + 1;
      if (seen[key] > 2) return;
      send({ how: how, m: method, u: x.host + x.pathname, q: query(x), s: status, c: String(ctype || '').slice(0, 40), b: bodyShape(body), r: text == null ? '' : shape(text), at: location.host + location.pathname.slice(0, 40) });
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
        if (/json|javascript|text/i.test(ct)) res.clone().text().then(function (t) { record('fetch', method, url, res.status, ct, body, t.length < 3000000 ? t : null); }).catch(function () { record('fetch', method, url, res.status, ct, body, null); });
        else record('fetch', method, url, res.status, ct, body, null);
      } catch (e) { /* 기록 실패는 넘어간다 */ }
      return res;
    });
  };
  var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__hpA = { m: m, u: String(u) }; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    var x = this;
    x.addEventListener('loadend', function () {
      try {
        var info = x.__hpA || {}, ct = x.getResponseHeader('content-type') || '', t = null;
        try { if (x.responseType === '' || x.responseType === 'text') t = x.responseText; else if (x.responseType === 'json') t = JSON.stringify(x.response); } catch (e) { t = null; }
        record('xhr', info.m || 'GET', info.u || '', x.status, ct, body, t && t.length < 3000000 ? t : null);
      } catch (e) { /* 위와 같다 */ }
    });
    return XS.apply(this, arguments);
  };
  // 1688은 스크립트 태그(JSONP)로 부르는 요청이 많다 — 주소만 적는다 (응답은 볼 수 없다)
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (e) { if (e.initiatorType === 'script' && /callback=|mtop/i.test(e.name)) record('jsonp', 'GET', e.name, 0, '', null, null); });
    }).observe({ type: 'resource', buffered: true });
  } catch (e) { /* 지원하지 않는 브라우저 */ }
  // 화면 자체의 주소(결과 화면이 어떤 모양의 주소인지)와, 1688 화면이 쓰는 도구가 있는지
  var page = function () {
    try {
      var x = new URL(location.href);
      send({ how: 'page', m: '', u: x.host + x.pathname, q: query(x), s: 0, c: '', b: 'mtop=' + typeof (window.lib && window.lib.mtop) + ',login=' + (/(^|;\s*)(__cn_logon__=true|cookie2=)/.test(document.cookie) ? 'y' : 'n'), r: '', at: document.title.slice(0, 30) });
    } catch (e) { /* 위와 같다 */ }
  };
  if (document.readyState === 'complete') page(); else window.addEventListener('load', page);
})();
