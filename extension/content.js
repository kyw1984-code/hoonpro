// 쇼크트리 화면 ↔ 확장 프로그램 다리.
// 이 파일은 쇼크트리 페이지(hoonproai.com)에만 들어간다. 페이지가 보낸 요청을
// 백그라운드로 넘기고, 진행 상황·결과를 페이지로 돌려준다. 같은 창·같은 출처의
// 메시지만 받는다 — 다른 사이트가 이 다리를 쓰지 못하게.
(function () {
  var VERSION = chrome.runtime.getManifest().version;
  var announce = function () {
    window.postMessage({ hoonproExtReady: true, version: VERSION }, location.origin);
  };
  try { document.documentElement.setAttribute('data-hoonpro-ext', VERSION); } catch (e) { /* 무시 */ }

  var probes = {};
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || ev.origin !== location.origin) return;
    var d = ev.data;
    if (!d || d.hoonproExt !== true) return;
    if (d.type === 'ping') { announce(); return; }
    if (d.type === 'status') {
      // 윙·광고센터에 로그인돼 있는지 — 화면 위 상태 표시등이 묻는다
      try {
        chrome.runtime.sendMessage({ type: 'status' }, function (r) {
          var err = chrome.runtime.lastError;
          window.postMessage({ hoonproExtReply: true, requestId: d.requestId, kind: 'status', wing: !err && !!(r && r.wing), ads: !err && !!(r && r.ads), shop: !err && !!(r && r.shop) }, location.origin);
        });
      } catch (e) { /* 확장이 갱신되는 중 — 답하지 않으면 화면이 '모름'으로 둔다 */ }
      return;
    }
    if (d.type === 'wing-probe-stop') { var open = probes[d.requestId]; if (open) { try { open.postMessage({ stop: true }); } catch (e) { /* 이미 끝났다 */ } } return; }
    if (['site-read', 'coupang-page', 'ali-detail', 'wing-probe', 'wing-stats', 'ad-report', 'coupang-search', 'coupang-reviews', 'coupang-autocomplete', 'wing-insight', 'ali-probe', 'ali-image-search'].indexOf(d.type) < 0) return;

    var port = chrome.runtime.connect({ name: d.type });
    if (d.type === 'wing-probe') probes[d.requestId] = port;
    var reply = function (msg) {
      msg.hoonproExtReply = true; msg.requestId = d.requestId;
      window.postMessage(msg, location.origin);
    };
    port.onMessage.addListener(function (m) { reply(m); if (m.kind === 'done' || m.kind === 'error') port.disconnect(); });
    port.onDisconnect.addListener(function () {
      var err = chrome.runtime.lastError;
      if (err) reply({ kind: 'error', message: '확장 프로그램과 연결이 끊겼습니다. 페이지를 새로고침해 주세요.' });
    });
    if (d.type === 'wing-stats') port.postMessage({ items: Array.isArray(d.items) ? d.items.slice(0, 60) : [] });
    else if (d.type === 'coupang-reviews') port.postMessage({ urls: Array.isArray(d.urls) ? d.urls.slice(0, 6) : [], referer: String(d.referer || '').slice(0, 300) });
    else if (d.type === 'coupang-autocomplete') port.postMessage({ keywords: Array.isArray(d.keywords) ? d.keywords.slice(0, 14) : [] });
    else if (d.type === 'wing-insight') port.postMessage({});
    else if (d.type === 'ali-probe') port.postMessage({});
    else if (d.type === 'wing-probe') port.postMessage({ site: d.site === 'ads' ? 'ads' : 'wing' });
    else if (d.type === 'site-read') port.postMessage({ site: String(d.site || ''), requests: Array.isArray(d.requests) ? d.requests.slice(0, 20) : [] });
    else if (d.type === 'coupang-page') port.postMessage({ urls: Array.isArray(d.urls) ? d.urls.slice(0, 3) : [] });
    else if (d.type === 'ali-detail') port.postMessage({ offerId: String(d.offerId || '').slice(0, 20) });
    else if (d.type === 'ali-image-search') port.postMessage({ imageUrl: String(d.imageUrl || '').slice(0, 600) });
    else if (d.type === 'coupang-search') port.postMessage({ keyword: String(d.keyword || '').slice(0, 100), page: Number(d.page) || 1 });
    else port.postMessage({ days: Number(d.days) || 30 });
  });

  announce();
  document.addEventListener('DOMContentLoaded', announce);
})();
