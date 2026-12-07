import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateWingReport, wingReportVendor } from '../src/lib/wingReport';

test('윙 입출고비·배송비 리포트: 옵션별로 더한다', () => {
  const sheets: Record<string, unknown[][]> = {
    '입출고비': [['제목'], [''], [''], ['주문번호', '옵션ID', '상품 사이즈', '판매수량', '입출고비'], ['', '', '', '', '할인적용가(A-B)'],
      ['o1', '90000000001', 'Small', 2, 1200], ['o2', '90000000001', 'Small', 1, 600], ['o3', '90000000002', 'Medium', 1, 900], ['합계', '', '', '', 2700]],
    '배송비': [['제목'], ['주문번호', '옵션ID', '판매수량', '배송비'], ['', '', '', '최종비용'], ['o1', '90000000001', 2, 3000], ['o3', '90000000002', 1, 2000]],
  };
  const r = aggregateWingReport(n => sheets[n] ?? null);
  assert.equal(r.inoutRows, 3);
  assert.equal(r.shipRows, 2);
  assert.deepEqual(r.fees.find(f => f.id === '90000000001'), { id: '90000000001', qty: 3, inout: 1800, ship: 3000, size: 'Small' });
  assert.deepEqual(r.fees.find(f => f.id === '90000000002'), { id: '90000000002', qty: 1, inout: 900, ship: 2000, size: 'Medium' });
});

test('다른 파일이면 아무것도 읽지 않는다 · 파일 이름의 업체코드', () => {
  assert.deepEqual(aggregateWingReport(() => [['날짜', '광고비'], ['2026-12-01', 100]]).fees, []);
  assert.equal(wingReportVendor('A00123456-WAREHOUSING_SHIPPING-ko-20261201.xlsx'), 'A00123456');
  assert.equal(wingReportVendor('정산리포트.xlsx'), '');
});
