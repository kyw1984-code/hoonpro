import React, { useEffect, useState } from 'react';
import { Loader2, AlertTriangle, CalendarClock, Receipt, ArrowLeft, CreditCard, Check, ShieldCheck, Coins } from 'lucide-react';
import {
  AIKIM_NAME, AIKIM_PLANS, AIKIM_SITE, AIKIM_CREDIT_PACKS, AIKIM_CREDIT_NEED_PLAN, AIKIM_CREDIT_REFUND_TEXT, AIKIM_CREDIT_STATUS_TEXT,
  AIKIM_CREDIT_VALID_TEXT, type AikimPackId, type AikimPlanId,
} from '../../lib/aikim';
import {
  aikimCall, consumeAikimReturn, startAikimCard, takeTicket,
  type AikimCreditOrderView, type AikimCreditQuote, type AikimInfo,
} from '../../lib/aikimBilling';
import { isUnsettled } from '../../lib/billingSafety';
import { withVat } from '../../lib/vat';
import './aikim.css';

/**
 * AI 김선생 결제·구독 관리 화면.
 *
 * 훈프로 로그인 없이 열린다 — AI 김선생이 서명한 표가 신원이다. 표 없이 열면 AI 김선생 상품 안내만
 * 보여 준다(결제 사이트에 판매 상품·가격·환불 규정이 공개돼 있어야 한다).
 * 결제는 주식회사 오브원(훈프로)이 받고, 결과는 서버가 AI 김선생에 알린다.
 *
 * 겉모양은 AI 김선생(aikim.app)과 같게 한다 — 스타일은 ./aikim.css (.aikim 아래에서만 걸린다).
 */

const won = (n: number) => `${n.toLocaleString('ko-KR')}원`;
const fmtDate = (iso: string | null | undefined) => {
  if (!iso) return '-';
  const t = Date.parse(iso.length === 10 ? `${iso}T00:00:00+09:00` : iso);
  return Number.isFinite(t) ? new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'long' }).format(t) : '-';
};

const STATUS: Record<string, { text: string; cls: string }> = {
  active: { text: '구독 중', cls: 'ak-badge-ok' },
  past_due: { text: '결제 재시도 중', cls: 'ak-badge-warn' },
  paused: { text: '정지', cls: 'ak-badge-danger' },
  canceled: { text: '해지', cls: '' },
};

const POLICY = [
  '결제는 같은 회사인 주식회사 오브원(hoonproai.com)이 처리하며, 카드 명세서·영수증에는 주식회사 오브원으로 표시됩니다.',
  '표시 금액은 부가세 별도이며, 카드에는 부가세를 더한 금액이 결제됩니다.',
  '매월 같은 날 자동결제되며, 결제 7일 전에 이메일로 미리 알려 드립니다.',
  '결제 후 7일 이내에 한 번도 사용하지 않으셨다면 전액 환불됩니다(계정당 1회). 그 뒤에는 환불되지 않고, 해지하면 결제한 기간까지 이용한 뒤 다음 결제가 멈춥니다.',
  `추가 크레딧은 유료 요금제 이용 중에만 살 수 있고 ${AIKIM_CREDIT_VALID_TEXT} 동안 쓸 수 있습니다. ${AIKIM_CREDIT_REFUND_TEXT}`,
];

/** 주문 상태 — 회원에게 보여 주는 말 (지급 거절은 운영자가 확인 중인 상태로 보인다) */
const CREDIT_STATUS: Record<string, { text: string; cls: string }> = {
  charging: { text: AIKIM_CREDIT_STATUS_TEXT.charging, cls: 'ak-badge-warn' },
  paid: { text: AIKIM_CREDIT_STATUS_TEXT.grant_pending, cls: 'ak-badge-warn' },
  grant_pending: { text: AIKIM_CREDIT_STATUS_TEXT.grant_pending, cls: 'ak-badge-warn' },
  grant_failed: { text: '지급 확인 중', cls: 'ak-badge-warn' },
  granted: { text: AIKIM_CREDIT_STATUS_TEXT.granted, cls: 'ak-badge-ok' },
  refunding: { text: AIKIM_CREDIT_STATUS_TEXT.refunding, cls: 'ak-badge-warn' },
  revoked: { text: AIKIM_CREDIT_STATUS_TEXT.revoked, cls: 'ak-badge-warn' },
  refunded: { text: AIKIM_CREDIT_STATUS_TEXT.refunded, cls: '' },
};

