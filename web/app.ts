import {
  isLikelySameDeal,
  isLikelySameShop,
  mergeTwoDeals,
} from '../src/shared/competitor.js';
import {
  computeDealDerived,
  type Category,
  type CityTier,
  type CompetitorDeal,
  type CompetitorLibraryRecord,
  type DistrictInfo,
  type DistrictType,
  type ExtractProgressEvent,
  type MerchantServiceItem,
  type PipelineEvent,
  type Plan,
  type PlanParams,
  type PublicConfig,
  type StoreInfo,
} from '../src/shared/schema.js';

const PASSCODE_STORAGE_KEY = 'meituan_ops_passcode';

interface CompetitorShopGroup {
  id: string;
  shopName: string;
  deals: CompetitorDeal[];
}

// ============================================================================
// 全局状态
// ============================================================================
let currentStep = 1;
let competitorShops: CompetitorShopGroup[] = [];
let selectedShopIndex = 0;
let currentMerchantServices: MerchantServiceItem[] = [];
let currentPlan: Plan | null = null;
let selectedDealIndex = 0;
let currentModelName = '';
let hasApiKey = false;
let cachedLibraries: Array<CompetitorLibraryRecord & { isStale: boolean; ageDays: number }> = [];

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el;
}

let toastTimer: number | null = null;
let loadingTimer: number | null = null;
let loadingStartedAt = 0;
let loadingBaseSubtitle = '';
let activeLoadingAbort: AbortController | null = null;

type ToastType = 'info' | 'success' | 'warning' | 'error';

const TOAST_ICON: Record<ToastType, string> = {
  info: 'ℹ️',
  success: '✅',
  warning: '⚠️',
  error: '❌',
};

function inferToastType(msg: string): ToastType {
  if (/失败|错误|出错|未配置|无效|不存在|阻断/.test(msg)) return 'error';
  if (/请先|请至少|请输入|暂无/.test(msg)) return 'warning';
  if (/完成|已保存|已生效|已载入|已合并|已复用|已开始下载/.test(msg)) return 'success';
  return 'info';
}

function showToast(msg: string, type?: ToastType): void {
  const el = $('toast');
  const resolvedType = type ?? inferToastType(msg);
  el.textContent = `${TOAST_ICON[resolvedType]} ${msg}`;
  el.className = `toast toast-${resolvedType}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.add('hidden');
    toastTimer = null;
  }, resolvedType === 'error' ? 5000 : 3600);
}

function highlightInvalidInput(el: HTMLElement): void {
  el.classList.add('input-error');
  el.focus();
  window.setTimeout(() => el.classList.remove('input-error'), 2600);
}

function renderLoadingSubtitle(): void {
  const elapsed = Math.floor((Date.now() - loadingStartedAt) / 1000);
  $('loadingSub').textContent = loadingBaseSubtitle
    ? `${loadingBaseSubtitle} · 已等待 ${elapsed}s`
    : `请稍候，已等待 ${elapsed}s`;
}

interface ShowLoadingOptions {
  abortController?: AbortController;
  showProgress?: boolean;
}

function showLoading(
  title: string,
  subtitle = '',
  options: AbortController | ShowLoadingOptions = {},
): void {
  const opts: ShowLoadingOptions =
    options instanceof AbortController ? { abortController: options } : options;
  $('loadingTitle').textContent = title;
  loadingBaseSubtitle = subtitle;
  loadingStartedAt = Date.now();
  activeLoadingAbort = opts.abortController ?? null;
  $('cancelLoadingBtn').classList.toggle('hidden', !activeLoadingAbort);

  const showProgress = Boolean(opts.showProgress);
  $('loadingCard').classList.toggle('with-progress', showProgress);
  $('loadingProgressArea').classList.toggle('hidden', !showProgress);
  if (showProgress) {
    $('loadingStageText').textContent = subtitle || title;
    $('loadingPercentText').textContent = '0%';
    $('loadingProgressBar').style.width = '0%';
    $('loadingLogList').innerHTML = '';
  }

  renderLoadingSubtitle();
  $('loadingOverlay').classList.remove('hidden');
  if (loadingTimer !== null) window.clearInterval(loadingTimer);
  loadingTimer = window.setInterval(renderLoadingSubtitle, 1000);
}

function updateLoading(title: string, subtitle = ''): void {
  $('loadingTitle').textContent = title;
  loadingBaseSubtitle = subtitle;
  renderLoadingSubtitle();
}

const PROGRESS_STATUS_ICON: Record<ExtractProgressEvent['status'], string> = {
  running: '●',
  done: '✓',
  warning: '⚠',
  error: '✕',
};

function pushLoadingProgress(evt: {
  progress: number;
  title?: string;
  message: string;
  detail?: string;
  status?: ExtractProgressEvent['status'];
}): void {
  const pct = Math.max(0, Math.min(100, Math.round(evt.progress)));
  if (evt.title) {
    $('loadingTitle').textContent = evt.title;
  }
  $('loadingStageText').textContent = evt.message;
  $('loadingPercentText').textContent = `${pct}%`;
  $('loadingProgressBar').style.width = `${pct}%`;

  const status = evt.status ?? 'running';
  const li = document.createElement('li');
  li.className = `loading-log-item status-${status}`;
  li.innerHTML = `
    <span class="loading-log-badge">${PROGRESS_STATUS_ICON[status]}</span>
    <div class="loading-log-body">
      <div><strong>[${pct}%]</strong> ${escapeHtml(evt.message)}</div>
      ${evt.detail ? `<div class="loading-log-detail">${escapeHtml(evt.detail)}</div>` : ''}
    </div>
  `;
  const listEl = $('loadingLogList');
  listEl.appendChild(li);
  const boxEl = $('loadingLogBox');
  boxEl.scrollTop = boxEl.scrollHeight;
}

function hideLoading(): void {
  $('loadingOverlay').classList.add('hidden');
  $('loadingCard').classList.remove('with-progress');
  $('loadingProgressArea').classList.add('hidden');
  activeLoadingAbort = null;
  $('cancelLoadingBtn').classList.add('hidden');
  if (loadingTimer !== null) {
    window.clearInterval(loadingTimer);
    loadingTimer = null;
  }
}

function getPasscode(): string {
  return localStorage.getItem(PASSCODE_STORAGE_KEY) ?? '';
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const passcode = getPasscode();
  return passcode ? { ...extra, 'x-passcode': passcode } : extra;
}

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = authHeaders((init.headers as Record<string, string>) ?? {});
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error((errBody as { error?: string }).error || `请求失败 (${res.status})`);
  }
  return (await res.json()) as T;
}

// ============================================================================
// 4 步向导导航控制（单屏切换）
// ============================================================================
const STEP_META: Record<number, { hint: string; nextText: string }> = {
  1: { hint: '第 1 步 / 共 4 步 · 填写门店基础信息、商圈与商家现有项目池', nextText: '下一步：竞品核对 →' },
  2: { hint: '第 2 步 / 共 4 步 · 上传竞品截图/录屏或复用商圈库并核对', nextText: '下一步：生成方案 →' },
  3: { hint: '第 3 步 / 共 4 步 · 执行固定流水线生成货盘并自动硬校验', nextText: '查看方案微调 →' },
  4: { hint: '第 4 步 / 共 4 步 · 左侧切换团单微调、一句话改方案或导出 Excel', nextText: '导出 .xlsx' },
};

function goToStep(step: number, skipValidation = false): void {
  if (step < 1 || step > 4) return;

  if (!skipValidation && step > 1 && currentStep === 1) {
    const store = collectStoreInfo();
    if (!store.storeName) {
      showToast('请先填写「门店名称」', 'warning');
      highlightInvalidInput($('storeName'));
      return;
    }
    if (store.categories.length === 0) {
      showToast('请至少选择一个「主营品类」', 'warning');
      return;
    }
  }

  if (step === 4 && !currentPlan) {
    showToast('请先在第 3 步生成方案，或在右上角加载历史方案');
    return;
  }

  currentStep = step;

  document.querySelectorAll<HTMLElement>('.step-pane').forEach((pane) => {
    pane.classList.toggle('active', Number(pane.dataset.pane) === currentStep);
  });

  document.querySelectorAll<HTMLButtonElement>('.step-tab').forEach((tab) => {
    const tabStep = Number(tab.dataset.step);
    tab.classList.toggle('active', tabStep === currentStep);
    tab.classList.toggle('done', tabStep < currentStep);
  });

  const prevBtn = $('prevStepBtn') as HTMLButtonElement;
  const nextBtn = $('nextStepBtn') as HTMLButtonElement;
  prevBtn.disabled = currentStep === 1;

  const meta = STEP_META[currentStep]!;
  $('footerHint').textContent = meta.hint;
  nextBtn.textContent = meta.nextText;
  nextBtn.disabled = currentStep === 3 && !currentPlan;

  if (currentStep === 3) {
    renderGenerateSummary();
  }
}

function renderGenerateSummary(): void {
  const store = collectStoreInfo();
  const serviceCount = store.merchantServices.length;
  const flatDeals = flattenCompetitorDeals();
  const shopCount = competitorShops.filter((s) => s.deals.length > 0).length;
  const items = [
    { label: '门店与品类', value: `${store.storeName || '未填'} (${store.categories.join('/') || '-'})` },
    { label: '城市等级', value: `${store.city || '未填'} · ${store.cityTier}` },
    {
      label: '商家现有项目',
      value: serviceCount > 0 ? `${serviceCount} 项（限定范围）` : '不限（AI 自由发挥）',
    },
    {
      label: '参考竞品',
      value: flatDeals.length > 0 ? `${shopCount} 家店 · ${flatDeals.length} 个项目` : '城市基准兜底',
    },
    { label: '当前模型', value: hasApiKey ? currentModelName || '已配置' : '未配置 API Key' },
  ];

  $('generateSummary').innerHTML = items
    .map(
      (i) => `
      <div class="kpi-card">
        <div class="kpi-label">${escapeHtml(i.label)}</div>
        <div class="kpi-value" title="${escapeAttr(i.value)}">${escapeHtml(i.value)}</div>
      </div>`,
    )
    .join('');
}

// ============================================================================
// 长截图按高度切片（约 1080x1500，不整体压缩，保证小字清晰）
// ============================================================================
async function sliceImageFile(file: File, maxWidth = 1080, sliceHeight = 1500): Promise<string[]> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('解码图片失败'));
    el.src = dataUrl;
  });

  const scale = img.width > maxWidth ? maxWidth / img.width : 1;
  const targetW = Math.round(img.width * scale);
  const targetH = Math.round(img.height * scale);

  const slices: string[] = [];
  const overlap = 80;

  for (let y = 0; y < targetH; y += sliceHeight - overlap) {
    const h = Math.min(sliceHeight, targetH - y);
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) break;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, h);
    ctx.drawImage(img, 0, y / scale, img.width, h / scale, 0, 0, targetW, h);
    slices.push(canvas.toDataURL('image/jpeg', 0.9));
    if (y + h >= targetH) break;
  }

  return slices;
}

// ============================================================================
// 表单收集与回填
// ============================================================================
function getCheckedValues<T extends string>(containerId: string): T[] {
  const inputs = document.querySelectorAll<HTMLInputElement>(`#${containerId} input[type="checkbox"]`);
  return Array.from(inputs)
    .filter((i) => i.checked)
    .map((i) => i.value as T);
}

