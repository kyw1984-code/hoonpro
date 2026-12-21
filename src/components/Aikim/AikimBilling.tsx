import React, { useEffect, useState } from 'react';
import { CreditCard, Loader2, AlertTriangle, CalendarClock, Receipt, ArrowLeft, BadgeCheck } from 'lucide-react';
import { AIKIM_NAME, AIKIM_PLANS, AIKIM_SITE, type AikimPlanId } from '../../lib/aikim';
import { aikimCall, consumeAikimReturn, startAikimCard, takeTicket, type AikimInfo } from '../../lib/aikimBilling';
import { withVat } from '../../lib/vat';

/**
 * AI 김선생 결제·구독 관리 화면.
 *
 * 훈프로 로그인 없이 열린다 — AI 김선생이 서명한 표가 신원이다. 표 없이 열면 AI 김선생 상품 안내만
 * 보여 준다(결제 사이트에 판매 상품·가격·환불 규정이 공개돼 있어야 한다).
 * 결제는 주식회사 오브원(훈프로)이 받고, 결과는 서버가 AI 김선생에 알린다.
 */

const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return '-';
  const t = Date.parse(iso.length === 10 ? `${iso}T00:00:00+09:00` : iso);
  return Number.isFinite(t) ? new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'long' }).format(t) : '-';
};

const STATUS: Record<string, { text: string; cls: string }> = {
  active: { text: '구독 중', cls: 'bg-positive-soft text-positive' },
  past_due: { text: '결제 재시도 중', cls: 'bg-caution-soft text-caution' },
  paused: { text: '정지', cls: 'bg-critical-soft text-critical' },
  canceled: { text: '해지', cls: 'bg-paper-2 text-ink-3' },
};

const POLICY = [
  '결제는 주식회사 오브원(hoonproai.com)이 처리하며, 카드 명세서·영수증에는 주식회사 오브원으로 표시됩니다.',
  '표시 금액은 부가세 별도이며, 카드에는 부가세를 더한 금액이 결제됩니다.',
  '매월 같은 날 자동결제되며, 결제 7일 전에 이메일로 미리 알려 드립니다.',
  '결제 후 7일 이내에 한 번도 사용하지 않으셨다면 전액 환불됩니다(계정당 1회). 그 뒤에는 환불되지 않고, 해지하면 결제한 기간까지 이용한 뒤 다음 결제가 멈춥니다.',
];

function Shell({ children, returnUrl }: { children: React.ReactNode; returnUrl?: string }) {
  return (
    <div className="min-h-screen bg-ground px-4 py-10 text-ink">
      <div className="mx-auto w-full max-w-[640px]">
        <div className="mb-6 flex items-center justify-between gap-3">
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-widest text-accent">{AIKIM_NAME} · 결제</p>
            <p className="mt-0.5 text-[12px] text-ink-3">결제 처리: 주식회사 오브원 (hoonproai.com)</p>
          </div>
          <a href={returnUrl ?? AIKIM_SITE} className="flex items-center gap-1 rounded-control border border-line px-3 py-1.5 text-[12.5px] text-ink-2 hover:text-ink">
            <ArrowLeft className="h-3.5 w-3.5" /> {AIKIM_NAME}으로 돌아가기
          </a>
        </div>
        {children}
        <ul className="mt-6 space-y-1 text-[11.5px] leading-relaxed text-ink-3">
          {POLICY.map(p => <li key={p}>· {p}</li>)}
        </ul>
      </div>
    </div>
  );
}

/** 표 없이 열었을 때 — 상품 안내만 (결제 사이트에 판매 상품이 공개돼 있어야 한다) */
function PublicInfo() {
  return (
    <Shell>
      <div className="rounded-panel border border-line bg-paper p-6">
        <h1 className="text-[19px] font-semibold">{AIKIM_NAME} 구독 요금</h1>
        <p className="mt-1 text-[13px] text-ink-2">유튜브 영상 기획·대본·제작을 돕는 AI 서비스입니다. 신청은 <a className="text-accent underline" href={`${AIKIM_SITE}/app/settings?section=account`}>aikim.app</a>의 요금제 화면에서 합니다.</p>
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          {Object.values(AIKIM_PLANS).map(p => (
            <div key={p.id} className="rounded-card border border-line bg-paper-2 p-4">
              <p className="text-[14px] font-semibold">{p.name}</p>
              <p className="mt-1 text-[20px] font-bold">{won(p.price)}<span className="text-[12px] font-medium text-ink-3"> /월 · 부가세 별도</span></p>
              <p className="text-[12px] text-ink-2">실제 결제 {won(withVat(p.price).total)}/월 · 매월 크레딧 {p.credits.toLocaleString('ko-KR')}</p>
            </div>
          ))}
        </div>
      </div>
    </Shell>
  );
}

