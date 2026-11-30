import {
  computeDealDerived,
  type Category,
  type CityTier,
  type CompetitorDeal,
  type CompetitorLibraryRecord,
  type DistrictInfo,
  type DistrictType,
  type MerchantServiceItem,
  type PipelineEvent,
  type Plan,
  type PlanParams,
  type PublicConfig,
  type StoreInfo,
} from '../src/shared/schema.js';

const PASSCODE_STORAGE_KEY = 'meituan_ops_passcode';

// ============================================================================
// 全局状态
// ============================================================================
let currentCompetitors: CompetitorDeal[] = [];
let currentMerchantServices: MerchantServiceItem[] = [];
let currentPlan: Plan | null = null;
let cachedLibraries: Array<CompetitorLibraryRecord & { isStale: boolean; ageDays: number }> = [];

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el;
}

function showToast(msg: string): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  window.setTimeout(() => el.classList.add('hidden'), 3200);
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
  const overlap = 80; // 切片之间保留轻微重叠，防止文字恰好被腰斩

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

  const services = currentMerchantServices.length > 0 ? currentMerchantServices : parsedFromRaw;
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

function collectParams(): Partial<PlanParams> {
  const foot = Number(($('countFoot') as HTMLInputElement).value || 0);
  const massage = Number(($('countMassage') as HTMLInputElement).value || 0);
  const spa = Number(($('countSpa') as HTMLInputElement).value || 0);
  const delta = Math.max(1, Number(($('groupPriceDelta') as HTMLInputElement).value || 1));

  const categoryCounts: Partial<Record<Category, number>> = {};
  if (foot > 0) categoryCounts['足疗'] = foot;
  if (massage > 0) categoryCounts['按摩'] = massage;
  if (spa > 0) categoryCounts['SPA'] = spa;

  return {
    groupPriceDelta: delta,
    ...(Object.keys(categoryCounts).length > 0 ? { categoryCounts } : {}),
  };
}

function fillFormFromPlan(plan: Plan): void {
  ($('storeName') as HTMLInputElement).value = plan.storeInfo.storeName;
  ($('branchName') as HTMLInputElement).value = plan.storeInfo.branchName;
  setCheckedValues('categoryGroup', plan.storeInfo.categories);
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

  currentCompetitors = [...plan.competitors];
  renderCompetitorTable();
}