function setCheckedValues(containerId: string, values: string[]): void {
  const set = new Set(values);
  const inputs = document.querySelectorAll<HTMLInputElement>(`#${containerId} input[type="checkbox"]`);
  for (const input of inputs) {
    input.checked = set.has(input.value);
  }
}

function collectStoreInfo(): StoreInfo {
  const raw = ($('merchantServicesRaw') as HTMLTextAreaElement).value.trim();
  const parsedFromRaw: MerchantServiceItem[] = raw
    ? raw
        .split(/[、,，\n;；/]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((name) => ({ name }))
    : [];

  const services =
    raw === ''
      ? []
      : currentMerchantServices.length > 0
        ? currentMerchantServices
        : parsedFromRaw;
  const therapistStr = ($('therapistCount') as HTMLInputElement).value.trim();

  return {
    storeName: ($('storeName') as HTMLInputElement).value.trim(),
    branchName: ($('branchName') as HTMLInputElement).value.trim(),
    categories: getCheckedValues<Category>('categoryGroup'),
    city: ($('city') as HTMLInputElement).value.trim(),
    cityTier: ($('cityTier') as HTMLSelectElement).value as CityTier,
    merchantServices: services,
    merchantServicesRaw: raw,
    therapistCount: therapistStr ? Number(therapistStr) : null,
    roomTypes: ($('roomTypes') as HTMLInputElement).value.trim(),
    highlights: ($('highlights') as HTMLInputElement).value.trim(),
  };
}

function collectDistrictInfo(): DistrictInfo {
  return {
    districtName: ($('districtName') as HTMLInputElement).value.trim(),
    districtTypes: getCheckedValues<DistrictType>('districtTypeGroup'),
    targetAudience: ($('targetAudience') as HTMLInputElement).value.trim(),
    notes: ($('districtNotes') as HTMLInputElement).value.trim(),
  };
}

const PARAM_INPUT_BY_CAT: Record<Category, string> = {
  足疗: 'countFoot',
  按摩: 'countMassage',
  SPA: 'countSpa',
};

/** 联动：主营品类勾选变化时，仅显示已勾选品类的团单数输入框，未勾选品类隐藏并清空 */
function syncCategoryParamsUI(): void {
  const selected = new Set(getCheckedValues<Category>('categoryGroup'));

  document.querySelectorAll<HTMLElement>('[data-param-cat]').forEach((fieldEl) => {
    const cat = fieldEl.dataset.paramCat as Category;
    const isSelected = selected.has(cat);
    fieldEl.classList.toggle('hidden', !isSelected);
    if (!isSelected) {
      const input = fieldEl.querySelector<HTMLInputElement>('input');
      if (input) input.value = '';
    }
  });

  const hintEl = $('paramsHint');
  if (selected.size === 0) {
    hintEl.textContent = '请先在左侧勾选主营品类';
    return;
  }

  let specifiedTotal = 0;
  for (const cat of selected) {
    const val = Number((document.getElementById(PARAM_INPUT_BY_CAT[cat]) as HTMLInputElement | null)?.value || 0);
    if (val > 0) specifiedTotal += val;
  }

  const onlySpa = selected.size === 1 && selected.has('SPA');
  const defaultRange = onlySpa ? '4~5 单' : '6~7 单';
  hintEl.textContent =
    specifiedTotal > 0
      ? `已指定共 ${specifiedTotal} 单（留空品类由系统补齐），尾数 9/8`
      : `当前组合默认 ${defaultRange}，尾数 9/8`;
}

function collectParams(): Partial<PlanParams> {
  const selected = getCheckedValues<Category>('categoryGroup');
  const deltaRaw = ($('groupPriceDelta') as HTMLInputElement).value.trim();
  const delta = deltaRaw ? Math.max(1, Number(deltaRaw)) : undefined;

  const categoryCounts: Partial<Record<Category, number>> = {};
  for (const cat of selected) {
    const count = Number(($(PARAM_INPUT_BY_CAT[cat]) as HTMLInputElement).value || 0);
    if (count > 0) {
      categoryCounts[cat] = count;
    }
  }

  return {
    ...(delta !== undefined ? { groupPriceDelta: delta } : {}),
    ...(Object.keys(categoryCounts).length > 0 ? { categoryCounts } : {}),
  };
}

function fillFormFromPlan(plan: Plan): void {
  ($('storeName') as HTMLInputElement).value = plan.storeInfo.storeName;
  ($('branchName') as HTMLInputElement).value = plan.storeInfo.branchName;
  setCheckedValues('categoryGroup', plan.storeInfo.categories);
  ($('countFoot') as HTMLInputElement).value = plan.params.categoryCounts?.['足疗']
    ? String(plan.params.categoryCounts['足疗'])
    : '';
  ($('countMassage') as HTMLInputElement).value = plan.params.categoryCounts?.['按摩']
    ? String(plan.params.categoryCounts['按摩'])
    : '';
  ($('countSpa') as HTMLInputElement).value = plan.params.categoryCounts?.['SPA']
    ? String(plan.params.categoryCounts['SPA'])
    : '';
  ($('groupPriceDelta') as HTMLInputElement).value =
    plan.params.groupPriceDelta && plan.params.groupPriceDelta !== 1
      ? String(plan.params.groupPriceDelta)
      : '';
  syncCategoryParamsUI();
  ($('city') as HTMLInputElement).value = plan.storeInfo.city;
  ($('cityTier') as HTMLSelectElement).value = plan.storeInfo.cityTier;
  ($('therapistCount') as HTMLInputElement).value =
    plan.storeInfo.therapistCount != null ? String(plan.storeInfo.therapistCount) : '';
  ($('roomTypes') as HTMLInputElement).value = plan.storeInfo.roomTypes;
  ($('highlights') as HTMLInputElement).value = plan.storeInfo.highlights;
  ($('merchantServicesRaw') as HTMLTextAreaElement).value =
    plan.storeInfo.merchantServicesRaw ||
    plan.storeInfo.merchantServices.map((s) => s.name).join('、');
  currentMerchantServices = [...plan.storeInfo.merchantServices];

  ($('districtName') as HTMLInputElement).value = plan.districtInfo.districtName;
  setCheckedValues('districtTypeGroup', plan.districtInfo.districtTypes);
  ($('targetAudience') as HTMLInputElement).value = plan.districtInfo.targetAudience;
  ($('districtNotes') as HTMLInputElement).value = plan.districtInfo.notes;

  setCompetitorsFromFlatList(plan.competitors);
}

// ============================================================================
// 第 2 步：竞争门店（父级） -> 旗下项目（子级）管理与渲染
// ============================================================================
function getDefaultCategory(): Category {
  const selected = getCheckedValues<Category>('categoryGroup');
  return selected[0] ?? '足疗';
}

function createEmptyCompetitorDeal(shopName: string): CompetitorDeal {
  return {
    id: `comp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    shopName,
    dealTitle: '',
    category: getDefaultCategory(),
    durationMinutes: 70,
    retailPrice: 159,
    groupPrice: null,
    discountPrice: 98,
    steps: [],
    salesVolume: '',
    note: '',
  };
}

function setCompetitorsFromFlatList(deals: CompetitorDeal[]): void {
  const map = new Map<string, CompetitorShopGroup>();
  for (const deal of deals) {
    const name = deal.shopName.trim() || '未命名竞品门店';
    let group = map.get(name);
    if (!group) {
      group = {
        id: `shop-${map.size + 1}-${Date.now()}`,
        shopName: name,
        deals: [],
      };
      map.set(name, group);
    }
    group.deals.push({ ...deal, shopName: name });
  }
  competitorShops = Array.from(map.values());
  selectedShopIndex = 0;
  renderCompetitorWorkspace();
}

function appendUniqueDeals(targetShop: CompetitorShopGroup, incoming: CompetitorDeal[]): void {
  for (const deal of incoming) {
    const normalizedDeal: CompetitorDeal = { ...deal, shopName: targetShop.shopName };
    const dupIdx = targetShop.deals.findIndex((existing) =>
      isLikelySameDeal(existing, normalizedDeal),
    );
    if (dupIdx === -1) {
      targetShop.deals.push(normalizedDeal);
    } else {
      targetShop.deals[dupIdx] = mergeTwoDeals(targetShop.deals[dupIdx]!, normalizedDeal);
    }
  }
}

function mergeCompetitorDeals(deals: CompetitorDeal[], targetShopIndex?: number): void {
  if (deals.length === 0) return;

  if (typeof targetShopIndex === 'number' && competitorShops[targetShopIndex]) {
    const targetShop = competitorShops[targetShopIndex]!;
    appendUniqueDeals(targetShop, deals);
    selectedShopIndex = targetShopIndex;
    renderCompetitorWorkspace();
    return;
  }

  for (const deal of deals) {
    const name = deal.shopName.trim() || '未命名竞品门店';
    let group = competitorShops.find((s) => isLikelySameShop(s.shopName, name));
    if (!group) {
      group = {
        id: `shop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        shopName: name,
        deals: [],
      };
      competitorShops.push(group);
    } else if (name.length > group.shopName.length) {
      // 自动保留更完整的门店全称
      group.shopName = name;
      for (const existing of group.deals) existing.shopName = name;
    }
    appendUniqueDeals(group, [deal]);
    selectedShopIndex = competitorShops.indexOf(group);
  }
  renderCompetitorWorkspace();
}

