import React, { useEffect, useState } from 'react';
import { CheckCircle, XCircle, Clock, Users, RefreshCw, CheckCheck, BarChart3, Image as ImageIcon, Loader2, Save, AlertTriangle, CreditCard, BookOpen, ArrowUp, ArrowDown, ListOrdered, Eye, EyeOff, Building2, Wallet, SlidersHorizontal, ShoppingBag, MessageSquare, Mail } from 'lucide-react';
import { getToken } from '../../lib/auth';
import { USD_TO_KRW } from '../../lib/pricing';
import { UsageStats } from './UsageStats';
import { BillingAdmin } from './BillingAdmin';
import { LimitsAdmin } from './LimitsAdmin';
import { CostsAdmin } from './CostsAdmin';
import { EmailLog } from './EmailLog';
import { CronHealth } from './CronHealth';
import { CoupangAdmin } from './CoupangAdmin';
import { QAManager } from './QAManager';
import { ErrorLog } from './ErrorLog';
import { Suggestions } from './Suggestions';
import { CompanyInfoConfig } from './CompanyInfoConfig';

interface UserRow {
  id: string;
  name: string;
  phone: string;
  email: string;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  today_calls: number;
  /** 기능별 오늘 사용 횟수. 한도가 기능마다 달라 합계만으로는 판단할 수 없다 */
  today_by_feature?: Record<string, number>;
}

/** 한도 설정 화면과 같은 이름을 쓴다. 두 화면이 다른 말을 하면 안 된다 */
const FEATURE_LABEL: Record<string, string> = {
  image: '이미지',
  qa: '코칭AI',
  sourcing: '소싱',
  reviews: '리뷰',
  rank: '순위',
  analyze: '분석',
  inquiry: '문의답변',
  general: '기타',
};

const STATUS_LABEL: Record<string, string> = {
  pending: '대기',
  approved: '승인',
  rejected: '거절',
};

const STATUS_COLOR: Record<string, string> = {
  pending: 'bg-caution-soft text-caution',
  approved: 'bg-positive-soft text-positive',
  rejected: 'bg-critical-soft text-critical',
};


