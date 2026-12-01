import {
  computeDealDerived,
  computePriceBenchmark,
  formatStoreHeader,
  type AppConfig,
  type CompetitorDeal,
  type Deal,
  type DealDraft,
  type DistrictInfo,
  type PipelineEvent,
  type Plan,
  type PlanParams,
  type StoreInfo,
} from '../shared/schema.js';
import { savePlan } from '../store/store.js';
import { generatePlanDraft, refinePlanDraft } from './generate.js';
import { validatePlan } from './validate.js';

export type ProgressEmitter = (event: PipelineEvent) => void | Promise<void>;

export interface RunGeneratePipelineInput {
  config: AppConfig;
  storeInfo: StoreInfo;
  districtInfo: DistrictInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  onProgress?: ProgressEmitter;
}

const MAX_AUTO_FIX_RETRIES = 2;

function enrichDeals(input: {
  drafts: DealDraft[];
  storeInfo: StoreInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  config: AppConfig;
}): Deal[] {
  return input.drafts.map((draft, idx) => {
    const derived = computeDealDerived(draft, input.params.groupPriceDelta, `deal-${idx + 1}`);
    const benchmark = computePriceBenchmark({
      category: derived.category,
      durationMinutes: derived.durationMinutes,
      competitors: input.competitors,
      cityTier: input.storeInfo.cityTier,
      params: input.params,
      cityBenchmarks: input.config.cityBenchmarks,
    });
    return {
      ...derived,
      benchmarkSource: derived.benchmarkSource ?? benchmark.source,
      benchmarkPrice: derived.benchmarkPrice ?? benchmark.referencePrice,
      benchmarkNote: derived.benchmarkNote ?? benchmark.note,
    };
  });
}

/**
 * 固定流水线：
 * 1. 计算参考价基准
 * 2. 模型生成货盘
 * 3. 代码计算派生字段（团购价、项目时间）
 * 4. 纯代码硬校验 -> 不通过则将精确错误回传模型自动修正（最多重试 2 次）
 * 5. 保存方案并返回
 */
export async function runGeneratePipeline(input: RunGeneratePipelineInput): Promise<Plan> {
  const emit = input.onProgress ?? (() => {});

  if (!input.config.apiKey.trim()) {
    throw new Error('未配置 API Key，请先点击右上角「模型与配置」填写接口信息');
  }

  await emit({
    step: 'init',
    status: 'running',
    message: '初始化新店出案流水线...',
    progress: 10,
  });

  await emit({
    step: 'benchmark',
    status: 'running',
    message: `正在按「手动 → 同商圈竞品(${input.competitors.length}条) → ${input.storeInfo.cityTier}城市基准」计算价格区间...`,
    progress: 25,
  });

  let deals: Deal[] = [];
  let differentiationStrategy: string[] = [];
  let attempt = 0;
  let lastErrors: ReturnType<typeof validatePlan>['errors'] = [];

  while (attempt <= MAX_AUTO_FIX_RETRIES) {
    attempt += 1;
    await emit({
      step: attempt === 1 ? 'generate' : 'retry',
      status: 'running',
      attempt,
      message:
        attempt === 1
          ? `正在调用模型（${input.config.textModel}）生成结构化货盘方案...`
          : `硬校验未通过（${lastErrors.length} 项错误），正在第 ${attempt - 1} 次自动回传修正...`,
      progress: attempt === 1 ? 50 : 65 + (attempt - 1) * 10,
    });

    const { draft } = await generatePlanDraft({
      config: input.config,
      storeInfo: input.storeInfo,
      districtInfo: input.districtInfo,
      params: input.params,
      competitors: input.competitors,
      previousDeals: attempt > 1 ? deals : undefined,
      validationErrors: attempt > 1 ? lastErrors : undefined,
    });

    deals = enrichDeals({
      drafts: draft.deals,
      storeInfo: input.storeInfo,
      params: input.params,
      competitors: input.competitors,
      config: input.config,
    });
    differentiationStrategy = draft.differentiationStrategy;

    await emit({
      step: 'validate',
      status: 'running',
      attempt,
      message: '正在执行代码硬校验（价格梯度、步骤时长、商家项目池、团单数量）...',
      progress: 82,
    });

    const validation = validatePlan({
      storeInfo: input.storeInfo,
      params: input.params,
      competitors: input.competitors,
      deals,
      cityBenchmarks: input.config.cityBenchmarks,
    });

    if (validation.valid) {
      break;
    }
    lastErrors = validation.errors;
  }

  const finalValidation = validatePlan({
    storeInfo: input.storeInfo,
    params: input.params,
    competitors: input.competitors,
    deals,
    cityBenchmarks: input.config.cityBenchmarks,
  });

  const now = new Date().toISOString();
  const plan: Plan = savePlan({
    id: `plan_${Date.now()}`,
    createdAt: now,
    updatedAt: now,
    storeTitle: formatStoreHeader(input.storeInfo),
    storeInfo: input.storeInfo,
    districtInfo: input.districtInfo,
    params: input.params,
    competitors: input.competitors,
    deals,
    differentiationStrategy,
    validation: finalValidation,
  });

  await emit({
    step: 'done',
    status: finalValidation.valid ? 'done' : 'warning',
    message: finalValidation.valid
      ? `方案生成完成（共 ${plan.deals.length} 个团单，硬校验通过，${finalValidation.warnings.length} 条提醒）`
      : `方案已生成，仍有 ${finalValidation.errors.length} 项校验错误需人工调整`,
    progress: 100,
    plan,
  });

  return plan;
}

/**
 * 一句话修改现有方案 + 重新计算派生字段 + 强制硬校验
 */
export async function runRefinePipeline(input: {
  config: AppConfig;
  plan: Plan;
  instruction: string;
}): Promise<Plan> {
  if (!input.config.apiKey.trim()) {
    throw new Error('未配置 API Key，请先点击右上角「模型与配置」填写接口信息');
  }

  const { draft } = await refinePlanDraft({
    config: input.config,
    storeInfo: input.plan.storeInfo,
    deals: input.plan.deals,
    differentiationStrategy: input.plan.differentiationStrategy,
    instruction: input.instruction,
  });

  const updatedDeals = enrichDeals({
    drafts: draft.deals,
    storeInfo: input.plan.storeInfo,
    params: input.plan.params,
    competitors: input.plan.competitors,
    config: input.config,
  });

  const updatedStrategy =
    draft.differentiationStrategy.length > 0
      ? draft.differentiationStrategy
      : input.plan.differentiationStrategy;

  const validation = validatePlan({
    storeInfo: input.plan.storeInfo,
    params: input.plan.params,
    competitors: input.plan.competitors,
    deals: updatedDeals,
    cityBenchmarks: input.config.cityBenchmarks,
  });

  return savePlan({
    ...input.plan,
    deals: updatedDeals,
    differentiationStrategy: updatedStrategy,
    validation,
  });
}