function flattenCompetitorDeals(): CompetitorDeal[] {
  const result: CompetitorDeal[] = [];
  for (const shop of competitorShops) {
    const shopName = shop.shopName.trim() || '未命名竞品门店';
    for (const deal of shop.deals) {
      if (!deal.dealTitle.trim()) continue;
      result.push({ ...deal, shopName });
    }
  }
  return result;
}

function addCompetitorShop(): void {
  const nextIndex = competitorShops.length + 1;
  const shopName = `竞品门店 ${nextIndex}`;
  competitorShops.push({
    id: `shop-${Date.now()}`,
    shopName,
    deals: [createEmptyCompetitorDeal(shopName)],
  });
  selectedShopIndex = competitorShops.length - 1;
  renderCompetitorWorkspace();
}

async function streamExtractCompetitors(
  init: RequestInit,
  onEvent: (evt: ExtractProgressEvent) => void,
): Promise<NonNullable<ExtractProgressEvent['result']>> {
  const headers = authHeaders({
    Accept: 'text/event-stream',
    ...((init.headers as Record<string, string>) ?? {}),
  });
  const res = await fetch('/api/extract/competitors?stream=1', { ...init, headers });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error((errBody as { error?: string }).error || `请求失败 (${res.status})`);
  }
  if (!res.body) {
    throw new Error('服务端未返回进度流');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: ExtractProgressEvent['result'] | undefined;

  const processChunk = (chunk: string) => {
    const dataLine = chunk
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('data:'));
    if (!dataLine) return;
    const evt = JSON.parse(dataLine.slice(5).trim()) as ExtractProgressEvent;
    onEvent(evt);
    if (evt.step === 'error') {
      throw new Error(evt.message || '识别失败');
    }
    if (evt.result) {
      finalResult = evt.result;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      processChunk(chunk);
    }
  }
  if (buffer.trim()) {
    processChunk(buffer);
  }

  if (!finalResult) {
    throw new Error('连接已提前中断，未收到识别结果');
  }
  return finalResult;
}

