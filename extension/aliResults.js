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
  var best = [];
  var walk = function (n, depth) {
    if (!n || typeof n !== 'object' || depth > 7) return;
    if (Array.isArray(n)) {
      if (n.length >= 3 && n[0] && typeof n[0] === 'object') {
        var items = [];
        for (var i = 0; i < n.length && i < 80; i++) { var it = toItem(n[i]); if (it) items.push(it); }
        if (items.length >= 3 && items.length > best.length) best = items;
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
      var before = best.length;
      walk(JSON.parse(m ? m[1] : t), 0);
      if (best.length > before) window.postMessage({ hpAliItems: true, items: best.slice(0, 60) }, location.origin);
    } catch (e) { /* JSON이 아니면 넘어간다 */ }
  };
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
