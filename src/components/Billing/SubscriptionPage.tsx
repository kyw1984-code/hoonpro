import React, { useEffect, useState } from 'react';
import { isUnsettled } from '../../lib/billingSafety';
import { withVat } from '../../lib/vat';
import { won } from '../../lib/coupang';
import { FeatureCompare } from './FeatureCompare';
import { CreditCard, BadgeCheck, AlertTriangle, Ticket, Loader2, CalendarClock, Receipt, Gift, X } from 'lucide-react';
import { ModalPortal } from '../ModalPortal';
import { getToken, removeToken } from '../../lib/auth';
import {
  fetchBillingStatus, validateCoupon, redeemCoupon, type CouponRedeemResult, couponFallbackOf, type CouponFallback, subscribeWithCard, cancelSubscription, resumeSubscription,
  changeCard, requestRefund, startCardRegistration, consumeBillingReturn, tossConfigured,
  type BillingStatus, type CouponPreview,
} from '../../lib/billing';

// 구독 시작 + 마이페이지(구독 관리) 통합 화면

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  trial: { text: '무료 이용 중', cls: 'bg-positive-soft text-positive' },
  active: { text: '구독 중', cls: 'bg-positive-soft text-positive' },
  past_due: { text: '결제 재시도 중', cls: 'bg-caution-soft text-caution' },
  paused: { text: '정지됨 (결제 실패)', cls: 'bg-critical-soft text-critical' },
  canceled: { text: '해지됨', cls: 'bg-paper-2 text-ink-3' },
};

// 해지 사유 — 값은 서버(api/billing.ts CANCEL_REASONS)와 반드시 일치해야 한다
const CANCEL_REASONS = [
  { value: 'price',           label: '가격이 부담돼서' },
  { value: 'not-using',       label: '생각보다 자주 안 쓰게 돼서' },
  { value: 'missing-feature', label: '필요한 기능이 없어서' },
  { value: 'quality',         label: '결과물이 기대에 못 미쳐서' },
  { value: 'temporary',       label: '잠시 쉬었다가 다시 올게요' },
  { value: 'other',           label: '기타' },
];

const PAYMENT_LABEL: Record<string, string> = {
  paid: '결제 완료',
  failed: '실패',
  canceled: '취소',
  partial_refund: '부분 환불',
  refunded: '환불 완료',
};

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  return iso.slice(0, 10);
}