async function handleShopImageUpload(files: File[], targetShopIndex?: number): Promise<void> {
  if (files.length === 0) return;
  const controller = new AbortController();
  showLoading('正在处理竞品截图...', '高清切片 + 视觉模型并发识别', {
    abortController: controller,
    showProgress: true,
  });
  try {
    pushLoadingProgress({
      progress: 3,
      title: '正在切分竞品截图...',
      message: `已选择 ${files.length} 张原图，开始按 1080×1500 高清切片`,
      status: 'running',
    });

    const slices: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      if (controller.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const file = files[i]!;
      const fileSlices = await sliceImageFile(file);
      slices.push(...fileSlices);
      const pct = Math.round(3 + (15 * (i + 1)) / files.length);
      pushLoadingProgress({
        progress: pct,
        title: `正在切分竞品截图（${i + 1}/${files.length}）...`,
        message: `原图 ${i + 1}/${files.length}「${file.name || '未命名图片'}」切片完成，生成 ${fileSlices.length} 张（累计 ${slices.length} 张）`,
        status: 'done',
      });
    }

    pushLoadingProgress({
      progress: 19,
      title: '正在上传切片到服务端...',
      message: `共 ${slices.length} 张高清切片，正在提交视觉大模型并发识别`,
      status: 'running',
    });

    const res = await streamExtractCompetitors(
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: slices }),
        signal: controller.signal,
      },
      (evt) => pushLoadingProgress(evt),
    );

    mergeCompetitorDeals(res.deals, targetShopIndex);
    await new Promise((r) => window.setTimeout(r, 320));
    showToast(`识图完成（共 ${slices.length} 张切片），提取 ${res.deals.length} 个项目`);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      showToast('已取消识图', 'info');
      return;
    }
    throw err;
  } finally {
    hideLoading();
  }
}

async function handleShopVideoUpload(file: File, targetShopIndex?: number): Promise<void> {
  const controller = new AbortController();
  const sizeMB = (file.size / (1024 * 1024)).toFixed(1);
  showLoading('正在处理竞品录屏...', '录屏抽帧去重 + 视觉模型并发识别', {
    abortController: controller,
    showProgress: true,
  });
  try {
    pushLoadingProgress({
      progress: 2,
      title: '正在上传竞品录屏...',
      message: `正在上传「${file.name || '未命名视频'}」（${sizeMB} MB）至服务端`,
      status: 'running',
    });

    const fd = new FormData();
    fd.append('video', file);
    const res = await streamExtractCompetitors(
      { method: 'POST', body: fd, signal: controller.signal },
      (evt) => pushLoadingProgress(evt),
    );

    mergeCompetitorDeals(res.deals, targetShopIndex);
    await new Promise((r) => window.setTimeout(r, 320));
    showToast(
      `录屏识图完成${res.frameCount ? `（去重后 ${res.frameCount} 帧）` : ''}，提取 ${res.deals.length} 个项目`,
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      showToast('已取消录屏识图', 'info');
      return;
    }
    throw err;
  } finally {
    hideLoading();
  }
}

function renderCompetitorShopList(): void {
  $('competitorShopCountTitle').textContent = `竞争门店 (${competitorShops.length})`;
  const listEl = $('competitorShopList');
  listEl.innerHTML = '';

  if (competitorShops.length === 0) {
    listEl.innerHTML =
      '<div class="empty-state" style="font-size:12px;text-align:center;padding:20px 8px">暂无竞品门店<br/>可点击「+ 新增门店」或上传竞品截图/录屏</div>';
    return;
  }

  competitorShops.forEach((shop, idx) => {
    const prices = shop.deals
      .map((d) => d.discountPrice)
      .filter((p): p is number => typeof p === 'number' && p > 0);
    const priceText =
      prices.length > 0
        ? prices.length === 1 || Math.min(...prices) === Math.max(...prices)
          ? `¥${prices[0]}`
          : `¥${Math.min(...prices)}~¥${Math.max(...prices)}`
        : '-';
    const cats = Array.from(new Set(shop.deals.map((d) => d.category))).join('/');

    const item = document.createElement('div');
    item.className = `shop-item ${idx === selectedShopIndex ? 'active' : ''}`;
    item.innerHTML = `
      <div class="shop-item-name" title="${escapeAttr(shop.shopName)}">${escapeHtml(shop.shopName || '未命名竞品门店')}</div>
      <div class="shop-item-meta">
        <span>${shop.deals.length} 个项目${cats ? ` · ${escapeHtml(cats)}` : ''}</span>
        <strong style="color:#dc2626">${priceText}</strong>
      </div>
    `;
    item.addEventListener('click', () => {
      selectedShopIndex = idx;
      renderCompetitorWorkspace();
    });
    listEl.appendChild(item);
  });
}

