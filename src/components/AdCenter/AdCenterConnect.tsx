/**
 * 광고센터 연결 카드 — 광고비를 버튼 하나로 가져오게 하는 즐겨찾기.
 *
 * 즐겨찾기 바에 한 번 끌어다 놓으면, 이후 광고센터에 들어가 그 버튼을 누를 때마다
 * 고른 기간의 광고비가 훈프로에 들어온다. 로그인 정보는 어디에도 저장되지 않는다.
 *
 * 기간은 고르게 해 뒀다. 30일은 우리가 정한 값이지 쿠팡의 상한이 아니다. 다만
 * 길게 잡을수록 보고서 생성이 오래 걸리고, 쿠팡이 어느 길이부터 거절하는지는
 * 문서에 없다. 고정해 두면 거절당하는 날 코드를 고쳐 배포할 때까지 못 쓴다.
 * 고르게 두면 그 자리에서 짧은 쪽을 눌러 쓰면 된다.
 *
 * "마지막 반영"을 함께 보여준다. 광고비가 빠진 채로 순이익을 보면 실제보다
 * 크게 나오는데, 언제까지 들어와 있는지 모르면 그걸 알아챌 길이 없다.
 */
import { ExtInstallButton } from '../ExtInstallGuide';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BookmarkPlus, Check, Copy, Download, Loader2, Megaphone, PlayCircle, Zap } from 'lucide-react';
import { AD_COLLECT_DAYS, buildAdBookmarklet, ymdToIso } from '../../lib/adCollector';
import { base64ToBuffer, runAdReportViaExtension, waitForExtension } from '../../lib/hoonproExt';
import { saveAdReportBuffer } from '../../lib/adReportSave';
import { coupangApi, sinceText } from '../../lib/coupang';
import { COUPANG_AUTO_PAUSED } from '../../lib/coupangPolicy';
import { AdReportUpload } from './AdReportUpload';

/** 고를 수 있는 수집 기간 */
const DAY_CHOICES = [30, 90, 180, 365] as const;