export function AikimBilling() {
  const [ticket] = useState(() => takeTicket());
  const [info, setInfo] = useState<AikimInfo | null>(null);
  const [loading, setLoading] = useState(Boolean(ticket));
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  const [message, setMessage] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [plan, setPlan] = useState<AikimPlanId>('lite');

  const load = async () => {
    if (!ticket) return;
    try {
      const data = await aikimCall<AikimInfo>('aikim-info', ticket);
      setInfo(data);
      setPlan(data.subscription?.nextPlan ?? data.subscription?.plan ?? data.ticket.plan ?? 'lite');
    } catch (e: any) {
      if (e?.data?.expired) setExpired(true);
      else setMessage({ text: e?.message ?? '정보를 불러오지 못했습니다.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!ticket) return;
    const ret = consumeAikimReturn();
    if (!ret) { load(); return; }
    if (ret.result === 'fail' || !ret.authKey || !ret.customerKey) {
      setMessage({ text: ret.errorMessage ?? '카드 등록이 취소됐습니다.', type: 'error' });
      load();
      return;
    }
    setBusy(true);
    (ret.mode === 'change-card'
      ? aikimCall<{ reactivated: boolean }>('aikim-change-card', ticket, { authKey: ret.authKey, customerKey: ret.customerKey })
          .then(r => setMessage({ text: r.reactivated ? '카드를 바꾸고 결제를 마쳤습니다. 구독이 다시 시작됐습니다.' : '카드를 변경했습니다.', type: 'success' }))
      : aikimCall<{ synced: boolean }>('aikim-subscribe', ticket, { authKey: ret.authKey, customerKey: ret.customerKey, plan: ret.plan })
          .then(r => setMessage({
            text: r.synced
              ? `결제가 완료됐습니다. ${AIKIM_NAME}으로 돌아가면 바로 쓰실 수 있습니다.`
              : `결제가 완료됐습니다. ${AIKIM_NAME}에 반영되기까지 잠시 걸릴 수 있습니다.`,
            type: 'success',
          })))
      .catch((e: any) => {
        if (e?.data?.expired) setExpired(true);
        setMessage({ text: e?.message ?? '처리하지 못했습니다.', type: 'error' });
      })
      .finally(() => { setBusy(false); load(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!ticket) return <PublicInfo />;
  if (expired) {
    return (
      <Shell>
        <div className="rounded-panel border border-line bg-paper p-6 text-[14px]">
          <p className="font-semibold">결제 화면이 만료됐습니다</p>
          <p className="mt-1 text-ink-2">보안을 위해 결제 화면은 30분 동안만 열립니다. {AIKIM_NAME}의 요금제 화면에서 다시 열어 주세요.</p>
          <a href={`${AIKIM_SITE}/app/settings?section=account`} className="mt-4 inline-block rounded-control bg-ink px-4 py-2 text-[13px] font-semibold text-paper">{AIKIM_NAME} 요금제 화면 열기</a>
        </div>
      </Shell>
    );
  }
  if (loading || !info) {
    return (
      <Shell>
        <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-ink-3">
          {message ? <p className="text-critical">{message.text}</p> : <><Loader2 className="h-5 w-5 animate-spin" /> 불러오는 중...</>}
        </div>
      </Shell>
    );
  }

  const act = async (fn: () => Promise<any>, done: string | ((r: any) => string)) => {
    setBusy(true); setMessage(null);
    try {
      const r = await fn();
      setMessage({ text: typeof done === 'string' ? done : done(r), type: 'success' });
      await load();
    } catch (e: any) {
      if (e?.data?.expired) setExpired(true);
      setMessage({ text: e?.message ?? '처리하지 못했습니다.', type: 'error' });
    } finally {
      setBusy(false);
    }
  };
  const card = (mode: 'subscribe' | 'change-card') => act(() => startAikimCard(mode, mode === 'subscribe' ? plan : null), '');

  const sub = info.subscription;
  const live = sub && sub.status !== 'canceled';
  const chosen = info.plans.find(p => p.id === plan) ?? info.plans[0];

  return (
    <Shell returnUrl={info.ticket.returnUrl}>
      {message && message.text && (
        <p className={`mb-4 rounded-control px-4 py-3 text-[13px] ${message.type === 'error' ? 'bg-critical-soft text-critical' : 'bg-positive-soft text-positive'}`}>{message.text}</p>
      )}

      {!live ? (
        <div className="rounded-panel border border-line bg-paper p-6">
          <div className="mb-1 flex items-center gap-2"><CreditCard className="h-5 w-5" /><h1 className="text-[17px] font-semibold">{AIKIM_NAME} 구독 시작</h1></div>
          <p className="mb-5 text-[13px] text-ink-3">{info.ticket.email} 계정에 적용됩니다.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {info.plans.map(p => (
              <button key={p.id} onClick={() => setPlan(p.id)}
                className={`rounded-card border p-4 text-left transition-colors ${plan === p.id ? 'border-accent bg-paper-2' : 'border-line hover:border-line-strong'}`}>
                <p className="text-[14px] font-semibold">{p.name}</p>
                <p className="mt-1 text-[20px] font-bold">{won(p.price)}<span className="text-[12px] font-medium text-ink-3"> /월</span></p>
                <p className="text-[12px] text-ink-3">부가세 별도 · 실제 결제 {won(p.chargedPrice)}</p>
                <p className="mt-2 text-[12px] text-ink-2">매월 크레딧 {p.credits.toLocaleString('ko-KR')}</p>
              </button>
            ))}
          </div>
          <button onClick={() => card('subscribe')} disabled={busy || !info.tossReady}
            className="mt-5 w-full rounded-control bg-ink py-3 text-[14px] font-semibold text-paper hover:opacity-90 disabled:opacity-40">
            {busy ? '처리 중...' : `카드 등록하고 결제하기 — ${won(chosen.chargedPrice)}/월`}
          </button>
          {!info.tossReady && <p className="mt-2 text-center text-[12px] text-caution">결제 설정이 아직 완료되지 않았습니다.</p>}
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-panel border border-line bg-paper p-6">
            <div className="mb-4 flex items-center justify-between">
              <h1 className="text-[17px] font-semibold">내 구독</h1>
              <span className={`rounded-full px-2.5 py-1 text-[12px] font-semibold ${STATUS[sub!.status]?.cls ?? ''}`}>{STATUS[sub!.status]?.text ?? sub!.status}</span>
            </div>
            <div className="grid gap-3 text-[13px] sm:grid-cols-2">
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="text-[11px] font-semibold text-ink-3">요금제</p>
                <p className="mt-1 font-medium">{AIKIM_PLANS[sub!.plan]?.name ?? sub!.plan} · {won(withVat(AIKIM_PLANS[sub!.plan]?.price ?? 0).total)}/월</p>
                {sub!.nextPlan && <p className="mt-0.5 text-[12px] text-accent">다음 결제부터 {AIKIM_PLANS[sub!.nextPlan].name}</p>}
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="text-[11px] font-semibold text-ink-3">등록 카드</p>
                <p className="mt-1 font-medium">{sub!.cardSummary ?? '-'}</p>
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="flex items-center gap-1 text-[11px] font-semibold text-ink-3"><CalendarClock className="h-3.5 w-3.5" />{sub!.cancelAtPeriodEnd ? '이용 종료일' : '다음 결제일'}</p>
                <p className="mt-1 font-medium">{sub!.cancelAtPeriodEnd ? fmtDate(sub!.currentPeriodEnd) : fmtDate(sub!.nextBillingAt)}</p>
              </div>
              <div className="rounded-card border border-line bg-paper-2 p-4">
                <p className="text-[11px] font-semibold text-ink-3">이용 기간</p>
                <p className="mt-1 font-medium">{fmtDate(sub!.currentPeriodEnd)}까지</p>
              </div>
            </div>

            {sub!.status === 'past_due' && (
              <p className="mt-4 flex items-start gap-2 rounded-control bg-caution-soft px-4 py-3 text-[12.5px] text-caution">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />결제가 실패해 재시도 중입니다 ({sub!.failCount}회). 카드를 변경하면 바로 다시 결제합니다.
              </p>
            )}
            {sub!.status === 'paused' && (
              <p className="mt-4 flex items-start gap-2 rounded-control bg-critical-soft px-4 py-3 text-[12.5px] text-critical">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />결제가 3회 실패해 정지됐습니다. 카드를 다시 등록하면 바로 복구됩니다.
              </p>
            )}
            {sub!.cancelAtPeriodEnd && sub!.status !== 'paused' && (
              <p className="mt-4 rounded-control bg-paper-2 px-4 py-3 text-[12.5px] text-ink-2">해지가 예약됐습니다. {fmtDate(sub!.currentPeriodEnd)}까지 이용할 수 있고 이후 자동결제되지 않습니다.</p>
            )}

            {/* 요금제 변경 — 다음 결제일부터 */}
            {sub!.status !== 'paused' && !sub!.cancelAtPeriodEnd && (
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] text-ink-3">다음 결제부터</span>
                {info.plans.map(p => {
                  const target = sub!.nextPlan ?? sub!.plan;
                  return (
                    <button key={p.id} disabled={busy || p.id === target}
                      onClick={() => act(() => aikimCall<{ message: string }>('aikim-change-plan', ticket, { plan: p.id }), r => r.message)}
                      className={`rounded-control border px-3 py-1.5 text-[12.5px] ${p.id === target ? 'border-accent text-accent' : 'border-line text-ink-2 hover:text-ink'} disabled:cursor-default`}>
                      {p.name} {won(p.chargedPrice)}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-5 flex flex-wrap gap-2">
              <button onClick={() => card('change-card')} disabled={busy}
                className="rounded-control border border-line px-4 py-2 text-[13px] font-medium hover:bg-paper-2 disabled:opacity-40">
                {sub!.status === 'paused' ? '카드 다시 등록하고 복구' : '카드 변경'}
              </button>
              {sub!.cancelAtPeriodEnd ? (
                <button onClick={() => act(() => aikimCall('aikim-resume', ticket), '해지 예약을 취소했습니다. 구독이 계속됩니다.')} disabled={busy}
                  className="rounded-control border border-line px-4 py-2 text-[13px] font-medium hover:bg-paper-2 disabled:opacity-40">해지 취소</button>
              ) : (
                <button onClick={() => { if (window.confirm('해지하시겠어요?\n\n결제한 기간까지는 그대로 쓰시고, 다음 결제부터 멈춥니다.')) act(() => aikimCall('aikim-cancel', ticket), '해지가 예약됐습니다. 남은 기간까지 이용할 수 있습니다.'); }}
                  disabled={busy} className="rounded-control border border-line px-4 py-2 text-[13px] font-medium text-ink-3 hover:text-critical disabled:opacity-40">해지</button>
              )}
              <button onClick={() => { if (window.confirm('환불과 함께 바로 이용이 끝나고 무료 요금제로 바뀝니다.\n\n결제 후 7일 이내에 한 번도 사용하지 않으셨을 때만 전액 환불됩니다(계정당 1회). 진행할까요?')) act(() => aikimCall<{ refunded: number }>('aikim-refund', ticket), r => `${won(r.refunded)} 환불을 마쳤습니다.`); }}
                disabled={busy} className="rounded-control px-4 py-2 text-[13px] font-medium text-ink-3 hover:text-critical disabled:opacity-40">환불 요청</button>
            </div>
          </div>
        </div>
      )}

      {info.payments.length > 0 && (
        <div className="mt-4 rounded-panel border border-line bg-paper p-6">
          <p className="mb-3 flex items-center gap-1.5 text-[14px] font-semibold"><Receipt className="h-4 w-4" />결제 내역</p>
          <ul className="divide-y divide-line text-[13px]">
            {info.payments.map((p, i) => (
              <li key={i} className="flex items-center justify-between gap-3 py-2">
                <div>
                  <p className="text-ink">{p.order_name}</p>
                  <p className="text-[11.5px] text-ink-3">{fmtDate(p.approved_at ?? p.created_at)}{p.status === 'failed' && p.fail_reason ? ` · ${p.fail_reason}` : ''}</p>
                </div>
                <div className="text-right">
                  <p className={p.status === 'paid' ? 'text-ink' : 'text-ink-3'}>{won(p.amount)}</p>
                  <p className="text-[11px] text-ink-3">
                    {p.status === 'paid' ? (p.receipt_url ? <a className="text-accent underline" href={p.receipt_url} target="_blank" rel="noreferrer">영수증</a> : '결제 완료')
                      : p.status === 'refunded' ? '환불됨' : p.status === 'failed' ? '실패' : p.status}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {busy && <p className="mt-3 flex items-center gap-1.5 text-[12px] text-ink-3"><BadgeCheck className="h-3.5 w-3.5" />처리 중입니다. 창을 닫지 마세요.</p>}
    </Shell>
  );
}
