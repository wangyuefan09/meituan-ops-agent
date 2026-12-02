import { z } from 'zod';

export const CategorySchema = z.enum(['足疗', '按摩', 'SPA']);
export type Category = z.infer<typeof CategorySchema>;

export const CityTierSchema = z.enum(['一线', '新一线', '二线', '三线', '四线及以下']);
export type CityTier = z.infer<typeof CityTierSchema>;

export const DistrictTypeSchema = z.enum(['写字楼', '社区', '高校', '商场', '景区酒店']);
export type DistrictType = z.infer<typeof DistrictTypeSchema>;

export const DealPositioningSchema = z.enum(['引流款', '利润款']);
export type DealPositioning = z.infer<typeof DealPositioningSchema>;

export const PriceBenchmarkSourceSchema = z.enum(['manual', 'competitor', 'city_tier']);
export type PriceBenchmarkSource = z.infer<typeof PriceBenchmarkSourceSchema>;

/** 商家现有项目/服务池条目 */
export const MerchantServiceItemSchema = z.object({
  name: z.string().min(1),
  category: CategorySchema.optional(),
  durationMinutes: z.number().int().positive().nullable().optional(),
  price: z.number().positive().nullable().optional(),
  note: z.string().optional(),
});
export type MerchantServiceItem = z.infer<typeof MerchantServiceItemSchema>;

/** 门店基础信息 */
export const StoreInfoSchema = z.object({
  storeName: z.string().min(1, '请填写门店名称'),
  branchName: z.string().default(''),
  categories: z.array(CategorySchema).min(1, '请至少选择一个品类'),
  city: z.string().default(''),
  cityTier: CityTierSchema.default('二线'),
  merchantServices: z.array(MerchantServiceItemSchema).default([]),
  merchantServicesRaw: z.string().default(''),
  therapistCount: z.number().int().nonnegative().nullable().optional(),
  roomTypes: z.string().default(''),
  highlights: z.string().default(''),
});
export type StoreInfo = z.infer<typeof StoreInfoSchema>;

/** 商圈信息（人工填写） */
export const DistrictInfoSchema = z.object({
  districtName: z.string().default(''),
  districtTypes: z.array(DistrictTypeSchema).default([]),
  targetAudience: z.string().default(''),
  notes: z.string().default(''),
});
export type DistrictInfo = z.infer<typeof DistrictInfoSchema>;

/** 运营手动指定的优惠价区间 */
export const ManualPriceRangeSchema = z.object({
  category: CategorySchema,
  durationMinutes: z.number().int().positive(),
  minPrice: z.number().positive(),
  maxPrice: z.number().positive(),
});
export type ManualPriceRange = z.infer<typeof ManualPriceRangeSchema>;

/** 品类折扣比例区间（优惠价 / 门市价） */
export const RatioRangeSchema = z.object({
  min: z.number().positive().max(1),
  max: z.number().positive().max(1),
});
export type RatioRange = z.infer<typeof RatioRangeSchema>;

/** 出案参数（选填，均有默认值） */
export const PlanParamsSchema = z.object({
  totalDealsMin: z.number().int().positive().optional(),
  totalDealsMax: z.number().int().positive().optional(),
  categoryCounts: z.record(CategorySchema, z.number().int().nonnegative()).optional(),
  discountRatioByCategory: z
    .object({
      足疗: RatioRangeSchema.default({ min: 0.55, max: 0.65 }),
      按摩: RatioRangeSchema.default({ min: 0.55, max: 0.65 }),
      SPA: RatioRangeSchema.default({ min: 0.6, max: 0.85 }),
    })
    .default({
      足疗: { min: 0.55, max: 0.65 },
      按摩: { min: 0.55, max: 0.65 },
      SPA: { min: 0.6, max: 0.85 },
    }),
  groupPriceDelta: z.number().int().positive().default(1),
  retailPriceTail: z.number().int().min(0).max(9).nullable().default(9),
  discountPriceTail: z.number().int().min(0).max(9).nullable().default(8),
  trafficMaxMultiplier: z.number().positive().default(1.0),
  trafficMinMultiplier: z.number().positive().default(0.85),
  profitMaxMultiplier: z.number().positive().default(1.3),
  manualPriceRanges: z.array(ManualPriceRangeSchema).default([]),
});
export type PlanParams = z.infer<typeof PlanParamsSchema>;

