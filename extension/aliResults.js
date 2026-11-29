// 1688 이미지 검색 결과 읽기 — 1688 화면 안에서 돈다 (검색을 맡긴 동안에만 넣는다).
// 화면이 받은 응답(JSON) 가운데 상품 목록으로 보이는 것을 찾아 상품 번호·이름·가격·사진·업체만 뽑아 넘긴다.
// 1688이 응답 모양을 공개하지 않아 정해진 자리 대신 생김새로 찾는다.
(function () {
  if (window.__hpAliRes) return;
  window.__hpAliRes = true;
  var first = function (o, re, want, depth) {
    // o 안에서 이름이 re에 맞는 첫 값을 찾는다 (want: 'string' | 'number' | 'any'), 3단계까지
    if (!o || typeof o !== 'object' || depth > 3) return null;
    var keys = Object.keys(o), i, v;
    for (i = 0; i < keys.length; i++) {
      v = o[keys[i]];
      if (re.test(keys[i]) && v !== null && v !== '' && (typeof v === 'string' || typeof v === 'number')) {
        if (want === 'number' ? !isNaN(parseFloat(v)) : true) return v;
      }
    }
    for (i = 0; i < keys.length; i++) {
      v = o[keys[i]];
      if (v && typeof v === 'object' && !Array.isArray(v)) { var r = first(v, re, want, depth + 1); if (r !== null) return r; }
    }
    return null;
  };
  var toItem = function (o) {
    // 1688 이미지 검색 응답의 실제 모양 (2026-11 확인): { data: { offerId, title, offerPicUrl, priceInfo: { price }, shop: { text }, province, city, saleQuantity, … } }
    var d = o && o.data;
    if (d && typeof d === 'object' && d.offerId && /^\d{6,}$/.test(String(d.offerId)) && d.offerPicUrl) {
      var str = function (v) { return v === null || v === undefined || typeof v === 'object' ? '' : String(v); };
      var ts = (d.shopAddition && d.shopAddition.tradeService) || {};
      return {
        id: String(d.offerId), title: str(d.title).replace(/<[^>]+>/g, '').slice(0, 120),
        image: str(d.offerPicUrl).replace(/^\/\//, 'https://').slice(0, 400),
        price: str(d.priceInfo && d.priceInfo.price).slice(0, 12),
        company: (str(d.shop && d.shop.text) || str(d.shopAddition && d.shopAddition.text) || str(d.loginId)).slice(0, 60),
        sold: (str(d.saleQuantity) || str(d.bookedCount)).slice(0, 20), moq: '',
        location: [str(d.province), str(d.city)].filter(function (x, i, a) { return x && a.indexOf(x) === i; }).join(' ').slice(0, 20),
        years: str(ts.shopYear || (d.shop && d.shop.tpYear)).slice(0, 4)
      };
    }
    var id = first(o, /^(offerId|offerid|itemId|id)$/, 'any', 0);
    var title = first(o, /^(subject|title|simpleSubject|offerTitle|name)$/i, 'string', 0);
    var image = first(o, /(imgUrl|imageUrl|picUrl|image_url|offerPicUrl|^img$|^image$)/i, 'string', 0);
    var price = first(o, /^(price|offerPrice|valueString|priceString|currentPrice|salePrice|minPrice)$/i, 'number', 0);
    if (!id || !/^\d{6,}$/.test(String(id)) || !image || !/^(https?:)?\/\//.test(String(image))) return null;
    return {
      id: String(id), title: String(title || '').replace(/<[^>]+>/g, '').slice(0, 120),
      image: String(image).replace(/^\/\//, 'https://').slice(0, 400),
      price: price === null ? '' : String(price).slice(0, 12),
      company: String(first(o, /^(companyName|company|sellerName|shopName|loginId|memberName)$/i, 'string', 0) || '').slice(0, 60),
      sold: String(first(o, /^(saleQuantity|bookedCount|soldQuantity|gmv30dRt|saleVolume|quantitySumMonth)$/i, 'any', 0) || '').slice(0, 20),
      moq: String(first(o, /^(quantityBegin|minOrderQuantity|moq|beginAmount)$/i, 'any', 0) || '').slice(0, 10),
      location: String(first(o, /^(city|province|location)$/i, 'string', 0) || '').slice(0, 20)
    };
  };
  var best = [], bestRaw = null;
  var walk = function (n, depth) {
    if (!n || typeof n !== 'object' || depth > 7) return;
    if (Array.isArray(n)) {
      if (n.length >= 3 && n[0] && typeof n[0] === 'object') {
        var items = [];
        for (var i = 0; i < n.length && i < 80; i++) { var it = toItem(n[i]); if (it) items.push(it); }
        if (items.length >= 3 && items.length > best.length) { best = items; bestRaw = n[0]; }
      }
      for (var j = 0; j < n.length && j < 80; j++) walk(n[j], depth + 1);
      return;
    }
    Object.keys(n).forEach(function (k) { walk(n[k], depth + 1); });
  };
  var feed = function (text) {
    try {
      var t = String(text || '').trim();
      if (t.length < 200 || t.length > 6000000) return;
      var m = t.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
      var parsed = JSON.parse(m ? m[1] : t);
      // 상품 이야기가 든 응답만 생김새를 남긴다 (나머지는 목록만 찾는다)
      if (/offer/i.test(t.slice(0, 400000))) take(parsed, 'res:' + String((parsed && parsed.api) || '').slice(0, 60));
      else { var before = best.length; walk(parsed, 0); if (best.length > before) window.postMessage({ hpAliItems: true, items: best.slice(0, 60) }, location.origin); }
    } catch (e) { /* JSON이 아니면 넘어간다 */ }
  };
  // 응답의 생김새(키 이름·자료형, 값 없음) — 못 읽었을 때 고치는 단서로 함께 넘긴다
  var shape = function (n, depth) {
    if (n === null) return 'null';
    if (Array.isArray(n)) return '[' + n.length + (n.length ? ':' + shape(n[0], depth + 1) : '') + ']';
    if (typeof n === 'object') return depth > 6 ? '{}' : '{' + Object.keys(n).slice(0, 40).map(function (k) { return k + ':' + shape(n[k], depth + 1); }).join(',') + '}';
    return typeof n === 'string' ? 's' + n.length : typeof n;
  };
  var take = function (obj, api) {
    var before = best.length;
    walk(obj, 0);
    if (best.length > before) window.postMessage({ hpAliItems: true, items: best.slice(0, 60) }, location.origin);
    try { window.postMessage({ hpAliRec: true, rec: { how: 'jsonp-res', m: '', u: String(api || '').slice(0, 80), q: 'items=' + best.length + ',ret=' + String((obj && obj.ret && obj.ret[0]) || '').slice(0, 50) + ',err=' + String((obj && obj.data && (obj.data.errorMessage || obj.data.code)) || '').slice(0, 60), s: 0, c: '', b: '', r: ((before < best.length && bestRaw ? 'ITEM' + shape(bestRaw, 0).slice(0, 1800) + ' ' : '') + 'ALL' + shape(obj, 0)).slice(0, 3000), at: location.host + location.pathname.slice(0, 40) } }, location.origin); } catch (e) { /* 넘어간다 */ }
  };
  // 1688은 검색 결과를 스크립트 태그(JSONP)로 받는다 — 응답이 넘어가는 함수(callback)를 감싸서 읽는다
  var wrapCallback = function (src) {
    try {
      var m = /[?&]callback=([\w$.]+)/.exec(src);
      if (!m) return;
      var name = m[1], orig = window[name];
      if (typeof orig !== 'function' || orig.__hp) return;
      var api = (/[?&]api=([\w.]+)/.exec(src) || [])[1] || '';
      var wrapped = function () { try { if (arguments[0] && typeof arguments[0] === 'object') take(arguments[0], api); } catch (e) { /* 넘어간다 */ } return orig.apply(this, arguments); };
      wrapped.__hp = true;
      window[name] = wrapped;
    } catch (e) { /* 넘어간다 */ }
  };
  ['appendChild', 'insertBefore'].forEach(function (fn) {
    var o = Node.prototype[fn];
    Node.prototype[fn] = function (n) {
      try { if (n && n.tagName === 'SCRIPT' && n.src && n.src.indexOf('callback=') > 0) wrapCallback(n.src); } catch (e) { /* 넘어간다 */ }
      return o.apply(this, arguments);
    };
  });

  var origFetch = window.fetch;
  if (origFetch) window.fetch = function () {
    return origFetch.apply(this, arguments).then(function (res) {
      try { if (/json|javascript|text/i.test(res.headers.get('content-type') || '')) res.clone().text().then(feed).catch(function () {}); } catch (e) { /* 넘어간다 */ }
      return res;
    });
  };
  var XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    var x = this;
    x.addEventListener('loadend', function () {
      try { if (x.responseType === '' || x.responseType === 'text') feed(x.responseText); else if (x.responseType === 'json') feed(JSON.stringify(x.response)); } catch (e) { /* 넘어간다 */ }
    });
    return XS.apply(this, arguments);
  };
  // 화면에 처음부터 박혀 오는 자료(서버가 그려 준 화면)도 본다
  var initial = function () {
    try {
      ['__INIT_DATA', '__INITIAL_STATE__', '__GLOBAL_DATA', '__STORE__', 'data'].forEach(function (k) { if (window[k] && typeof window[k] === 'object') { var b = best.length; walk(window[k], 0); if (best.length > b) window.postMessage({ hpAliItems: true, items: best.slice(0, 60) }, location.origin); } });
    } catch (e) { /* 넘어간다 */ }
  };
  if (document.readyState === 'complete') setTimeout(initial, 500); else window.addEventListener('load', function () { setTimeout(initial, 500); });
})();
