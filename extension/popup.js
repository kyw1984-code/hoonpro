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

// 쿠팡 화면의 [1688 찾기] 버튼 켜고 끄기
const box = document.getElementById('overlay');
chrome.storage.local.get({ overlay: true }, v => { box.checked = v.overlay !== false; });
box.addEventListener('change', () => chrome.storage.local.set({ overlay: box.checked }));

// 범용 읽기로 무엇을 읽었는지 (경로만) 보여 준다
chrome.storage.local.get({ readLog: [], readCount: 0, readDay: '' }, v => {
  if (v.readLog.length) document.getElementById('readlog').textContent = '오늘 ' + (v.readDay === new Date().toISOString().slice(0, 10) ? v.readCount : 0) + '번\n' + v.readLog.join('\n');
});
