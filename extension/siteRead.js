// 범용 읽기 — 쇼크트리 화면이 윙·광고센터의 "읽기" 주소를 판매자 크롬으로 읽게 한다.
// 새 기능마다 확장프로그램을 고치지 않으려고 둔다. 대신 여기서 막을 것을 막는다:
//  · 쇼크트리 서버가 서명한 요청만 (허용 목록은 서버에 있다 — 화면이 뚫려도 목록 밖은 읽지 못한다). 서명은 5분만 쓸 수 있다
//  · hoonproai.com 화면이 보낸 요청만
//  · 하루 300번까지, 무엇을 읽었는지(경로만) 확장프로그램 창에서 볼 수 있다
//  · 윙·광고센터 두 사이트만, 그 사이트 안의 주소만
//  · GET과 POST만 (PUT·PATCH·DELETE 없음)
//  · 고치거나 지우거나 돈이 나가는 주소로 보이면 거절 (POST는 더 넓게 거절)
// 값을 바꾸는 일은 이 길로 하지 않는다.
const READ_SITES = { wing: 'https://wing.coupang.com', ads: 'https://advertising.coupang.com' };
const READ_DENY_ANY = /(logout|signout|delete|remove|destroy|password|passwd|otp|withdraw|terminate|unregister)/i;
// 윙의 조회는 이름에 request·search가 들어간 POST가 많다 (정산 리포트 요청 등) — 그런 낱말은 막지 않는다.
// 무엇을 읽어도 되는지는 서버 서명이 정하고, 여기서는 고치는 것이 분명한 낱말만 한 번 더 막는다.
const READ_DENY_POST = /(update|modify|save|create|register|cancel|approve|reject|confirm|submit|upload|change|edit|write|reply|answer|pay|charge|refund|bank|suspend|resume|pause|activate|deactivate|enable|disable|toggle|bid|budget|insert|patch|login|signin)/i;

/** 읽어도 되는 요청인지. 되면 { url }, 안 되면 { deny: 이유 } */
function hoonproReadGuard(site, path, method, body) {
  const base = READ_SITES[site];
  if (!base) return { deny: 'site' };
  if (typeof path !== 'string' || path.length > 1500 || path[0] !== '/' || path[1] === '/' || /[\\\s]/.test(path)) return { deny: 'path' };
  let u;
  try { u = new URL(path, base); } catch { return { deny: 'path' }; }
  if (u.origin !== base) return { deny: 'origin' };
  const m = String(method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'POST') return { deny: 'method' };
  // 주소의 낱말로 본다 (settlement 안의 set, address 안의 add 같은 것은 걸리지 않게 낱말 단위로 자른다)
  const words = decodeURIComponent(u.pathname).split(/[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
  if (words.some(w => new RegExp('^' + READ_DENY_ANY.source + '(s|d|ed|ing)?$', 'i').test(w))) return { deny: 'verb' };
  if (m === 'POST') {
    if (words.some(w => new RegExp('^' + READ_DENY_POST.source + '(s|d|ed|ing)?$', 'i').test(w))) return { deny: 'verb' };
    if (body != null && (typeof body !== 'string' || body.length > 20000)) return { deny: 'body' };
    if (body) { try { JSON.parse(body); } catch { return { deny: 'body' }; } }
  }
  return { url: u.href, method: m };
}

// 그 사이트 화면 안에서 돈다 — 그 화면이 보내는 요청이라 쿠키·출처가 사람이 쓸 때와 같다
async function hoonproReadInPage(url, method, body) {
  try {
    var headers = { accept: 'application/json, text/plain, */*', 'x-requested-with': 'XMLHttpRequest' };
    var m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    if (m) headers['x-xsrf-token'] = decodeURIComponent(m[1]);
    var opt = { method: method, credentials: 'include', headers: headers };
    if (method === 'POST') { headers['content-type'] = 'application/json'; opt.body = body || '{}'; }
    var r = await fetch(url, opt);
    var ct = r.headers.get('content-type') || '';
    var cd = r.headers.get('content-disposition') || '';
    var away = new URL(r.url).origin !== location.origin || /login|signin|sso|xauth/i.test(new URL(r.url).pathname);
    if (away) return { status: r.status, login: true };
    if (/json|text|xml|csv/i.test(ct) && !cd) {
      var t = await r.text();
      return t.length > 4000000 ? { status: r.status, ctype: ct, tooBig: t.length } : { status: r.status, ctype: ct, text: t };
    }
    var buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > 6000000) return { status: r.status, ctype: ct, tooBig: buf.length };
    var bin = '';
    for (var i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { status: r.status, ctype: ct, file: (cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i) || [])[1] || '', b64: btoa(bin) };
  } catch (e) { return { status: 0, error: String((e && e.message) || e).slice(0, 80) }; }
}

// 쇼크트리 서버의 서명 공개 키 (ECDSA P-256). 서버의 짝 키로 서명한 요청만 읽는다.
const READ_PUBLIC_KEYS = ['MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEEZhl606520yPPPiKYidlNXhQT7XjFFjbW9LGi2lJXDFI/XH83VB25zqL1N47RFIHXo8lSEMD9BVAO6/gaEZGJg=='];
const READ_ORIGINS = ['https://hoonproai.com', 'https://www.hoonproai.com'];
const READ_DAILY_MAX = 300;
let readKeys = null;
async function hoonproReadKeys() {
  if (readKeys) return readKeys;
  const out = [];
  for (const b64 of READ_PUBLIC_KEYS) {
    try { out.push(await crypto.subtle.importKey('spki', Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])); } catch { /* 못 읽는 키는 건너뛴다 */ }
  }
  readKeys = out;
  return out;
}
/** 서버 서명이 맞고 아직 쓸 수 있는지 */
async function hoonproReadVerify(site, method, path, body, exp, sig) {
  try {
    const now = Date.now();
    if (typeof exp !== 'number' || exp < now || exp > now + 10 * 60000 || typeof sig !== 'string' || sig.length > 200) return false;
    const enc = new TextEncoder();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(body || '')))).map(b => b.toString(16).padStart(2, '0')).join('');
    const text = enc.encode(['hp-read-v1', site, String(method || 'GET').toUpperCase(), path, hash, String(exp)].join('\n'));
    const raw = Uint8Array.from(atob(sig), c => c.charCodeAt(0));
    for (const key of await hoonproReadKeys()) if (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, text)) return true;
    return false;
  } catch { return false; }
}
/** 하루 횟수를 세고, 읽은 경로를 남긴다 (값은 남기지 않는다). 넘으면 false */
async function hoonproReadCount(site, urls) {
  const day = new Date().toISOString().slice(0, 10);
  const v = await chrome.storage.local.get({ readDay: '', readCount: 0, readLog: [] });
  const count = (v.readDay === day ? v.readCount : 0) + urls.length;
  if (count > READ_DAILY_MAX) return false;
  const at = new Date().toISOString().slice(5, 16).replace('T', ' ');
  const log = urls.map(u => at + ' ' + site + ' ' + new URL(u).pathname.replace(/\d{5,}/g, '#').slice(0, 70)).concat(v.readLog).slice(0, 30);
  await chrome.storage.local.set({ readDay: day, readCount: count, readLog: log });
  return true;
}
