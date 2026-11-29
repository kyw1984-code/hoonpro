// 쿠팡 화면의 상품 사진에 마우스를 올리면 [1688 찾기] 버튼을 띄운다.
// 누르면 쇼크트리가 새 탭으로 열려 그 사진으로 1688의 같은 상품을 찾는다.
// 쿠팡으로 요청을 보내지 않고, 화면의 내용을 어디에도 보내지 않는다 — 누른 사진의 주소와 상품명만 쇼크트리 주소에 붙인다.
// 확장프로그램 창(아이콘)에서 끌 수 있다.
(function () {
  if (window.top !== window || window.__hpOverlay) return;
  window.__hpOverlay = true;
  var on = true;
  try {
    chrome.storage.local.get({ overlay: true }, function (v) { on = v.overlay !== false; });
    chrome.storage.onChanged.addListener(function (c) { if (c.overlay) { on = c.overlay.newValue !== false; if (!on) hide(); } });
  } catch (e) { /* 저장소를 못 읽으면 켠 채로 둔다 */ }

  var btn = null, cur = null, timer = 0;
  var make = function () {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '1688 찾기';
    btn.title = '쇼크트리AI — 이 사진으로 1688에서 같은 상품 찾기';
    btn.setAttribute('style', 'position:fixed;z-index:2147483646;display:none;padding:5px 10px;border:0;border-radius:999px;background:#2563eb;color:#fff;font:600 12px/1.2 -apple-system,"Malgun Gothic",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);cursor:pointer');
    btn.addEventListener('mouseenter', function () { clearTimeout(timer); });
    btn.addEventListener('mouseleave', later);
    btn.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      if (!cur) return;
      var src = cur.currentSrc || cur.src || '';
      if (src.indexOf('//') === 0) src = 'https:' + src;
      if (!/^https:\/\/[a-z0-9.-]+\.coupangcdn\.com\//i.test(src)) return;
      var a = cur.closest('a[href*="/vp/products/"]');
      var name = (cur.alt || '').trim();
      if (name.length < 4 && a) name = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (name.length < 4 && /\/vp\/products\//.test(location.pathname)) name = document.title.replace(/\s*[|\-–]\s*쿠팡.*$/, '');
      window.open('https://hoonproai.com/?tab=sourcing&ali=' + encodeURIComponent(src) + '&aliname=' + encodeURIComponent(name.slice(0, 80)), '_blank', 'noopener');
    }, true);
    (document.body || document.documentElement).appendChild(btn);
  };
  var hide = function () { if (btn) btn.style.display = 'none'; cur = null; };
  function later() { clearTimeout(timer); timer = setTimeout(hide, 350); }
  var place = function () {
    if (!cur || !btn) return;
    var r = cur.getBoundingClientRect();
    if (r.width < 140 || r.height < 140 || r.bottom < 0 || r.top > innerHeight) return hide();
    btn.style.display = 'block';
    btn.style.left = Math.max(4, Math.min(innerWidth - 90, r.right - 84)) + 'px';
    btn.style.top = Math.max(4, Math.min(innerHeight - 30, r.bottom - 34)) + 'px';
  };
  document.addEventListener('mouseover', function (ev) {
    if (!on) return;
    var t = ev.target;
    if (!t || t === btn) return;
    if (t.tagName !== 'IMG') {
      // 사진 위에 투명한 층이 덮인 카드가 많다 — 그 카드 안의 사진을 찾는다
      var a = t.closest ? t.closest('a[href*="/vp/products/"]') : null;
      t = a ? a.querySelector('img') : null;
      if (!t) return;
    }
    var src = t.currentSrc || t.src || '';
    if (!/coupangcdn\.com\//i.test(src)) return;
    var r = t.getBoundingClientRect();
    if (r.width < 140 || r.height < 140) return;
    clearTimeout(timer);
    cur = t;
    if (!btn) make();
    place();
  }, true);
  document.addEventListener('mouseout', function (ev) { if (cur && (ev.target === cur || (ev.target.contains && ev.target.contains(cur)))) later(); }, true);
  window.addEventListener('scroll', hide, true);
})();