export function SubscriptionPage() {
  const [status, setStatus] = useState<BillingStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  // 해지 사유 — 무엇을 고쳐야 하는지 알기 위한 수집. 선택하지 않아도 해지는 진행된다.
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelDetail, setCancelDetail] = useState('');
  const [processing, setProcessing] = useState(false); // 토스에서 돌아와 구독 활성화 중
  const [message, setMessage] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  // 회원 탈퇴
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawPassword, setWithdrawPassword] = useState('');

  const [couponCode, setCouponCode] = useState('');
  const [couponPreview, setCouponPreview] = useState<CouponPreview | null>(null);
  /** 소진된 쿠폰을 넣었을 때 대체 쿠폰을 알리는 팝업 */
  const [couponFallback, setCouponFallback] = useState<CouponFallback | null>(null);
  /** 구독 중인 사람의 쿠폰 추가 — 코드와, 적용 전 미리보기 */
  const [addCode, setAddCode] = useState('');
  const [addPreview, setAddPreview] = useState<CouponRedeemResult | null>(null);
  // 연간 결제를 기본 선택으로 유도.
  // 랜딩 요금표에서 고르고 가입한 경우 그 선택을 이어받는다.
  const [selectedPlanId, setSelectedPlanId] = useState(() => {
    try {
      return sessionStorage.getItem('hoonpro_plan_intent') === 'month' ? 'monthly' : 'yearly';
    } catch {
      return 'yearly';
    }
  });

  // 친구 추천 코드 (개인 쿠폰 — 사용 현황 포함)
  const [referral, setReferral] = useState<any | null>(null);
  const [refCopied, setRefCopied] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/billing?action=referral', { headers: { Authorization: `Bearer ${getToken()}` } });
        const data = await res.json();
        if (res.ok && data.code) setReferral(data);
      } catch { /* 무시 */ }
    })();
  }, []);

  // 알림 이메일 수신 설정 (순위·주간 리포트)
  const [emailOptOut, setEmailOptOut] = useState<boolean | null>(null);
  const [prefBusy, setPrefBusy] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/billing?action=email-pref', { headers: { Authorization: `Bearer ${getToken()}` } });
        const data = await res.json();
        if (res.ok) setEmailOptOut(data.optOut === true);
      } catch { /* 무시 */ }
    })();
  }, []);

  const toggleEmailPref = async () => {
    if (emailOptOut === null || prefBusy) return;
    setPrefBusy(true);
    try {
      const res = await fetch('/api/billing?action=email-pref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ optOut: !emailOptOut }),
      });
      const data = await res.json();
      if (res.ok) setEmailOptOut(data.optOut === true);
      else alert(data.error || '설정 저장 실패');
    } catch (e: any) {
      alert(e.message);
    } finally {
      setPrefBusy(false);
    }
  };

  const copyReferral = async () => {
    if (!referral) return;
    try {
      await navigator.clipboard.writeText(referral.code);
      setRefCopied(true);
      setTimeout(() => setRefCopied(false), 2000);
    } catch { /* 무시 */ }
  };

  const reload = async () => {
    try {
      const s = await fetchBillingStatus();
      setStatus(s);
      // App의 기능 잠금 게이트가 최신 구독 상태를 반영하도록 알림
      window.dispatchEvent(new CustomEvent('billing-updated', { detail: s }));
    } catch (e: any) {
      setMessage({ text: e?.message ?? '구독 정보를 불러오지 못했습니다.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // 토스 카드 등록에서 돌아온 경우 → 구독 활성화/카드 변경 마무리
  useEffect(() => {
    const ret = consumeBillingReturn();
    if (!ret) { reload(); return; }

    if (ret.result === 'fail') {
      setMessage({ text: ret.errorMessage || '카드 등록이 취소됐습니다.', type: 'error' });
      reload();
      return;
    }
    if (!ret.authKey || !ret.customerKey) {
      setMessage({ text: '카드 등록 정보가 올바르지 않습니다. 다시 시도해주세요.', type: 'error' });
      reload();
      return;
    }

    setProcessing(true);
    const finish = ret.mode === 'change-card'
      ? changeCard(ret.authKey, ret.customerKey).then(r => {
          setMessage({ text: r.reactivated ? '카드가 변경되고 구독이 복구됐습니다.' : '카드가 변경됐습니다.', type: 'success' });
        })
      : subscribeWithCard(ret.authKey, ret.customerKey, ret.planId ?? 'yearly', ret.couponCode ?? undefined).then(r => {
          setMessage({
            text: r.recovered ? '앞서 하신 결제가 확인되어, 추가 결제 없이 그 구독으로 시작됐습니다.'
              : r.status === 'trial' ? '무료 이용이 시작됐습니다!' : '구독이 시작됐습니다!',
            type: 'success',
          });
        });

    finish
      .catch((e: any) => setMessage({ text: e?.message ?? '처리에 실패했습니다.', type: 'error' }))
      .finally(() => { setProcessing(false); reload(); });
  }, []);

  // 플랜 목록 — 연간 우선. DB 마이그레이션 전에는 기본값으로 표시
  const plans = status?.plans?.length ? status.plans : [
    { id: 'yearly', name: '훈프로 연간', price: 498000, chargedPrice: withVat(498000).total, vat: withVat(498000).vat, interval: 'year' as const },
    { id: 'standard', name: '훈프로 월간', price: 49800, chargedPrice: withVat(49800).total, vat: withVat(49800).vat, interval: 'month' as const },
  ];
  const yearlyPlan = plans.find(p => p.interval === 'year');
  const monthlyPlan = plans.find(p => p.interval === 'month');
  const selectedPlan = plans.find(p => p.id === selectedPlanId) ?? yearlyPlan ?? plans[0];
  // 연간이 월간 대비 몇 % 저렴한지 (월 환산 기준)
  // 올림하지 않는다. 16.67%를 17%로 적으면 실제보다 후하게 말하는 셈이다.
  const discountPct = yearlyPlan && monthlyPlan
    ? Math.floor((1 - yearlyPlan.price / 12 / monthlyPlan.price) * 100)
    : 0;

  const selectPlan = (id: string) => {
    try { sessionStorage.removeItem('hoonpro_plan_intent'); } catch { /* 무시 */ }
    setSelectedPlanId(id);
    setCouponPreview(null); // 쿠폰 금액은 플랜 기준으로 다시 검증
  };

  const handleCouponCheck = async () => {
    const code = couponCode.trim();
    if (!code) { setCouponPreview(null); return; }
    setBusy(true);
    setMessage(null);
    try {
      setCouponPreview(await validateCoupon(code, selectedPlan.id));
    } catch (e: any) {
      setCouponPreview(null);
      const fallback = couponFallbackOf(e);
      if (fallback) setCouponFallback(fallback);
      else setMessage({ text: e?.message ?? '쿠폰 확인에 실패했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  /** 팝업에서 대체 쿠폰을 고르면 그 코드를 넣고 바로 검증한다 */
  const applyFallbackCoupon = async () => {
    const fb = couponFallback;
    if (!fb) return;
    setCouponFallback(null);
    setCouponCode(fb.code);
    setBusy(true);
    setMessage(null);
    try {
      setCouponPreview(await validateCoupon(fb.code, selectedPlan.id));
    } catch (e: any) {
      setCouponPreview(null);
      setMessage({ text: e?.message ?? '쿠폰 확인에 실패했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleStart = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await startCardRegistration('subscribe', selectedPlan.id, couponPreview ? couponCode.trim() : undefined);
      // 성공 시 토스 페이지로 이동하므로 이후 코드는 실행되지 않음
    } catch (e: any) {
      setMessage({ text: e?.message ?? '카드 등록을 시작하지 못했습니다.', type: 'error' });
      setBusy(false);
    }
  };

  const handleChangeCard = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await startCardRegistration('change-card');
    } catch (e: any) {
      setMessage({ text: e?.message ?? '카드 변경을 시작하지 못했습니다.', type: 'error' });
      setBusy(false);
    }
  };

  // 구독 중 쿠폰 추가 — 먼저 무엇이 달라지는지 보여 주고, 한 번 더 눌러야 적용한다
  const handleAddCouponPreview = async () => {
    const code = addCode.trim();
    if (!code) return;
    setBusy(true);
    setMessage(null);
    try {
      setAddPreview(await redeemCoupon(code, true));
    } catch (e: any) {
      setAddPreview(null);
      setMessage({ text: e?.message ?? '쿠폰 확인에 실패했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const handleAddCouponApply = async () => {
    const code = addCode.trim();
    if (!code || !addPreview) return;
    await act(async () => {
      const r = await redeemCoupon(code);
      setAddCode('');
      setAddPreview(null);
      return r;
    }, `쿠폰이 적용됐습니다. ${addPreview.description}`);
  };

  const act = async (fn: () => Promise<any>, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      setMessage({ text: done, type: 'success' });
      await reload();
    } catch (e: any) {
      setMessage({ text: e?.message ?? '처리에 실패했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  // 탈퇴 — 구독이 남아 있으면 서버가 막고 해지를 먼저 안내한다
  const handleWithdraw = async () => {
    // 해지를 예약해 둔 사람은 바로 탈퇴할 수 있다. 대신 남은 이용 기간이 사라진다는 것을 먼저 말한다
    const left = status?.subscription;
    const forfeits = left && left.cancelAtPeriodEnd && ['trial', 'active', 'past_due'].includes(left.status)
      ? `\n${fmtDate(left.currentPeriodEnd)}까지 남은 이용 기간도 함께 사라집니다.` : '';
    if (!window.confirm(`정말 탈퇴하시겠습니까?\n\n계정과 개인정보가 삭제되며 되돌릴 수 없습니다.${forfeits}\n(결제 기록은 법령에 따라 5년간 보존 후 파기됩니다)`)) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/auth/login?action=withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ password: withdrawPassword }),
      });
      const data = await res.json();
      if (!res.ok) return setMessage({ text: data.error, type: 'error' });
      window.alert(data.message);
      removeToken();
      window.location.href = '/';
    } catch {
      setMessage({ text: '네트워크 오류가 발생했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };

  if (loading || processing) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-ink-3">
        <Loader2 className="h-6 w-6 animate-spin" />
        <p className="text-[13px]">{processing ? '카드 등록을 확인하고 구독을 활성화하는 중...' : '구독 정보를 불러오는 중...'}</p>
      </div>
    );
  }

  const plan = status?.plan; // 현재 구독 중인 플랜 (마이페이지용)
  const sub = status?.subscription;
  const hasActiveSub = sub && sub.status !== 'canceled';


  return (
    <div className="mx-auto w-full max-w-[720px] px-6">
      {/* 소진된 쿠폰 안내 — 대체 쿠폰이 붙어 있는 코드를 넣었을 때만 뜬다 */}
      {couponFallback && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[85] flex items-center justify-center bg-ink/50 p-4 backdrop-blur-sm"
            role="dialog" aria-modal="true" aria-label="쿠폰 안내"
            onClick={() => setCouponFallback(null)}
          >
            <div className="w-full max-w-[420px] rounded-panel border border-line bg-paper p-6 shadow-overlay" onClick={e => e.stopPropagation()}>
              <div className="flex items-start justify-between gap-4">
                <div className="flex items-center gap-2">
                  <Ticket className="h-5 w-5 text-accent" />
                  <h3 className="text-[17px] font-semibold text-ink">쿠폰이 모두 소진되었습니다</h3>
                </div>
                <button type="button" onClick={() => setCouponFallback(null)} aria-label="닫기" className="shrink-0 rounded-full p-1.5 text-ink-3 hover:bg-paper-2 hover:text-ink">
                  <X className="h-5 w-5" />
                </button>
              </div>
              <p className="mt-3 break-keep text-[14px] leading-relaxed text-ink-2">
                대신 <span className="font-semibold text-ink">{couponFallback.code}</span>을 입력하면{' '}
                <span className="font-semibold text-positive">{couponFallback.benefit}</span>이 적용됩니다.
              </p>
              <div className="mt-5 flex justify-end gap-2">
                <button type="button" onClick={() => setCouponFallback(null)} className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink-2 hover:text-ink">닫기</button>
                <button type="button" onClick={applyFallbackCoupon} className="rounded-control bg-accent px-4 py-2 text-[13px] font-bold text-ground hover:opacity-90">{couponFallback.code} 적용하기</button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
      {message && (
        <p className={`mb-4 rounded-control px-4 py-3 text-[13px] ${
          message.type === 'error' ? 'bg-critical-soft text-critical' : 'bg-positive-soft text-positive'
        }`}>
          {message.text}
        </p>
      )}

      {!hasActiveSub ? (
        /* ── 구독 시작 ── */
        <div className="rounded-panel border border-line bg-paper p-7">
          <div className="mb-1 flex items-center gap-2">
            <CreditCard className="h-5 w-5 text-ink" />
            <h2 className="text-[17px] font-semibold text-ink">훈프로 구독 시작</h2>
          </div>
          <p className="mb-6 text-[13px] text-ink-3">
            {sub?.status === 'canceled' ? '다시 구독하면 기존 데이터(관심 키워드·순위 추적 이력)를 그대로 이어서 사용합니다.' : '모든 AI 자동화 기능을 제한 없이 사용할 수 있습니다.'}
          </p>

          {/* 결제 주기 선택 — 연간이 먼저, 기본 선택 */}
          <div className="mb-4 grid grid-cols-2 gap-1 rounded-card border border-line bg-paper-2 p-1">
            {yearlyPlan && (
              <button
                onClick={() => selectPlan(yearlyPlan.id)}
                className={`relative rounded-control py-2 text-[13px] font-semibold transition-colors ${
                  selectedPlanId === yearlyPlan.id ? 'bg-ink text-paper' : 'text-ink-2 hover:text-ink'
                }`}
              >
                연간 결제
                {discountPct > 0 && (
                  <span className={`ml-1.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                    selectedPlanId === yearlyPlan.id ? 'bg-paper text-ink' : 'bg-positive-soft text-positive'
                  }`}>
                    {discountPct}% 할인
                  </span>
                )}
              </button>
            )}
            {monthlyPlan && (
              <button
                onClick={() => selectPlan(monthlyPlan.id)}
                className={`rounded-control py-2 text-[13px] font-semibold transition-colors ${
                  selectedPlanId === monthlyPlan.id ? 'bg-ink text-paper' : 'text-ink-2 hover:text-ink'
                }`}
              >
                월간 결제
              </button>
            )}
          </div>

          <div className="mb-5 rounded-card border border-line bg-paper-2 p-5">
            <div className="flex items-baseline justify-between">
              <span className="text-[14px] font-semibold text-ink">{selectedPlan.name}</span>
              <span className="text-right">
                <span className="text-[22px] font-bold tracking-tight text-ink">
                  {(selectedPlan.interval === 'year' ? Math.round(selectedPlan.price / 12) : selectedPlan.price).toLocaleString()}
                  <span className="ml-0.5 text-[13px] font-medium text-ink-3">원/월</span>
                </span>
                {/* 사업자 대상이라 부가세 별도로 적되, 실제로 카드에 찍히는 금액을
                    반드시 함께 보여준다. 결제창에서 처음 보면 속았다고 느낀다. */}
                <span className="block text-[12px] text-ink-3">부가세 별도</span>
                {selectedPlan.chargedPrice !== undefined && (
                  <span className="block text-[12px] font-medium text-ink-2">
                    실제 결제 {selectedPlan.chargedPrice.toLocaleString()}원
                    {selectedPlan.interval === 'year' ? ' (연 1회)' : '/월'}
                  </span>
                )}
                {selectedPlan.interval === 'year' && (
                  <span className="block text-[12px] text-ink-3">연 {selectedPlan.price.toLocaleString()}원 일시 결제</span>
                )}
              </span>
            </div>
            {selectedPlan.interval === 'year' && monthlyPlan && discountPct > 0 && (
              <p className="mt-2 text-[12.5px] font-medium text-positive">
                월간 결제({monthlyPlan.price.toLocaleString()}원/월) 대비 {discountPct}% 저렴합니다.
              </p>
            )}
            <ul className="mt-3 space-y-1 text-[12.5px] text-ink-2">
              <li>· 소싱AI · 순위 추적 · 리뷰 분석 · 광고 성과 분석</li>
              <li>· 정산AI (매출·순이익·재고·반품) · 코칭AI</li>
              <li>· {selectedPlan.interval === 'year' ? '매년' : '매월'} 자동결제, 언제든 해지 가능 (남은 기간까지 이용)</li>
            </ul>
          </div>

          {/* 쿠폰 */}
          <div className="mb-5">
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Ticket className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
                <input
                  type="text"
                  value={couponCode}
                  onChange={e => { setCouponCode(e.target.value.toUpperCase()); setCouponPreview(null); }}
                  onKeyDown={e => e.key === 'Enter' && handleCouponCheck()}
                  placeholder="쿠폰 코드 (선택)"
                  className="w-full rounded-control border border-line bg-paper-2 py-2.5 pl-9 pr-3 text-[13px] uppercase outline-none transition-colors placeholder:normal-case placeholder:text-ink-3 focus:border-accent focus:bg-paper"
                />
              </div>
              <button
                onClick={handleCouponCheck}
                disabled={busy || !couponCode.trim()}
                className="shrink-0 rounded-control border border-line px-4 py-2.5 text-[13px] font-medium text-ink transition-colors hover:bg-paper-2 disabled:opacity-40"
              >
                적용
              </button>
            </div>
            {couponPreview && (
              <p className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-positive">
                <BadgeCheck className="h-4 w-4" /> {couponPreview.description}
              </p>
            )}
          </div>

          <button
            onClick={handleStart}
            disabled={busy || !tossConfigured()}
            className="w-full rounded-control bg-ink py-3 text-[14px] font-semibold text-paper transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {/* 무료 기간은 쿠폰 유형이 아니라 일수로 본다 — '월 할인 + 7일 무료' 쿠폰도 있다 */}
            {(couponPreview?.trialDays ?? 0) > 0
              ? `카드 등록하고 ${couponPreview!.trialDays}일 무료로 시작하기`
              : `카드 등록하고 시작하기 — ${(couponPreview?.firstAmount ?? selectedPlan.chargedPrice ?? selectedPlan.price).toLocaleString()}원${selectedPlan.interval === 'year' ? ' (연 1회)' : '/월'}`}
          </button>
          {!tossConfigured() && (
            <p className="mt-2 text-center text-[12px] text-caution">결제 설정이 아직 완료되지 않았습니다. 관리자에게 문의하세요.</p>
          )}
          <p className="mt-3 text-center text-[11.5px] leading-relaxed text-ink-3">
            카드 정보는 토스페이먼츠에 안전하게 보관되며 서버에 저장되지 않습니다.<br />
            결제 후 7일 이내 한 번도 사용하지 않으셨다면 전액 환불됩니다.<br />
            월간은 이용을 시작한 뒤에는 환불되지 않고, 해지하면 결제한 기간까지 그대로 이용합니다.<br />
            연간은 해지 시 사용 기간을 월간 요금으로 재정산한 차액을 환불합니다.
          </p>
        </div>
      ) : (
        /* ── 마이페이지: 구독 관리 ── */
        <div className="space-y-5">
          <div className="rounded-panel border border-line bg-paper p-7">
            <div className="mb-5 flex items-center justify-between">
              <h2 className="text-[17px] font-semibold text-ink">내 구독</h2>
              <span className={`rounded-full px-2.5 py-1 text-[12px] font-semibold ${STATUS_LABEL[sub!.status]?.cls ?? ''}`}>
                {STATUS_LABEL[sub!.status]?.text ?? sub!.status}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 text-[13px] sm:grid-cols-2">
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">플랜</p>
                <p className="font-medium text-ink">
                  {plan?.name ?? '-'} · {(plan?.price ?? 0).toLocaleString()}원/{plan?.interval === 'year' ? '연' : '월'}
                </p>
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">등록 카드</p>
                <p className="font-medium text-ink">{sub!.cardSummary ?? '-'}</p>
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="mb-1 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">
                  <CalendarClock className="h-3.5 w-3.5" />{sub!.cancelAtPeriodEnd ? '이용 종료일' : '다음 결제일'}
                </p>
                <p className="font-medium text-ink">
                  {sub!.cancelAtPeriodEnd ? fmtDate(sub!.currentPeriodEnd) : fmtDate(sub!.nextBillingAt)}
                </p>
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">이용 기간</p>
                <p className="font-medium text-ink">{fmtDate(sub!.currentPeriodEnd)} 까지</p>
              </div>
            </div>

            {sub!.status === 'past_due' && (
              <p className="mt-4 flex items-start gap-2 rounded-control bg-caution-soft px-4 py-3 text-[12.5px] text-caution">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                결제가 실패해 재시도 중입니다 ({sub!.failCount}회). 카드 한도·유효기간을 확인하시거나 카드를 변경해주세요.
              </p>
            )}
            {sub!.status === 'paused' && (
              <p className="mt-4 flex items-start gap-2 rounded-control bg-critical-soft px-4 py-3 text-[12.5px] text-critical">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                결제가 3회 실패해 구독이 정지됐습니다. 데이터는 보존됩니다 — 카드를 다시 등록하면 즉시 복구됩니다.
              </p>
            )}
            {sub!.cancelAtPeriodEnd && sub!.status !== 'paused' && (
              <p className="mt-4 rounded-control bg-paper-2 px-4 py-3 text-[12.5px] text-ink-2">
                해지가 예약됐습니다. {fmtDate(sub!.currentPeriodEnd)}까지 이용할 수 있고 이후 자동결제되지 않습니다.
              </p>
            )}

            <div className="mt-5 flex flex-wrap gap-2">
              <button
                onClick={handleChangeCard}
                disabled={busy}
                className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-paper-2 disabled:opacity-40"
              >
                {sub!.status === 'paused' ? '카드 다시 등록하고 복구' : '카드 변경'}
              </button>
              {sub!.cancelAtPeriodEnd ? (
                <button
                  onClick={() => act(resumeSubscription, '해지 예약이 취소됐습니다. 구독이 계속됩니다.')}
                  disabled={busy}
                  className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-paper-2 disabled:opacity-40"
                >
                  해지 취소
                </button>
              ) : (
                <button
                  onClick={() => setCancelOpen(v => !v)}
                  disabled={busy}
                  className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink-3 transition-colors hover:bg-paper-2 hover:text-critical disabled:opacity-40"
                >
                  해지
                </button>
              )}
              <button
                onClick={() => {
                  const detail = plan?.interval === 'year'
                    ? '· 그 외에는 사용 기간을 월간 요금(할인 미적용)으로 재정산한 차액이 환불됩니다'
                    : '· 이미 이용을 시작하셨다면 환불되지 않습니다. [해지]로 기간까지 이용해주세요';
                  if (window.confirm(
                    `환불과 함께 즉시 이용이 종료됩니다.\n\n`
                    + `· 결제 후 7일 이내 미사용이면 전액 환불\n`
                    + `${detail}\n`
                    + `· 환불은 계정당 한 번뿐입니다\n\n`
                    + `기간을 끝까지 쓰고 자동결제만 멈추려면 [해지]를 눌러주세요. 진행할까요?`,
                  )) {
                    act(requestRefund, '환불 처리가 완료됐습니다.');
                  }
                }}
                disabled={busy}
                className="rounded-control px-4 py-2 text-[13px] font-medium text-ink-3 transition-colors hover:bg-paper-2 hover:text-critical disabled:opacity-40"
              >
                환불 요청
              </button>
            </div>

            {/* 쿠폰 추가 — 구독 중에도 무료 일수는 기간 연장으로, 할인은 다음 결제부터 반영된다 */}
            {(sub!.status === 'active' || sub!.status === 'trial') && (
              <div className="mt-5 rounded-card border border-line bg-paper-2 p-4">
                <p className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                  <Ticket className="h-4 w-4 text-accent" /> 쿠폰 추가
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={addCode}
                    onChange={e => { setAddCode(e.target.value.toUpperCase()); setAddPreview(null); }}
                    onKeyDown={e => e.key === 'Enter' && (addPreview ? handleAddCouponApply() : handleAddCouponPreview())}
                    placeholder="쿠폰 코드"
                    className="min-w-0 flex-1 rounded-control border border-line bg-paper px-3 py-2 text-[13px] uppercase outline-none transition-colors placeholder:normal-case placeholder:text-ink-3 focus:border-accent"
                  />
                  {addPreview ? (
                    <button
                      onClick={handleAddCouponApply}
                      disabled={busy}
                      className="shrink-0 rounded-control bg-ink px-4 py-2 text-[13px] font-semibold text-paper transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                      적용하기
                    </button>
                  ) : (
                    <button
                      onClick={handleAddCouponPreview}
                      disabled={busy || !addCode.trim()}
                      className="shrink-0 rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-paper disabled:opacity-40"
                    >
                      확인
                    </button>
                  )}
                </div>
                {addPreview ? (
                  <p className="mt-2 flex items-start gap-1.5 text-[12.5px] font-medium text-positive">
                    <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0" /> {addPreview.description}
                  </p>
                ) : (
                  <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">
                    무료 기간 쿠폰은 이용 기간이 그만큼 늘어나고, 할인 쿠폰은 다음 결제부터 적용됩니다.
                  </p>
                )}
              </div>
            )}

            {/* 두 버튼의 차이를 누르기 전에 알려준다. 확인창은 이미 누른 뒤다 */}
            <p className="mt-2 text-[11.5px] leading-relaxed text-ink-3">
              <b className="text-ink-2">해지</b>는 결제한 기간까지 그대로 쓰고 다음 결제만 멈춥니다. 되돌릴 수 있고, 대부분 이쪽이 유리합니다.
              <b className="text-ink-2"> 환불 요청</b>은 결제 후 7일 이내에 한 번도 사용하지 않으셨을 때 전액 돌려드립니다
              {plan?.interval === 'year' && ' (연간은 그 외에도 사용 기간을 월 요금으로 재정산해 환불)'}. 계정당 1회.
            </p>

            {/* 해지 사유 — 선택하지 않아도 해지는 진행된다 */}
            {cancelOpen && (
              <div className="mt-4 rounded-card border border-line bg-paper-2 p-4">
                <p className="text-[13.5px] font-semibold text-ink">해지하시는 이유를 알려주시겠어요?</p>
                <p className="mt-1 text-[12px] text-ink-2">
                  선택하지 않아도 해지됩니다. 남겨주시면 개선에 그대로 반영합니다.
                </p>

                <div className="mt-3 flex flex-col gap-1.5">
                  {CANCEL_REASONS.map(r => (
                    <label
                      key={r.value}
                      className="flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-control px-2 text-[13px] text-ink-2 transition-colors hover:bg-paper"
                    >
                      <input
                        type="radio"
                        name="cancel-reason"
                        value={r.value}
                        checked={cancelReason === r.value}
                        onChange={e => setCancelReason(e.target.value)}
                        className="accent-accent"
                      />
                      {r.label}
                    </label>
                  ))}
                </div>

                <textarea
                  value={cancelDetail}
                  onChange={e => setCancelDetail(e.target.value.slice(0, 500))}
                  rows={2}
                  placeholder="더 하고 싶은 말씀이 있다면 자유롭게 적어주세요. (선택)"
                  className="mt-3 w-full resize-none rounded-control border border-line bg-paper px-3 py-2 text-[13px] text-ink outline-none transition-colors focus:border-accent"
                />

                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    onClick={async () => {
                      await act(
                        () => cancelSubscription(cancelReason || undefined, cancelDetail || undefined),
                        '해지가 예약됐습니다. 남은 기간까지 이용할 수 있습니다.',
                      );
                      setCancelOpen(false);
                      setCancelReason('');
                      setCancelDetail('');
                    }}
                    disabled={busy}
                    className="min-h-[40px] rounded-control border border-critical/40 px-4 text-[13px] font-semibold text-critical transition-colors hover:bg-critical-soft disabled:opacity-40"
                  >
                    해지하기
                  </button>
                  <button
                    onClick={() => setCancelOpen(false)}
                    disabled={busy}
                    className="min-h-[40px] rounded-control border border-line px-4 text-[13px] font-medium text-ink-2 transition-colors hover:text-ink disabled:opacity-40"
                  >
                    계속 이용할게요
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 결제 이력 */}
          <div className="rounded-panel border border-line bg-paper p-7">
            <div className="mb-4 flex items-center gap-2">
              <Receipt className="h-4 w-4 text-ink" />
              <h3 className="text-[15px] font-semibold text-ink">결제 이력</h3>
            </div>
            {status!.payments.length === 0 ? (
              <p className="text-[13px] text-ink-3">아직 결제 이력이 없습니다.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead>
                    <tr className="border-b border-line text-left text-[11px] uppercase tracking-wide text-ink-3">
                      <th className="py-2 pr-4 font-semibold">일시</th>
                      <th className="py-2 pr-4 font-semibold">내용</th>
                      <th className="py-2 pr-4 text-right font-semibold">금액</th>
                      <th className="py-2 pr-4 font-semibold">상태</th>
                      <th className="py-2 font-semibold">영수증</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status!.payments.map((p, i) => (
                      <tr key={i} className="border-b border-line last:border-0">
                        <td className="whitespace-nowrap py-2.5 pr-4 text-ink-2">{fmtDate(p.approved_at ?? p.created_at)}</td>
                        <td className="py-2.5 pr-4 text-ink">{p.order_name}{p.discount > 0 && <span className="ml-1 text-positive">(-{p.discount.toLocaleString()}원)</span>}</td>
                        {/* 매출전표가 적격증빙이 되려면 공급가액과 세액이 보여야 한다 */}
                        <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums">
                          <span className="font-medium text-ink">{p.amount.toLocaleString()}원</span>
                          {p.supply_amount != null && p.vat_amount != null && (
                            <span className="block text-[11px] text-ink-3">
                              공급가액 {p.supply_amount.toLocaleString()} · 부가세 {p.vat_amount.toLocaleString()}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap py-2.5 pr-4">
                          <span className={p.status === 'paid' ? 'text-positive' : p.status === 'failed' && !isUnsettled(p) ? 'text-critical' : 'text-ink-2'}>
                            {isUnsettled(p) ? '확인 중' : PAYMENT_LABEL[p.status] ?? p.status}
                          </span>
                          {p.fail_reason && !isUnsettled(p) && <span className="ml-1 text-[11px] text-ink-3">({p.fail_reason})</span>}
                        </td>
                        <td className="py-2.5">
                          {p.receipt_url && (
                            <a href={p.receipt_url} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">보기</a>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
                  신용카드 매출전표가 부가가치세법상 적격증빙입니다. 위 공급가액·부가세로 매입세액 공제를 받으시면 됩니다.
                  카드결제만 지원하므로 세금계산서는 발급하지 않습니다 — 같은 거래에 둘 다 발급하면 이중공제가 됩니다.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 무료 가입 vs 구독 기능 비교 */}
      <FeatureCompare limits={status?.featureLimits} />

      {/* 친구 추천 */}
      {referral && referral.active && (
        <div className="rounded-panel border border-line bg-paper p-6">
          <div className="mb-1 flex items-center gap-2">
            <Gift className="h-4 w-4 text-accent" />
            <h3 className="text-[15px] font-semibold text-ink">친구 추천</h3>
          </div>
          <p className="text-[12.5px] text-ink-2">
            이 코드를 동료 셀러에게 공유하세요. 친구는 <b>첫 결제 {referral.value}% 할인</b>을 받고,
            친구가 결제를 마치면 <b className="text-accent">내 다음 결제에서 {won(referral.rewardAmount ?? 0)} 할인</b>됩니다.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="rounded-control border border-accent-line bg-accent-soft px-4 py-2 font-mono text-[15px] font-semibold tracking-wide text-accent">{referral.code}</span>
            <button onClick={copyReferral}
              className="rounded-control border border-line px-3 py-2 text-[13px] font-semibold text-ink-2 transition-colors hover:border-line-strong hover:text-ink">
              {refCopied ? '복사됨 ✓' : '코드 복사'}
            </button>
            <span className="ml-auto text-[12px] tabular-nums text-ink-3">지금까지 {referral.redeemedCount ?? 0}명이 사용했습니다</span>
          </div>
          {(referral.rewardPending ?? 0) > 0 && (
            <p className="mt-3 rounded-card border border-accent-line bg-accent-soft px-3 py-2 text-[12.5px] text-accent">
              적립된 추천 보상 <b>{referral.rewardPending}건</b> · 총 {won((referral.rewardAmount ?? 0) * referral.rewardPending)} — 다음 결제부터 한 건씩 자동으로 할인됩니다.
            </p>
          )}
          <p className="mt-2 text-[12px] text-ink-3">
            보상은 결제할 때마다 한 건씩 쓰입니다. 3명을 추천하면 다음 세 번의 결제가 각각 {won(referral.rewardAmount ?? 0)} 할인됩니다.
            월간·연간 어느 플랜이든 보상 금액은 같습니다.
          </p>
        </div>
      )}

      {/* 알림 이메일 설정 */}
      {emailOptOut !== null && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-line bg-paper p-6">
          <div>
            <h3 className="text-[15px] font-semibold text-ink">알림 이메일</h3>
            <p className="mt-1 text-[12.5px] text-ink-2">
              관심 상품 순위 급락 알림과 주간 리포트를 이메일로 받습니다. 결제 관련 안내 메일은 이 설정과 무관하게 항상 발송됩니다.
            </p>
          </div>
          <button onClick={toggleEmailPref} disabled={prefBusy} role="switch" aria-checked={!emailOptOut}
            className={`relative h-7 w-12 shrink-0 rounded-full transition-colors disabled:opacity-50 ${!emailOptOut ? 'bg-positive' : 'bg-line-strong'}`}>
            <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-paper shadow transition-all ${!emailOptOut ? 'left-[22px]' : 'left-0.5'}`} />
          </button>
        </div>
      )}

      {/* 회원 탈퇴 (개인정보보호법 — 이용자가 직접 삭제를 요청할 수 있어야 한다) */}
      <div className="rounded-panel border border-line bg-paper p-6">
        {!withdrawOpen ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-[15px] font-semibold text-ink">회원 탈퇴</h3>
              <p className="mt-1 text-[12.5px] text-ink-2">
                계정과 개인정보를 삭제합니다. 되돌릴 수 없습니다.
              </p>
            </div>
            <button
              onClick={() => { setWithdrawOpen(true); setMessage(null); }}
              className="shrink-0 rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink-3 transition-colors hover:border-critical/40 hover:text-critical"
            >
              탈퇴하기
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <h3 className="text-[15px] font-semibold text-ink">정말 탈퇴하시겠습니까?</h3>
            <ul className="space-y-1 text-[12.5px] leading-relaxed text-ink-2">
              <li>· 계정 정보(이름·연락처·이메일)가 삭제되고 <b className="text-ink">복구할 수 없습니다.</b></li>
              <li>· 관심 키워드, 순위 추적 이력, 저장한 작업물이 모두 삭제됩니다.</li>
              <li>· 결제 기록은 전자상거래법에 따라 5년간 보존된 뒤 파기됩니다.</li>
              <li>· 이용 중인 구독이 있다면 먼저 해지하거나 환불받아야 합니다. 해지했다면 남은 이용 기간은 탈퇴와 함께 사라집니다.</li>
            </ul>
            <input
              type="password"
              value={withdrawPassword}
              onChange={e => setWithdrawPassword(e.target.value)}
              placeholder="본인 확인을 위해 비밀번호를 입력해주세요"
              autoComplete="current-password"
              className="w-full rounded-control border border-line bg-paper-2 px-3.5 py-2.5 text-[13px] outline-none transition-colors placeholder:text-ink-3 focus:border-accent focus:bg-paper"
            />
            <div className="flex flex-wrap gap-2">
              <button
                onClick={handleWithdraw}
                disabled={busy}
                className="rounded-control bg-critical px-4 py-2 text-[13px] font-semibold text-paper transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {busy ? '처리 중...' : '탈퇴 확인'}
              </button>
              <button
                onClick={() => { setWithdrawOpen(false); setWithdrawPassword(''); }}
                disabled={busy}
                className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink transition-colors hover:bg-paper-2 disabled:opacity-40"
              >
                취소
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