export function AdminPanel() {
  // 다른 탭을 보고 있어도 오류가 났다는 걸 알아야 한다. 탭 라벨에 건수를 띄운다.
  const [openErrors, setOpenErrors] = useState(0);
  // 손대야 할 미처리 건의 수. 있으면 [건의] 탭이 오류 탭처럼 빨갛게 된다.
  const [openSuggestions, setOpenSuggestions] = useState(0);
  const [tab, setTab] = useState<'users' | 'billing' | 'costs' | 'limits' | 'stats' | 'config' | 'taborder' | 'company' | 'qa' | 'coupang' | 'errors' | 'suggestions' | 'email'>('users');
  const [users, setUsers] = useState<UserRow[]>([]);
  // 화면에 40이라고 박혀 있었는데 그런 한도는 어디에도 없었다. 실제 한도는
  // 기능마다 다르고(소싱 60·리뷰 20·코칭 100…) 관리자가 바꿀 수도 있다.
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'pending' | 'approved' | 'rejected'>('all');
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const fetchUsers = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin?action=users', {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await res.json();
      // 예전 응답은 배열이었다. 배포 직후 열려 있던 화면이 깨지지 않게 둘 다 받는다.
      setUsers(Array.isArray(data) ? data : Array.isArray(data?.users) ? data.users : []);
      setLimits(data?.limits && typeof data.limits === 'object' ? data.limits : {});
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { fetchUsers(); }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  const handleAction = async (userId: string, action: 'approve' | 'reject') => {
    setActionLoading(userId + action);
    try {
      const res = await fetch('/api/admin?action=user-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ userId, action }),
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error);
      showToast(data.message);
      await fetchUsers();
    } finally {
      setActionLoading(null);
    }
  };

  const handleBulkApprove = async () => {
    if (counts.pending === 0) return showToast('승인 대기 중인 회원이 없습니다.');
    if (!confirm(`승인 대기 중인 ${counts.pending}명을 일괄 승인하시겠습니까?`)) return;
    setActionLoading('bulk-approve');
    try {
      const res = await fetch('/api/admin?action=user-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ action: 'bulk-approve' }),
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error);
      showToast(data.message);
      await fetchUsers();
    } finally {
      setActionLoading(null);
    }
  };

  const handleReset = async (userId: string, userName: string) => {
    if (!confirm(`${userName}님의 오늘 사용 횟수를 리셋하시겠습니까?`)) return;
    setActionLoading(userId + 'reset');
    try {
      const res = await fetch('/api/admin?action=user-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ action: 'reset', userId }),
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error);
      showToast(data.message);
      await fetchUsers();
    } finally {
      setActionLoading(null);
    }
  };

  const filtered = filter === 'all' ? users : users.filter(u => u.status === filter);
  const counts = {
    all: users.length,
    pending: users.filter(u => u.status === 'pending').length,
    approved: users.filter(u => u.status === 'approved').length,
    rejected: users.filter(u => u.status === 'rejected').length,
  };

  useEffect(() => {
    fetch('/api/admin?action=errors', { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(d => setOpenErrors(d?.openCount ?? 0))
      .catch(() => setOpenErrors(0));
    fetch('/api/qa?action=suggest-count', { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(r => (r.ok ? r.json() : null))
      .then(d => setOpenSuggestions(d?.open ?? 0))
      .catch(() => setOpenSuggestions(0));
  }, [tab]);

  return (
    <div className="max-w-5xl mx-auto px-6 py-8">
      {/* 탭 네비게이션 */}
      {/* 모바일: 탭이 많아 가로로 넘치므로 스크롤 처리 (라벨은 줄바꿈 금지).
          음수 마진으로 화면 끝까지 늘리면 바깥 컨테이너 패딩과 어긋나
          페이지 전체에 가로 스크롤이 생겨서 쓰지 않는다. */}
      <div className="mb-6 flex gap-1 overflow-x-auto border-b border-line">
        <button
          onClick={() => setTab('users')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'users' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <Users className="w-4 h-4" /> 회원 관리
        </button>
        <button
          onClick={() => setTab('billing')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'billing' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <CreditCard className="w-4 h-4" /> 구독·쿠폰
        </button>
        <button
          onClick={() => setTab('costs')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'costs' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <Wallet className="w-4 h-4" /> 원가 현황
        </button>
        <button
          onClick={() => setTab('limits')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'limits' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <SlidersHorizontal className="w-4 h-4" /> 사용 한도
        </button>
        <button
          onClick={() => setTab('stats')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'stats' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <BarChart3 className="w-4 h-4" /> API 사용량 통계
        </button>
        <button
          onClick={() => setTab('config')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'config' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <ImageIcon className="w-4 h-4" /> 이미지 설정
        </button>
        <button
          onClick={() => setTab('taborder')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'taborder' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <ListOrdered className="w-4 h-4" /> 탭 표시·순서
        </button>
        <button
          onClick={() => setTab('company')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'company' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <Building2 className="w-4 h-4" /> 사업자 정보
        </button>
        <button
          onClick={() => setTab('qa')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'qa' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <BookOpen className="w-4 h-4" /> 지식 관리
        </button>
        <button
          onClick={() => setTab('coupang')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'coupang' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <ShoppingBag className="w-4 h-4" /> 쿠팡 연동
        </button>
        {/* 건의는 오류 바로 앞에 — 둘 다 "지금 뭘 고쳐야 하나"에 답하는 자리다.
            미처리 건의가 있으면 오류 탭처럼 빨갛게, 처리하면 원래 색으로 */}
        <button
          onClick={() => setTab('suggestions')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'suggestions' ? 'border-accent text-accent' : openSuggestions > 0 ? 'border-transparent text-critical' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <MessageSquare className="w-4 h-4" /> 건의{openSuggestions > 0 ? ` ${openSuggestions}` : ''}
        </button>
        {/* 메일 기록 — "고지 못 받았다"는 문의에 답하는 자리라 오류 바로 앞에 둔다 */}
        <button
          onClick={() => setTab('email')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'email' ? 'border-accent text-accent' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <Mail className="w-4 h-4" /> 메일 기록
        </button>
        {/* 오류는 맨 끝에 두되, 열린 오류가 있으면 라벨이 빨갛게 눈에 띈다 */}
        <button
          onClick={() => setTab('errors')}
          className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap px-4 py-2.5 text-sm font-medium border-b-2 transition-colors ${
            tab === 'errors' ? 'border-accent text-accent' : openErrors > 0 ? 'border-transparent text-critical' : 'border-transparent text-ink-2 hover:text-ink'
          }`}
        >
          <AlertTriangle className="w-4 h-4" /> 서버 오류{openErrors > 0 ? ` ${openErrors}` : ''}
        </button>
      </div>

      {tab === 'suggestions' ? <Suggestions showToast={showToast} onOpenCount={setOpenSuggestions} /> : tab === 'email' ? <EmailLog /> : tab === 'errors' ? <div className="flex flex-col gap-5"><CronHealth /><ErrorLog showToast={showToast} /></div> : tab === 'coupang' ? <CoupangAdmin /> : tab === 'costs' ? <CostsAdmin showToast={showToast} /> : tab === 'limits' ? <LimitsAdmin showToast={showToast} /> : tab === 'stats' ? <UsageStats /> : tab === 'billing' ? <BillingAdmin showToast={showToast} /> : tab === 'company' ? <CompanyInfoConfig showToast={showToast} /> : tab === 'qa' ? <QAManager showToast={showToast} /> : tab === 'config' ? (
        <ImageConfigTab showToast={showToast} />
      ) : tab === 'taborder' ? (
        <TabOrderConfig showToast={showToast} />
      ) : <UsersTab
        users={users}
        loading={loading}
        filter={filter}
        setFilter={setFilter}
        counts={counts}
        filtered={filtered}
        actionLoading={actionLoading}
        fetchUsers={fetchUsers}
        handleAction={handleAction}
        handleBulkApprove={handleBulkApprove}
        handleReset={handleReset}
        limits={limits}
      />}

      {toast && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-ink text-paper text-sm px-5 py-3 rounded-card shadow-raised z-50">
          {toast}
        </div>
      )}
    </div>
  );
}

interface UsersTabProps {
  users: UserRow[];
  loading: boolean;
  filter: 'all' | 'pending' | 'approved' | 'rejected';
  setFilter: (f: 'all' | 'pending' | 'approved' | 'rejected') => void;
  counts: { all: number; pending: number; approved: number; rejected: number };
  filtered: UserRow[];
  actionLoading: string | null;
  fetchUsers: () => void;
  handleAction: (userId: string, action: 'approve' | 'reject') => void;
  handleBulkApprove: () => void;
  handleReset: (userId: string, userName: string) => void;
  /** 지금 설정된 기능별 한도 */
  limits: Record<string, number>;
}

function UsersTab({ users, loading, filter, setFilter, counts, filtered, actionLoading, fetchUsers, handleAction, handleBulkApprove, handleReset, limits }: UsersTabProps) {
  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div className="flex items-center gap-2">
          <Users className="w-5 h-5 text-accent" />
          <h2 className="text-lg font-semibold text-ink">회원 관리 ({users.length})</h2>
        </div>
        <button onClick={fetchUsers} className="flex items-center gap-1.5 text-sm text-ink-2 hover:text-ink transition-colors">
          <RefreshCw className="w-4 h-4" /> 새로고침
        </button>
      </div>

      {/* 필터 탭 */}
      <div className="flex items-center justify-between gap-2 mb-5 flex-wrap">
        <div className="flex gap-2 flex-wrap">
          {(['all', 'pending', 'approved', 'rejected'] as const).map(f => (
            <button
              key={f}
              onClick={() => setFilter(f)}
              className={`rounded-control px-3 py-1.5 text-[13px] font-medium transition-colors ${
                filter === f ? 'bg-accent text-paper' : 'bg-paper-2 text-ink-2 hover:bg-line'
              }`}
            >
              {f === 'all' ? '전체' : STATUS_LABEL[f]} ({counts[f]})
            </button>
          ))}
        </div>
        <button
          onClick={handleBulkApprove}
          disabled={actionLoading === 'bulk-approve' || counts.pending === 0}
          className="flex items-center gap-1.5 px-4 py-1.5 bg-positive hover:bg-positive disabled:opacity-40 disabled:cursor-not-allowed text-paper text-sm font-medium rounded-full transition-colors"
        >
          <CheckCheck className="w-4 h-4" />
          대기 회원 일괄 승인 ({counts.pending})
        </button>
      </div>

      {loading ? (
        <div className="text-center py-16 text-ink-3">불러오는 중...</div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-16 text-ink-3">회원이 없습니다.</div>
      ) : (
        <div className="overflow-hidden rounded-card border border-line bg-paper">
          <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-paper-2 border-b border-line">
              <tr>
                {['성함', '연락처', '이메일', '상태', '오늘 사용', '가입일', '관리'].map(h => (
                  <th key={h} className="text-left px-4 py-3 text-xs font-semibold text-ink-2 uppercase tracking-wide">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {filtered.map(user => (
                <tr key={user.id} className="hover:bg-paper-2 transition-colors">
                  <td className="px-4 py-3 font-medium text-ink">{user.name}</td>
                  <td className="px-4 py-3 text-ink-2">{user.phone}</td>
                  <td className="px-4 py-3 text-ink-2">{user.email}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${STATUS_COLOR[user.status]}`}>
                      {user.status === 'pending' && <Clock className="w-3 h-3" />}
                      {user.status === 'approved' && <CheckCircle className="w-3 h-3" />}
                      {user.status === 'rejected' && <XCircle className="w-3 h-3" />}
                      {STATUS_LABEL[user.status]}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-ink-2">
                    <div className="flex items-center gap-2">
                      {(() => {
                        const used = Object.entries(user.today_by_feature ?? {}).filter(([, n]) => n > 0);
                        // 한도에 닿은 기능이 하나라도 있으면 그것이 이 회원의 상태다
                        const maxed = used.filter(([k, n]) => limits[k] !== undefined && n >= limits[k]);
                        const detail = used.length
                          ? used.map(([k, n]) => `${FEATURE_LABEL[k] ?? k} ${n}/${limits[k] ?? '?'}`).join(' · ')
                          : '오늘 사용 없음';
                        return (
                          <span className="flex flex-wrap items-center gap-1" title={detail}>
                            <span className="tabular-nums">{user.today_calls}회</span>
                            {used.length > 0 && (
                              <span className="text-[11px] text-ink-3">
                                {used.slice(0, 2).map(([k, n]) => `${FEATURE_LABEL[k] ?? k} ${n}/${limits[k] ?? '?'}`).join(' · ')}
                                {used.length > 2 ? ` 외 ${used.length - 2}` : ''}
                              </span>
                            )}
                            {maxed.length > 0 && (
                              <span className="rounded-control bg-critical-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-critical">
                                한도 도달
                              </span>
                            )}
                          </span>
                        );
                      })()}
                      <button
                        onClick={() => handleReset(user.id, user.name)}
                        disabled={actionLoading === user.id + 'reset' || user.today_calls === 0}
                        className="px-2 py-0.5 bg-paper-2 hover:bg-line disabled:opacity-40 disabled:cursor-not-allowed text-ink text-xs rounded-control transition-colors"
                        title="오늘 사용 횟수 리셋"
                      >
                        리셋
                      </button>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-ink-2 text-xs">
                    {new Date(user.created_at).toLocaleDateString('ko-KR')}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex gap-2">
                      {user.status !== 'approved' && (
                        <button
                          onClick={() => handleAction(user.id, 'approve')}
                          disabled={actionLoading === user.id + 'approve'}
                          className="px-3 py-1 bg-positive hover:bg-positive disabled:opacity-50 text-paper text-xs rounded-control transition-colors"
                        >
                          승인
                        </button>
                      )}
                      {user.status !== 'rejected' && (
                        <button
                          onClick={() => handleAction(user.id, 'reject')}
                          disabled={actionLoading === user.id + 'reject'}
                          className="px-3 py-1 bg-critical hover:bg-critical disabled:opacity-50 text-paper text-xs rounded-control transition-colors"
                        >
                          거절
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── 이미지 모델/품질 설정 탭 ─────────────────────────
const MODEL_OPTIONS = [
  { value: 'gpt-image-2', label: 'GPT Image 2 (최신 권장)', desc: '최신 GPT Image · 다양한 해상도 · 품질/비용 균형' },
  { value: 'gpt-image-2-2026-04-21', label: 'GPT Image 2 (고정 버전)', desc: '동일 세대 날짜 고정 버전 · 재현성 관리용' },
  { value: 'gpt-image-1.5', label: 'GPT Image 1.5 (이전 고품질)', desc: '프롬프트 준수 우수 · 기존 안정 버전' },
  { value: 'gpt-image-1-mini', label: 'GPT Image 1 Mini (저비용)', desc: '비용 절감용 · 대량 초안 생성에 적합' },
  { value: 'gpt-image-1', label: 'GPT Image 1 (구버전)', desc: '2026-10-23 폐기 예정' },
  { value: 'chatgpt-image-latest', label: 'ChatGPT Image Latest', desc: 'ChatGPT 이미지 계열 최신 alias · 변경 가능성 있음' },
  { value: 'gemini-3.1-flash-image', label: 'Gemini 3.1 Flash Image (Nano Banana 2)', desc: 'Gemini 최신 고효율 이미지 · 선택 시 카피/기획도 Gemini로 처리' },
  { value: 'gemini-3-pro-image', label: 'Gemini 3 Pro Image (Nano Banana Pro)', desc: 'Gemini 고품질 이미지 · 복잡한 지시/텍스트/제품 연출에 강함' },
  { value: 'gemini-2.5-flash-image', label: 'Gemini 2.5 Flash Image', desc: '빠른 이미지 생성/편집 · 기존 Nano Banana 계열' },
  { value: 'gemini-2.5-flash-image-preview', label: 'Gemini 2.5 Flash Image Preview', desc: '프리뷰 호환용 · 가능하면 안정 버전 권장' },
];
const QUALITY_OPTIONS = [
  { value: 'low', label: '낮음 (저비용)' },
  { value: 'medium', label: '보통 (비용 절감)' },
  { value: 'high', label: '높음 (상세페이지 권장)' },
];
// 장당 예상 비용(USD, 1024×1536 세로 기준 근사치)
const COST_TABLE: Record<string, Record<string, number>> = {
  'gpt-image-2': { low: 0.005, medium: 0.041, high: 0.165 },
  'gpt-image-2-2026-04-21': { low: 0.005, medium: 0.041, high: 0.165 },
  'gpt-image-1.5': { low: 0.013, medium: 0.05, high: 0.2 },
  'gpt-image-1-mini': { low: 0.006, medium: 0.015, high: 0.052 },
  'gpt-image-1': { low: 0.016, medium: 0.063, high: 0.25 },
  'chatgpt-image-latest': { low: 0.013, medium: 0.05, high: 0.2 },
  'gemini-3.1-flash-image': { low: 0.02, medium: 0.04, high: 0.08 },
  'gemini-3-pro-image': { low: 0.04, medium: 0.08, high: 0.16 },
  'gemini-2.5-flash-image': { low: 0.02, medium: 0.039, high: 0.08 },
  'gemini-2.5-flash-image-preview': { low: 0.02, medium: 0.039, high: 0.08 },
};

// ─── 탭 순서 설정 — App.tsx TABS와 id·라벨이 일치해야 함 ─────────────────────
const TAB_LABELS: { id: string; label: string }[] = [
  { id: 'home', label: '홈' },
  { id: 'thumbnail', label: '썸네일 제작' },
  { id: 'detail', label: '상세페이지 제작' },
  { id: 'listing', label: '상품등록AI' },
  { id: 'tag', label: '태그AI' },
  { id: 'sourcing', label: '소싱AI' },
  { id: 'ranktracker', label: '순위추적AI' },
  { id: 'review', label: '리뷰 분석AI' },
  { id: 'analyzer', label: '광고분석AI' },
  { id: 'coupang', label: '정산AI' },
  { id: 'qa', label: '훈프로 코칭AI' },
  { id: 'works', label: '내 작업' },
];

// 탭 안의 기능·홈 카드 — 순서는 없고 숨김만 된다. 새 기능은 숨김으로 배포하고 여기서 켠다.
// lib/feature-gate.ts FEATURE_IDS, api/admin.ts FEATURE_IDS와 같은 목록이어야 한다.
const FEATURE_LABELS: Array<{ id: string; label: string }> = [
  { id: 'coupang.health', label: '정산AI › 훈프로 상품 진단' },
  { id: 'coupang.hours', label: '정산AI › 주문 시간대·요일 패턴' },
  { id: 'home.movers', label: '홈 › 이번 주 매출 변화 카드 (+브리핑 메일 항목)' },
  { id: 'home.goals', label: '홈 › 월 목표 진행률 카드' },
  { id: 'ranktracker.changes', label: '순위추적AI › 경쟁 상품 변동(7일)' },
  { id: 'coupang.experiments', label: '정산AI › 변경 효과 측정 (실험 노트)' },
  { id: 'coupang.purchases', label: '정산AI › 1688 매입 원가 계산' },
];

function TabOrderConfig({ showToast }: { showToast: (msg: string) => void }) {
  const defaultOrder = TAB_LABELS.map(t => t.id);
  const hideable = [...defaultOrder, ...FEATURE_LABELS.map(f => f.id)];
  const [order, setOrder] = useState<string[]>(defaultOrder);
  // 숨긴 탭 — "보일 것"이 아니라 "숨긴 것"을 저장한다. 반대로 하면 새 기능을
  // 배포할 때마다 켜 주기 전까지 아무에게도 안 보여 배포 사고처럼 보인다.
  const [hidden, setHidden] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin?action=config', { headers: { Authorization: `Bearer ${getToken()}` } });
        const data = await res.json();
        if (res.ok && Array.isArray(data.tabOrder) && data.tabOrder.length > 0) {
          // 저장된 순서 + 이후 추가된 새 탭은 뒤에 이어붙임
          const saved = data.tabOrder.filter((id: string) => defaultOrder.includes(id));
          setOrder([...saved, ...defaultOrder.filter(id => !saved.includes(id))]);
        }
        if (res.ok && Array.isArray(data.hiddenTabs)) {
          setHidden(data.hiddenTabs.filter((id: string) => hideable.includes(id)));
        }
      } catch { /* 기본 순서 유지 */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const move = (idx: number, dir: -1 | 1) => {
    const next = [...order];
    const target = idx + dir;
    if (target < 0 || target >= next.length) return;
    [next[idx], next[target]] = [next[target], next[idx]];
    setOrder(next);
    setDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/admin?action=config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ tabOrder: order, hiddenTabs: hidden }),
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error || '저장 실패');
      localStorage.setItem('hoonpro_tab_order', JSON.stringify(order));
      localStorage.setItem('hoonpro_hidden_tabs', JSON.stringify(hidden));
      setDirty(false);
      showToast(
        hidden.length > 0
          ? `저장됐습니다. ${hidden.length}개 기능이 수강생에게 숨겨집니다 (새로고침 시 적용).`
          : '저장됐습니다. 사용자는 새로고침 시 적용됩니다.',
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl">
      <div className="flex items-center gap-2 mb-2">
        <ListOrdered className="w-5 h-5 text-accent" />
        <h2 className="text-lg font-semibold text-ink">탭 표시·순서 설정</h2>
      </div>
      <p className="text-sm leading-relaxed text-ink-2 mb-1.5">
        상단 탭이 <b>모든 사용자</b>에게 이 순서로 표시됩니다. 오른쪽 스위치를 끄면 수강생에게 그 기능이 보이지 않고,
        서버에서도 호출이 막힙니다 — 화면에서만 감추면 이미 열려 있던 브라우저 탭이 계속 호출해 비용이 나갑니다.
      </p>
      <p className="text-sm leading-relaxed text-ink-3 mb-5">
        <b className="text-ink-2">관리자에게는 계속 보입니다</b>(옆에 '숨김' 표시). 수강생에게 열기 전에 직접 써 보고 판단하시라는 뜻입니다.
        '훈프로 코칭AI'는 공개 OFF 상태면 이 설정과 별개로 수강생에게 숨겨집니다.
      </p>
      <div className="bg-paper rounded-card border border-line overflow-hidden">
        {order.map((id, idx) => {
          const label = TAB_LABELS.find(t => t.id === id)?.label || id;
          const off = hidden.includes(id);
          // 홈은 첫 화면이라 끌 수 없다. 끄면 로그인 직후 빈 화면이 뜬다.
          const locked = id === 'home';
          return (
            <div key={id} className={`flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0 ${off ? 'bg-paper-2' : ''}`}>
              <span className="w-6 text-center font-mono text-[12px] text-ink-3 tabular-nums">{idx + 1}</span>
              <span className={`flex-1 text-sm font-medium ${off ? 'text-ink-3 line-through' : 'text-ink'}`}>{label}</span>

              <button
                onClick={() => {
                  if (locked) return;
                  setHidden(off ? hidden.filter(h => h !== id) : [...hidden, id]);
                  setDirty(true);
                }}
                disabled={locked}
                role="switch"
                aria-checked={!off}
                aria-label={`${label} 표시`}
                title={locked ? '홈은 끌 수 없습니다' : off ? '수강생에게 숨김 — 눌러서 켜기' : '수강생에게 표시 중 — 눌러서 끄기'}
                className={`flex items-center gap-1.5 rounded-control border px-2 py-1 text-[11.5px] font-semibold transition-colors disabled:opacity-30 ${
                  off ? 'border-line text-ink-3 hover:border-line-strong' : 'border-positive/35 bg-positive-soft text-positive'
                }`}
              >
                {off ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {off ? '숨김' : '표시'}
              </button>

              <button onClick={() => move(idx, -1)} disabled={idx === 0}
                className="rounded-control border border-line p-1.5 text-ink-2 transition-colors hover:border-line-strong hover:text-ink disabled:opacity-30">
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
              <button onClick={() => move(idx, 1)} disabled={idx === order.length - 1}
                className="rounded-control border border-line p-1.5 text-ink-2 transition-colors hover:border-line-strong hover:text-ink disabled:opacity-30">
                <ArrowDown className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
      <h3 className="mt-6 mb-1.5 text-[14px] font-semibold text-ink">탭 안의 기능·홈 카드</h3>
      <p className="mb-3 text-sm leading-relaxed text-ink-3">새 기능은 여기 '숨김'으로 먼저 올라옵니다. 직접 써 보고 켜면 수강생에게 열립니다.</p>
      <div className="bg-paper rounded-card border border-line overflow-hidden">
        {FEATURE_LABELS.map(f => {
          const off = hidden.includes(f.id);
          return (
            <div key={f.id} className={`flex items-center gap-3 border-b border-line px-4 py-2.5 last:border-b-0 ${off ? 'bg-paper-2' : ''}`}>
              <span className={`flex-1 text-sm font-medium ${off ? 'text-ink-3 line-through' : 'text-ink'}`}>{f.label}</span>
              <button
                onClick={() => { setHidden(off ? hidden.filter(h => h !== f.id) : [...hidden, f.id]); setDirty(true); }}
                role="switch" aria-checked={!off} aria-label={`${f.label} 표시`}
                className={`flex items-center gap-1.5 rounded-control border px-2 py-1 text-[11.5px] font-semibold transition-colors ${off ? 'border-line text-ink-3 hover:border-line-strong' : 'border-positive/35 bg-positive-soft text-positive'}`}
              >
                {off ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                {off ? '숨김' : '표시'}
              </button>
            </div>
          );
        })}
      </div>
      <button onClick={handleSave} disabled={saving || !dirty}
        className="mt-4 flex items-center gap-2 rounded-control bg-ink px-5 py-2.5 text-[13px] font-semibold text-paper transition-opacity hover:opacity-90 disabled:opacity-40">
        {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
        저장
      </button>
    </div>
  );
}

function ImageConfigTab({ showToast }: { showToast: (msg: string) => void }) {
  const [imageModel, setImageModel] = useState('gpt-image-2');
  const [imageQuality, setImageQuality] = useState('high');
  const [aiIntegratedTextEnabled, setAiIntegratedTextEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [migrated, setMigrated] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin?action=config', { headers: { Authorization: `Bearer ${getToken()}` } });
        const data = await res.json();
        if (res.ok) {
          setImageModel(data.imageModel);
          setImageQuality(data.imageQuality);
          setAiIntegratedTextEnabled(data.aiIntegratedTextEnabled === true);
          setMigrated(data.migrated !== false);
        } else {
          showToast(data.error || '설정을 불러오지 못했습니다.');
        }
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/admin?action=config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ imageModel, imageQuality, aiIntegratedTextEnabled }),
      });
      const data = await res.json();
      if (!res.ok) return showToast(data.error);
      showToast(data.message || '저장됐습니다.');
    } finally {
      setSaving(false);
    }
  };

  const costUsd = COST_TABLE[imageModel]?.[imageQuality] ?? 0;
  const costKrw = Math.round(costUsd * USD_TO_KRW);

  if (loading) return <div className="text-center py-16 text-ink-3">불러오는 중...</div>;

  return (
    <div className="max-w-2xl">
      <div className="flex items-center gap-2 mb-2">
        <ImageIcon className="w-5 h-5 text-accent" />
        <h2 className="text-lg font-semibold text-ink">AI 생성 모델 설정</h2>
      </div>
      <p className="text-sm text-ink-2 mb-6">선택한 모델 계열은 <b>모든 사용자</b>의 카피, 기획안, 이미지 생성에 동일하게 적용됩니다. GPT 선택 시 GPT, Gemini 선택 시 Gemini로 전체 작업이 처리됩니다.</p>

      {!migrated && (
        <div className="flex items-start gap-2 bg-caution-soft border border-caution/30 text-caution text-sm rounded-card px-4 py-3 mb-5">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span><b>app_config 테이블이 없습니다.</b> Supabase에서 <code>supabase-schema.sql</code> 마이그레이션을 먼저 실행하세요. (지금은 기본값으로 동작합니다.)</span>
        </div>
      )}

      <div className="bg-paper rounded-card border border-line p-6 space-y-5">
        <div>
          <label className="block text-sm font-medium text-ink mb-2">AI 모델 계열</label>
          <div className="space-y-2">
            {MODEL_OPTIONS.map(opt => (
              <button
                key={opt.value}
                onClick={() => setImageModel(opt.value)}
                className={`w-full text-left p-3 rounded-card border transition-all ${imageModel === opt.value ? 'border-accent bg-accent-soft ring-1 ring-accent' : 'border-line hover:border-accent-line'}`}
              >
                <div className={`font-semibold text-sm ${imageModel === opt.value ? 'text-accent' : 'text-ink'}`}>{opt.label}</div>
                <div className="text-xs text-ink-2">{opt.desc}</div>
              </button>
            ))}
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-ink mb-2">품질</label>
          <div className="grid grid-cols-3 gap-2">
            {QUALITY_OPTIONS.map(opt => (
              <button
                key={opt.value}
                onClick={() => setImageQuality(opt.value)}
                className={`p-3 rounded-card border text-sm font-medium transition-all ${imageQuality === opt.value ? 'border-accent bg-accent-soft text-accent ring-1 ring-accent' : 'border-line text-ink hover:border-accent-line'}`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="bg-paper-2 rounded-card px-4 py-3 text-sm">
          <span className="text-ink-2">장당 예상 비용 (세로 1024×1536 기준): </span>
          <span className="font-semibold text-ink">약 ${costUsd.toFixed(3)} / 장 (₩{costKrw.toLocaleString('ko-KR')})</span>
          <p className="text-xs text-ink-3 mt-1">12~15장 1페이지 기준 약 ${(costUsd * 13).toFixed(2)} 내외. GPT 모델은 OpenAI로, Gemini 모델은 Gemini API로 카피/기획/이미지가 모두 처리됩니다.</p>
        </div>

        <button
          onClick={handleSave}
          disabled={saving}
          className="w-full bg-accent hover:bg-accent-hover disabled:bg-line-strong text-paper font-medium py-3 rounded-card flex items-center justify-center gap-2 transition-colors"
        >
          {saving ? <><Loader2 className="w-4 h-4 animate-spin" /> 저장 중...</> : <><Save className="w-4 h-4" /> 저장</>}
        </button>
        <p className="text-xs text-ink-3 text-center">변경 후 모든 사용자에게 약 45초 이내 반영됩니다.</p>
      </div>
    </div>
  );
}