function renderCompetitorShopDetail(): void {
  const detailEl = $('competitorShopDetail');
  const shop = competitorShops[selectedShopIndex];

  if (!shop) {
    detailEl.innerHTML =
      '<div class="empty-state">暂无选中的竞争门店：请点击「+ 新增竞品门店」、上传竞品截图/录屏、复用商圈库，或直接进入下一步按城市基准价出案。</div>';
    return;
  }

  const otherShops = competitorShops
    .map((s, i) => ({ shop: s, index: i }))
    .filter((entry) => entry.index !== selectedShopIndex);

  const mergeSelectHtml =
    otherShops.length > 0
      ? `<select id="mergeShopSelect" class="select-sm" style="min-width:120px" title="将当前门店的所有项目合并到另一家门店">
          <option value="">合并到...</option>
          ${otherShops
            .map(
              (entry) =>
                `<option value="${entry.index}">${escapeHtml(entry.shop.shopName || '未命名门店')}</option>`,
            )
            .join('')}
        </select>`
      : '';

  detailEl.innerHTML = `
    <div class="shop-detail-head">
      <div class="shop-name-edit">
        <label for="activeShopNameInput">竞品门店名称</label>
        <input id="activeShopNameInput" type="text" value="${escapeAttr(shop.shopName)}" placeholder="输入竞品门店全称（含分店名）" />
      </div>
      <div class="btn-row">
        ${mergeSelectHtml}
        <label class="btn btn-secondary btn-file" style="padding: 5px 10px; font-size: 12px">
          上传该店截图
          <input id="shopSpecificImageInput" type="file" accept="image/*" multiple hidden />
        </label>
        <label class="btn btn-secondary btn-file" style="padding: 5px 10px; font-size: 12px">
          上传该店录屏
          <input id="shopSpecificVideoInput" type="file" accept="video/*" hidden />
        </label>
        <button id="addDealToShopBtn" type="button" class="btn btn-primary" style="padding: 5px 10px; font-size: 12px">
          + 添加项目
        </button>
        <button id="deleteShopBtn" type="button" class="btn btn-danger-ghost">删除门店</button>
      </div>
    </div>

    <div class="table-scroll">
      <table class="data-table">
        <thead>
          <tr>
            <th style="width: 92px">品类</th>
            <th>项目 / 团单名称</th>
            <th style="width: 84px">时长(分)</th>
            <th style="width: 88px">门市价</th>
            <th style="width: 88px">到手价</th>
            <th style="width: 108px">销量</th>
            <th style="width: 64px">操作</th>
          </tr>
        </thead>
        <tbody id="activeShopDealsBody"></tbody>
      </table>
    </div>
  `;

  detailEl.querySelector<HTMLSelectElement>('#mergeShopSelect')?.addEventListener('change', (e) => {
    const targetIdx = Number((e.target as HTMLSelectElement).value);
    if (Number.isNaN(targetIdx) || !competitorShops[targetIdx] || targetIdx === selectedShopIndex) return;
    const targetShop = competitorShops[targetIdx]!;
    appendUniqueDeals(targetShop, shop.deals);
    competitorShops.splice(selectedShopIndex, 1);
    selectedShopIndex = competitorShops.indexOf(targetShop);
    renderCompetitorWorkspace();
    showToast(`已合并到「${targetShop.shopName}」（当前共 ${targetShop.deals.length} 个项目）`);
  });

  const nameInput = detailEl.querySelector<HTMLInputElement>('#activeShopNameInput')!;
  nameInput.addEventListener('input', () => {
    shop.shopName = nameInput.value;
    for (const d of shop.deals) {
      d.shopName = shop.shopName;
    }
    renderCompetitorShopList();
  });

  detailEl.querySelector('#addDealToShopBtn')?.addEventListener('click', () => {
    shop.deals.push(createEmptyCompetitorDeal(shop.shopName));
    renderCompetitorWorkspace();
  });

  detailEl.querySelector('#deleteShopBtn')?.addEventListener('click', () => {
    competitorShops.splice(selectedShopIndex, 1);
    if (selectedShopIndex >= competitorShops.length) {
      selectedShopIndex = Math.max(0, competitorShops.length - 1);
    }
    renderCompetitorWorkspace();
  });

  detailEl
    .querySelector<HTMLInputElement>('#shopSpecificImageInput')
    ?.addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      try {
        await handleShopImageUpload(Array.from(input.files ?? []), selectedShopIndex);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        input.value = '';
      }
    });

  detailEl
    .querySelector<HTMLInputElement>('#shopSpecificVideoInput')
    ?.addEventListener('change', async (e) => {
      const input = e.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        await handleShopVideoUpload(file, selectedShopIndex);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        input.value = '';
      }
    });

  const tbody = detailEl.querySelector<HTMLElement>('#activeShopDealsBody')!;
  if (shop.deals.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" style="text-align:center;color:#64748b;padding:24px">该门店下暂无项目，请点击右上角「+ 添加项目」或上传该店截图/录屏</td></tr>';
    return;
  }

  shop.deals.forEach((deal, dealIdx) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <select data-field="category">
          <option value="足疗" ${deal.category === '足疗' ? 'selected' : ''}>足疗</option>
          <option value="按摩" ${deal.category === '按摩' ? 'selected' : ''}>按摩</option>
          <option value="SPA" ${deal.category === 'SPA' ? 'selected' : ''}>SPA</option>
        </select>
      </td>
      <td><input type="text" data-field="dealTitle" value="${escapeAttr(deal.dealTitle)}" placeholder="输入竞品团单名称" /></td>
      <td><input type="number" data-field="durationMinutes" value="${deal.durationMinutes ?? ''}" /></td>
      <td><input type="number" data-field="retailPrice" value="${deal.retailPrice ?? ''}" /></td>
      <td><input type="number" data-field="discountPrice" value="${deal.discountPrice ?? ''}" /></td>
      <td><input type="text" data-field="salesVolume" value="${escapeAttr(deal.salesVolume)}" placeholder="例：半年售 800+" /></td>
      <td><button type="button" class="btn btn-danger-ghost" data-remove-deal="${dealIdx}">删除</button></td>
    `;

    tr.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-field]').forEach((el) => {
      el.addEventListener('change', () => {
        const field = el.dataset.field as keyof CompetitorDeal;
        if (field === 'durationMinutes' || field === 'retailPrice' || field === 'discountPrice') {
          deal[field] = el.value ? Number(el.value) : null;
        } else if (field === 'category') {
          deal.category = el.value as Category;
        } else if (field === 'dealTitle' || field === 'salesVolume') {
          deal[field] = el.value;
        }
        renderCompetitorShopList();
      });
    });

    tr.querySelector('[data-remove-deal]')?.addEventListener('click', () => {
      shop.deals.splice(dealIdx, 1);
      renderCompetitorWorkspace();
    });

    tbody.appendChild(tr);
  });
}

function renderCompetitorWorkspace(): void {
  if (selectedShopIndex >= competitorShops.length) {
    selectedShopIndex = Math.max(0, competitorShops.length - 1);
  }
  renderCompetitorShopList();
  renderCompetitorShopDetail();
}

// ============================================================================
// 第 4 步：主从双栏方案预览与单团单精编
// ============================================================================
function switchSidebarTab(tabName: 'deals' | 'validation' | 'strategy'): void {
  document.querySelectorAll<HTMLButtonElement>('#sidebarTabs .sub-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sideTab === tabName);
  });
  document.querySelectorAll<HTMLElement>('.side-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.sidePanel === tabName);
  });
}

function renderPlanResult(plan: Plan): void {
  currentPlan = plan;
  if (selectedDealIndex >= plan.deals.length) {
    selectedDealIndex = 0;
  }

  $('resultStoreTitle').textContent = plan.storeTitle;

  const errors = plan.validation?.errors ?? [];
  const warnings = plan.validation?.warnings ?? [];
  const pill = $('validationPill');

  if (errors.length > 0) {
    pill.textContent = `${errors.length} 项错误（阻断导出）`;
    pill.className = 'status-pill status-error';
  } else if (warnings.length > 0) {
    pill.textContent = `校验通过 · ${warnings.length} 条提醒`;
    pill.className = 'status-pill status-warn';
  } else {
    pill.textContent = '硬校验全部通过';
    pill.className = 'status-pill status-ok';
  }

  renderDealSidebarList(plan);
  renderValidationList(plan);
  renderStrategyList(plan);
  renderDealEditor(plan, selectedDealIndex);
}

function renderDealSidebarList(plan: Plan): void {
  const container = $('dealListContainer');
  container.innerHTML = '';

  const errors = plan.validation?.errors ?? [];
  const warnings = plan.validation?.warnings ?? [];

  plan.deals.forEach((deal, idx) => {
    const errCount = errors.filter((e) => e.dealIndex === idx).length;
    const warnCount = warnings.filter((w) => w.dealIndex === idx).length;

    const item = document.createElement('div');
    item.className = `deal-item ${idx === selectedDealIndex ? 'active' : ''}`;
    item.innerHTML = `
      <div class="deal-item-top">
        <span>${idx + 1}. ${escapeHtml(deal.category)} · ${escapeHtml(deal.positioning)}</span>
        <span>
          ${errCount > 0 ? `<span class="dot-badge dot-error">${errCount}错</span>` : ''}
          ${warnCount > 0 ? `<span class="dot-badge dot-warn">${warnCount}提醒</span>` : ''}
        </span>
      </div>
      <div class="deal-item-title" title="${escapeAttr(deal.title)}">${escapeHtml(deal.title)}</div>
      <div class="deal-item-meta">
        <span>${deal.durationMinutes} 分钟 · ${deal.steps.length} 步</span>
        <span class="deal-item-price">¥${deal.discountPrice} <small style="color:#94a3b8;font-weight:400">/ 门市¥${deal.retailPrice}</small></span>
      </div>
    `;
    item.addEventListener('click', () => {
      selectedDealIndex = idx;
      renderDealSidebarList(plan);
      renderDealEditor(plan, idx);
    });
    container.appendChild(item);
  });
}

function renderValidationList(plan: Plan): void {
  const box = $('validationBox');
  box.innerHTML = '';

  const errors = plan.validation?.errors ?? [];
  const warnings = plan.validation?.warnings ?? [];

  if (errors.length === 0 && warnings.length === 0) {
    box.innerHTML = '<div class="val-item ok">全部硬校验与规范提醒均已通过，可直接导出 Excel。</div>';
    return;
  }

  for (const err of errors) {
    const div = document.createElement('div');
    div.className = 'val-item error';
    div.textContent = `[错误] ${err.message}`;
    if (err.dealIndex !== undefined) {
      div.addEventListener('click', () => {
        selectedDealIndex = err.dealIndex!;
        renderDealSidebarList(plan);
        renderDealEditor(plan, selectedDealIndex);
      });
    }
    box.appendChild(div);
  }

  for (const warn of warnings) {
    const div = document.createElement('div');
    div.className = 'val-item warning';
    div.textContent = `[提醒] ${warn.message}`;
    if (warn.dealIndex !== undefined) {
      div.addEventListener('click', () => {
        selectedDealIndex = warn.dealIndex!;
        renderDealSidebarList(plan);
        renderDealEditor(plan, selectedDealIndex);
      });
    }
    box.appendChild(div);
  }
}

function renderStrategyList(plan: Plan): void {
  const list = $('strategyList');
  list.innerHTML =
    plan.differentiationStrategy.length > 0
      ? plan.differentiationStrategy.map((line) => `<li>${escapeHtml(line)}</li>`).join('')
      : '<li style="color:#64748b">暂无差异化策略</li>';
}

function renderDealEditor(plan: Plan, dealIdx: number): void {
  const pane = $('dealEditorPane');
  const deal = plan.deals[dealIdx];
  if (!deal) {
    pane.innerHTML = '<div class="empty-state">当前方案没有团单</div>';
    return;
  }

  const delta = plan.params.groupPriceDelta ?? 1;
  pane.innerHTML = `
    <div class="editor-banner">
      <span>团单 #${dealIdx + 1} · ${escapeHtml(deal.category)} · ${escapeHtml(deal.positioning)}</span>
      <span style="font-weight:400">${escapeHtml(deal.benchmarkNote || '')}</span>
    </div>

    <label class="field">
      <span>项目名称（导出为亮黄底红字）</span>
      <input type="text" class="deal-title-input" data-deal-field="title" value="${escapeAttr(deal.title)}" />
    </label>

    <div class="grid-4">
      <label class="field">
        <span>项目时间(分)</span>
        <input type="number" data-deal-field="durationMinutes" value="${deal.durationMinutes}" />
      </label>
      <label class="field">
        <span>门市价</span>
        <input type="number" data-deal-field="retailPrice" value="${deal.retailPrice}" />
      </label>
      <label class="field">
        <span>团购价（自动）</span>
        <input type="number" class="price-derived" data-deal-field="groupPrice" value="${deal.groupPrice}" readonly />
      </label>
      <label class="field">
        <span>优惠价</span>
        <input type="number" data-deal-field="discountPrice" value="${deal.discountPrice}" />
      </label>
    </div>

    <div class="editor-steps-box">
      <div class="card-head" style="margin-bottom:4px">
        <span style="font-weight:600;font-size:12px">服务流程步骤（全部填分钟数时自动求和）</span>
        <button type="button" class="btn btn-secondary" style="padding:3px 9px;font-size:12px" data-add-step>+ 添加步骤</button>
      </div>
      <div class="steps-scroll" data-steps-container></div>
    </div>

    <div class="selling-points-box">
      <label class="field">
        <span>作图主卖点文案（每行一条，导出至 Sheet 2）</span>
        <textarea rows="2" data-deal-field="visualSellingPoints">${escapeHtml(deal.visualSellingPoints.join('\n'))}</textarea>
      </label>
    </div>
  `;

  const durationInput = pane.querySelector<HTMLInputElement>('[data-deal-field="durationMinutes"]')!;
  const groupPriceInput = pane.querySelector<HTMLInputElement>('[data-deal-field="groupPrice"]')!;
  const stepsContainer = pane.querySelector<HTMLElement>('[data-steps-container]')!;

  const syncDerived = () => {
    const updated = computeDealDerived(deal, delta, deal.id);
    plan.deals[dealIdx] = updated;
    Object.assign(deal, updated);
    durationInput.value = String(updated.durationMinutes);
    groupPriceInput.value = String(updated.groupPrice);
    renderDealSidebarList(plan);
  };

  const renderSteps = () => {
    stepsContainer.innerHTML = '';
    deal.steps.forEach((step, stepIdx) => {
      const row = document.createElement('div');
      row.className = 'step-row';
      row.innerHTML = `
        <input type="text" value="${escapeAttr(step.name)}" placeholder="服务步骤名称" />
        <input type="number" value="${step.minutes ?? ''}" placeholder="分钟" min="1" />
        <button type="button" class="btn btn-danger-ghost">删除</button>
      `;
      const [nameEl, minEl, delBtn] = Array.from(row.children) as [
        HTMLInputElement,
        HTMLInputElement,
        HTMLButtonElement,
      ];
      nameEl.addEventListener('change', () => {
        step.name = nameEl.value.trim() || step.name;
        step.manualConfirmed = true;
      });
      minEl.addEventListener('input', () => {
        step.minutes = minEl.value ? Number(minEl.value) : null;
        syncDerived();
      });
      delBtn.addEventListener('click', () => {
        if (deal.steps.length <= 1) return;
        deal.steps.splice(stepIdx, 1);
        syncDerived();
        renderSteps();
      });
      stepsContainer.appendChild(row);
    });
  };

  renderSteps();

  pane.querySelector('[data-add-step]')?.addEventListener('click', () => {
    deal.steps.push({ name: '新增服务步骤', minutes: 10, manualConfirmed: true });
    syncDerived();
    renderSteps();
  });

  pane.querySelector<HTMLInputElement>('[data-deal-field="title"]')?.addEventListener('input', (e) => {
    deal.title = (e.target as HTMLInputElement).value;
    renderDealSidebarList(plan);
  });

  durationInput.addEventListener('change', () => {
    deal.durationMinutes = Math.max(1, Number(durationInput.value) || deal.durationMinutes);
    renderDealSidebarList(plan);
  });

  pane.querySelector<HTMLInputElement>('[data-deal-field="retailPrice"]')?.addEventListener('input', (e) => {
    deal.retailPrice = Number((e.target as HTMLInputElement).value) || 0;
    syncDerived();
  });

  pane.querySelector<HTMLInputElement>('[data-deal-field="discountPrice"]')?.addEventListener('input', (e) => {
    deal.discountPrice = Number((e.target as HTMLInputElement).value) || 0;
    renderDealSidebarList(plan);
  });

  pane
    .querySelector<HTMLTextAreaElement>('[data-deal-field="visualSellingPoints"]')
    ?.addEventListener('change', (e) => {
      deal.visualSellingPoints = (e.target as HTMLTextAreaElement).value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    });
}

// ============================================================================
// 后台状态与列表同步
// ============================================================================
async function refreshLists(): Promise<void> {
  try {
    const [{ plans }, { libraries }] = await Promise.all([
      apiFetch<{ plans: Array<{ id: string; storeTitle: string; updatedAt: string }> }>('/api/plans'),
      apiFetch<{ libraries: Array<CompetitorLibraryRecord & { isStale: boolean; ageDays: number }> }>(
        '/api/competitors',
      ),
    ]);

    const historySel = $('historySelect') as HTMLSelectElement;
    historySel.innerHTML = '<option value="">历史方案...</option>';
    for (const p of plans) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.storeTitle} (${new Date(p.updatedAt).toLocaleDateString()})`;
      historySel.appendChild(opt);
    }

    cachedLibraries = libraries;
    const libSel = $('competitorLibSelect') as HTMLSelectElement;
    libSel.innerHTML = '<option value="">复用商圈竞品库...</option>';
    for (const lib of libraries) {
      const opt = document.createElement('option');
      opt.value = lib.id;
      opt.textContent = `${lib.districtKey} (${lib.deals.length}条${lib.isStale ? ` · 已超${lib.ageDays}天` : ''})`;
      libSel.appendChild(opt);
    }
  } catch {
    // 若开启访问口令，待用户输入口令后自动刷新
  }
}