// ============================================================================
// 竞品核对表渲染
// ============================================================================
function renderCompetitorTable(): void {
  const tbody = $('competitorTableBody');
  tbody.innerHTML = '';

  if (currentCompetitors.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td colspan="8" style="text-align:center;color:#64748b;padding:14px;">暂无竞品数据：可上传竞品截图/录屏、复用商圈库，或点击「载入演示样例」体验</td>';
    tbody.appendChild(tr);
    return;
  }

  currentCompetitors.forEach((item, index) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>
        <select data-field="category">
          <option value="足疗" ${item.category === '足疗' ? 'selected' : ''}>足疗</option>
          <option value="按摩" ${item.category === '按摩' ? 'selected' : ''}>按摩</option>
          <option value="SPA" ${item.category === 'SPA' ? 'selected' : ''}>SPA</option>
        </select>
      </td>
      <td><input type="text" data-field="shopName" value="${escapeAttr(item.shopName)}" /></td>
      <td><input type="text" data-field="dealTitle" value="${escapeAttr(item.dealTitle)}" /></td>
      <td><input type="number" data-field="durationMinutes" value="${item.durationMinutes ?? ''}" /></td>
      <td><input type="number" data-field="retailPrice" value="${item.retailPrice ?? ''}" /></td>
      <td><input type="number" data-field="discountPrice" value="${item.discountPrice ?? ''}" /></td>
      <td><input type="text" data-field="salesVolume" value="${escapeAttr(item.salesVolume)}" /></td>
      <td><button type="button" class="btn btn-danger-ghost" data-remove="${index}">删除</button></td>
    `;

    tr.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-field]').forEach((el) => {
      el.addEventListener('change', () => {
        const field = el.dataset.field as keyof CompetitorDeal;
        const target = currentCompetitors[index];
        if (!target) return;
        if (field === 'durationMinutes' || field === 'retailPrice' || field === 'discountPrice') {
          target[field] = el.value ? Number(el.value) : null;
        } else if (field === 'category') {
          target.category = el.value as Category;
        } else if (field === 'shopName' || field === 'dealTitle' || field === 'salesVolume') {
          target[field] = el.value;
        }
      });
    });

    tr.querySelector('[data-remove]')?.addEventListener('click', () => {
      currentCompetitors.splice(index, 1);
      renderCompetitorTable();
    });

    tbody.appendChild(tr);
  });
}

// ============================================================================
// 方案卡片预览与实时编辑（改步骤分钟数自动重算总时长、改门市价自动算团购价）
// ============================================================================
function renderPlanResult(plan: Plan): void {
  currentPlan = plan;
  $('resultSection').classList.remove('hidden');
  $('resultStoreTitle').textContent = `4. ${plan.storeTitle}`;
  $('resultMeta').textContent = `共 ${plan.deals.length} 个团单 · ${plan.isDemo ? '演示模式生成' : '模型生成'} · 更新于 ${new Date(plan.updatedAt).toLocaleString()}`;

  // 渲染校验结果
  const valBox = $('validationBox');
  valBox.innerHTML = '';
  const errors = plan.validation?.errors ?? [];
  const warnings = plan.validation?.warnings ?? [];

  if (errors.length === 0) {
    const ok = document.createElement('div');
    ok.className = 'alert alert-ok';
    ok.textContent = `硬校验通过（0 项错误，${warnings.length} 条提醒），可直接导出 1:1 复刻模板 .xlsx`;
    valBox.appendChild(ok);
  } else {
    const errDiv = document.createElement('div');
    errDiv.className = 'alert alert-error';
    errDiv.innerHTML = `<strong>硬校验未通过（${errors.length} 项错误，已阻断导出，请调整后点击保存）：</strong><ul>${errors
      .map((e) => `<li>${escapeHtml(e.message)}</li>`)
      .join('')}</ul>`;
    valBox.appendChild(errDiv);
  }

  if (warnings.length > 0) {
    const warnDiv = document.createElement('div');
    warnDiv.className = 'alert alert-warning';
    warnDiv.innerHTML = `<strong>运营提醒（${warnings.length} 条，不阻断导出）：</strong><ul>${warnings
      .map((w) => `<li>${escapeHtml(w.message)}</li>`)
      .join('')}</ul>`;
    valBox.appendChild(warnDiv);
  }

  // 渲染团单卡片
  const grid = $('dealsGrid');
  grid.innerHTML = '';
  const delta = plan.params.groupPriceDelta ?? 1;

  plan.deals.forEach((deal, dealIdx) => {
    const card = document.createElement('article');
    card.className = 'deal-card';
    card.innerHTML = `
      <div class="deal-card-top">
        <span>${escapeHtml(deal.category)} · ${escapeHtml(deal.positioning)}</span>
        <small>${escapeHtml(deal.benchmarkNote || '')}</small>
      </div>
      <div class="deal-card-body">
        <label class="field">
          <span>项目名称</span>
          <input type="text" class="deal-title-input" data-deal-field="title" value="${escapeAttr(deal.title)}" />
        </label>
        <div class="price-grid">
          <label class="field">
            <span>项目时间(分)</span>
            <input type="number" data-deal-field="durationMinutes" value="${deal.durationMinutes}" />
          </label>
          <label class="field">
            <span>门市价</span>
            <input type="number" data-deal-field="retailPrice" value="${deal.retailPrice}" />
          </label>
          <label class="field">
            <span>团购价(自动)</span>
            <input type="number" class="price-derived" data-deal-field="groupPrice" value="${deal.groupPrice}" readonly />
          </label>
          <label class="field">
            <span>优惠价</span>
            <input type="number" data-deal-field="discountPrice" value="${deal.discountPrice}" />
          </label>
        </div>
        <div class="steps-list" data-steps-container></div>
        <div class="btn-row">
          <button type="button" class="btn btn-secondary" data-add-step>+ 添加步骤</button>
        </div>
      </div>
    `;

    const durationInput = card.querySelector<HTMLInputElement>('[data-deal-field="durationMinutes"]')!;
    const groupPriceInput = card.querySelector<HTMLInputElement>('[data-deal-field="groupPrice"]')!;
    const stepsContainer = card.querySelector<HTMLElement>('[data-steps-container]')!;

    const syncDerived = () => {
      const updated = computeDealDerived(deal, delta, deal.id);
      plan.deals[dealIdx] = updated;
      Object.assign(deal, updated);
      durationInput.value = String(updated.durationMinutes);
      groupPriceInput.value = String(updated.groupPrice);
    };

    const renderSteps = () => {
      stepsContainer.innerHTML = '';
      deal.steps.forEach((step, stepIdx) => {
        const row = document.createElement('div');
        row.className = 'step-row';
        row.innerHTML = `
          <input type="text" value="${escapeAttr(step.name)}" placeholder="服务步骤名称" />
          <input type="number" value="${step.minutes ?? ''}" placeholder="分钟" min="1" />
          <button type="button" class="btn btn-danger-ghost">删</button>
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

    card.querySelector('[data-add-step]')?.addEventListener('click', () => {
      deal.steps.push({ name: '新增服务步骤', minutes: 10, manualConfirmed: true });
      syncDerived();
      renderSteps();
    });

    card.querySelector<HTMLInputElement>('[data-deal-field="title"]')?.addEventListener('change', (e) => {
      deal.title = (e.target as HTMLInputElement).value;
    });
    durationInput.addEventListener('change', () => {
      deal.durationMinutes = Math.max(1, Number(durationInput.value) || deal.durationMinutes);
    });
    card.querySelector<HTMLInputElement>('[data-deal-field="retailPrice"]')?.addEventListener('input', (e) => {
      deal.retailPrice = Number((e.target as HTMLInputElement).value) || 0;
      syncDerived();
    });
    card.querySelector<HTMLInputElement>('[data-deal-field="discountPrice"]')?.addEventListener('input', (e) => {
      deal.discountPrice = Number((e.target as HTMLInputElement).value) || 0;
    });

    grid.appendChild(card);
  });

  // 渲染差异化策略
  const strategyList = $('strategyList');
  strategyList.innerHTML = plan.differentiationStrategy
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join('');
}

