/**
 * 쿠팡 상품 등록 (간단 등록).
 *
 * 윙의 등록 화면은 항목이 수십 개라 처음 파는 사람은 중간에 포기한다. 여기서는
 * 카테고리를 상품명으로 추천받고, 그 카테고리에 꼭 필요한 고시정보·옵션만
 * 묻는다. 출고지·반품지·A/S 같은 것은 기본 설정에 한 번 저장해 두고 재사용한다.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Loader2, Plus, RefreshCw, Save, Search, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { coupangApi, type ListingMeta, type ListingPlace, type ListingReturnPlace, type ListingRow, type ListingSettings } from '../../lib/coupang';
import { getUser } from '../../lib/auth';
import { coupangTagsFromName } from '../../lib/tagSuggest';
import { explainListingError } from '../../lib/listingError';
import { AliFindButton, AliSearchHost } from '../Sourcing/AliImageSearch';

/** 대표·추가 이미지의 짧은 변 최소 크기 */
const MAIN_IMAGE_MIN = 1000;
/** 추천 판매가 = 원가(입출고비 제외) + 이 금액 */
const PRICE_ADD_SINGLE = 15000;
const PRICE_ADD_BUNDLE = 18000;

/** 쿠팡 검색어(태그) 한도 — 윙과 같다: 20개, 한 개에 20자 */
const TAG_MAX = 20;
const TAG_LEN = 20;
/** 작성하던 내용을 이 브라우저에 잠깐 둔다 — 창을 닫거나 다른 메뉴에 다녀와도 이어 쓸 수 있게 */
const DRAFT_KEY = 'hoonpro_listing_draft';
/** 옵션 조합으로 한 번에 만드는 한도 */
const OPTION_MAX = 100;

const DELIVERY_COMPANIES: Array<{ code: string; name: string }> = [
  { code: 'CJGLS', name: 'CJ대한통운' }, { code: 'HANJIN', name: '한진택배' }, { code: 'LOTTE', name: '롯데택배' },
  { code: 'EPOST', name: '우체국택배' }, { code: 'LOGEN', name: '로젠택배' }, { code: 'KDEXP', name: '경동택배' },
];

interface ItemRow { id: string; attributes: Record<string, string>; salePrice: string; originalPrice: string; stock: string }
const uid = () => Math.random().toString(36).slice(2, 10);
const emptyItem = (): ItemRow => ({ id: uid(), attributes: {}, salePrice: '', originalPrice: '', stock: '100' });

/**
 * 파일 → JPEG data URL (긴 변 1500px까지 줄인다 — 원본 그대로면 업로드가 느리다).
 * square면 흰 바탕을 덧대 정사각형으로 맞춘다. 원본 크기(w·h)도 함께 돌려준다.
 */
const fileToDataUrl = (file: File, square = false): Promise<{ data: string; w: number; h: number; padded: boolean }> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onerror = () => reject(new Error('읽기 실패'));
  reader.onload = () => {
    const img = new window.Image();
    img.onload = () => {
      const max = 1500;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const padded = square && Math.abs(img.width - img.height) / Math.max(img.width, img.height) > 0.01;
      const side = Math.max(w, h);
      const c = document.createElement('canvas');
      c.width = padded ? side : w; c.height = padded ? side : h;
      const g = c.getContext('2d')!;
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, padded ? Math.round((side - w) / 2) : 0, padded ? Math.round((side - h) / 2) : 0, w, h);
      resolve({ data: c.toDataURL('image/jpeg', 0.92), w: img.width, h: img.height, padded });
    };
    img.onerror = () => resolve({ data: String(reader.result), w: 0, h: 0, padded: false });
    img.src = String(reader.result);
  };
  reader.readAsDataURL(file);
});

function ImagePicker({ label, hint, urls, onChange, max, required = false, main = false, findName = '' }: { /** 돋보기(1688 찾기) 창에 보여 줄 상품명 */ findName?: string; label: string; hint: string; urls: string[]; onChange: (u: string[]) => void; max: number; required?: boolean; /** 대표·추가 이미지 — 올릴 때 크기를 검사하고 정사각형으로 맞춘다 */ main?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState<string[]>([]);
  const add = async (files: FileList | null) => {
    if (!files) return;
    setBusy(true);
    try {
      const picked = Array.from(files).filter(f => f.type.startsWith('image/')).slice(0, Math.max(0, max - urls.length));
      const out: string[] = [];
      const notes: string[] = [];
      for (const f of picked) {
        const img = await fileToDataUrl(f, main);
        // 쿠팡은 작은 대표 이미지를 반려한다 — 올리기 전에 걸러 승인에서 떨어지는 일을 막는다
        if (main && img.w > 0 && Math.min(img.w, img.h) < MAIN_IMAGE_MIN) { notes.push(`${f.name}: ${img.w}×${img.h}px — 짧은 변이 ${MAIN_IMAGE_MIN}px보다 작아 올리지 않았습니다.`); continue; }
        if (img.padded) notes.push(`${f.name}: 정사각형이 아니어서(${img.w}×${img.h}) 흰 바탕을 덧대 정사각형으로 맞췄습니다.`);
        const { url } = await coupangApi.listingUpload(img.data);
        out.push(url);
      }
      setWarn(notes);
      if (out.length > 0) onChange([...urls, ...out]);
    } catch (e: any) {
      alert(e?.message || '업로드 실패');
    } finally {
      setBusy(false);
      if (ref.current) ref.current.value = '';
    }
  };
  return (
    <div>
      <p className="mb-1 text-[12px] font-semibold text-ink-2">{label} <span className="font-normal text-ink-3">({urls.length}/{max})</span></p>
      <p className="mb-2 text-[11px] text-ink-3">{hint}</p>
      <div className={`flex flex-wrap gap-2 rounded-control ${required && urls.length === 0 ? 'border border-critical p-2' : ''}`}>
        {urls.map((u, i) => (
          <div key={u} className="group/ali relative h-20 w-20 overflow-hidden rounded-control border border-line">
            <img src={u} alt="" className="h-full w-full object-cover" />
            {main && <AliFindButton image={u} name={findName || '올린 상품 사진'} />}
            {i === 0 && label.includes('대표') && <span className="absolute left-0 top-0 rounded-br bg-accent px-1 text-[10px] font-semibold text-white">대표</span>}
            <button type="button" onClick={() => onChange(urls.filter((_, j) => j !== i))} className="absolute right-0.5 top-0.5 rounded-full bg-black/60 p-0.5 text-white"><X className="h-3 w-3" /></button>
          </div>
        ))}
        {urls.length < max && (
          <button type="button" onClick={() => ref.current?.click()} disabled={busy}
            className="flex h-20 w-20 flex-col items-center justify-center rounded-control border border-dashed border-line-strong text-[11px] text-ink-3 hover:border-accent disabled:opacity-60">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><Upload className="mb-1 h-4 w-4" />추가</>}
          </button>
        )}
        <input ref={ref} type="file" accept="image/*" multiple className="hidden" onChange={e => void add(e.target.files)} />
      </div>
      {warn.length > 0 && <ul className="mt-1 space-y-0.5 text-[11px] text-caution">{warn.map(w => <li key={w}>{w}</li>)}</ul>}
    </div>
  );
}

const inputCls = 'w-full rounded-control border border-line bg-paper-2 px-3 py-2 text-sm text-ink focus:border-line-strong focus:outline-none';
/** 필수 칸이 비어 있으면 빨간 테두리 — 등록 전에 뭘 안 채웠는지 한눈에 보이게 */
const missing = (empty: boolean) => (empty ? 'border-critical focus:border-critical' : '');
const labelCls = 'mb-1 block text-[12px] font-semibold text-ink-2';