async function syncModelStatus(): Promise<void> {
  try {
    const health = (await fetch('/api/health').then((r) => r.json())) as {
      hasApiKey: boolean;
      textModel: string;
    };
    hasApiKey = Boolean(health.hasApiKey);
    currentModelName = health.textModel ?? '';

    const statusBtn = $('modelStatusBtn');
    if (hasApiKey) {
      statusBtn.textContent = `模型：${currentModelName}`;
      statusBtn.className = 'status-pill status-ok';
    } else {
      statusBtn.textContent = '未配置模型';
      statusBtn.className = 'status-pill status-warn';
    }
    if (currentStep === 3) renderGenerateSummary();
  } catch {
    // ignore
  }
}

// ============================================================================
// 第 3 步：SSE 流水线生成
// ============================================================================
async function handleGenerate(): Promise<void> {
  const storeInfo = collectStoreInfo();
  if (!storeInfo.storeName) {
    showToast('请先在第 1 步填写门店名称');
    goToStep(1, true);
    return;
  }
  if (!hasApiKey) {
    showToast('请先点击右上角「模型与配置」填写 API Key');
    openConfigModal();
    return;
  }

  const btn = $('generateBtn') as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = '生成中，请稍候...';
  const progressFill = $('progressBarFill');
  const progressLog = $('progressLog');
  const statusText = $('progressStatusText');
  const percentText = $('progressPercentText');

  progressFill.style.width = '5%';
  percentText.textContent = '5%';
  statusText.textContent = '正在连接后端流水线...';
  progressLog.innerHTML = '';

  try {
    const res = await fetch('/api/plans/generate', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        storeInfo,
        districtInfo: collectDistrictInfo(),
        params: collectParams(),
        competitors: flattenCompetitorDeals(),
      }),
    });

    if (!res.ok || !res.body) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `生成失败 (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        const dataLine = chunk.split('\n').find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        const evt = JSON.parse(dataLine.slice(5).trim()) as PipelineEvent;
        progressFill.style.width = `${evt.progress}%`;
        percentText.textContent = `${evt.progress}%`;
        statusText.textContent = evt.message;

        const li = document.createElement('li');
        li.textContent = `[${evt.progress}%] ${evt.message}`;
        progressLog.appendChild(li);

        if (evt.plan) {
          selectedDealIndex = 0;
          renderPlanResult(evt.plan);
          await refreshLists();
          showToast('方案生成完成，已自动进入第 4 步');
          goToStep(4, true);
        }
        if (evt.step === 'error') {
          showToast(`生成出错：${evt.message}`);
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    statusText.textContent = `出错：${msg}`;
    showToast(msg);
  } finally {
    btn.disabled = false;
    btn.textContent = '开始生成货盘方案';
  }
}

async function handleExportExcel(): Promise<void> {
  if (!currentPlan) {
    showToast('当前没有可导出的方案');
    return;
  }
  try {
    const passcode = getPasscode();
    const qs = passcode ? `?passcode=${encodeURIComponent(passcode)}` : '';
    const res = await fetch(`/api/plans/${encodeURIComponent(currentPlan.id)}/export${qs}`);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || '导出失败');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentPlan.storeTitle}-新店货盘方案.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Excel 已开始下载');
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

async function openConfigModal(): Promise<void> {
  const dialog = $('configDialog') as HTMLDialogElement;
  ($('clientPasscode') as HTMLInputElement).value = getPasscode();
  $('testResultBox').classList.add('hidden');
  dialog.showModal();
  try {
    const cfg = await apiFetch<PublicConfig>('/api/config');
    ($('cfgBaseUrl') as HTMLInputElement).value = cfg.baseURL;
    ($('cfgApiKey') as HTMLInputElement).value = '';
    $('cfgApiKeyStatus').textContent = cfg.hasApiKey
      ? `当前已配置：${cfg.apiKeyMasked}`
      : '当前未配置 API Key，请填写后点击测试连接';
    ($('cfgTextModel') as HTMLInputElement).value = cfg.textModel;
    ($('cfgVisionModel') as HTMLInputElement).value = cfg.visionModel;
    ($('cfgPasscode') as HTMLInputElement).value = cfg.accessPasscode;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

// ============================================================================
// 事件绑定
// ============================================================================
function bindEvents(): void {
  $('cancelLoadingBtn').addEventListener('click', () => {
    activeLoadingAbort?.abort();
  });

  // 主营品类与右下出案参数实时联动
  document.querySelectorAll<HTMLInputElement>('#categoryGroup input[type="checkbox"]').forEach((cb) => {
    cb.addEventListener('change', syncCategoryParamsUI);
  });
  for (const inputId of Object.values(PARAM_INPUT_BY_CAT)) {
    $(inputId).addEventListener('input', syncCategoryParamsUI);
  }
  // 手动修改或清空商家项目池文本框时，清除历史方案/识图缓存，严格以当前输入为准
  $('merchantServicesRaw').addEventListener('input', () => {
    currentMerchantServices = [];
  });

  // 顶部 1-2-3-4 步直接切换
  document.querySelectorAll<HTMLButtonElement>('.step-tab').forEach((tab) => {
    tab.addEventListener('click', () => goToStep(Number(tab.dataset.step)));
  });

  // 底部上一步 / 下一步
  $('prevStepBtn').addEventListener('click', () => goToStep(currentStep - 1, true));
  $('nextStepBtn').addEventListener('click', () => {
    if (currentStep < 4) {
      goToStep(currentStep + 1);
    } else {
      void handleExportExcel();
    }
  });

  // 第 4 步左侧小 Tab & 校验状态胶囊快捷跳转
  document.querySelectorAll<HTMLButtonElement>('#sidebarTabs .sub-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchSidebarTab(btn.dataset.sideTab as 'deals' | 'validation' | 'strategy');
    });
  });
  $('validationPill').addEventListener('click', () => switchSidebarTab('validation'));

  // 历史方案选择 -> 直接跳第 4 步
  $('historySelect').addEventListener('change', async (e) => {
    const id = (e.target as HTMLSelectElement).value;
    if (!id) return;
    try {
      const plan = await apiFetch<Plan>(`/api/plans/${encodeURIComponent(id)}`);
      fillFormFromPlan(plan);
      selectedDealIndex = 0;
      renderPlanResult(plan);
      goToStep(4, true);
      showToast(`已载入历史方案：${plan.storeTitle}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  // 第 2 步：竞品库复用与竞争门店管理
  $('competitorLibSelect').addEventListener('change', (e) => {
    const id = (e.target as HTMLSelectElement).value;
    const lib = cachedLibraries.find((l) => l.id === id);
    if (!lib) return;
    setCompetitorsFromFlatList(lib.deals);
    const notice = $('competitorNotice');
    if (lib.isStale) {
      notice.textContent = `提示：商圈「${lib.districtKey}」竞品数据已沉淀 ${lib.ageDays} 天（超过 30 天），建议重新截图更新。`;
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }
    showToast(`已复用 ${competitorShops.length} 家竞品门店（共 ${lib.deals.length} 个项目）`);
  });

  $('addCompetitorShopBtn').addEventListener('click', addCompetitorShop);
  $('addCompetitorShopSideBtn').addEventListener('click', addCompetitorShop);

  $('saveCompetitorLibBtn').addEventListener('click', async () => {
    const districtName = ($('districtName') as HTMLInputElement).value.trim();
    if (!districtName) {
      showToast('请先在第 1 步填写「商圈名称」后再保存到竞品库');
      return;
    }
    try {
      await apiFetch('/api/competitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          city: ($('city') as HTMLInputElement).value.trim(),
          districtName,
          deals: flattenCompetitorDeals(),
        }),
      });
      await refreshLists();
      showToast('已保存到本地商圈竞品库');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  // 商家价目表拍照识图
  $('serviceImageInput').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (files.length === 0) return;
    showLoading('正在处理商家价目表...', '正在高清切片');
    try {
      const slices = (await Promise.all(files.map((f) => sliceImageFile(f)))).flat();
      updateLoading('视觉大模型正在识别商家项目...', `共 ${slices.length} 张切片`);
      const res = await apiFetch<{ services: MerchantServiceItem[] }>('/api/extract/services', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ images: slices }),
      });
      currentMerchantServices = res.services;
      ($('merchantServicesRaw') as HTMLTextAreaElement).value = res.services
        .map((s) => s.name)
        .join('、');
      showToast(`识图完成，已提取 ${res.services.length} 项商家服务`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      hideLoading();
      input.value = '';
    }
  });

  // 竞品截图切片上传识图（按识别出的门店自动归组）
  $('competitorImageInput').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    try {
      await handleShopImageUpload(Array.from(input.files ?? []));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      input.value = '';
    }
  });

  // 竞品录屏上传（ffmpeg 抽帧，按识别出的门店自动归组）
  $('competitorVideoInput').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      await handleShopVideoUpload(file);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      input.value = '';
    }
  });

  // 第 3 步生成 & 第 4 步保存/修改/导出
  $('generateBtn').addEventListener('click', () => void handleGenerate());

  $('savePlanBtn').addEventListener('click', async () => {
    if (!currentPlan) return;
    try {
      const updated = await apiFetch<Plan>(`/api/plans/${encodeURIComponent(currentPlan.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          storeInfo: collectStoreInfo(),
          districtInfo: collectDistrictInfo(),
          deals: currentPlan.deals,
          differentiationStrategy: currentPlan.differentiationStrategy,
        }),
      });
      renderPlanResult(updated);
      showToast('已保存微调并重新执行硬校验');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('refineBtn').addEventListener('click', async () => {
    if (!currentPlan) return;
    const input = $('refineInput') as HTMLInputElement;
    const instruction = input.value.trim();
    if (!instruction) {
      showToast('请输入一句话修改指令');
      return;
    }
    const btn = $('refineBtn') as HTMLButtonElement;
    btn.disabled = true;
    showLoading('模型正在按指令修改方案...', '修改完成后将自动重算价格与时长并执行硬校验');
    try {
      const updated = await apiFetch<Plan>(
        `/api/plans/${encodeURIComponent(currentPlan.id)}/refine`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instruction }),
        },
      );
      input.value = '';
      renderPlanResult(updated);
      showToast('修改已生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      hideLoading();
      btn.disabled = false;
    }
  });

  $('exportExcelBtn').addEventListener('click', () => void handleExportExcel());

  // 配置弹窗
  const dialog = $('configDialog') as HTMLDialogElement;
  $('openConfigBtn').addEventListener('click', () => void openConfigModal());
  $('modelStatusBtn').addEventListener('click', () => void openConfigModal());
  $('closeConfigBtn').addEventListener('click', () => dialog.close());

  $('saveConfigBtn').addEventListener('click', async () => {
    const clientCode = ($('clientPasscode') as HTMLInputElement).value.trim();
    localStorage.setItem(PASSCODE_STORAGE_KEY, clientCode);

    try {
      const payload: Record<string, string> = {
        baseURL: ($('cfgBaseUrl') as HTMLInputElement).value.trim(),
        textModel: ($('cfgTextModel') as HTMLInputElement).value.trim(),
        visionModel: ($('cfgVisionModel') as HTMLInputElement).value.trim(),
        accessPasscode: ($('cfgPasscode') as HTMLInputElement).value.trim(),
      };
      const newKey = ($('cfgApiKey') as HTMLInputElement).value.trim();
      if (newKey) payload.apiKey = newKey;

      await apiFetch('/api/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await syncModelStatus();
      await refreshLists();
      dialog.close();
      showToast('配置已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('testConnBtn').addEventListener('click', async () => {
    const btn = $('testConnBtn') as HTMLButtonElement;
    const box = $('testResultBox');
    btn.disabled = true;
    btn.textContent = '测试中...';
    box.classList.remove('hidden');
    box.textContent = '正在并行测试：文本生成 / 视觉识图 / 结构化输出...';
    try {
      const res = await apiFetch<{
        text: { ok: boolean; latencyMs: number; message: string };
        vision: { ok: boolean; latencyMs: number; message: string };
        structured: { ok: boolean; mode: string; latencyMs: number; message: string };
      }>('/api/config/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseURL: ($('cfgBaseUrl') as HTMLInputElement).value.trim(),
          apiKey: ($('cfgApiKey') as HTMLInputElement).value.trim() || undefined,
          textModel: ($('cfgTextModel') as HTMLInputElement).value.trim(),
          visionModel: ($('cfgVisionModel') as HTMLInputElement).value.trim(),
        }),
      });
      box.textContent = [
        `文本能力：${res.text.ok ? '✅' : '❌'} (${res.text.latencyMs}ms) ${res.text.message}`,
        `识图能力：${res.vision.ok ? '✅' : '❌'} (${res.vision.latencyMs}ms) ${res.vision.message}`,
        `结构化输出：${res.structured.ok ? '✅' : '❌'} (${res.structured.latencyMs}ms) ${res.structured.message}`,
      ].join('\n');
    } catch (err) {
      box.textContent = `测试失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接（文本/识图/结构化）';
    }
  });
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function escapeAttr(str: string): string {
  return escapeHtml(str).replaceAll("'", '&#39;');
}

// 启动初始化
bindEvents();
syncCategoryParamsUI();
renderCompetitorWorkspace();
goToStep(1, true);
void syncModelStatus();
void refreshLists();
