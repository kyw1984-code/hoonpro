// 윙 상품 검색으로 최근 28일 조회수·판매량을 읽는다.
// 이 함수는 두 곳에서 그대로 돈다 — 백그라운드에서 직접(base = 윙 주소),
// 그리고 막히면 윙 탭 안에 주입해서(base = ''). 그래서 바깥을 참조하지 않는다.
// 401·403·429가 오면 바로 멈춘다. 계속 두드리면 계정이 위험하다.
async function hoonproWingSearchAll(items, base, xsrf, progressKey) {
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  if (!xsrf && typeof document !== 'undefined') {
    var m = document.cookie.match(/(?:^|; )XSRF-TOKEN=([^;]*)/);
    xsrf = m ? decodeURIComponent(m[1]) : '';
  }
  var collect = function (node, out, depth) {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) collect(node[i], out, depth + 1); return; }
    if (typeof node !== 'object') return;
    if ('pvLast28Day' in node || 'salesLast28d' in node) { out.push(node); return; }
    for (var k in node) collect(node[k], out, depth + 1);
  };
  var ENDPOINTS = [
    { url: '/tenants/seller-web/post-matching/search', extra: {} },
    { url: '/tenants/seller-web/pre-matching/search-v2', extra: { sortType: 'DEFAULT' } },
  ];
  var working = -1;
  var search = async function (keyword) {
    var order = working >= 0 ? [working] : [0, 1];
    var lastStatus = 0;
    for (var o = 0; o < order.length; o++) {
      var ep = ENDPOINTS[order[o]];
      var body = { keyword: keyword, excludedProductIds: [], searchPage: 0, searchOrder: 'DEFAULT' };
      for (var x in ep.extra) body[x] = ep.extra[x];
      var headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (xsrf) headers['x-xsrf-token'] = xsrf;
      var res = await fetch(base + ep.url, { method: 'POST', credentials: 'include', headers: headers, body: JSON.stringify(body) });
      lastStatus = res.status;
      if (res.status === 401 || res.status === 403 || res.status === 429) throw { blocked: true, status: res.status };
      if (!res.ok) continue;
      var json = null;
      try { json = await res.json(); } catch (e) { throw { notJson: true, status: res.status }; }
      working = order[o];
      var rows = [];
      collect(json, rows, 0);
      return rows;
    }
    throw { status: lastStatus };
  };
  var num = function (v) { var n = Number(v); return isFinite(n) && n >= 0 ? n : null; };
  // 윙 응답의 카테고리 이름은 계정·버전마다 다르다. 문자열이면 그대로, 객체·배열이면 이름을 이어 붙인다
  var pickCategory = function (h) {
    var keys = ['category', 'categoryName', 'categoryPath', 'displayCategoryName', 'displayCategoryPath', 'categoryFullName', 'categoryHierarchy', 'fullCategoryName', 'categoryNames', 'productCategory'];
    for (var i = 0; i < keys.length; i++) {
      var v = h[keys[i]];
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 300);
      if (Array.isArray(v) && v.length) {
        var names = v.map(function (x) { return typeof x === 'string' ? x : (x && (x.name || x.categoryName || x.displayName)) || ''; }).filter(Boolean);
        if (names.length) return names.join('>').slice(0, 300);
      }
      if (v && typeof v === 'object') {
        var n = v.path || v.fullName || v.name || v.categoryName;
        if (typeof n === 'string' && n.trim()) return n.trim().slice(0, 300);
      }
    }
    // 알려진 이름에 없으면 이름에 category가 든 항목을 전부, 안쪽까지 살핀다 (displayCategoryInfo처럼
    // 객체·배열 안에 경로가 든 경우). '>'가 든 경로를 가장 먼저, 없으면 이름들을 이어 붙인다.
    var texts = function (node, out, depth) {
      if (node == null || depth > 4) return;
      if (typeof node === 'string') { var t = node.trim(); if (t && !/^[\d\s,._-]+$/.test(t) && t.length <= 200) out.push(t); return; }
      if (Array.isArray(node)) { for (var a = 0; a < node.length; a++) texts(node[a], out, depth + 1); return; }
      if (typeof node === 'object') { for (var kk in node) { if (!/id$|code$|url|image/i.test(kk)) texts(node[kk], out, depth + 1); } }
    };
    var best;
    for (var k in h) {
      if (!/categor/i.test(k)) continue;
      var found = []; texts(h[k], found, 0);
      if (!found.length) continue;
      var paths = found.filter(function (t) { return t.indexOf('>') >= 0; }).sort(function (x, y) { return y.length - x.length; });
      var s = paths.length ? paths[0] : found.filter(function (t, ix) { return found.indexOf(t) === ix; }).join('>');
      if (s && (!best || s.length > best.length)) best = s;
    }
    return best ? best.slice(0, 300) : undefined;
  };

  // 카테고리를 못 읽었을 때 그 항목의 생김새(이름과 자료형만, 값은 빼고)를 남겨 고칠 수 있게 한다
  var shapeOf = function (v) {
    var d = function (n, depth) {
      if (n == null) return 'null';
      if (Array.isArray(n)) return '[' + (n.length ? d(n[0], depth + 1) : '') + ']';
      if (typeof n === 'object') { if (depth > 2) return '{}'; return '{' + Object.keys(n).slice(0, 12).map(function (k) { return k + ':' + d(n[k], depth + 1); }).join(',') + '}'; }
      return typeof n;
    };
    return ['displayCategoryInfo=' + d(v, 0).slice(0, 300)];
  };
  var out = [], miss = 0, done = 0, stop = null;
  var one = async function (it, first) {
    var rows;
    try {
      rows = await search(String(it.itemId || it.productId));
    } catch (e) {
      if (e && (e.blocked || e.notJson)) { stop = stop || { stopped: e.blocked ? 'blocked' : 'notJson', status: e.status }; return; }
      if (first) { stop = stop || { stopped: 'endpoint', status: e && e.status }; return; }
      miss++; return;
    }
    var hit = null;
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      if ((it.itemId && String(row.itemId) === String(it.itemId)) || String(row.productId) === String(it.productId)) { hit = row; break; }
    }
    if (hit) {
      out.push({
        productId: String(it.productId), itemId: hit.itemId != null ? String(hit.itemId) : undefined,
        vendorItemId: hit.vendorItemId != null ? String(hit.vendorItemId) : undefined,
        pv28: num(hit.pvLast28Day), sales28: num(hit.salesLast28d), salePrice: num(hit.salePrice),
        category: pickCategory(hit),
        sponsored: typeof hit.sponsored === 'boolean' ? hit.sponsored : (hit.sponsored == null ? undefined : Boolean(hit.sponsored)),
        // 카테고리를 못 찾은 첫 줄만 응답 항목 이름을 함께 보낸다 (값은 보내지 않는다)
        keys: !pickCategory(hit) && out.length === 0 ? Object.keys(hit).slice(0, 60).concat(shapeOf(hit.displayCategoryInfo)) : undefined,
      });
    } else miss++;
  };
  // 진행 상황을 알린다. 새로 찾은 줄이 열 개 모이면(또는 끝에) 그 줄들도 함께 넘겨 화면이 먼저 채우게 한다
  var handed = 0;
  var tick = function () {
    done++;
    if (!progressKey || typeof self === 'undefined' || !self[progressKey]) return;
    var fresh = null;
    if (out.length - handed >= 10) { fresh = out.slice(handed); handed = out.length; }
    self[progressKey](Math.min(done, items.length - 1), items.length, out.length, fresh);
  };

  // 첫 상품은 혼자 불러 어느 검색 주소가 통하는지 정한다. 나머지는 셋씩 나란히 부른다 —
  // 하나씩 1~2초 쉬며 부르면 40개에 1분이 넘는다. 요청 사이에는 짧게 쉬고, 윙이
  // 거절(401·403·429)하면 그 자리에서 모두 멈춘다.
  if (items.length > 0) { await one(items[0], true); tick(); }
  var next = 1;
  var worker = async function () {
    while (!stop && next < items.length) {
      var it = items[next++];
      await one(it, false); tick();
      await sleep(250 + Math.floor(Math.random() * 250));
    }
  };
  if (!stop) await Promise.all([worker(), worker(), worker()]);
  if (stop) return { rows: out, missed: miss, stopped: stop.stopped, status: stop.status };
  return { rows: out, missed: miss, stopped: null };
}