export function Listing() {
  // ── 기본 설정 ──
  const [settings, setSettings] = useState<ListingSettings>({ wingUserId: '', outboundCode: '', returnCenterCode: '', deliveryCompany: 'CJGLS', afterServicePhone: '', afterServiceInfo: '' });
  const [outbound, setOutbound] = useState<ListingPlace[]>([]);
  const [returns, setReturns] = useState<ListingReturnPlace[]>([]);
  const [settingsErr, setSettingsErr] = useState<string | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  // 관리자 진단 — 어느 엔드포인트 변형이 통과하는지
  const isAdmin = Boolean(getUser()?.isAdmin);
  const [probe, setProbe] = useState<Array<{ label: string; method: string; path: string; query: string; ok: boolean; status: number; error: string }> | null>(null);
  const [probeBusy, setProbeBusy] = useState(false);
  const runProbe = async () => {
    if (probeBusy) return;
    setProbeBusy(true);
    try { setProbe((await coupangApi.listingProbe()).results); } catch (e: any) { alert(e?.message || '진단 실패'); } finally { setProbeBusy(false); }
  };

  // ── 등록 폼 ──
  const [productName, setProductName] = useState('');
  const [brand, setBrand] = useState('');
  const [category, setCategory] = useState<{ code: string; name: string } | null>(null);
  const [categoryCodeInput, setCategoryCodeInput] = useState('');
  const [meta, setMeta] = useState<ListingMeta | null>(null);
  const [categoryBusy, setCategoryBusy] = useState(false);
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [useOptions, setUseOptions] = useState(false);
  const [optionAttrs, setOptionAttrs] = useState<string[]>([]);
  const [items, setItems] = useState<ItemRow[]>([emptyItem()]);
  const [images, setImages] = useState<string[]>([]);
  const [detailImages, setDetailImages] = useState<string[]>([]);
  const [deliveryCharge, setDeliveryCharge] = useState('0');
  const [returnCharge, setReturnCharge] = useState('3000');
  const [outboundDays, setOutboundDays] = useState('1');
  // 배송비 종류 — 윙과 같다: 무료 / 유료 / 조건부 무료
  const [deliveryType, setDeliveryType] = useState<'FREE' | 'NOT_FREE' | 'CONDITIONAL_FREE'>('FREE');
  const [freeOver, setFreeOver] = useState('');
  const [remoteArea, setRemoteArea] = useState(false);
  // 옵션 값을 쉼표로 적어 조합을 한 번에 만든다 (윙의 '옵션목록 만들기'), 가격·재고는 한 번에 넣는다
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [bulk, setBulk] = useState({ salePrice: '', originalPrice: '', stock: '' });
  const [draftFound, setDraftFound] = useState<any>(null);
  // 상세페이지 이미지를 따로 올리지 않아 대표·추가 이미지로 대신 채워 둔 상태인가
  const [detailAuto, setDetailAuto] = useState(false);
  const [commonPrice, setCommonPrice] = useState('');
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  // 가격 도우미 — 원가·수수료율·내가 내는 배송비로 남는 돈을 어림한다
  const [cost, setCost] = useState('');
  // 추천 판매가 = 원가 + 더할 금액(단품 15,000 · 조합 18,000), 백 원 자리는 800으로 올림. 판매가를 손으로 고치면 자동 적용을 멈춘다
  const [bundle, setBundle] = useState<boolean | null>(null);
  const priceManual = useRef(false);
  const [feeRate, setFeeRate] = useState('10.8');
  const [shipCost, setShipCost] = useState('3000');
  const [searchTags, setSearchTags] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // 상품 주요 정보 (윙의 같은 이름 구간) — 기본값은 윙 기본값과 같다
  const [manufacturer, setManufacturer] = useState('');
  const [certMode, setCertMode] = useState<'required' | 'detail' | 'none'>('none');
  const [certType, setCertType] = useState('');
  const [certCode, setCertCode] = useState('');
  const [parallelImport, setParallelImport] = useState(false);
  const [adultOnly, setAdultOnly] = useState(false);
  const [maxPerPerson, setMaxPerPerson] = useState('');
  const [saleEnd, setSaleEnd] = useState('');
  const [taxFree, setTaxFree] = useState(false);
  // 사진으로 만든 상품명. 첫 대표 이미지가 올라오면 자동으로 한 번 만들고, 버튼으로 다시 만들 수 있다.
  const [nameBusy, setNameBusy] = useState(false);
  const [nameSuggest, setNameSuggest] = useState<{ candidates: string[]; keywords: string[]; productType: string } | null>(null);
  const nameAutoDone = useRef(false);
  // 상품명 맨 앞에 넣어 둔 브랜드. 브랜드를 나중에 적거나 고쳐도 상품명 앞자리가 따라 바뀐다.
  const appliedBrand = useRef('');
  const changeBrand = (next: string) => {
    setBrand(next);
    const prev = appliedBrand.current.trim();
    const nextTrim = next.trim();
    setProductName(cur => {
      let base = cur;
      if (prev && base.startsWith(prev + ' ')) base = base.slice(prev.length + 1);
      else if (prev && base === prev) base = '';
      if (!base.trim()) return nextTrim && !cur.trim() ? '' : (nextTrim ? nextTrim : '');
      return nextTrim ? `${nextTrim} ${base}` : base;
    });
    appliedBrand.current = nextTrim;
  };
  const [tagBusy, setTagBusy] = useState(false);
  // 자동 연쇄(상품명 → 카테고리 → 검색필터·고시·태그)는 비동기로 이어지므로 최신 값을 ref로 본다
  const latest = useRef({ images: [] as string[], detailImages: [] as string[], meta: null as ListingMeta | null, productName: '', brand: '', optionAttrs: [] as string[], searchTags: '', items: [] as typeof items });
  latest.current = { images, detailImages, meta, productName, brand, optionAttrs, searchTags, items };
  const [noticeBusy, setNoticeBusy] = useState(false);
  const [noticeNote, setNoticeNote] = useState<string | null>(null);
  const [autoStep, setAutoStep] = useState<string | null>(null);
  const [tagNote, setTagNote] = useState<string | null>(null);
  // 검색필터(카테고리 속성) 값. 옵션으로 쓰는 속성은 제외하고 나머지를 채운다.
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [filterBusy, setFilterBusy] = useState(false);
  const [filterNote, setFilterNote] = useState<string | null>(null);

  // ── 등록 내역 ──
  const [rows, setRows] = useState<ListingRow[]>([]);
  const [rowsLoading, setRowsLoading] = useState(false);

  const loadSettings = async () => {
    setSettingsLoading(true);
    try {
      const r = await coupangApi.listingSettings();
      setSettings(r.settings);
      setOutbound(r.outbound);
      setReturns(r.returns);
      setSettingsErr(r.errors.length ? r.errors.join(' / ') : null);
      const incomplete = !r.settings.wingUserId || !r.settings.outboundCode || !r.settings.returnCenterCode || !r.settings.afterServicePhone;
      setShowSettings(incomplete);
    } catch (e: any) {
      setSettingsErr(e?.message || '설정을 불러오지 못했습니다.');
      setShowSettings(true);
    } finally {
      setSettingsLoading(false);
    }
  };
  const loadRows = async () => {
    setRowsLoading(true);
    try { setRows((await coupangApi.listings()).items); } catch { /* 표만 비어 있다 */ } finally { setRowsLoading(false); }
  };
  useEffect(() => { void loadSettings(); void loadRows(); }, []);

  const saveSettings = async () => {
    setSettingsSaving(true);
    try { await coupangApi.listingSettingsSave(settings); setShowSettings(false); } catch (e: any) { alert(e?.message || '저장 실패'); } finally { setSettingsSaving(false); }
  };

  /** 고시정보 기본값. 세탁법 같은 의류 전용 값은 의류 고시일 때만 쓴다. 항목 이름에 맞춰 채우고, 모르는 것은 "상세페이지 참조"(윙의 체크박스와 같은 뜻) */
  const defaultNotices = (m: ListingMeta, f: Record<string, string> = filters): Record<string, string> => {
    const now = new Date();
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const out: Record<string, string> = {};
    for (const n of m.notices) for (const d of n.details) {
      const name = d.name;
      const clothing = /의류|패션|섬유|신발|가방/.test(n.name);
      let v = '상세페이지 참조';
      if (/소재/.test(name)) v = f['소재'] || f['상하의류 소재'] || '상세페이지 참조';
      else if (/^색상/.test(name)) v = '상세페이지 참조';
      else if (/치수|사이즈/.test(name)) v = '상세페이지 참조';
      else if (/제조자|수입자/.test(name)) v = manufacturer.trim() || brand.trim() || '상세페이지 참조';
      else if (/제조국/.test(name)) v = '상세페이지 참조';
      else if (/세탁/.test(name) || (clothing && /취급/.test(name))) v = '세탁기 울코스 또는 손세탁, 표백제 사용 금지, 그늘에서 건조';
      else if (/소비자\s*상담|상담\s*전화|전화번호/.test(name)) v = settings.afterServicePhone || '상세페이지 참조';
      else if (/제조연월|제조년월|제조일/.test(name)) v = ym;
      else if (/품질보증/.test(name)) v = '제품 이상 시 공정거래위원회 고시 소비자분쟁해결기준에 의거 보상합니다.';
      else if (/A\/S|AS|책임자/.test(name)) v = settings.afterServicePhone ? `판매자 ${settings.afterServicePhone}` : '상세페이지 참조';
      out[`${n.name}|${name}`] = v;
    }
    return out;
  };
  const applyMeta = (m: ListingMeta) => {
    setMeta(m);
    setNotices(defaultNotices(m, {}));
    const required = m.attributes.filter(a => a.required).map(a => a.name);
    setOptionAttrs(required);
    setUseOptions(required.length > 0 || !m.allowSingleItem);
    setItems([emptyItem()]);
    setFilters({});
    setFilterNote(null);
    // 사진이 있으면 검색필터를 바로 채운다 — 카테고리마다 항목이 달라 메타가 온 다음에만 가능하다
    if (latest.current.images.length > 0) void fillFilters(m, required);
    // 상세페이지 이미지가 아직 없으면 대표·추가 이미지로 대신 채워 둔다 — 사진만 올려도 등록까지 갈 수 있게.
    // 제작한 상세페이지를 나중에 올리면 그것으로 바뀐다.
    let detail = latest.current.detailImages;
    if (detail.length === 0 && latest.current.images.length > 0) { detail = latest.current.images; setDetailImages(detail); setDetailAuto(true); }
    if (detail.length > 0) void fillNotices(m, detail, required);
  };
  /** 필수 옵션 값이 비어 있으면 무난한 값으로 채운다 (사진에서 색상·사이즈를 못 읽었을 때) — 빈 칸 때문에 등록이 막히지 않게 */
  const fillOptionDefaults = (attrs: string[]) => {
    if (attrs.length === 0) return;
    const def = (a: string) => (/색상|컬러/.test(a) ? '단일색상' : /사이즈|크기/.test(a) ? 'FREE' : /수량|개수/.test(a) ? '1개' : '단일상품');
    setItems(prev => prev.map(it => ({ ...it, attributes: Object.fromEntries(attrs.map(a => [a, (it.attributes[a] ?? '').trim() || def(a)])) })));
  };
  /** 상세페이지 이미지 → 제공고시 + 옵션(색상·사이즈). 읽힌 항목만 덮어쓰고, 옵션은 표가 비어 있을 때만 채운다 */
  const fillNotices = async (m: ListingMeta | null = latest.current.meta, urls: string[] = latest.current.detailImages, attrsForOptions: string[] = latest.current.optionAttrs) => {
    if (!m || urls.length === 0 || noticeBusy) return;
    const names = m.notices.flatMap(n => n.details.map(d => d.name));
    setNoticeBusy(true);
    setNoticeNote(null);
    try {
      const r = await coupangApi.listingNotices({ images: [...urls.slice(0, 8), ...latest.current.images.slice(0, 2)], notices: names, productName: latest.current.productName.trim() || undefined });
      // 고시: 읽힌 값만 덮어쓴다 (항목명 → 키)
      setNotices(prev => {
        const next = { ...prev };
        for (const n of m.notices) for (const d of n.details) {
          const v = r.notices[d.name];
          if (v) next[`${n.name}|${d.name}`] = v;
        }
        return next;
      });
      // 옵션: 색상·사이즈 속성이 옵션 항목이고 표가 비어 있으면 조합으로 채운다
      const colorAttr = attrsForOptions.find(a => /색상|컬러/.test(a));
      const sizeAttr = attrsForOptions.find(a => /사이즈|크기/.test(a));
      const colors = colorAttr ? r.options.colors : [];
      const sizes = sizeAttr ? r.options.sizes : [];
      let optionNote = '';
      if ((colors.length || sizes.length)) {
        setItems(prev => {
          const blank = prev.every(it => Object.values(it.attributes).every(v => !v));
          if (!blank) return prev;
          const price = prev[0]?.salePrice ?? '';
          const rows: ItemRow[] = [];
          const cs = colors.length ? colors : [''];
          const ss = sizes.length ? sizes : [''];
          for (const c of cs) for (const sz of ss) {
            const attributes: Record<string, string> = {};
            if (colorAttr && c) attributes[colorAttr] = c;
            if (sizeAttr && sz) attributes[sizeAttr] = sz;
            rows.push({ ...emptyItem(), attributes, salePrice: price });
          }
          return rows.slice(0, 60);
        });
        optionNote = ` 옵션 ${colors.length ? `색상 ${colors.length}` : ''}${colors.length && sizes.length ? ' × ' : ''}${sizes.length ? `사이즈 ${sizes.length}` : ''}도 채웠습니다 — 판매가·재고만 적으세요.`;
      }
      setNoticeNote(`상세페이지에서 ${r.filled}/${r.total}개 항목을 읽어 채웠습니다.${optionNote} 나머지는 기본값(상세페이지 참조)입니다.`);
    } catch (e: any) {
      setNoticeNote(e?.message || '상세페이지 분석에 실패했습니다.');
    } finally {
      setNoticeBusy(false);
      fillOptionDefaults(attrsForOptions);
    }
  };
  const fillFilters = async (m: ListingMeta | null = meta, exclude: string[] = optionAttrs) => {
    if (!m || images.length === 0 || filterBusy) return;
    const targets = m.attributes.filter(a => !exclude.includes(a.name)).map(a => ({ name: a.name, dataType: a.dataType, basicUnit: a.basicUnit }));
    if (targets.length === 0) { setFilterNote('이 카테고리는 검색필터 항목이 없습니다.'); return; }
    setFilterBusy(true);
    setFilterNote(null);
    try {
      const r = await coupangApi.listingAttrs({ images: images.slice(0, 3), attributes: targets, productName: productName.trim() || undefined });
      const merged = { ...r.values, ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v.trim())) };
      setFilters(merged);
      // 소재가 사진으로 확인됐으면 고시정보의 제품 소재도 같이 채운다 ("상세페이지 참조"로 남아 있을 때만)
      setNotices(prev => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(defaultNotices(m, merged))) if (/소재/.test(k) && (!next[k] || next[k] === '상세페이지 참조')) next[k] = v;
        return next;
      });
      setFilterNote(`사진으로 확인된 ${r.filled}/${r.total}개를 채웠습니다. 나머지는 필수 항목이니 직접 입력해주세요.`);
    } catch (e: any) {
      setFilterNote(e?.message || '검색필터를 채우지 못했습니다.');
    } finally {
      setFilterBusy(false);
    }
  };
  const findCategory = async (name = productName, auto = false): Promise<ListingMeta | null> => {
    if (!name.trim()) { if (!auto) alert('상품명을 먼저 적어주세요.'); return null; }
    setCategoryBusy(true);
    try {
      const r = await coupangApi.listingCategory({ productName: name.trim(), brand: latest.current.brand.trim() || undefined });
      setCategory({ code: r.code, name: r.name || `카테고리 ${r.code}` });
      setCategoryCodeInput(r.code);
      applyMeta(r.meta);
      return r.meta;
    } catch (e: any) {
      if (!auto) alert(e?.message || '카테고리를 찾지 못했습니다.');
      else setAutoStep(`카테고리 자동 추천 실패: ${e?.message || ''} — [카테고리 찾기]를 눌러 주세요`);
      return null;
    } finally { setCategoryBusy(false); }
  };
  const loadMetaByCode = async () => {
    const code = categoryCodeInput.replace(/\D/g, '');
    if (!code) return;
    setCategoryBusy(true);
    try {
      const r = await coupangApi.listingMeta(code);
      setCategory({ code, name: `카테고리 ${code}` });
      applyMeta(r.meta);
    } catch (e: any) { alert(e?.message || '카테고리 정보를 불러오지 못했습니다.'); } finally { setCategoryBusy(false); }
  };

  const returnPlace = useMemo(() => returns.find(r => r.code === settings.returnCenterCode) ?? null, [returns, settings.returnCenterCode]);
  const noticeList = useMemo(() => (meta?.notices ?? []).flatMap(n => n.details.map(d => ({ category: n.name, name: d.name, required: d.required }))), [meta]);
  const suggestName = async (urls = images, auto = false) => {
    if (urls.length === 0 || nameBusy) return;
    if (auto && (nameAutoDone.current || productName.trim())) return;
    setNameBusy(true);
    try {
      const r = await coupangApi.listingProductName({ images: urls.slice(0, 3), brand: brand.trim() || undefined, bundleCount: useOptions ? 0 : items.length });
      nameAutoDone.current = true;
      setProductName(r.name);
      appliedBrand.current = brand.trim() && r.name.startsWith(brand.trim() + ' ') ? brand.trim() : '';
      setNameSuggest({ candidates: r.candidates, keywords: r.keywords, productType: r.productType });
      // 사진에서 뽑은 검색어는 쿠팡 자동완성을 못 읽었을 때만 쓴다 — 먼저 채워 두면 자동완성이 들어갈 자리가 없다
      const fallbackTags = () => { if (!latest.current.searchTags.trim() && r.keywords.length) setSearchTags(r.keywords.filter(k => k.length <= TAG_LEN).slice(0, TAG_MAX).join(', ')); };
      if (!auto) fallbackTags();
      setNameBusy(false);
      if (auto) {
        // 한 번에 끝까지: 카테고리 → (검색필터·고시는 applyMeta가) → 검색 태그 20개
        setAutoStep('카테고리를 찾는 중…');
        const m = await findCategory(r.name, true);
        if (m) {
          setAutoStep('검색 태그를 채우는 중…');
          await fillTags(r.name, r.productType, true);
          setAutoStep(null);
        }
        setTimeout(fallbackTags, 0);
      }
    } catch (e: any) {
      if (!auto) alert(e?.message || '상품명을 만들지 못했습니다.');
    } finally {
      setNameBusy(false);
    }
  };
  /**
   * 태그 20개 채우기 — 태그AI와 같은 방법. 확장프로그램으로 쿠팡 자동완성을 읽어 상품과 관계없는 것을 거르고,
   * 모자라면 상품명 단어 조합으로 채운다. 확장프로그램이 없으면 서버가 대신 읽는다(쿠팡이 막으면 네이버 검색어).
   */
  const fillTags = async (name = latest.current.productName, productType = nameSuggest?.productType ?? '', auto = false) => {
    if (tagBusy) return;
    const current = latest.current.searchTags.split(/[,\n]/).map(t => t.trim()).filter(Boolean);
    if (auto && current.length >= TAG_MAX) return;
    if (!name.trim()) { if (!auto) alert('상품명을 먼저 적어주세요.'); return; }
    const room = Math.max(0, TAG_MAX - current.length);
    if (room === 0) { setTagNote(`이미 ${TAG_MAX}개입니다. 바꾸려면 지우고 다시 눌러 주세요.`); return; }
    setTagBusy(true);
    setTagNote(null);
    try {
      const got = await coupangTagsFromName(name, room, { exclude: current, maxLen: TAG_LEN, from: 'listing' });
      if (got.tags) {
        const merged = [...current, ...got.tags].slice(0, TAG_MAX);
        setSearchTags(merged.join(', '));
        setTagNote(`${merged.length}/${TAG_MAX}개 · 쿠팡 자동완성 ${got.fromCoupang}개${got.filled > 0 ? ` + 상품명 단어 조합 ${got.filled}개` : ''}${got.filtered && got.removed > 0 ? ` · 상품과 관계없는 검색어 ${got.removed}개는 뺐습니다` : ''}`);
        return;
      }
      const seeds = [...new Set([...got.seeds, productType].map(x => x.trim()).filter(Boolean))].slice(0, 8);
      const r = await coupangApi.listingTagSuggest({ seeds, cores: got.cores, exclude: current, limit: room }, 'listing', got.why);
      const merged = [...current, ...r.tags.filter(t => t.length <= TAG_LEN)].slice(0, TAG_MAX);
      setSearchTags(merged.join(', '));
      setTagNote(`${merged.length}/${TAG_MAX}개 · 쿠팡 자동완성 ${r.sources.coupang}개${r.sources.naver ? ` + 네이버 연관 검색어 ${r.sources.naver}개` : ''}`
        + (r.sources.coupang === 0 ? ' — 쇼크트리AI 확장프로그램(최신)을 설치하고 쿠팡 탭을 하나 열어 두면 쿠팡 자동완성만으로 채워집니다.' : ''));
    } catch (e: any) {
      setTagNote(e?.message || '연관 검색어를 가져오지 못했습니다.');
    } finally {
      setTagBusy(false);
    }
  };
  const onImagesChange = (urls: string[]) => {
    setImages(urls);
    if (urls.length > 0 && images.length === 0) void suggestName(urls, true);
  };
  const resetForm = () => {
    setProductName(''); setBrand(''); setCategory(null); setCategoryCodeInput(''); setMeta(null); setNotices({}); setItems([emptyItem()]); setImages([]); setDetailImages([]); setSearchTags(''); setNameSuggest(null); nameAutoDone.current = false; setFilters({}); setFilterNote(null); appliedBrand.current = ''; setNoticeNote(null); setAutoStep(null); setManufacturer(''); setCertMode('none'); setCertType(''); setCertCode(''); setParallelImport(false); setAdultOnly(false); setMaxPerPerson(''); setSaleEnd(''); setTaxFree(false);
    setDetailAuto(false); setCommonPrice(''); setCost(''); setSubmitErr(null); setBundle(null); priceManual.current = false; setOptionValues({}); setBulk({ salePrice: '', originalPrice: '', stock: '' }); setTagNote(null); setUseOptions(false); setOptionAttrs([]);
    try { localStorage.removeItem(DRAFT_KEY); } catch { /* 저장이 막힌 브라우저 */ }
  };
  // 작성하던 내용 — 처음 열 때 있으면 이어 쓸지 묻고, 쓰는 동안에는 조금씩 저장한다
  const draftReady = useRef(false);
  useEffect(() => {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
      if (d && (d.productName || d.images?.length) && Date.now() - (d.at || 0) < 7 * 86400_000) setDraftFound(d); else draftReady.current = true;
    } catch { draftReady.current = true; }
  }, []);
  const restoreDraft = () => {
    const d = draftFound;
    if (d) {
      setProductName(d.productName ?? ''); setBrand(d.brand ?? ''); appliedBrand.current = d.brand && String(d.productName ?? '').startsWith(d.brand + ' ') ? d.brand : '';
      setCategory(d.category ?? null); setCategoryCodeInput(d.category?.code ?? ''); setMeta(d.meta ?? null); setNotices(d.notices ?? {});
      setUseOptions(!!d.useOptions); setOptionAttrs(d.optionAttrs ?? []); setItems(Array.isArray(d.items) && d.items.length ? d.items : [emptyItem()]);
      setImages(d.images ?? []); setDetailImages(d.detailImages ?? []); setSearchTags(d.searchTags ?? ''); setFilters(d.filters ?? {});
      setDeliveryType(d.deliveryType ?? 'FREE'); setDeliveryCharge(d.deliveryCharge ?? '0'); setFreeOver(d.freeOver ?? ''); setReturnCharge(d.returnCharge ?? '3000'); setOutboundDays(d.outboundDays ?? '1'); setRemoteArea(!!d.remoteArea);
      setManufacturer(d.manufacturer ?? ''); setOptionValues(d.optionValues ?? {});
      nameAutoDone.current = true;
    }
    setDraftFound(null); draftReady.current = true;
  };
  const dropDraft = () => { try { localStorage.removeItem(DRAFT_KEY); } catch { /* 저장이 막힌 브라우저 */ } setDraftFound(null); draftReady.current = true; };
  useEffect(() => {
    if (!draftReady.current) return;
    const t = setTimeout(() => {
      try {
        if (!productName.trim() && images.length === 0) { localStorage.removeItem(DRAFT_KEY); return; }
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ at: Date.now(), productName, brand, category, meta, notices, useOptions, optionAttrs, items, images, detailImages, searchTags, filters, deliveryType, deliveryCharge, freeOver, returnCharge, outboundDays, remoteArea, manufacturer, optionValues }));
      } catch { /* 용량이 찼거나 저장이 막혔다 — 없어도 등록은 된다 */ }
    }, 800);
    return () => clearTimeout(t);
  }, [productName, brand, category, meta, notices, useOptions, optionAttrs, items, images, detailImages, searchTags, filters, deliveryType, deliveryCharge, freeOver, returnCharge, outboundDays, remoteArea, manufacturer, optionValues]);

  /** 옵션 값(쉼표 구분)을 조합해 옵션 목록을 한 번에 만든다. 이미 적어 둔 같은 조합의 가격·재고는 지킨다 */
  const buildOptions = () => {
    const lists = optionAttrs.map(a => [...new Set((optionValues[a] ?? '').split(/[,\n]/).map(v => v.trim()).filter(Boolean))]);
    if (lists.length === 0 || lists.some(l => l.length === 0)) { alert('옵션 항목마다 값을 쉼표로 적어주세요. 예: 블랙, 화이트'); return; }
    let combos: string[][] = [[]];
    for (const l of lists) combos = combos.flatMap(c => l.map(v => [...c, v]));
    if (combos.length > OPTION_MAX) { alert(`옵션 조합이 ${combos.length}개입니다. 한 번에 ${OPTION_MAX}개까지 만들 수 있습니다 — 값을 줄여주세요.`); return; }
    setItems(prev => {
      const keyOf = (attrs: Record<string, string>) => optionAttrs.map(a => attrs[a] ?? '').join('|');
      const old = new Map(prev.map(it => [keyOf(it.attributes), it]));
      const seed = prev.find(it => it.salePrice) ?? prev[0];
      return combos.map(c => {
        const attributes = Object.fromEntries(optionAttrs.map((a, i) => [a, c[i]]));
        const had = old.get(keyOf(attributes));
        return had ? { ...had, attributes } : { ...emptyItem(), attributes, salePrice: bulk.salePrice || seed?.salePrice || '', originalPrice: bulk.originalPrice || seed?.originalPrice || '', stock: bulk.stock || seed?.stock || '100' };
      });
    });
  };
  const applyBulk = () => setItems(prev => prev.map(it => ({ ...it, ...(bulk.salePrice ? { salePrice: bulk.salePrice } : {}), ...(bulk.originalPrice ? { originalPrice: bulk.originalPrice } : {}), ...(bulk.stock ? { stock: bulk.stock } : {}) })));

  const patchItem = (id: string, p: Partial<ItemRow>) => setItems(prev => prev.map(it => (it.id === id ? { ...it, ...p } : it)));

  const submit = async (requestApproval = true) => {
    if (submitting || !category || !returnPlace || todo.length > 0) return;
    setSubmitting(true);
    setSubmitErr(null);
    try {
      const body = {
        productName: productName.trim(),
        brand: brand.trim(),
        categoryCode: category.code,
        wingUserId: settings.wingUserId,
        outboundCode: settings.outboundCode,
        returnCenter: { code: returnPlace.code, name: returnPlace.name, zip: returnPlace.zip, address: returnPlace.address, addressDetail: returnPlace.addressDetail, phone: returnPlace.phone || settings.afterServicePhone },
        deliveryCompany: settings.deliveryCompany,
        afterServicePhone: settings.afterServicePhone,
        afterServiceInfo: settings.afterServiceInfo,
        images,
        detailImages,
        items: items.map(it => ({
          attributes: useOptions ? Object.fromEntries(optionAttrs.map(a => [a, it.attributes[a] ?? ''])) : {},
          salePrice: Number(it.salePrice), originalPrice: Number(it.originalPrice) || undefined, stock: Number(it.stock),
        })),
        notices: noticeList.map(n => ({ category: n.category, name: n.name, content: notices[`${n.category}|${n.name}`] ?? '' })).filter(n => n.content.trim()),
        filters: Object.fromEntries(Object.entries(filters).filter(([k, v]) => v.trim() && !(useOptions && optionAttrs.includes(k)))),
        searchTags: searchTags.split(/[,\n]/).map(t => t.trim()).filter(Boolean),
        deliveryChargeType: deliveryType,
        deliveryCharge: deliveryType === 'FREE' ? 0 : Number(deliveryCharge) || 0,
        freeShipOverAmount: deliveryType === 'CONDITIONAL_FREE' ? Number(freeOver) || 0 : 0,
        remoteAreaDeliverable: remoteArea,
        returnCharge: Number(returnCharge) || 0,
        outboundDays: Number(outboundDays) || 1,
        manufacturer: manufacturer.trim(),
        certification: certMode === 'required' && certType ? { type: certType, code: certCode.trim() } : null,
        certificationNote: certMode === 'detail' ? '상세페이지 별도표기' : '',
        parallelImported: parallelImport,
        adultOnly,
        maximumBuyForPerson: Number(maxPerPerson) || 0,
        saleEndedAt: saleEnd || null,
        taxFree,
        requestApproval,
      };
      const r = await coupangApi.listingCreate(body);
      alert(requestApproval
        ? `쿠팡에 등록 요청했습니다.\n등록상품ID ${r.sellerProductId}\n승인에는 보통 몇 시간~하루가 걸립니다. [등록 내역]에서 상태를 확인하세요.`
        : `쿠팡 윙에 임시저장했습니다.\n등록상품ID ${r.sellerProductId}\n윙 → 상품관리 → 상품 조회/수정에서 내용을 확인한 뒤 [판매요청]을 누르면 승인 심사가 시작됩니다.`);
      resetForm();
      void loadRows();
    } catch (e: any) {
      setSubmitErr(e?.message || '등록 실패');
      void loadRows();
    } finally {
      setSubmitting(false);
    }
  };

  const settingsIncomplete = !settings.wingUserId || !settings.outboundCode || !settings.returnCenterCode || !settings.afterServicePhone;
  const tagList = searchTags.split(/[,\n]/).map(t => t.trim()).filter(Boolean);
  // 등록 전에 남은 일 — 누르고 나서 알림창으로 하나씩 알려 주는 대신 미리 다 보여 준다
  const todo: string[] = [];
  if (settingsIncomplete || !returnPlace) todo.push('기본 설정 (윙 ID·출고지·반품지·A/S 연락처)');
  if (images.length === 0) todo.push('대표 이미지');
  if (!productName.trim()) todo.push('상품명');
  if (!category) todo.push('카테고리');
  if (meta) {
    if (useOptions && optionAttrs.length === 0) todo.push('옵션 항목 (또는 "옵션 있음" 해제)');
    if (useOptions && items.some(it => optionAttrs.some(a => !(it.attributes[a] ?? '').trim()))) todo.push('옵션 값');
    if (items.some(it => !(Number(it.salePrice) > 0))) todo.push('판매가');
    if (items.some(it => it.stock === '')) todo.push('재고');
    if (items.some(it => it.originalPrice && Number(it.originalPrice) < Number(it.salePrice))) todo.push('정가는 판매가보다 같거나 커야 합니다');
    if (detailImages.length === 0) todo.push('상세페이지 이미지');
    const emptyNotice = noticeList.filter(n => n.required && !String(notices[`${n.category}|${n.name}`] ?? '').trim()).length;
    if (emptyNotice > 0) todo.push(`상품정보 제공고시 ${emptyNotice}칸 (모르면 "상세페이지 참조")`);
    if (deliveryType !== 'FREE' && !(Number(deliveryCharge) > 0)) todo.push('배송비');
    if (deliveryType === 'CONDITIONAL_FREE' && !(Number(freeOver) > 0)) todo.push('무료배송 기준 금액');
    if (tagList.length > TAG_MAX) todo.push(`검색 태그는 ${TAG_MAX}개까지 (지금 ${tagList.length}개)`);
    if (tagList.some(t => t.length > TAG_LEN)) todo.push(`검색 태그 한 개는 ${TAG_LEN}자까지`);
  }
  // 조합(세트) 상품인가 — 고르지 않았으면 상품명으로 짐작한다 (2종세트, 1+1, 3개입 …)
  const isBundle = bundle ?? /세트|\d\s*종|\d\s*\+\s*\d|\d\s*개입|\d\s*(?:장|매|팩)\b|묶음/.test(productName);
  const suggestedPrice = (c: number, b: boolean) => (c > 0 ? Math.ceil((c + (b ? PRICE_ADD_BUNDLE : PRICE_ADD_SINGLE) - 800) / 1000) * 1000 + 800 : 0);
  const applyPrice = (v: string) => { setCommonPrice(v); setItems(prev => prev.map(it => ({ ...it, salePrice: v }))); setBulk(b => ({ ...b, salePrice: v })); };
  const suggestFrom = (c: string, b: boolean, force = false) => { const sp = suggestedPrice(Number(c) || 0, b); if (sp > 0 && (force || !priceManual.current)) { priceManual.current = false; applyPrice(String(sp)); } };
  // 가격 도우미: 판매가 − 수수료(부가세 포함) − 배송비 − 원가. 유료배송이면 받은 배송비만큼 덜 낸다
  const margin = (() => {
    const price = Number(commonPrice) || Number(items[0]?.salePrice) || 0;
    if (!(price > 0) || !(Number(cost) > 0)) return null;
    const fee = Math.round(price * (Number(feeRate) || 0) / 100 * 1.1);
    const ship = Math.max(0, (Number(shipCost) || 0) - (deliveryType === 'NOT_FREE' ? Number(deliveryCharge) || 0 : 0));
    const profit = price - fee - ship - Number(cost);
    return { fee, ship, profit, rate: Math.round(profit / price * 1000) / 10 };
  })();
  // 어디까지 왔는지 — 윙의 등록 순서와 같은 다섯 걸음
  const steps: Array<[string, boolean]> = [
    ['사진', images.length > 0],
    ['상품명 · 카테고리', !!productName.trim() && !!category],
    ['옵션 · 가격', !!meta && items.every(it => Number(it.salePrice) > 0) && !(useOptions && items.some(it => optionAttrs.some(a => !(it.attributes[a] ?? '').trim())))],
    ['상세페이지 · 고시', detailImages.length > 0 && noticeList.every(n => !n.required || String(notices[`${n.category}|${n.name}`] ?? '').trim())],
    ['검색 태그', tagList.length > 0],
  ];

  return (
    <div className="space-y-5">
      {/* 사진의 돋보기로 1688 원가 찾기 — 고르면 원가 칸에 원화로 들어가고 추천 판매가가 따라 바뀐다 */}
      <AliSearchHost pickLabel="이 가격을 원가로" onPick={(_t, _item, _cny, krw) => { if (krw > 0) { const v = String(krw); setCost(v); suggestFrom(v, isBundle); } }} />
      {/* ── 기본 설정 ── */}
      <div className="rounded-card border border-line bg-paper p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="font-semibold text-ink">기본 설정 <span className="text-[12px] font-normal text-ink-3">한 번만 저장하면 매번 씁니다</span></p>
            {!showSettings && !settingsLoading && (
              <p className="mt-0.5 text-[12px] text-ink-2">
                {settingsIncomplete ? <span className="text-caution">아직 비어 있습니다 — 등록 전에 채워주세요.</span>
                  : <>윙 ID {settings.wingUserId} · 출고지 {outbound.find(o => o.code === settings.outboundCode)?.name ?? settings.outboundCode} · 반품지 {returnPlace?.name ?? settings.returnCenterCode} · {DELIVERY_COMPANIES.find(d => d.code === settings.deliveryCompany)?.name ?? settings.deliveryCompany}</>}
              </p>
            )}
          </div>
          <button type="button" onClick={() => setShowSettings(v => !v)} className="rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong">{showSettings ? '접기' : '수정'}</button>
        </div>
        {settingsErr && <p className="mt-2 text-[12px] text-critical">{settingsErr}</p>}
        {isAdmin && (
          <div className="mt-2">
            <button type="button" onClick={() => void runProbe()} disabled={probeBusy} className="inline-flex items-center gap-1 rounded-control border border-line px-2.5 py-1 text-[11px] font-semibold text-ink-2 hover:border-line-strong disabled:opacity-60">
              {probeBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} 관리자 진단: 엔드포인트 변형별 응답
            </button>
            {probe && (
              <div className="mt-2 overflow-x-auto rounded-card border border-line">
                <table className="w-full text-[11px]">
                  <thead className="bg-paper-2 text-ink-3"><tr><th className="px-2 py-1 text-left">호출</th><th className="px-2 py-1 text-left">경로</th><th className="px-2 py-1 text-right">상태</th><th className="px-2 py-1 text-left">응답</th></tr></thead>
                  <tbody>
                    {probe.map(r => (
                      <tr key={r.label} className="border-t border-line">
                        <td className="px-2 py-1 text-ink">{r.label}</td>
                        <td className="px-2 py-1 font-mono text-ink-3">{r.method} {r.path}{r.query ? `?${r.query}` : ''}</td>
                        <td className={`px-2 py-1 text-right font-semibold ${r.ok ? 'text-positive' : 'text-critical'}`}>{r.status}</td>
                        <td className="px-2 py-1 text-ink-2">{r.ok ? 'OK' : r.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
        {settingsLoading ? <p className="mt-3 inline-flex items-center gap-1 text-[12px] text-ink-3"><Loader2 className="h-3 w-3 animate-spin" /> 윙에서 출고지·반품지를 불러오는 중…</p> : showSettings && (
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div><label className={labelCls}>윙 로그인 ID *</label><input value={settings.wingUserId} onChange={e => setSettings(s => ({ ...s, wingUserId: e.target.value }))} placeholder="쿠팡 윙에 로그인할 때 쓰는 아이디" className={`${inputCls} ${missing(!settings.wingUserId.trim())}`} /></div>
            <div><label className={labelCls}>택배사</label>
              <select value={settings.deliveryCompany} onChange={e => setSettings(s => ({ ...s, deliveryCompany: e.target.value }))} className={inputCls}>
                {DELIVERY_COMPANIES.map(d => <option key={d.code} value={d.code}>{d.name}</option>)}
              </select></div>
            <div><label className={labelCls}>출고지 *</label>
              <select value={settings.outboundCode} onChange={e => setSettings(s => ({ ...s, outboundCode: e.target.value }))} className={`${inputCls} ${missing(!settings.outboundCode)}`}>
                <option value="">선택</option>{outbound.map(o => <option key={o.code} value={o.code}>{o.name}{o.usable ? '' : ' (사용 안 함)'}</option>)}
              </select>
              {outbound.length === 0 && <p className="mt-1 text-[11px] text-ink-3">윙 → 판매자정보 → 출고지/반품지 관리에서 먼저 등록하세요.</p>}</div>
            <div><label className={labelCls}>반품지 *</label>
              <select value={settings.returnCenterCode} onChange={e => setSettings(s => ({ ...s, returnCenterCode: e.target.value }))} className={`${inputCls} ${missing(!settings.returnCenterCode)}`}>
                <option value="">선택</option>{returns.map(r => <option key={r.code} value={r.code}>{r.name} — {r.address}</option>)}
              </select></div>
            <div><label className={labelCls}>A/S 연락처 *</label><input value={settings.afterServicePhone} onChange={e => setSettings(s => ({ ...s, afterServicePhone: e.target.value }))} placeholder="010-0000-0000" className={`${inputCls} ${missing(!settings.afterServicePhone.trim())}`} /></div>
            <div><label className={labelCls}>A/S 안내</label><input value={settings.afterServiceInfo} onChange={e => setSettings(s => ({ ...s, afterServiceInfo: e.target.value }))} placeholder="예: 고객센터 운영 평일 10~17시" className={inputCls} /></div>
            <div className="md:col-span-2 flex justify-end gap-2">
              <button type="button" onClick={() => void loadSettings()} className="inline-flex items-center gap-1 rounded-control border border-line px-3 py-2 text-[12px] font-semibold text-ink-2 hover:border-line-strong"><RefreshCw className="h-3.5 w-3.5" /> 윙에서 다시 불러오기</button>
              <button type="button" onClick={() => void saveSettings()} disabled={settingsSaving} className="inline-flex items-center gap-1 rounded-control bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-60">{settingsSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} 저장</button>
            </div>
          </div>
        )}
      </div>

      {/* ── 등록 폼 ── */}
      <div className="space-y-4 rounded-card border border-line bg-paper p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold text-ink">새 상품 등록</p>
          {(productName.trim() || images.length > 0) && <button type="button" onClick={() => { if (confirm('적은 내용을 모두 지우고 처음부터 다시 시작할까요?')) resetForm(); }} className="text-[11px] text-ink-3 underline hover:text-ink">처음부터 다시</button>}
        </div>
        {draftFound && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-accent/40 bg-accent/5 px-3 py-2">
            <p className="text-[12px] text-ink">작성하던 상품이 있습니다{draftFound.productName ? <> — <span className="font-semibold">{String(draftFound.productName).slice(0, 40)}</span></> : null}</p>
            <div className="flex gap-2">
              <button type="button" onClick={restoreDraft} className="rounded-control bg-accent px-3 py-1.5 text-[12px] font-semibold text-white hover:opacity-90">이어서 작성</button>
              <button type="button" onClick={dropDraft} className="rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong">새로 시작</button>
            </div>
          </div>
        )}
        <ol className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
          {steps.map(([label, done], i) => (
            <li key={label} className={`inline-flex items-center gap-1 ${done ? 'text-positive' : 'text-ink-3'}`}>
              <span className={`inline-flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-semibold ${done ? 'bg-positive text-white' : 'border border-line-strong'}`}>{done ? <Check className="h-3 w-3" /> : i + 1}</span>
              {label}
            </li>
          ))}
        </ol>
        <ImagePicker required main findName={productName} label="대표·추가 이미지 *" hint="첫 장이 대표(썸네일). 사진만 올리면 상품명 → 카테고리 → 옵션 → 고시정보 → 검색 태그 20개까지 자동으로 채웁니다. 판매가만 적으면 등록할 수 있습니다. 올린 사진에 마우스를 올리면 뜨는 돋보기로 1688 원가를 찾을 수 있습니다. 정사각형 1000px 이상만 올라갑니다(정사각형이 아니면 흰 바탕을 덧대 맞춥니다). 글자·테두리·워터마크가 없는 사진이 승인에 유리합니다." urls={images} onChange={onImagesChange} max={10} />
        {/* 브랜드를 상품명보다 먼저 — 상품명 맨 앞에 브랜드가 들어가므로 먼저 적어야 자동 생성에 반영된다 */}
        <div className="md:w-72"><label className={labelCls}>브랜드</label><input value={brand} onChange={e => changeBrand(e.target.value)} placeholder="없으면 비워도 됩니다 (상품명 맨 앞에 자동으로 들어갑니다)" className={inputCls} /></div>
        <div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className={`${labelCls} mb-0`}>상품명 *</label>
              <button type="button" onClick={() => void suggestName()} disabled={nameBusy || images.length === 0} title={images.length === 0 ? '대표 이미지를 먼저 올리세요' : ''}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-2 hover:text-ink disabled:opacity-50">
                {nameBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />} 사진으로 상품명 {nameSuggest ? '다시 ' : ''}만들기
              </button>
            </div>
            <input value={productName} onChange={e => setProductName(e.target.value)} placeholder={images.length ? (nameBusy ? '사진을 분석하는 중…' : '예: 하루한잔 스테인리스 진공 보온텀블러 500ml') : '대표 이미지를 올리면 자동으로 만들어집니다'} className={`${inputCls} ${missing(!productName.trim())}`} />
            
            {autoStep && <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-accent"><Loader2 className="h-3 w-3 animate-spin" /> {autoStep}</p>}
            {nameSuggest && (
              <div className="mt-2 space-y-1.5">
                {nameSuggest.candidates.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {nameSuggest.candidates.map(c => (
                      <button key={c} type="button" onClick={() => { const b = brand.trim(); const name = b && !c.startsWith(b + ' ') ? `${b} ${c}` : c; setProductName(name); appliedBrand.current = b && name.startsWith(b + ' ') ? b : ''; }} className="rounded-full border border-line bg-paper-2 px-2.5 py-1 text-left text-[11px] text-ink-2 hover:border-line-strong hover:text-ink">{c}</button>
                    ))}
                  </div>
                )}
                
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <button type="button" onClick={() => void findCategory()} disabled={categoryBusy} className="inline-flex items-center gap-1 rounded-control bg-accent px-4 py-2 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-60">
            {categoryBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} 카테고리 찾기
          </button>
          {category && <span className="rounded-full border border-line bg-paper-2 px-3 py-1.5 text-[12px] text-ink">{category.name} <span className="text-ink-3">#{category.code}</span></span>}
          <div className="ml-auto flex items-end gap-1">
            <div><label className="mb-1 block text-[11px] text-ink-3">코드로 직접 지정</label><input value={categoryCodeInput} onChange={e => setCategoryCodeInput(e.target.value)} placeholder="노출 카테고리 코드" className={`${inputCls} w-40`} /></div>
            <button type="button" onClick={() => void loadMetaByCode()} disabled={categoryBusy} className="rounded-control border border-line px-3 py-2 text-[12px] font-semibold text-ink-2 hover:border-line-strong disabled:opacity-60">적용</button>
          </div>
        </div>

        {/* 순서는 윙 등록 화면과 같다: 이미지 → 상품명 → 옵션 → 가격 → 상세페이지 → 검색필터 → 주요 정보 → 고시 → 검색 태그 */}
        {meta && (
          <>
            {/* 사진만 올리면 나머지는 채워진다 — 사람이 정해야 하는 것은 가격뿐 */}
            <div className="rounded-card border border-accent/40 bg-accent/5 p-3">
              <p className="text-[12px] font-semibold text-ink">{autoStep || noticeBusy || filterBusy || tagBusy ? <span className="inline-flex items-center gap-1"><Loader2 className="h-3.5 w-3.5 animate-spin" /> 사진을 보고 나머지를 채우는 중…</span> : '상품명·카테고리·옵션·고시정보·검색 태그를 자동으로 채웠습니다. 판매가만 적으면 됩니다.'}</p>
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <label className="text-[11px] text-ink-3">판매가 (모든 옵션에 적용)
                  <input inputMode="numeric" value={commonPrice} onChange={e => { priceManual.current = true; applyPrice(e.target.value.replace(/\D/g, '')); }} placeholder="예: 19900" className={`${inputCls} mt-0.5 w-40 bg-paper py-2 text-right text-base font-semibold ${missing(items.some(it => !(Number(it.salePrice) > 0)))}`} />
                </label>
                <label className="text-[11px] text-ink-3">원가 (입출고비 제외)
                  <input inputMode="numeric" value={cost} onChange={e => { const v = e.target.value.replace(/\D/g, ''); setCost(v); suggestFrom(v, isBundle); }} placeholder="적으면 판매가 추천" className={`${inputCls} mt-0.5 w-32 bg-paper py-2 text-right`} />
                </label>
                <div className="pb-2 text-[12px] text-ink">
                  <div className="flex gap-3">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="bundle" checked={!isBundle} onChange={() => { setBundle(false); suggestFrom(cost, false); }} /> 단품 (+{PRICE_ADD_SINGLE.toLocaleString()})</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="bundle" checked={isBundle} onChange={() => { setBundle(true); suggestFrom(cost, true); }} /> 조합 (+{PRICE_ADD_BUNDLE.toLocaleString()})</label>
                  </div>
                </div>
                <label className="text-[11px] text-ink-3">수수료율 %
                  <input inputMode="decimal" value={feeRate} onChange={e => setFeeRate(e.target.value.replace(/[^\d.]/g, ''))} className={`${inputCls} mt-0.5 w-20 bg-paper py-2 text-right`} />
                </label>
                <label className="text-[11px] text-ink-3">내가 내는 배송비
                  <input inputMode="numeric" value={shipCost} onChange={e => setShipCost(e.target.value.replace(/\D/g, ''))} className={`${inputCls} mt-0.5 w-24 bg-paper py-2 text-right`} />
                </label>
                {Number(cost) > 0 && String(suggestedPrice(Number(cost), isBundle)) !== commonPrice && (
                  <button type="button" onClick={() => suggestFrom(cost, isBundle, true)} className="mb-1 rounded-control border border-line bg-paper px-3 py-2 text-[12px] font-semibold text-ink-2 hover:border-line-strong">추천가 {suggestedPrice(Number(cost), isBundle).toLocaleString()}원 적용</button>
                )}
                {margin && (
                  <div className="pb-1.5 text-[12px]">
                    <p className={`font-semibold ${margin.profit >= 0 ? 'text-positive' : 'text-critical'}`}>예상 마진 {margin.profit.toLocaleString()}원 ({margin.rate}%)</p>
                    <p className="text-[11px] text-ink-3">수수료 {margin.fee.toLocaleString()}원(부가세 포함) · 배송 {margin.ship.toLocaleString()}원</p>
                  </div>
                )}
              </div>
              <p className="mt-1 text-[11px] text-ink-3">추천 판매가는 원가에 단품 {PRICE_ADD_SINGLE.toLocaleString()}원 · 조합 {PRICE_ADD_BUNDLE.toLocaleString()}원을 더하고 백 원 자리를 800으로 올린 값입니다. 옵션마다 가격이 다르면 아래 표에서 고치세요. 수수료율은 카테고리마다 다릅니다(대부분 5~11%) — 윙의 수수료 안내를 확인해 고쳐 적으세요. 채워진 내용은 등록 전에 한 번 훑어보세요.</p>
            </div>

            {/* 옵션 · 가격 */}
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-3">
                <p className={`${labelCls} mb-0`}>옵션 · 판매가 · 재고 *</p>
                <label className="inline-flex items-center gap-1 text-[12px] text-ink-2"><input type="checkbox" checked={useOptions} onChange={e => setUseOptions(e.target.checked)} disabled={!meta.allowSingleItem} /> 옵션 있음 (색상·사이즈 등)</label>
                {useOptions && (
                  <select value="" onChange={e => { if (e.target.value && !optionAttrs.includes(e.target.value)) setOptionAttrs(p => [...p, e.target.value]); }} className={`${inputCls} w-auto py-1 text-[12px]`}>
                    <option value="">옵션 항목 추가…</option>
                    {meta.attributes.filter(a => !optionAttrs.includes(a.name)).map(a => <option key={a.name} value={a.name}>{a.name}{a.required ? ' (필수)' : ''}</option>)}
                  </select>
                )}
              </div>
              {useOptions && optionAttrs.length > 0 && (
                <div className="mb-2 space-y-2 rounded-card border border-line bg-paper-2 p-3">
                  <p className="text-[11px] text-ink-3">옵션 값을 쉼표로 적고 [옵션 목록 만들기]를 누르면 조합이 한 번에 만들어집니다. (윙의 옵션 입력과 같습니다)</p>
                  <div className="grid gap-2 md:grid-cols-2">
                    {optionAttrs.map(a => (
                      <label key={a} className="flex items-center gap-2 text-[12px] text-ink-2"><span className="w-20 shrink-0 truncate" title={a}>{a}</span>
                        <input value={optionValues[a] ?? ''} onChange={e => setOptionValues(p => ({ ...p, [a]: e.target.value }))} placeholder={/색상|컬러/.test(a) ? '블랙, 화이트, 네이비' : /사이즈|크기/.test(a) ? 'M, L, XL' : '값1, 값2'} className={`${inputCls} bg-paper py-1.5`} />
                      </label>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="text-[11px] text-ink-3">판매가<input inputMode="numeric" value={bulk.salePrice} onChange={e => setBulk(b => ({ ...b, salePrice: e.target.value.replace(/\D/g, '') }))} className={`${inputCls} mt-0.5 w-28 bg-paper py-1.5 text-right`} /></label>
                    <label className="text-[11px] text-ink-3">정가<input inputMode="numeric" value={bulk.originalPrice} onChange={e => setBulk(b => ({ ...b, originalPrice: e.target.value.replace(/\D/g, '') }))} className={`${inputCls} mt-0.5 w-28 bg-paper py-1.5 text-right`} /></label>
                    <label className="text-[11px] text-ink-3">재고<input inputMode="numeric" value={bulk.stock} onChange={e => setBulk(b => ({ ...b, stock: e.target.value.replace(/\D/g, '') }))} className={`${inputCls} mt-0.5 w-20 bg-paper py-1.5 text-right`} /></label>
                    <button type="button" onClick={buildOptions} className="rounded-control bg-accent px-3 py-2 text-[12px] font-semibold text-white hover:opacity-90">옵션 목록 만들기</button>
                    <button type="button" onClick={applyBulk} disabled={!bulk.salePrice && !bulk.originalPrice && !bulk.stock} className="rounded-control border border-line bg-paper px-3 py-2 text-[12px] font-semibold text-ink-2 hover:border-line-strong disabled:opacity-50">가격·재고 전체 적용</button>
                  </div>
                </div>
              )}
              <div className="overflow-x-auto rounded-card border border-line">
                <table className="w-full text-sm">
                  <thead className="bg-paper-2 text-[11px] uppercase text-ink-3"><tr>
                    {useOptions && optionAttrs.map(a => <th key={a} className="px-3 py-2 text-left">{a} <button type="button" onClick={() => setOptionAttrs(p => p.filter(x => x !== a))} className="text-ink-3 hover:text-critical">×</button></th>)}
                    <th className="px-3 py-2 text-right">판매가 *</th><th className="px-3 py-2 text-right">정가(할인 전)</th><th className="px-3 py-2 text-right">재고 *</th><th className="px-2 py-2" />
                  </tr></thead>
                  <tbody>
                    {items.map(it => (
                      <tr key={it.id} className="border-t border-line">
                        {useOptions && optionAttrs.map(a => <td key={a} className="px-2 py-1.5"><input value={it.attributes[a] ?? ''} onChange={e => patchItem(it.id, { attributes: { ...it.attributes, [a]: e.target.value } })} placeholder={a} className={`${inputCls} py-1.5 ${missing(!(it.attributes[a] ?? '').trim())}`} /></td>)}
                        <td className="px-2 py-1.5"><input inputMode="numeric" value={it.salePrice} onChange={e => patchItem(it.id, { salePrice: e.target.value.replace(/\D/g, '') })} className={`${inputCls} py-1.5 text-right ${missing(!it.salePrice)}`} /></td>
                        <td className="px-2 py-1.5"><input inputMode="numeric" value={it.originalPrice} onChange={e => patchItem(it.id, { originalPrice: e.target.value.replace(/\D/g, '') })} placeholder="선택" className={`${inputCls} py-1.5 text-right`} /></td>
                        <td className="px-2 py-1.5"><input inputMode="numeric" value={it.stock} onChange={e => patchItem(it.id, { stock: e.target.value.replace(/\D/g, '') })} className={`${inputCls} py-1.5 text-right ${missing(!it.stock)}`} /></td>
                        <td className="px-2 py-1.5 text-right">{items.length > 1 && <button type="button" onClick={() => setItems(p => p.filter(x => x.id !== it.id))} className="text-ink-3 hover:text-critical"><Trash2 className="h-4 w-4" /></button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {useOptions && <button type="button" onClick={() => setItems(p => [...p, { ...emptyItem(), salePrice: p[p.length - 1]?.salePrice ?? '', originalPrice: p[p.length - 1]?.originalPrice ?? '' }])} className="mt-2 inline-flex items-center gap-1 text-[12px] font-semibold text-ink-2 hover:text-ink"><Plus className="h-3.5 w-3.5" /> 옵션 추가</button>}
            </div>

            {/* 상세페이지 */}
            <div>
              <ImagePicker required label="상세페이지 이미지 *" hint="위에서 아래 순서대로. 상세페이지 제작에서 받은 파일을 그대로 올리세요. 올리면 상세페이지를 읽어 제공고시(소재·치수·제조국·세탁법)와 옵션(색상·사이즈)을 자동으로 채웁니다." urls={detailImages} onChange={(urls) => { const next = detailAuto && urls.length > detailImages.length ? urls.slice(detailImages.length) : urls; if (detailAuto) setDetailAuto(false); setDetailImages(next); if (urls.length > detailImages.length && latest.current.meta) setTimeout(() => void fillNotices(latest.current.meta, next), 0); }} max={30} />
              {detailAuto && <p className="mt-1 text-[11px] text-ink-3">상세페이지를 따로 올리지 않아 대표·추가 이미지로 채워 두었습니다. 제작한 상세페이지를 올리면 그것으로 바뀝니다.</p>}
              {(noticeBusy || noticeNote) && <p className="mt-1 inline-flex items-center gap-1 text-[11px] text-ink-3">{noticeBusy ? <><Loader2 className="h-3 w-3 animate-spin" /> 상세페이지를 읽는 중…</> : noticeNote}</p>}
            </div>

            {/* 검색필터 */}
            {meta.attributes.some(a => !optionAttrs.includes(a.name)) && (
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <p className={`${labelCls} mb-0`}>검색필터 <span className="font-normal text-ink-3">(이 카테고리 항목 · 채울수록 필터 검색에 더 잡힙니다)</span></p>
                  <button type="button" onClick={() => void fillFilters()} disabled={filterBusy || images.length === 0} title={images.length === 0 ? '대표 이미지를 먼저 올리세요' : ''}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-2 hover:text-ink disabled:opacity-50">
                    {filterBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />} 사진으로 채우기
                  </button>
                </div>
                <div className="grid gap-2 md:grid-cols-3">
                  {meta.attributes.filter(a => !optionAttrs.includes(a.name)).map(a => (
                    <div key={a.name} className="flex items-center gap-2">
                      <span className="w-28 shrink-0 truncate text-[12px] text-ink-2" title={a.name}>{a.name}{a.basicUnit ? <span className="text-ink-3"> ({a.basicUnit})</span> : null}</span>
                      <input value={filters[a.name] ?? ''} onChange={e => setFilters(p => ({ ...p, [a.name]: e.target.value }))} placeholder="필수라 입력해주세요" className={`${inputCls} py-1.5 ${missing(a.required && !(filters[a.name] ?? '').trim())}`} />
                    </div>
                  ))}
                </div>
                {filterNote && <p className="mt-1 text-[11px] text-ink-3">{filterNote}</p>}
              </div>
            )}

            {/* 상품 주요 정보 */}
            <div>
              <p className={labelCls}>상품 주요 정보</p>
              <div className="divide-y divide-line rounded-card border border-line">
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">제조사</span>
                  <input value={manufacturer} onChange={e => setManufacturer(e.target.value)} placeholder="제조사를 알 수 없는 경우 브랜드명을 입력해주세요." className={`${inputCls} py-1.5`} />
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">상품 구성</span>
                  <span className="text-[12px] text-ink-3">동일한 상품으로 구성됨 (혼합 구성은 윙에서 등록)</span>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">인증정보</span>
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-4 text-[12px] text-ink">
                      {([['required', '인증·신고 대상'], ['detail', '상세페이지 별도표기'], ['none', '인증·신고 대상 아님']] as const).map(([v, l]) => (
                        <label key={v} className="inline-flex items-center gap-1"><input type="radio" name="cert" checked={certMode === v} onChange={() => setCertMode(v)} /> {l}</label>
                      ))}
                    </div>
                    {certMode === 'required' && (
                      <div className="flex flex-wrap gap-2">
                        <select value={certType} onChange={e => setCertType(e.target.value)} className={`${inputCls} w-auto min-w-56 py-1.5`}>
                          <option value="">인증 종류 선택</option>
                          {meta.certifications.map(c => <option key={c.type} value={c.type}>{c.name || c.type}{c.required ? ' (필수)' : ''}</option>)}
                          {meta.certifications.length === 0 && <option value="KC">KC 인증</option>}
                        </select>
                        <input value={certCode} onChange={e => setCertCode(e.target.value)} placeholder="인증번호" className={`${inputCls} w-56 py-1.5`} />
                      </div>
                    )}
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">병행수입</span>
                  <div className="flex gap-4 text-[12px] text-ink">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="parallel" checked={parallelImport} onChange={() => setParallelImport(true)} /> 병행수입</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="parallel" checked={!parallelImport} onChange={() => setParallelImport(false)} /> 병행수입 아님</label>
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">구매 연령</span>
                  <div className="flex gap-4 text-[12px] text-ink">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="adult" checked={!adultOnly} onChange={() => setAdultOnly(false)} /> 전체 연령</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="adult" checked={adultOnly} onChange={() => setAdultOnly(true)} /> 성인 전용 (19세 이상)</label>
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">인당 최대구매수량</span>
                  <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="maxp" checked={!!maxPerPerson} onChange={() => setMaxPerPerson(maxPerPerson || '1')} /> 설정함</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="maxp" checked={!maxPerPerson} onChange={() => setMaxPerPerson('')} /> 설정안함</label>
                    {maxPerPerson && <input inputMode="numeric" value={maxPerPerson} onChange={e => setMaxPerPerson(e.target.value.replace(/\D/g, ''))} className={`${inputCls} w-24 py-1.5`} />}
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">판매기간</span>
                  <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="period" checked={!!saleEnd} onChange={() => setSaleEnd(saleEnd || new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10))} /> 설정함</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="period" checked={!saleEnd} onChange={() => setSaleEnd('')} /> 설정안함</label>
                    {saleEnd && <span className="inline-flex items-center gap-1">종료일 <input type="date" value={saleEnd} onChange={e => setSaleEnd(e.target.value)} className={`${inputCls} w-auto py-1.5`} /></span>}
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">부가세</span>
                  <div className="flex gap-4 text-[12px] text-ink">
                    <label className="inline-flex items-center gap-1"><input type="radio" name="tax" checked={!taxFree} onChange={() => setTaxFree(false)} /> 과세</label>
                    <label className="inline-flex items-center gap-1"><input type="radio" name="tax" checked={taxFree} onChange={() => setTaxFree(true)} /> 면세</label>
                  </div>
                </div>
                <div className="grid gap-2 px-3 py-2.5 md:grid-cols-[140px_1fr] md:items-center">
                  <span className="text-[12px] text-ink-2">배송 · 반품</span>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink">
                      {([['FREE', '무료배송'], ['NOT_FREE', '유료배송'], ['CONDITIONAL_FREE', '조건부 무료']] as const).map(([v, l]) => (
                        <label key={v} className="inline-flex items-center gap-1"><input type="radio" name="dtype" checked={deliveryType === v} onChange={() => { setDeliveryType(v); if (v !== 'FREE' && !(Number(deliveryCharge) > 0)) setDeliveryCharge('3000'); }} /> {l}</label>
                      ))}
                      <label className="inline-flex items-center gap-1 text-ink-2"><input type="checkbox" checked={remoteArea} onChange={e => setRemoteArea(e.target.checked)} /> 제주·도서산간 배송 가능</label>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-4">
                      {deliveryType !== 'FREE' && <label className="text-[11px] text-ink-3">배송비<input inputMode="numeric" value={deliveryCharge} onChange={e => setDeliveryCharge(e.target.value.replace(/\D/g, ''))} className={`${inputCls} mt-0.5 py-1.5 ${missing(!(Number(deliveryCharge) > 0))}`} /></label>}
                      {deliveryType === 'CONDITIONAL_FREE' && <label className="text-[11px] text-ink-3">얼마 이상 사면 무료<input inputMode="numeric" value={freeOver} onChange={e => setFreeOver(e.target.value.replace(/\D/g, ''))} placeholder="예: 30000" className={`${inputCls} mt-0.5 py-1.5 ${missing(!(Number(freeOver) > 0))}`} /></label>}
                      <label className="text-[11px] text-ink-3">반품 배송비 (편도)<input inputMode="numeric" value={returnCharge} onChange={e => setReturnCharge(e.target.value.replace(/\D/g, ''))} className={`${inputCls} mt-0.5 py-1.5`} /></label>
                      <label className="text-[11px] text-ink-3">출고 소요일<input inputMode="numeric" value={outboundDays} onChange={e => setOutboundDays(e.target.value.replace(/\D/g, ''))} className={`${inputCls} mt-0.5 py-1.5`} /></label>
                    </div>
                    {remoteArea && <p className="text-[11px] text-ink-3">제주·도서산간 추가 배송비는 윙의 출고지 설정 값을 따릅니다. 출고지에 그 설정이 없으면 쿠팡이 등록을 거절합니다.</p>}
                  </div>
                </div>
              </div>
            </div>

            {/* 상품정보 제공고시 */}
            {noticeList.length > 0 && (
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <p className={`${labelCls} mb-0`}>상품정보 제공고시 <span className="font-normal text-ink-3">(상세페이지에서 읽은 값 + 기본값 · 모르는 칸은 "상세페이지 참조")</span></p>
                  <button type="button" onClick={() => void fillNotices()} disabled={noticeBusy || detailImages.length === 0} title={detailImages.length === 0 ? '상세페이지 이미지를 먼저 올리세요' : ''}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-2 hover:text-ink disabled:opacity-50">
                    {noticeBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />} 상세페이지로 다시 채우기
                  </button>
                </div>
                <div className="grid gap-2 md:grid-cols-2">
                  {noticeList.map(n => (
                    <div key={`${n.category}|${n.name}`} className="flex items-center gap-2">
                      <span className="w-40 shrink-0 truncate text-[12px] text-ink-2" title={`${n.category} › ${n.name}`}>{n.name}{n.required && <span className="text-critical"> *</span>}</span>
                      <input value={notices[`${n.category}|${n.name}`] ?? ''} onChange={e => setNotices(p => ({ ...p, [`${n.category}|${n.name}`]: e.target.value }))} placeholder="상세페이지 참조" className={`${inputCls} ${missing(n.required && !(notices[`${n.category}|${n.name}`] ?? '').trim())}`} />
                    </div>
                  ))}
                </div>
                <button type="button" onClick={() => setNotices(Object.fromEntries(noticeList.map(n => [`${n.category}|${n.name}`, notices[`${n.category}|${n.name}`] || '상세페이지 참조'])))} className="mt-2 text-[11px] text-ink-3 underline hover:text-ink">빈 칸을 전부 "상세페이지 참조"로 채우기</button>
              </div>
            )}

            {/* 검색 태그 */}
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className={`${labelCls} mb-0`}>검색 태그 <span className="font-normal text-ink-3">(쉼표 구분 · {tagList.length}/{TAG_MAX}개 · 한 개 {TAG_LEN}자까지)</span></label>
                <button type="button" onClick={() => void fillTags()} disabled={tagBusy}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-ink-2 hover:text-ink disabled:opacity-50">
                  {tagBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />} 쿠팡 자동완성으로 20개 채우기
                </button>
              </div>
              <textarea value={searchTags} onChange={e => setSearchTags(e.target.value)} rows={3} placeholder="남자 니트, 남자 니트 가을, 남자 가을 니트 라운드 …" className={inputCls} />
              <p className="mt-1 text-[11px] text-ink-3">{tagNote ?? '쿠팡 검색창의 자동완성(소비자가 실제로 치는 말)을 읽어 상품과 관계없는 것은 빼고 채웁니다. 이미 적은 태그는 그대로 두고 빈 자리만 채웁니다.'}</p>
            </div>

            <div className="space-y-3 border-t border-line pt-3">
              {todo.length > 0 ? (
                <div className="rounded-control border border-caution/40 bg-caution-soft px-3 py-2">
                  <p className="text-[12px] font-semibold text-ink">등록 전에 {todo.length}가지가 남았습니다</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[12px] text-ink-2">{todo.map(t => <li key={t}>{t}</li>)}</ul>
                </div>
              ) : (
                <p className="inline-flex items-center gap-1 text-[12px] font-semibold text-positive"><Check className="h-3.5 w-3.5" /> 필수 항목을 모두 채웠습니다.</p>
              )}
              {submitErr && (
                <div className="rounded-control border border-critical/40 bg-critical-soft px-3 py-2">
                  <p className="text-[12px] font-semibold text-critical">등록하지 못했습니다. 적은 내용은 그대로 남아 있습니다.</p>
                  {explainListingError(submitErr).length > 0 && <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[12px] text-ink">{explainListingError(submitErr).map(t => <li key={t}>{t}</li>)}</ul>}
                  <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-ink-3">쿠팡 원문: {submitErr.slice(0, 600)}</p>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12px] text-ink-3">등록 요청 후 쿠팡 승인에 보통 몇 시간~하루가 걸립니다. 판매자 배송(윙) 상품으로 등록됩니다.</p>
                <div className="flex shrink-0 gap-2">
                  <button type="button" onClick={() => void submit(false)} disabled={submitting || todo.length > 0} title="쿠팡 윙에 저장만 하고 승인 요청은 하지 않습니다. 윙에서 확인한 뒤 판매요청을 누르세요."
                    className="inline-flex items-center gap-2 rounded-control border border-line px-4 py-2.5 text-sm font-semibold text-ink-2 hover:border-line-strong disabled:opacity-60">
                    <Save className="h-4 w-4" /> 윙에 임시저장
                  </button>
                  <button type="button" onClick={() => void submit(true)} disabled={submitting || todo.length > 0} className="inline-flex items-center gap-2 rounded-control bg-accent px-5 py-2.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60">
                    {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} 쿠팡에 등록 요청
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* ── 등록 내역 ── */}
      <div className="rounded-card border border-line bg-paper p-4">
        <div className="mb-2 flex items-center justify-between">
          <p className="font-semibold text-ink">등록 내역</p>
          <button type="button" onClick={() => void loadRows()} disabled={rowsLoading} className="inline-flex items-center gap-1 rounded-control border border-line px-3 py-1.5 text-[12px] font-semibold text-ink-2 hover:border-line-strong disabled:opacity-60"><RefreshCw className={`h-3.5 w-3.5 ${rowsLoading ? 'animate-spin' : ''}`} /> 상태 새로고침</button>
        </div>
        {rows.length === 0 ? <p className="text-[12px] text-ink-3">아직 등록한 상품이 없습니다.</p> : (
          <div className="overflow-x-auto rounded-card border border-line">
            <table className="w-full text-sm">
              <thead className="bg-paper-2 text-[11px] uppercase text-ink-3"><tr><th className="px-3 py-2 text-left">상품명</th><th className="px-3 py-2 text-left">등록상품ID</th><th className="px-3 py-2 text-left">상태</th><th className="px-3 py-2 text-left">요청일</th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className="border-t border-line align-top">
                    <td className="px-3 py-2 text-ink">{r.productName}</td>
                    <td className="px-3 py-2 font-mono text-[12px] text-ink-2">{r.sellerProductId ?? '—'}</td>
                    <td className="px-3 py-2">
                      <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${/반려|실패|거부/.test(r.status ?? '') ? 'border-critical/35 bg-critical-soft text-critical' : /승인완료|판매중/.test(r.status ?? '') ? 'border-positive/35 bg-positive-soft text-positive' : 'border-line-strong bg-paper-2 text-ink-2'}`}>{r.status ?? '—'}</span>
                      {r.error && explainListingError(r.error).map(t => <p key={t} className="mt-1 max-w-md text-[11px] text-ink">· {t}</p>)}
                      {r.error && <p className="mt-1 max-w-md whitespace-pre-wrap break-words text-[11px] text-critical">{r.error}</p>}
                    </td>
                    <td className="px-3 py-2 text-[12px] text-ink-3">{String(r.createdAt).slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
