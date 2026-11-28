// 백그라운드와 같은 방법으로 로그인 여부를 본다 (화면 위 표시등과 같은 답)
chrome.runtime.sendMessage({ type: 'status' }, r => {
  const set = (id, ok, host) => {
    const el = document.getElementById(id);
    el.textContent = ok ? '로그인됨' : '로그인 필요 (' + host + ')';
    el.className = ok ? 'ok' : 'no';
  };
  set('wing', !!(r && r.wing), 'wing.coupang.com');
  set('ads', !!(r && r.ads), 'advertising.coupang.com');
});