// ============================================================================
// 后台列表加载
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
    // 可能是未输入口令导致 401，待配置口令后自动刷新
  }
}

async function syncConfigBadge(): Promise<void> {
  try {
    const health = await fetch('/api/health').then((r) => r.json());
    const toggle = $('demoModeToggle') as HTMLInputElement;
    if (health.hasApiKey) {
      toggle.checked = false;
    }
    updateModeBadge();
  } catch {
    // ignore
  }
}

function updateModeBadge(): void {
  const isDemo = ($('demoModeToggle') as HTMLInputElement).checked;
  const badge = $('modeBadge');
  badge.textContent = isDemo ? '演示模式' : '实时模型模式';
  badge.className = `badge ${isDemo ? 'badge-demo' : 'badge-live'}`;
}

// ============================================================================
// SSE 生成流水线调用
// ============================================================================
async function handleGenerate(): Promise<void> {
  const storeInfo = collectStoreInfo();
  if (!storeInfo.storeName) {
    showToast('请先填写门店名称（或点击右上角「载入演示样例」）');
    return;
  }
  if (storeInfo.categories.length === 0) {
    showToast('请至少选择一个主营品类');
    return;
  }

  const btn = $('generateBtn') as HTMLButtonElement;
  btn.disabled = true;
  const progressArea = $('progressArea');
  const progressFill = $('progressBarFill');
  const progressLog = $('progressLog');
  progressArea.classList.remove('hidden');
  progressFill.style.width = '5%';
  progressLog.innerHTML = '';

  try {
    const res = await fetch('/api/plans/generate', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        storeInfo,
        districtInfo: collectDistrictInfo(),
        params: collectParams(),
        competitors: currentCompetitors,
        demoMode: ($('demoModeToggle') as HTMLInputElement).checked,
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
        const dataLine = chunk
          .split('\n')
          .find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        const evt = JSON.parse(dataLine.slice(5).trim()) as PipelineEvent;
        progressFill.style.width = `${evt.progress}%`;
        const li = document.createElement('li');
        li.textContent = `[${evt.progress}%] ${evt.message}`;
        progressLog.appendChild(li);

        if (evt.plan) {
          renderPlanResult(evt.plan);
          await refreshLists();
          showToast('方案已生成');
        }
        if (evt.step === 'error') {
          showToast(`生成出错：${evt.message}`);
        }
      }
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  } finally {
    btn.disabled = false;
  }
}

