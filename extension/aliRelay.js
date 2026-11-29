// 1688 — aliProbe.js의 진단 기록과 aliResults.js가 찾은 상품 목록을 확장프로그램으로 넘긴다 (맡긴 동안에만 넣는다)
(function () {
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (ev.source !== window || !d) return;
    try {
      if (d.hpAliRec === true && d.rec) chrome.runtime.sendMessage({ type: 'ali-rec', rec: d.rec });
      else if (d.hpAliItems === true && Array.isArray(d.items)) chrome.runtime.sendMessage({ type: 'ali-items', items: d.items });
    } catch (e) { /* 확장프로그램이 다시 실렸다 */ }
  });
})();