/** 竞品团单条目 */
export const CompetitorDealSchema = z.object({
  id: z.string().optional(),
  shopName: z.string().min(1),
  dealTitle: z.string().min(1),
  category: CategorySchema.default('足疗'),
  durationMinutes: z.number().int().positive().nullable().default(null),
  retailPrice: z.number().positive().nullable().default(null),
  groupPrice: z.number().positive().nullable().default(null),
  discountPrice: z.number().positive().nullable().default(null),
  steps: z.array(z.string()).default([]),
  salesVolume: z.string().default(''),
  note: z.string().default(''),
});
export type CompetitorDeal = z.infer<typeof CompetitorDealSchema>;

/** 商圈竞品库记录 */
export const CompetitorLibraryRecordSchema = z.object({
  id: z.string(),
  districtKey: z.string(),
  city: z.string().default(''),
  districtName: z.string(),
  updatedAt: z.string(),
  deals: z.array(CompetitorDealSchema),
});
export type CompetitorLibraryRecord = z.infer<typeof CompetitorLibraryRecordSchema>;

/** 服务流程步骤 */
export const ServiceStepSchema = z.object({
  name: z.string().min(1),
  minutes: z.number().int().positive().nullable().default(null),
  manualConfirmed: z.boolean().optional(),
});
export type ServiceStep = z.infer<typeof ServiceStepSchema>;

/** 模型生成的团单草稿（不含派生字段 groupPrice） */
export const DealDraftSchema = z.object({
  id: z.string().optional(),
  category: CategorySchema,
  title: z.string().min(1),
  positioning: DealPositioningSchema.default('引流款'),
  durationMinutes: z.number().int().positive(),
  retailPrice: z.number().positive(),
  discountPrice: z.number().positive(),
  steps: z.array(ServiceStepSchema).min(1),
  visualSellingPoints: z.array(z.string()).default([]),
  benchmarkSource: PriceBenchmarkSourceSchema.optional(),
  benchmarkPrice: z.number().positive().nullable().optional(),
  benchmarkNote: z.string().optional(),
});
export type DealDraft = z.infer<typeof DealDraftSchema>;

/** 完整团单（包含代码计算的派生字段 groupPrice） */
export const DealSchema = DealDraftSchema.extend({
  id: z.string(),
  groupPrice: z.number().positive(),
});
export type Deal = z.infer<typeof DealSchema>;