// ============================================================================
// 事件绑定
// ============================================================================
function bindEvents(): void {
  $('demoModeToggle').addEventListener('change', updateModeBadge);

  $('loadDemoBtn').addEventListener('click', async () => {
    try {
      const fixture = await apiFetch<Plan>('/api/demo-fixture');
      fillFormFromPlan(fixture);
      showToast('已载入演示样例门店与竞品数据，可直接点击「开始生成货盘方案」');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('historySelect').addEventListener('change', async (e) => {
    const id = (e.target as HTMLSelectElement).value;
    if (!id) return;
    try {
      const plan = await apiFetch<Plan>(`/api/plans/${encodeURIComponent(id)}`);
      fillFormFromPlan(plan);
      renderPlanResult(plan);
      showToast(`已载入历史方案：${plan.storeTitle}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('competitorLibSelect').addEventListener('change', (e) => {
    const id = (e.target as HTMLSelectElement).value;
    const lib = cachedLibraries.find((l) => l.id === id);
    if (!lib) return;
    currentCompetitors = [...lib.deals];
    renderCompetitorTable();
    const notice = $('competitorNotice');
    if (lib.isStale) {
      notice.textContent = `提示：商圈「${lib.districtKey}」竞品数据已沉淀 ${lib.ageDays} 天（超过 30 天），建议重新截图更新。`;
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }
    showToast(`已复用 ${lib.deals.length} 条竞品数据`);
  });

  $('addCompetitorRowBtn').addEventListener('click', () => {
    currentCompetitors.push({
      id: `comp-${Date.now()}`,
      shopName: '',
      dealTitle: '',
      category: '足疗',
      durationMinutes: 70,
      retailPrice: 159,
      groupPrice: null,
      discountPrice: 98,
      steps: [],
      salesVolume: '',
      note: '',
    });
    renderCompetitorTable();
  });

  $('saveCompetitorLibBtn').addEventListener('click', async () => {
    const districtName = ($('districtName') as HTMLInputElement).value.trim();
    if (!districtName) {
      showToast('请先填写商圈名称后再保存到竞品库');
      return;
    }
    try {
      await apiFetch('/api/competitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          city: ($('city') as HTMLInputElement).value.trim(),
          districtName,
          deals: currentCompetitors.filter((c) => c.shopName.trim() && c.dealTitle.trim()),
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
    const files = Array.from((e.target as HTMLInputElement).files ?? []);
    if (files.length === 0) return;
    showToast('正在切片并识图提取商家价目表...');
    try {
      const slices = (await Promise.all(files.map((f) => sliceImageFile(f)))).flat();
      const isDemo = ($('demoModeToggle') as HTMLInputElement).checked;
      const res = await apiFetch<{ services: MerchantServiceItem[] }>(
        `/api/extract/services${isDemo ? '?demo=1' : ''}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images: slices }),
        },
      );
      currentMerchantServices = res.services;
      ($('merchantServicesRaw') as HTMLTextAreaElement).value = res.services
        .map((s) => s.name)
        .join('、');
      showToast(`识图完成，已提取 ${res.services.length} 项商家服务`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  // 竞品截图切片上传识图
  $('competitorImageInput').addEventListener('change', async (e) => {
    const files = Array.from((e.target as HTMLInputElement).files ?? []);
    if (files.length === 0) return;
    showToast('正在对长截图按 1080×1500 切片并识图...');
    try {
      const slices = (await Promise.all(files.map((f) => sliceImageFile(f)))).flat();
      const isDemo = ($('demoModeToggle') as HTMLInputElement).checked;
      const res = await apiFetch<{ deals: CompetitorDeal[] }>(
        `/api/extract/competitors${isDemo ? '?demo=1' : ''}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ images: slices }),
        },
      );
      currentCompetitors = [...currentCompetitors, ...res.deals];
      renderCompetitorTable();
      showToast(`识图完成（共 ${slices.length} 张切片），提取 ${res.deals.length} 条竞品团单`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  // 竞品录屏上传（ffmpeg 抽帧）
  $('competitorVideoInput').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    showToast('正在上传录屏并用 ffmpeg 抽帧识图...');
    try {
      const fd = new FormData();
      fd.append('video', file);
      const isDemo = ($('demoModeToggle') as HTMLInputElement).checked;
      const res = await apiFetch<{ deals: CompetitorDeal[]; frameCount?: number }>(
        `/api/extract/competitors${isDemo ? '?demo=1' : ''}`,
        { method: 'POST', body: fd },
      );
      currentCompetitors = [...currentCompetitors, ...res.deals];
      renderCompetitorTable();
      showToast(
        `录屏识图完成${res.frameCount ? `（去重后 ${res.frameCount} 帧）` : ''}，提取 ${res.deals.length} 条竞品团单`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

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
    try {
      showToast('正在应用修改指令并重算校验...');
      const updated = await apiFetch<Plan>(
        `/api/plans/${encodeURIComponent(currentPlan.id)}/refine`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            instruction,
            demoMode: ($('demoModeToggle') as HTMLInputElement).checked,
          }),
        },
      );
      input.value = '';
      renderPlanResult(updated);
      showToast('修改已生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('exportExcelBtn').addEventListener('click', async () => {
    if (!currentPlan) return;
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
  });

  // 配置弹窗
  const dialog = $('configDialog') as HTMLDialogElement;
  $('openConfigBtn').addEventListener('click', async () => {
    ($('clientPasscode') as HTMLInputElement).value = getPasscode();
    $('testResultBox').classList.add('hidden');
    dialog.showModal();
    try {
      const cfg = await apiFetch<PublicConfig>('/api/config');
      ($('cfgBaseUrl') as HTMLInputElement).value = cfg.baseURL;
      ($('cfgApiKey') as HTMLInputElement).value = '';
      $('cfgApiKeyStatus').textContent = cfg.hasApiKey
        ? `当前已配置：${cfg.apiKeyMasked}`
        : '当前未配置 API Key（可使用演示模式）';
      ($('cfgTextModel') as HTMLInputElement).value = cfg.textModel;
      ($('cfgVisionModel') as HTMLInputElement).value = cfg.visionModel;
      ($('cfgPasscode') as HTMLInputElement).value = cfg.accessPasscode;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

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
      await syncConfigBadge();
      await refreshLists();
      dialog.close();
      showToast('配置已保存');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  });

  $('testConnBtn').addEventListener('click', async () => {
    const box = $('testResultBox');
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
renderCompetitorTable();
void syncConfigBadge();
void refreshLists();
