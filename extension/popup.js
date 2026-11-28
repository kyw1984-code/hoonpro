// 백그라운드와 같은 방법으로 로그인 여부를 본다 (화면 위 표시등과 같은 답)
chrome.runtime.sendMessage({ type: 'status' }, r => {
  const set = (id, ok, host) => {
    const el = document.getElementById(id);
    el.textContent = ok ? '열려 있음 · 로그인됨' : '꺼져 있음 (' + host + ' 을 열어 로그인하세요)';
    el.className = ok ? 'ok' : 'no';
  };
  set('wing', !!(r && r.wing), 'wing.coupang.com');
  set('ads', !!(r && r.ads), 'advertising.coupang.com');
  set('shop', !!(r && r.shop), 'www.coupang.com');
});