/** 校验问题条目 */
export const ValidationIssueSchema = z.object({
  level: z.enum(['error', 'warning']),
  code: z.string(),
  message: z.string(),
  dealIndex: z.number().int().nonnegative().optional(),
  field: z.string().optional(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const ValidationResultSchema = z.object({
  valid: z.boolean(),
  errors: z.array(ValidationIssueSchema),
  warnings: z.array(ValidationIssueSchema),
});
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

/** 完整货盘方案 */
export const PlanSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  storeTitle: z.string(),
  storeInfo: StoreInfoSchema,
  districtInfo: DistrictInfoSchema,
  params: PlanParamsSchema,
  competitors: z.array(CompetitorDealSchema).default([]),
  deals: z.array(DealSchema),
  differentiationStrategy: z.array(z.string()).default([]),
  validation: ValidationResultSchema.optional(),
});
export type Plan = z.infer<typeof PlanSchema>;

/** 城市等级每分钟参考到手价（元/分钟） */
export const CityBenchmarkPerMinuteSchema = z.record(
  CityTierSchema,
  z.object({
    足疗: z.number().positive(),
    按摩: z.number().positive(),
    SPA: z.number().positive(),
  }),
);
export type CityBenchmarkPerMinute = z.infer<typeof CityBenchmarkPerMinuteSchema>;

export const DEFAULT_CITY_BENCHMARKS: CityBenchmarkPerMinute = {
  一线: { 足疗: 2.3, 按摩: 2.7, SPA: 3.8 },
  新一线: { 足疗: 1.9, 按摩: 2.3, SPA: 3.2 },
  二线: { 足疗: 1.6, 按摩: 2.0, SPA: 2.8 },
  三线: { 足疗: 1.35, 按摩: 1.7, SPA: 2.4 },
  四线及以下: { 足疗: 1.15, 按摩: 1.45, SPA: 2.0 },
};

export const AppConfigSchema = z.object({
  baseURL: z.string().default('https://api.openai.com/v1'),
  apiKey: z.string().default(''),
  visionModel: z.string().default('gpt-4o'),
  textModel: z.string().default('gpt-4o'),
  accessPasscode: z.string().default(''),
  port: z.number().int().min(1).max(65535).default(4000),
  defaultParams: PlanParamsSchema.default({}),
  cityBenchmarks: CityBenchmarkPerMinuteSchema.default(DEFAULT_CITY_BENCHMARKS),
});
export type AppConfig = z.infer<typeof AppConfigSchema>;

export const PublicConfigSchema = AppConfigSchema.omit({ apiKey: true }).extend({
  hasApiKey: z.boolean(),
  apiKeyMasked: z.string(),
});
export type PublicConfig = z.infer<typeof PublicConfigSchema>;

/** 流水线 SSE 事件 */
export const PipelineEventSchema = z.object({
  step: z.enum(['init', 'benchmark', 'generate', 'validate', 'retry', 'done', 'error']),
  status: z.enum(['running', 'done', 'warning', 'error']),
  message: z.string(),
  progress: z.number().min(0).max(100),
  attempt: z.number().int().positive().optional(),
  plan: PlanSchema.optional(),
});
export type PipelineEvent = z.infer<typeof PipelineEventSchema>;

/** 竞品识图/录屏提取 SSE 进度事件 */
export interface ExtractProgressEvent {
  step: 'upload' | 'frames' | 'vision' | 'merge' | 'done' | 'error';
  status: 'running' | 'done' | 'warning' | 'error';
  progress: number;
  title?: string;
  message: string;
  detail?: string;
  result?: {
    deals: CompetitorDeal[];
    frameCount?: number;
    batchCount?: number;
    mode: 'json_schema' | 'json_fallback';
  };
}

// ============================================================================
// 前后端共享的纯计算函数（派生字段 / 价格基准 / 标题拼装）
// ============================================================================

/** 生成方案顶部大标题（对应 Excel Sheet 1 第 1 行） */
export function formatStoreHeader(storeInfo: StoreInfo): string {
  const base = storeInfo.storeName.trim();
  const branch = storeInfo.branchName.trim();
  if (!branch) return base;
  if (base.includes(branch)) return base;
  return `${base}（${branch}）`;
}

/** 根据品类计算默认团单数量区间 */
export function resolveDealCountBounds(
  categories: Category[],
  params: PlanParams,
): { min: number; max: number } {
  if (params.categoryCounts) {
    const specified = Object.values(params.categoryCounts).reduce((sum, n) => sum + (n ?? 0), 0);
    if (specified > 0) {
      return { min: specified, max: specified };
    }
  }
  if (params.totalDealsMin !== undefined || params.totalDealsMax !== undefined) {
    const min = params.totalDealsMin ?? params.totalDealsMax ?? 4;
    const max = params.totalDealsMax ?? params.totalDealsMin ?? 7;
    return { min: Math.min(min, max), max: Math.max(min, max) };
  }
  const onlySpa = categories.length === 1 && categories[0] === 'SPA';
  return onlySpa ? { min: 4, max: 5 } : { min: 6, max: 7 };
}

/**
 * 计算单个团单的派生字段（能用代码算的不让模型算）：
 * 1. 团购价 = 门市价 - groupPriceDelta（默认 1）
 * 2. 当所有步骤均填写了分钟数时，项目时间 = 步骤分钟数之和
 */
export function computeDealDerived(
  draft: DealDraft,
  groupPriceDelta = 1,
  fallbackId?: string,
): Deal {
  const allStepsHaveMinutes =
    draft.steps.length > 0 && draft.steps.every((s) => typeof s.minutes === 'number' && s.minutes > 0);
  const computedDuration = allStepsHaveMinutes
    ? draft.steps.reduce((acc, s) => acc + (s.minutes ?? 0), 0)
    : draft.durationMinutes;

  const retailPrice = Math.round(draft.retailPrice);
  const groupPrice = Math.max(1, retailPrice - groupPriceDelta);
  const discountPrice = Math.round(draft.discountPrice);

  return {
    ...draft,
    id: draft.id ?? fallbackId ?? `deal-${Math.random().toString(36).slice(2, 9)}`,
    durationMinutes: computedDuration,
    retailPrice,
    groupPrice,
    discountPrice,
  };
}

export interface PriceBenchmarkResult {
  source: PriceBenchmarkSource;
  referencePrice: number;
  trafficRange: { min: number; max: number };
  profitRange: { min: number; max: number };
  note: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * 按三级优先级计算目标品类 + 时长的价格基准：
 * 1. 运营手动指定区间
 * 2. 同商圈竞品中位数（精确时长优先，否则用每分钟到手价中位数折算）
 * 3. 城市等级基准表兜底
 */
export function computePriceBenchmark(input: {
  category: Category;
  durationMinutes: number;
  competitors: CompetitorDeal[];
  cityTier: CityTier;
  params: PlanParams;
  cityBenchmarks?: CityBenchmarkPerMinute;
}): PriceBenchmarkResult {
  const { category, durationMinutes, competitors, cityTier, params } = input;
  const benchmarks = input.cityBenchmarks ?? DEFAULT_CITY_BENCHMARKS;

  // 优先级 1：运营手动指定
  const manual = params.manualPriceRanges.find(
    (r) => r.category === category && r.durationMinutes === durationMinutes,
  );
  if (manual) {
    const ref = Math.round((manual.minPrice + manual.maxPrice) / 2);
    return {
      source: 'manual',
      referencePrice: ref,
      trafficRange: { min: manual.minPrice, max: manual.maxPrice },
      profitRange: { min: manual.minPrice, max: manual.maxPrice },
      note: `手动指定（${manual.minPrice}~${manual.maxPrice}元）`,
    };
  }

  // 优先级 2：同商圈竞品
  const validCompetitors = competitors.filter(
    (c) => c.category === category && typeof c.discountPrice === 'number' && c.discountPrice > 0,
  );
  const exactMatches = validCompetitors.filter((c) => c.durationMinutes === durationMinutes);

  if (exactMatches.length > 0) {
    const ref = Math.round(median(exactMatches.map((c) => c.discountPrice!)));
    return {
      source: 'competitor',
      referencePrice: ref,
      trafficRange: {
        min: Math.round(ref * params.trafficMinMultiplier),
        max: Math.round(ref * params.trafficMaxMultiplier),
      },
      profitRange: {
        min: Math.round(ref * 0.95),
        max: Math.round(ref * params.profitMaxMultiplier),
      },
      note: `竞品同品类同时长中位数（样本${exactMatches.length}个，参考${ref}元）`,
    };
  }

  const perMinuteSamples = validCompetitors
    .filter((c) => typeof c.durationMinutes === 'number' && c.durationMinutes > 0)
    .map((c) => c.discountPrice! / c.durationMinutes!);

  if (perMinuteSamples.length > 0) {
    const perMin = median(perMinuteSamples);
    const ref = Math.round(perMin * durationMinutes);
    return {
      source: 'competitor',
      referencePrice: ref,
      trafficRange: {
        min: Math.round(ref * params.trafficMinMultiplier),
        max: Math.round(ref * params.trafficMaxMultiplier),
      },
      profitRange: {
        min: Math.round(ref * 0.95),
        max: Math.round(ref * params.profitMaxMultiplier),
      },
      note: `竞品每分钟到手价中位数折算（${perMin.toFixed(2)}元/分 × ${durationMinutes}分 ≈ ${ref}元）`,
    };
  }

  // 优先级 3：城市等级基准表兜底
  const tierRow = benchmarks[cityTier] ??
    DEFAULT_CITY_BENCHMARKS['二线'] ?? { 足疗: 1.6, 按摩: 2.0, SPA: 2.8 };
  const perMin = tierRow[category];
  const ref = Math.round(perMin * durationMinutes);

  return {
    source: 'city_tier',
    referencePrice: ref,
    trafficRange: {
      min: Math.round(ref * params.trafficMinMultiplier),
      max: Math.round(ref * params.trafficMaxMultiplier),
    },
    profitRange: {
      min: Math.round(ref * 0.95),
      max: Math.round(ref * params.profitMaxMultiplier),
    },
    note: `城市基准兜底（${cityTier}${category} ${perMin}元/分 × ${durationMinutes}分 ≈ ${ref}元）`,
  };
}