export function AdCenterConnect({ compact = false, bookmarkOnly = false }: { compact?: boolean; /** 확장프로그램 버튼을 감추고 즐겨찾기 방법만 보여 준다 (광고분석AI의 [다른 방법]) */ bookmarkOnly?: boolean }) {
  const [days, setDays] = useState<number>(AD_COLLECT_DAYS);
  const bookmarklet = useMemo(() => buildAdBookmarklet(window.location.origin, days), [days]);
  const [copied, setCopied] = useState(false);
  // React는 href에 javascript: 주소를 넣으면 보안상 막힌 주소로 바꿔 버린다.
  // 북마클릿은 그게 본질이라, React를 거치지 않고 DOM에 직접 넣는다.
  const linkRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    linkRef.current?.setAttribute('href', bookmarklet);
  }, [bookmarklet]);
  // 마지막 날짜만 보여주면 "90일로 받았는데 진짜 90일이 들어왔나"를 알 수가 없다.
  // 첫 날짜와 실제로 값이 있는 날수를 함께 본다. 기간에 구멍이 있으면 날수가
  // 기간보다 적게 나오므로 그것도 여기서 드러난다.
  const [span, setSpan] = useState<{ first: string; last: string; days: number } | null | undefined>(undefined);

  // 쇼크트리AI(확장 프로그램)가 있으면 광고센터에 가지 않고 여기서 바로 받는다
  const [ext, setExt] = useState<string | null>(null);
  const [extBusy, setExtBusy] = useState<string | null>(null);
  const [extMsg, setExtMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { void waitForExtension().then(setExt); }, []);
  const loadSpan = () => coupangApi
    .adCosts(400)
    .then(r => {
      const dates = r.days.map(d => d.date).sort();
      setSpan(dates.length ? { first: dates[0], last: dates[dates.length - 1], days: dates.length } : null);
    })
    .catch(() => setSpan(null));
  const fetchViaExtension = async () => {
    setExtMsg(null); setExtBusy('광고센터에 연결하는 중...');
    try {
      const p = await runAdReportViaExtension(days, step => setExtBusy(step || '진행 중...'));
      const from = ymdToIso(p.from), to = ymdToIso(p.to);
      if (!from || !to) throw new Error('기간 정보가 없습니다.');
      setExtBusy('훈프로에 저장하는 중...');
      let total = 0, n = 0, estimated = false;
      if (p.url) {
        const r = await coupangApi.adImportUrl(p.url, from, to);
        total = r.total; n = r.days; estimated = r.source === 'spread';
      } else if (p.base64) {
        const r = await saveAdReportBuffer(base64ToBuffer(p.base64), from, to, { contentType: p.contentType, dateGroup: p.dateGroup });
        total = r.total; n = r.days; estimated = r.estimated;
      } else throw new Error('보고서 파일이 비어 있습니다.');
      await loadSpan();
      setExtMsg({ ok: true, text: `광고비가 반영됐습니다 — ${from} ~ ${to}, ${n}일, 합계 ${Math.round(total).toLocaleString('ko-KR')}원${estimated ? ' (일자 구분 없는 보고서라 기간에 나눠 넣음)' : ''}. 광고분석AI에도 들어갔습니다. 순이익 숫자는 새로고침하면 바뀝니다.` });
    } catch (e: any) {
      setExtMsg({ ok: false, text: e?.message || '가져오지 못했습니다.' });
    } finally {
      setExtBusy(null);
    }
  };

  useEffect(() => {
    coupangApi
      .adCosts(400)
      .then(r => {
        const dates = r.days.map(d => d.date).sort();
        setSpan(dates.length ? { first: dates[0], last: dates[dates.length - 1], days: dates.length } : null);
      })
      .catch(() => setSpan(null));
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(bookmarklet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      /* 클립보드가 막힌 환경 — 아래 안내 문구가 대신한다 */
    }
  };

  const last = span === undefined
    ? '확인 중...'
    : span === null
      ? '아직 없음'
      : `${span.first} ~ ${span.last} · ${span.days}일 (마지막 ${sinceText(`${span.last}T00:00:00+09:00`)})`;

  // 쿠팡 정책으로 광고센터를 대신 읽는 길(확장프로그램·즐겨찾기)을 멈췄다 — 회원이 직접 받은 보고서 파일을 올린다
  if (COUPANG_AUTO_PAUSED) {
    return (
      <div className="rounded-panel border border-line bg-paper px-5 py-4">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-accent-soft">
            <Megaphone className="h-4 w-4 text-accent" />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-ink">광고비 넣기 — 광고센터 보고서 파일 올리기</h3>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-2">
              쿠팡이 12월 4일부터 프로그램이 쿠팡 화면을 대신 읽는 것을 금지해, 버튼으로 가져오던 방식을 멈췄습니다.
              광고센터에서 보고서를 직접 내려받아 올리면 예전과 똑같이 순이익과 광고분석AI에 반영됩니다.
            </p>
            <p className="mt-1 text-[11.5px] text-ink-3">광고비 들어온 기간: {last}</p>
          </div>
        </div>
        <div className="mt-3"><AdReportUpload compact={compact} onSaved={loadSpan} /></div>
      </div>
    );
  }

  return (
    <div className="rounded-panel border border-line bg-paper px-5 py-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-accent-soft">
          <Megaphone className="h-4 w-4 text-accent" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-ink">광고센터 연결 — 광고비를 버튼 하나로</h3>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-2">
            {bookmarkOnly ? (
              <>아래 버튼을 브라우저 <b className="text-ink">즐겨찾기 바에 한 번 끌어다 놓으세요</b>. 이후 광고센터에 들어가서 그 즐겨찾기를
              누르면 최근 {days}일 광고비와 보고서가 자동으로 들어옵니다. 로그인 정보는 어디에도 저장되지 않습니다.</>
            ) : (
              <>같은 크롬에서 <b className="text-ink">광고센터에 로그인해 두고</b> 아래 버튼을 누르면 최근 {days}일 광고비와 보고서가 바로 들어옵니다.
              파일을 내려받지 않고, 로그인 정보는 어디에도 저장되지 않습니다.</>
            )}
          </p>
          <p className="mt-1 text-[11.5px] text-ink-3">광고비 들어온 기간: {last}</p>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[11.5px] text-ink-3">가져올 기간</span>
        {DAY_CHOICES.map(d => (
          <button
            key={d}
            type="button"
            onClick={() => setDays(d)}
            className={`min-h-[32px] rounded-control border px-2.5 text-[12px] font-medium transition-colors ${
              days === d ? 'border-accent bg-accent-soft text-accent' : 'border-line text-ink-3 hover:border-line-strong hover:text-ink-2'
            }`}
          >
            {d}일
          </button>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-ink-3">
        길게 잡을수록 보고서가 만들어지는 데 오래 걸립니다. 쿠팡이 거절하면 짧은 기간으로 다시 해 주세요.
        이미 받아 둔 날짜는 덮어쓰기만 하므로 여러 번 눌러도 광고비가 두 번 잡히지 않습니다.
      </p>

      {bookmarkOnly ? null : ext ? (
        <div className="mt-3 rounded-control border border-accent bg-accent-soft px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => void fetchViaExtension()} disabled={!!extBusy}
              className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-semibold text-white hover:bg-accent-hover disabled:opacity-60">
              {extBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
              {extBusy ? '가져오는 중' : `광고센터에서 바로 가져오기 (${days}일)`}
            </button>
            <span className="text-[11.5px] text-ink-2">쇼크트리AI 사용 중 · 같은 크롬에서 광고센터에 로그인돼 있어야 합니다</span>
          </div>
          {(extBusy || extMsg) && (
            <p className={`mt-2 text-[12px] ${extBusy ? 'text-ink-2' : extMsg?.ok ? 'text-positive' : 'text-critical'}`}>{extBusy ?? extMsg?.text}</p>
          )}
        </div>
      ) : (
        <p className="mt-3 text-[12px] text-ink-2">
          <ExtInstallButton className="inline-flex items-center gap-1 font-semibold text-accent hover:underline"><Download className="h-3.5 w-3.5" />쇼크트리AI(크롬 확장프로그램)</ExtInstallButton>
          를 설치하면 광고센터에 가지 않고 이 화면에서 버튼 하나로 가져옵니다. 설치한 뒤 같은 크롬에서 광고센터에 로그인해 두세요.
        </p>
      )}
      {/* 즐겨찾기 방법은 확장프로그램을 못 쓰는 때의 예비다 — 접어 둔다 (광고분석AI의 [다른 방법]에서는 펴서 보여 준다) */}
      <details className="mt-3" open={bookmarkOnly}>
      {!bookmarkOnly && <summary className="cursor-pointer text-[11.5px] font-semibold text-ink-3 hover:text-ink-2">확장프로그램을 쓸 수 없을 때 — 즐겨찾기로 가져오기</summary>}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {/* href가 javascript: 라 클릭은 막고 드래그만 살린다. 여기서 실행되면 광고센터가 아니라고 안내만 뜬다 */}
        <a
          ref={linkRef}
          onClick={e => e.preventDefault()}
          draggable
          title="이 버튼을 즐겨찾기 바로 끌어다 놓으세요"
          className="inline-flex cursor-grab items-center gap-1.5 rounded-control border border-accent bg-accent-soft px-3.5 py-2 text-[12.5px] font-semibold text-ink active:cursor-grabbing"
        >
          <BookmarkPlus className="h-4 w-4 text-accent" />
          훈프로 광고비 가져오기
        </a>
        <button
          onClick={copy}
          className="inline-flex items-center gap-1.5 rounded-control border border-line px-3 py-2 text-[12px] font-medium text-ink-2 hover:border-line-strong hover:text-ink"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-positive" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? '복사됨' : '주소 복사'}
        </button>
      </div>

      {!compact && (
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-[11.5px] leading-relaxed text-ink-3">
          <li>
            즐겨찾기 바가 안 보이면 <kbd className="rounded border border-line px-1 text-[10.5px]">Ctrl</kbd>+
            <kbd className="rounded border border-line px-1 text-[10.5px]">Shift</kbd>+
            <kbd className="rounded border border-line px-1 text-[10.5px]">B</kbd>로 켜세요. 끌어다 놓기가 어려우면 [주소 복사] 뒤
            즐겨찾기를 새로 만들고 주소 칸에 붙여넣으면 됩니다.
          </li>
          <li>광고센터(advertising.coupang.com)에 로그인한 뒤, 그 즐겨찾기를 누릅니다.</li>
          <li>훈프로 창이 하나 열리고 10~40초 뒤 "광고비가 반영됐습니다"가 뜹니다. 끝입니다.</li>
          <li className="text-ink-3">
            "[캠페인 목록] Failed to fetch"가 뜨면 브라우저가 광고센터에 요청을 보내지 못한 것입니다 — 광고 차단 확장(uBlock·AdGuard·Brave 방패)이
            광고센터 주소를 막거나 로그인이 풀린 경우입니다. 확장을 끄거나 시크릿 창에서 광고센터에 다시 로그인한 뒤 첫 화면에서 눌러주세요.
          </li>
        </ol>
      )}
      </details>
      <p className="mt-2 text-[11px] text-ink-3">PC 크롬·엣지에서 됩니다. 가져온 보고서는 광고분석AI 화면에도 그대로 들어갑니다 — 파일을 따로 올리지 않아도 됩니다. 휴대폰에서는 파일 올리기를 이용해주세요.</p>

      {/* 즐겨찾기를 끌어다 놓는 설정은 글로 읽으면 어렵다. 막히는 사람이 어디를
          눌러야 하는지 이 자리에서 알아야 한다 — 나가서 찾게 하면 거기서 놓친다.

          정산AI에서만 띄운다. 안내 영상은 정산AI 가이드에만 붙어 있어서,
          광고분석AI에서 [사용 방법]을 누르면 영상이 없는 화면이 열린다.
          없는 것을 가리키는 안내는 안 하느니만 못하다. */}
      {!compact && !ext && (
        <p
          className="mt-3 flex items-start gap-2 rounded-card border px-3.5 py-2.5 text-[12.5px] font-medium leading-relaxed"
          style={{ borderColor: 'rgba(255,180,84,.35)', background: 'rgba(255,180,84,.08)', color: 'var(--color-caution)' }}
        >
          <PlayCircle className="mt-[1px] h-4 w-4 shrink-0" />
          <span>설정이 어려우시면 <b>화면 오른쪽 위 [사용 방법]</b>을 눌러 영상을 확인해주세요.</span>
        </p>
      )}
    </div>
  );
}
