/**
 * 윙 로켓그로스 "입출고비·배송비" 리포트(엑셀)에서 옵션별 실제 청구액을 더한다 (부가세 별도).
 * 칸 이름은 2026-11-30 실제 파일로 확인했다:
 *   입출고비 시트: 옵션ID · 판매수량 · (둘째 머리글) 할인적용가(A-B)      배송비 시트: 옵션ID · 판매수량 · (둘째 머리글) 최종비용
 * 서버(확장프로그램이 받아 온 파일)와 화면(회원이 윙에서 내려받아 올린 파일)이 같이 쓴다.
 */
export interface WingUnitFee { id: string; qty: number; inout: number; ship: number; size: string }

/** rowsOf(시트 이름) → 그 시트의 줄들(칸 배열). 시트가 없으면 null */
export function aggregateWingReport(rowsOf: (sheet: string) => unknown[][] | null): { fees: WingUnitFee[]; inoutRows: number; shipRows: number } {
  const agg = new Map<string, { qty: number; inout: number; ship: number; size: string }>();
  const readSheet = (name: string, feeLabel: RegExp, field: 'inout' | 'ship', countQty: boolean): number => {
    const rows = rowsOf(name);
    if (!rows) return 0;
    const h = rows.findIndex(r => (r as unknown[]).some(c => String(c).trim() === '옵션ID'));
    if (h < 0) return 0;
    const head = (rows[h] as unknown[]).map(c => String(c).trim()), sub = ((rows[h + 1] as unknown[]) ?? []).map(c => String(c).trim());
    const iOpt = head.indexOf('옵션ID'), iQty = head.indexOf('판매수량'), iSize = head.findIndex(c => /상품 사이즈/.test(c));
    const iFee = sub.findIndex(c => feeLabel.test(c));
    if (iOpt < 0 || iFee < 0) return 0;
    let n = 0;
    for (const row of rows.slice(h + 2) as unknown[][]) {
      const id = String(row[iOpt] ?? '').trim();
      const fee = Number(row[iFee]);
      if (!/^\d{5,}$/.test(id) || !Number.isFinite(fee)) continue;
      const a = agg.get(id) ?? { qty: 0, inout: 0, ship: 0, size: '' };
      a[field] += fee;
      if (countQty && iQty >= 0) a.qty += Number(row[iQty]) || 0;
      if (iSize >= 0 && !a.size) a.size = String(row[iSize] ?? '').trim().slice(0, 20);
      agg.set(id, a); n++;
    }
    return n;
  };
  const inoutRows = readSheet('입출고비', /^할인적용가/, 'inout', true);
  const shipRows = readSheet('배송비', /^최종비용$/, 'ship', inoutRows === 0);
  const fees = [...agg.entries()].filter(([, a]) => a.qty > 0 && a.inout + a.ship > 0).map(([id, a]) => ({ id, qty: Math.round(a.qty), inout: a.inout, ship: a.ship, size: a.size }));
  return { fees, inoutRows, shipRows };
}

/** 파일 이름 앞의 업체코드 (예: A00123456-WAREHOUSING_SHIPPING-ko-….xlsx → A00123456). 그런 꼴이 아니면 빈 글자 */
export function wingReportVendor(fileName: string): string {
  return fileName.match(/^(.+?)-WAREHOUSING_SHIPPING/)?.[1] ?? '';
}
