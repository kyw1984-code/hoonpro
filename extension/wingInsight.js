// 윙 판매분석 파일 가로채기 — 윙 탭 안에 넣어서 돈다 (그 화면의 로그인으로 받는다).
// 판매자가 판매분석에서 날짜를 고르고 [다운로드]를 누르면, 페이지가 받는 그 파일을
// 붙잡아 window.__hpInsight.file(base64)에 담아 둔다. 백그라운드가 주기적으로 읽어 간다.
// 값은 남기지 않고, 페이지가 부른 주소의 경로·상태만 함께 적는다 — 다음 판에 다운로드
// 클릭 없이 바로 부를 수 있게 하기 위한 단서다. (src/lib/wingCollector.ts 즐겨찾기와 같은 방식)
function hoonproWingInsightHook() {
  if (window.__hpInsight) return 'already';
  var st = window.__hpInsight = { file: null, url: '', ctype: '', requests: [] };
  var mask = function (u) {
    try {
      var x = new URL(u, location.href), q = [];
      x.searchParams.forEach(function (v, k) { q.push(k + '=' + (v.length > 40 ? v.slice(0, 8) + '…' : v)); });
      return x.pathname + (q.length ? '?' + q.join('&') : '');
    } catch (e) { return String(u).slice(0, 200); }
  };
  var bodyKeys = function (body) {
    try { if (typeof body !== 'string') return ''; var j = JSON.parse(body); return j && typeof j === 'object' ? Object.keys(j).slice(0, 20).join(',') : ''; } catch (e) { return ''; }
  };
  var record = function (m, u, s, c, k, b) {
    if (st.requests.length < 80) st.requests.push({ m: m, u: mask(u), s: s, c: String(c || '').slice(0, 60), k: k, b: bodyKeys(b) });
  };
  var isFile = function (url, ctype) {
    if (/json|html|javascript|css|image|font/i.test(ctype || '')) return false;
    return /spreadsheet|excel|octet-stream|csv/i.test(ctype || '') || /xlsx|excel|download|export/i.test(url || '');
  };
  var keep = function (buf, url, ctype) {
    if (st.file || !buf || buf.byteLength < 200 || buf.byteLength > 12000000) return;
    var bytes = new Uint8Array(buf), bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    st.file = btoa(bin); st.url = mask(url); st.ctype = String(ctype || '').slice(0, 80);
    say('파일을 받았습니다. 쇼크트리 화면으로 돌아가면 반영됩니다.', '#14532d');
  };

  var box = document.createElement('div');
  box.setAttribute('style', 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:380px;padding:12px 16px;border-radius:10px;background:#111827;color:#f9fafb;font:13px/1.5 -apple-system,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)');
  var say = function (t, bg) { box.textContent = '쇼크트리AI — ' + t; if (bg) box.style.background = bg; };
  var mount = function () { if (document.body && !box.parentNode) document.body.appendChild(box); };
  mount(); document.addEventListener('DOMContentLoaded', mount);
  say('비즈니스 인사이트 › 판매분석에서 날짜를 고르고 [다운로드]를 누르세요. 파일을 받아 쇼크트리에 반영합니다. (3분 안에)');

  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var method = (init && init.method) || (input && input.method) || 'GET';
    var body = init && init.body;
    return origFetch.apply(this, arguments).then(function (res) {
      try {
        var ct = res.headers.get('content-type') || '';
        record(method, url, res.status, ct, 'fetch', body);
        if (res.ok && isFile(url, ct)) res.clone().arrayBuffer().then(function (b) { keep(b, url, ct); });
      } catch (e) { /* 기록은 실패해도 페이지는 계속 간다 */ }
      return res;
    });
  };
  var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__hp = { m: m, u: String(u) }; return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    var x = this;
    x.addEventListener('loadend', function () {
      try {
        var ct = x.getResponseHeader('content-type') || '', info = x.__hp || {};
        record(info.m || 'GET', info.u || '', x.status, ct, 'xhr', body);
        if (x.status >= 200 && x.status < 300 && isFile(info.u, ct)) {
          var r = x.response;
          if (r instanceof ArrayBuffer) keep(r, info.u, ct);
          else if (r instanceof Blob) r.arrayBuffer().then(function (b) { keep(b, info.u, ct); });
        }
      } catch (e) { /* 위와 같다 */ }
    });
    return XS.apply(this, arguments);
  };
  var grab = function (u) {
    origFetch(String(u), { credentials: 'include' }).then(function (res) {
      var ct = res.headers.get('content-type') || '';
      if (res.ok) res.arrayBuffer().then(function (b) { keep(b, String(u), ct); });
    });
  };
  var origOpen = window.open;
  window.open = function (u) {
    try { if (u && isFile(String(u), '')) { record('OPEN', String(u), 0, '', 'open'); grab(u); return null; } } catch (e) { /* 원래대로 연다 */ }
    return origOpen.apply(this, arguments);
  };
  document.addEventListener('click', function (ev) {
    var t = ev.target, a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    var h = a.getAttribute('href') || '';
    if (a.hasAttribute('download') || isFile(h, '')) { record('A', h, 0, '', 'anchor'); ev.preventDefault(); grab(h); }
  }, true);
  return 'hooked';
}
