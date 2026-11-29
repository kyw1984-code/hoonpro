// 윙 정산 진단 — wingProbe.js가 적은 기록을 확장프로그램으로 넘긴다 (진단을 켠 동안에만 넣는다)
(function () {
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (ev.source !== window || !d || d.hpWingRec !== true || !d.rec) return;
    try { chrome.runtime.sendMessage({ type: 'wing-rec', rec: d.rec }); } catch (e) { /* 확장프로그램이 다시 실렸다 */ }
  });
})();