const SETTINGS_URL = `${AIKIM_SITE}/app/settings?section=account`;

/** AI 김선생 로고 (aikim.app의 icon.svg와 같은 그림) */
function KimIcon({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="18" fill="#102e40" />
      <rect x="18" y="6" width="28" height="18" rx="6" fill="#ffc958" />
      <path d="M29 9v12l10-6z" fill="#102e40" />
      <g stroke="#fffef7" strokeWidth="4" fill="none">
        <circle cx="20" cy="37" r="9" />
        <circle cx="44" cy="37" r="9" />
        <path d="M29 36q3-3 6 0" />
      </g>
      <path d="M26 50q6 6 12 0" fill="none" stroke="#6ce0be" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

function Shell({ children, returnUrl }: { children: React.ReactNode; returnUrl?: string }) {
  useEffect(() => {
    const prev = document.title;
    document.title = `${AIKIM_NAME} · 결제`;
    return () => { document.title = prev; };
  }, []);
  return (
    <div className="aikim flex flex-col">
      <header className="ak-header">
        <div className="mx-auto flex w-full max-w-[720px] items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <a href={AIKIM_SITE} className="ak-brand"><KimIcon />{AIKIM_NAME}</a>
          <a href={returnUrl ?? AIKIM_SITE} className="ak-btn ak-btn-ghost">
            <ArrowLeft />돌아가기
          </a>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[720px] flex-1 px-4 pb-14 pt-8 sm:px-6">
        {children}
        <div className="mt-8 ak-hr pt-5">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold ak-muted"><ShieldCheck className="h-3.5 w-3.5" />결제 안내</p>
          <ul className="space-y-1.5 text-xs ak-faint">
            {POLICY.map(p => <li key={p}>· {p}</li>)}
          </ul>
        </div>
      </main>
    </div>
  );
}

function PlanFeatures({ credits }: { credits: number }) {
  return (
    <ul className="mt-3 space-y-1.5 text-sm">
      {[`매월 크레딧 ${credits.toLocaleString('ko-KR')}`, '검색 무제한(본인 유튜브 키)', '공통 패턴 분석 포함'].map(t => (
        <li key={t} className="flex items-start gap-1.5"><Check className="mt-0.5 h-4 w-4 shrink-0 ak-accent" /><span className="ak-num">{t}</span></li>
      ))}
    </ul>
  );
}

/** 표 없이 열었을 때 — 상품 안내만 (결제 사이트에 판매 상품이 공개돼 있어야 한다) */
function PublicInfo() {
  return (
    <Shell>
      <p className="ak-eyebrow">요금제</p>
      <h1 className="ak-title mt-1">{AIKIM_NAME} 구독 요금</h1>
      <p className="mt-2 ak-muted">유튜브 영상 기획·대본·제작을 돕는 AI 서비스입니다. 신청은 <a className="ak-link" href={SETTINGS_URL}>aikim.app</a>의 요금제 화면에서 합니다.</p>
      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        {Object.values(AIKIM_PLANS).map(p => (
          <div key={p.id} className="ak-card">
            <p className="ak-h2">{p.name}</p>
            <p className="mt-2 flex items-baseline gap-1"><span className="ak-stat">{won(p.price)}</span><span className="text-sm ak-muted">/ 월</span></p>
            <p className="mt-1 text-xs ak-faint">부가세 별도 · 실제 결제 {won(withVat(p.price).total)}</p>
            <PlanFeatures credits={p.credits} />
          </div>
        ))}
      </div>
      <p className="ak-h2 mt-8">추가 크레딧</p>
      <p className="mt-1 text-sm ak-muted">그 달 크레딧이 모자랄 때 한 번 결제로 더 삽니다. 유료 요금제 이용 중에만 살 수 있고 {AIKIM_CREDIT_VALID_TEXT} 동안 쓸 수 있습니다.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {Object.values(AIKIM_CREDIT_PACKS).map(p => (
          <div key={p.id} className="ak-card">
            <p className="font-semibold ak-num">크레딧 {p.credits.toLocaleString('ko-KR')}</p>
            <p className="mt-2 flex items-baseline gap-1"><span className="ak-stat">{won(p.price)}</span></p>
            <p className="mt-1 text-xs ak-faint">부가세 별도 · 실제 결제 {won(withVat(p.price).total)}</p>
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs ak-faint">{AIKIM_CREDIT_REFUND_TEXT}</p>
      <a href={SETTINGS_URL} className="ak-btn ak-btn-primary ak-btn-hero ak-btn-block mt-6">{AIKIM_NAME}에서 신청하기</a>
    </Shell>
  );
}

/**
 * 추가 크레딧 구매 확인 — 구독에 등록된 카드로 한 번 결제한다.
 * 화면을 열 때 서버가 주문 번호를 먼저 만들고, [결제]는 그 번호로만 한다 — 두 번 눌러도 한 번 결제된다.
 */
function CreditsBuy({ ticket, info, onChanged, onExpired, onManage }: {
  ticket: string; info: AikimInfo; onChanged: () => void; onExpired: () => void; onManage: () => void;
}) {
  const [pack, setPack] = useState<AikimPackId>(info.ticket.pack ?? 'c100');
  const [quote, setQuote] = useState<AikimCreditQuote | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ granted: boolean; credits: number; amount: number; receiptUrl: string | null } | null>(null);

  useEffect(() => {
    if (done) return;
    let alive = true;
    setQuote(null);
    aikimCall<AikimCreditQuote>('aikim-credits-order', ticket, { pack })
      .then(q => { if (alive) setQuote(q); })
      .catch((e: any) => {
        if (!alive) return;
        if (e?.data?.expired) onExpired();
        else setError(e?.message ?? '주문을 만들지 못했습니다.');
      });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pack, attempt, done]);

  const pay = async () => {
    if (!quote || busy) return;
    setBusy(true); setError(null);
    try {
      setDone(await aikimCall<{ granted: boolean; credits: number; amount: number; receiptUrl: string | null }>('aikim-credits-pay', ticket, { order: quote.order }));
    } catch (e: any) {
      if (e?.data?.expired) onExpired();
      setError(e?.message ?? '결제하지 못했습니다.');
      // 실패로 닫힌 주문은 다시 쓸 수 없다 — 새 주문 번호를 받는다. 결과를 모를 때는 받지 않는다(중복 결제 방지)
      if (e?.data?.code === 'failed') setAttempt(n => n + 1);
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  if (done) {
    return (
      <div className="ak-card">
        <p className="flex items-center gap-1.5 ak-h2"><Check className="h-5 w-5 ak-accent" />결제가 완료됐습니다</p>
        <p className="mt-1.5 ak-muted">
          크레딧 <b className="font-semibold ak-num" style={{ color: 'var(--ak-ink)' }}>{done.credits.toLocaleString('ko-KR')}</b>
          {done.granted ? `이 지급됐습니다. ${AIKIM_NAME}으로 돌아가면 바로 쓰실 수 있습니다.` : `을 결제했습니다(${won(done.amount)}). ${AIKIM_NAME}에 반영되기까지 잠시 걸릴 수 있습니다.`}
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <a href={info.ticket.returnUrl} className="ak-btn ak-btn-primary ak-btn-lg">{AIKIM_NAME}으로 돌아가기</a>
          {done.receiptUrl && <a href={done.receiptUrl} target="_blank" rel="noreferrer" className="ak-btn ak-btn-secondary ak-btn-lg">영수증 보기</a>}
        </div>
      </div>
    );
  }

  const chosen = info.packs.find(p => p.id === pack) ?? info.packs[0];
  const rows: [string, string][] = [
    ['묶음', chosen.name],
    ['크레딧', `${chosen.credits.toLocaleString('ko-KR')}`],
    ['공급가', won(chosen.price)],
    ['부가세', won(chosen.vat)],
    ['유효기간', AIKIM_CREDIT_VALID_TEXT],
    ['결제 카드', quote?.cardSummary ?? info.subscription?.cardSummary ?? '구독에 등록한 카드'],
  ];
  return (
    <>
      <p className="ak-eyebrow">추가 크레딧</p>
      <h1 className="ak-title mt-1">추가 크레딧 구매</h1>
      <p className="mt-1.5 ak-muted"><b className="font-semibold" style={{ color: 'var(--ak-ink)' }}>{info.ticket.email}</b> 계정에 지급됩니다. 그 달 요금제 크레딧을 먼저 쓰고, 모자랄 때 추가 크레딧을 씁니다.</p>

      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        {info.packs.map(p => (
          <button key={p.id} type="button" onClick={() => { setPack(p.id); setError(null); }} disabled={busy} aria-pressed={pack === p.id} className="ak-plan">
            <span className="flex items-center justify-between gap-2">
              <span className="ak-h2 ak-num">크레딧 {p.credits.toLocaleString('ko-KR')}</span>
              {pack === p.id ? <span className="ak-badge ak-badge-accent"><Check className="h-3 w-3" />선택됨</span> : null}
            </span>
            <span className="mt-2 flex items-baseline gap-1"><span className="ak-stat">{won(p.price)}</span></span>
            <span className="mt-1 block text-xs ak-faint">부가세 별도 · 실제 결제 {won(p.chargedPrice)}</span>
          </button>
        ))}
      </div>

      <div className="ak-card mt-4">
        <p className="font-semibold">구매 내용 확인</p>
        <dl className="ak-divide mt-2 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between gap-3 py-2">
              <dt className="ak-muted">{k}</dt><dd className="ak-num text-right">{v}</dd>
            </div>
          ))}
          <div className="flex items-center justify-between gap-3 py-2.5">
            <dt className="font-semibold">결제 금액 <span className="font-normal ak-muted">(부가세 포함)</span></dt>
            <dd className="ak-stat">{won(chosen.chargedPrice)}</dd>
          </div>
        </dl>
        <p className="mt-2 text-xs ak-faint">환불: {AIKIM_CREDIT_REFUND_TEXT}</p>
      </div>

      {error && <p role="alert" className="ak-notice ak-notice-danger mt-4">{error}</p>}
      <button type="button" onClick={pay} disabled={busy || !quote || !info.tossReady} className="ak-btn ak-btn-primary ak-btn-hero ak-btn-block mt-5">
        {busy || (!quote && !error) ? <Loader2 className="animate-spin" /> : <CreditCard />}
        {busy ? '결제 중...' : `등록된 카드로 결제 · ${won(chosen.chargedPrice)}`}
      </button>
      <p className="mt-2 text-center text-xs ak-faint">[결제]를 누르면 위 카드로 한 번 결제됩니다. 자동으로 다시 결제되지 않습니다.</p>
      {busy && <p className="mt-2 flex items-center justify-center gap-1.5 text-xs ak-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" />처리 중입니다. 창을 닫지 마세요.</p>}
      <p className="mt-4 text-center text-sm"><button type="button" onClick={onManage} disabled={busy} className="ak-link">구독·카드 관리 보기</button></p>
    </>
  );
}

/** 추가 크레딧 주문 목록 — 주문마다 환불(결제 후 7일 이내, 하나도 쓰지 않았을 때) */
function CreditOrders({ orders, busy, onRefund }: { orders: AikimCreditOrderView[]; busy: boolean; onRefund: (o: AikimCreditOrderView) => void }) {
  if (orders.length === 0) return null;
  return (
    <div className="ak-card mt-4">
      <p className="mb-2 flex items-center gap-1.5 font-semibold"><Coins className="h-4 w-4" />추가 크레딧</p>
      <ul className="ak-divide">
        {orders.map(o => (
          <li key={o.order} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="ak-num">{o.name} <span className={`ak-badge ${CREDIT_STATUS[o.status]?.cls ?? ''}`}>{CREDIT_STATUS[o.status]?.text ?? o.status}</span></p>
              <p className="text-xs ak-faint">
                {fmtDate(o.paidAt ?? o.createdAt)}
                {o.receiptUrl ? <> · <a className="ak-link" href={o.receiptUrl} target="_blank" rel="noreferrer">영수증</a></> : null}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <p className={`ak-num font-semibold ${o.status === 'refunded' ? 'ak-faint' : ''}`}>{won(o.amount)}</p>
              {o.refundable && <button type="button" disabled={busy} onClick={() => onRefund(o)} className="ak-btn ak-btn-danger">환불</button>}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs ak-faint">{AIKIM_CREDIT_REFUND_TEXT}</p>
    </div>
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
  // 추가 크레딧 표로 들어왔어도 [구독·카드 관리 보기]를 누르면 관리 화면을 본다
  const [manage, setManage] = useState(false);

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
      : aikimCall<{ synced: boolean; recovered?: boolean }>('aikim-subscribe', ticket, { authKey: ret.authKey, customerKey: ret.customerKey, plan: ret.plan })
          .then(r => setMessage({
            text: r.recovered ? '앞서 하신 결제가 확인되어, 추가 결제 없이 그 요금제로 시작됐습니다.' : r.synced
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
        <div className="ak-card">
          <p className="ak-h2">결제 화면이 만료됐습니다</p>
          <p className="mt-1 ak-muted">보안을 위해 결제 화면은 30분 동안만 열립니다. {AIKIM_NAME}의 요금제 화면에서 다시 열어 주세요.</p>
          <a href={SETTINGS_URL} className="ak-btn ak-btn-primary ak-btn-lg mt-4">요금제 화면 열기</a>
        </div>
      </Shell>
    );
  }
  if (loading || !info) {
    return (
      <Shell>
        <div className="flex items-center justify-center gap-2 py-24 ak-muted">
          {message ? <p className="ak-notice ak-notice-danger">{message.text}</p> : <><Loader2 className="h-5 w-5 animate-spin" /> 불러오는 중...</>}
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
  const wantsCredits = info.ticket.purpose === 'credits';
  const buying = wantsCredits && info.canBuyCredits && !manage;

  return (
    <Shell returnUrl={info.ticket.returnUrl}>
      {message && message.text && (
        <p role={message.type === 'error' ? 'alert' : 'status'} className={`ak-notice mb-5 ${message.type === 'error' ? 'ak-notice-danger' : 'ak-notice-ok'}`}>{message.text}</p>
      )}

      {wantsCredits && !info.canBuyCredits && (
        <p role="alert" className="ak-notice ak-notice-warn mb-5 flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />추가 크레딧은 {AIKIM_CREDIT_NEED_PLAN} 결제하지 않았습니다.
        </p>
      )}

      {buying ? (
        <CreditsBuy ticket={ticket} info={info} onChanged={load} onExpired={() => setExpired(true)} onManage={() => setManage(true)} />
      ) : !live ? (
        <>
          <p className="ak-eyebrow">요금제 신청</p>
          <h1 className="ak-title mt-1">{AIKIM_NAME} 구독 시작</h1>
          <p className="mt-1.5 ak-muted"><b className="font-semibold" style={{ color: 'var(--ak-ink)' }}>{info.ticket.email}</b> 계정에 적용됩니다.</p>

          <div className="mt-6 grid gap-3 sm:grid-cols-2">
            {info.plans.map(p => (
              <button key={p.id} type="button" onClick={() => setPlan(p.id)} aria-pressed={plan === p.id} className="ak-plan">
                <span className="flex items-center justify-between gap-2">
                  <span className="ak-h2">{p.name}</span>
                  {plan === p.id ? <span className="ak-badge ak-badge-accent"><Check className="h-3 w-3" />선택됨</span> : null}
                </span>
                <span className="mt-2 flex items-baseline gap-1"><span className="ak-stat">{won(p.price)}</span><span className="text-sm ak-muted">/ 월</span></span>
                <span className="mt-1 block text-xs ak-faint">부가세 별도 · 실제 결제 {won(p.chargedPrice)}</span>
                <PlanFeatures credits={p.credits} />
              </button>
            ))}
          </div>

          <button type="button" onClick={() => card('subscribe')} disabled={busy || !info.tossReady}
            className="ak-btn ak-btn-primary ak-btn-hero ak-btn-block mt-6">
            {busy ? <Loader2 className="animate-spin" /> : <CreditCard />}
            {busy ? '처리 중...' : `카드 등록하고 결제하기 · ${won(chosen.chargedPrice)}/월`}
          </button>
          {!info.tossReady && <p className="mt-2 text-center text-xs" style={{ color: 'var(--ak-warn)' }}>결제 설정이 아직 완료되지 않았습니다.</p>}
        </>
      ) : (
        <>
          <p className="ak-eyebrow">구독 관리</p>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            <h1 className="ak-title">내 구독</h1>
            <span className={`ak-badge ${STATUS[sub!.status]?.cls ?? ''}`}>{STATUS[sub!.status]?.text ?? sub!.status}</span>
          </div>
          <p className="mt-1.5 ak-muted">{info.ticket.email}</p>

          <div className="ak-card mt-5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="ak-tile">
                <p className="text-xs ak-muted">요금제</p>
                <p className="mt-1 font-semibold ak-num">{AIKIM_PLANS[sub!.plan]?.name ?? sub!.plan} · {won(withVat(AIKIM_PLANS[sub!.plan]?.price ?? 0).total)}/월</p>
                {sub!.nextPlan && <p className="mt-0.5 text-xs ak-accent">다음 결제부터 {AIKIM_PLANS[sub!.nextPlan].name}</p>}
              </div>
              <div className="ak-tile">
                <p className="text-xs ak-muted">등록 카드</p>
                <p className="mt-1 font-semibold">{sub!.cardSummary ?? '-'}</p>
              </div>
              <div className="ak-tile">
                <p className="flex items-center gap-1 text-xs ak-muted"><CalendarClock className="h-3.5 w-3.5" />{sub!.cancelAtPeriodEnd ? '이용 종료일' : '다음 결제일'}</p>
                <p className="mt-1 font-semibold">{sub!.cancelAtPeriodEnd ? fmtDate(sub!.currentPeriodEnd) : fmtDate(sub!.nextBillingAt)}</p>
              </div>
              <div className="ak-tile">
                <p className="text-xs ak-muted">이용 기간</p>
                <p className="mt-1 font-semibold">{fmtDate(sub!.currentPeriodEnd)}까지</p>
              </div>
            </div>

            {sub!.status === 'past_due' && (
              <p role="alert" className="ak-notice ak-notice-warn mt-4 flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />결제가 실패해 재시도 중입니다({sub!.failCount}회). 카드를 변경하면 바로 다시 결제합니다.
              </p>
            )}
            {sub!.status === 'paused' && (
              <p role="alert" className="ak-notice ak-notice-danger mt-4 flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />결제가 3회 실패해 정지됐습니다. 카드를 다시 등록하면 바로 복구됩니다.
              </p>
            )}
            {sub!.cancelAtPeriodEnd && sub!.status !== 'paused' && (
              <p className="ak-notice mt-4">해지가 예약됐습니다. {fmtDate(sub!.currentPeriodEnd)}까지 이용할 수 있고 이후 자동결제되지 않습니다.</p>
            )}

            {/* 요금제 변경 — 다음 결제일부터 */}
            {sub!.status !== 'paused' && !sub!.cancelAtPeriodEnd && (
              <div className="mt-5 ak-hr pt-4">
                <p className="text-sm font-semibold">요금제 변경 <span className="font-normal ak-muted">· 다음 결제일부터 적용</span></p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {info.plans.map(p => {
                    const target = sub!.nextPlan ?? sub!.plan;
                    const on = p.id === target;
                    return (
                      <button key={p.id} type="button" disabled={busy || on} aria-pressed={on}
                        onClick={() => act(() => aikimCall<{ message: string }>('aikim-change-plan', ticket, { plan: p.id }), r => r.message)}
                        className={`ak-btn ${on ? 'ak-btn-secondary' : 'ak-btn-ghost'}`} style={on ? { borderColor: 'var(--ak-accent)', color: 'var(--ak-accent)', opacity: 1, cursor: 'default' } : undefined}>
                        {on ? <Check /> : null}{p.name} <span className="ak-num font-normal">{won(p.chargedPrice)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="mt-5 flex flex-wrap gap-2 ak-hr pt-4">
              <button type="button" onClick={() => card('change-card')} disabled={busy} className="ak-btn ak-btn-secondary">
                <CreditCard />{sub!.status === 'paused' ? '카드 다시 등록하고 복구' : '카드 변경'}
              </button>
              {sub!.cancelAtPeriodEnd ? (
                <button type="button" onClick={() => act(() => aikimCall('aikim-resume', ticket), '해지 예약을 취소했습니다. 구독이 계속됩니다.')} disabled={busy} className="ak-btn ak-btn-primary">해지 취소</button>
              ) : (
                <button type="button" onClick={() => { if (window.confirm('해지하시겠어요?\n\n결제한 기간까지는 그대로 쓰시고, 다음 결제부터 멈춥니다.')) act(() => aikimCall('aikim-cancel', ticket), '해지가 예약됐습니다. 남은 기간까지 이용할 수 있습니다.'); }}
                  disabled={busy} className="ak-btn ak-btn-ghost">해지</button>
              )}
              <button type="button" onClick={() => { if (window.confirm('환불과 함께 바로 이용이 끝나고 무료 요금제로 바뀝니다.\n\n결제 후 7일 이내에 한 번도 사용하지 않으셨을 때만 전액 환불됩니다(계정당 1회). 진행할까요?')) act(() => aikimCall<{ refunded: number }>('aikim-refund', ticket), r => `${won(r.refunded)} 환불을 마쳤습니다.`); }}
                disabled={busy} className="ak-btn ak-btn-danger">환불 요청</button>
            </div>
            <p className="mt-3 text-xs ak-faint">
              <b className="font-semibold">해지</b>는 결제한 기간까지 쓰고 다음 결제만 멈춥니다. <b className="font-semibold">환불 요청</b>은 결제 후 7일 이내에 한 번도 쓰지 않으셨을 때 전액 돌려드립니다(계정당 1회).
            </p>
          </div>
        </>
      )}

      <CreditOrders orders={info.creditOrders ?? []} busy={busy}
        onRefund={o => {
          if (window.confirm(`${o.name} 결제를 환불할까요?\n\n${AIKIM_CREDIT_REFUND_TEXT}\n환불하면 이 묶음의 크레딧이 회수됩니다.`)) {
            act(() => aikimCall<{ refunded: number }>('aikim-credits-refund', ticket, { order: o.order }), r => `${won(r.refunded)} 환불을 마쳤습니다. 이 묶음의 크레딧은 회수됐습니다.`);
          }
        }} />

      {info.payments.length > 0 && (
        <div className="ak-card mt-4">
          <p className="mb-2 flex items-center gap-1.5 font-semibold"><Receipt className="h-4 w-4" />결제 내역</p>
          <ul className="ak-divide">
            {info.payments.map((p, i) => (
              <li key={i} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p>{p.order_name}</p>
                  <p className="text-xs ak-faint">{fmtDate(p.approved_at ?? p.created_at)}{p.status === 'failed' && p.fail_reason && !isUnsettled(p) ? ` · ${p.fail_reason}` : ''}</p>
                </div>
                <div className="shrink-0 text-right">
                  <p className={`ak-num font-semibold ${p.status === 'paid' ? '' : 'ak-faint'}`}>{won(p.amount)}</p>
                  <p className="text-xs">
                    {p.status === 'paid'
                      ? (p.receipt_url ? <a className="ak-link" href={p.receipt_url} target="_blank" rel="noreferrer">영수증</a> : <span className="ak-faint">결제 완료</span>)
                      : isUnsettled(p) ? <span className="ak-badge ak-badge-warn">확인 중</span>
                      : <span className={`ak-badge ${p.status === 'failed' ? 'ak-badge-danger' : ''}`}>{p.status === 'refunded' ? '환불됨' : p.status === 'failed' ? '실패' : p.status}</span>}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {busy && <p className="mt-3 flex items-center gap-1.5 text-xs ak-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" />처리 중입니다. 창을 닫지 마세요.</p>}
    </Shell>
  );
}
