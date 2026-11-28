/**
 * 순위 "지금 확인" — 확장프로그램이 있으면 내 크롬으로 검색 화면을 읽어 확인한다.
 *
 * 서버가 대신 수집하면 한 쪽에 수십 초가 걸리고 하루 한도를 쓴다. 확장프로그램으로는 한 쪽에
 * 몇 초면 되고 한도를 쓰지 않는다. 앞에서부터 세 쪽(약 100위)까지 확장프로그램으로 보고,
 * 그 뒤나 확장프로그램이 못 읽은 때는 예전처럼 서버가 이어서 확인한다.
 */
import { getToken } from './auth';
import { coupangExtEnabled, coupangExtHold, coupangPagesOk, putCoupangSearchPage } from './hoonproExt';

const EXT_PAGES = 3;
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function fetchRankCheck(keyword: string, productId: string): Promise<{ ok: boolean; data: any }> {
  const token = getToken() ?? '';
  const headers = { Authorization: `Bearer ${token}` };
  const base = `/api/sourcing?type=rankwatch&action=check&keyword=${encodeURIComponent(keyword)}&product=${encodeURIComponent(productId)}`;
  if (coupangExtEnabled() && !coupangExtHold()) {
    try {
      let read = 0;
      for (let i = 0; i <= EXT_PAGES; i++) {
        const res = await fetch(`${base}&cached=1`, { headers });
        const d = await res.json().catch(() => ({}));
        // 찾았거나, 보관된 화면 끝까지 봤거나, 오류다 — 어느 쪽이든 그대로 돌려준다
        if (!res.ok || !d?.needPage) return { ok: res.ok, data: d };
        const page = Number(d.needPage);
        if (read >= EXT_PAGES || (page > 1 && !coupangPagesOk()) || coupangExtHold(true)) break;
        // 사람이 다음 쪽을 누르는 만큼 쉰다 — 연달아 부르면 쿠팡이 자동화로 본다
        if (read > 0) await pause(1500 + Math.random() * 1500);
        if (!(await putCoupangSearchPage(keyword, page, token))) break;
        read++;
      }
    } catch { /* 아래 서버 확인으로 */ }
  }
  const res = await fetch(base, { headers });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
}
