import {
  computePriceBenchmark,
  resolveDealCountBounds,
  type CityBenchmarkPerMinute,
  type CompetitorDeal,
  type Deal,
  type MerchantServiceItem,
  type PlanParams,
  type StoreInfo,
  type ValidationIssue,
  type ValidationResult,
} from '../shared/schema.js';

export interface ValidatePlanInput {
  storeInfo: StoreInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  deals: Deal[];
  cityBenchmarks?: CityBenchmarkPerMinute;
}

const TITLE_PATTERN = /^【[^】]+[·•・][^】]+】.+[丨|｜]\s*(\d+)\s*(MIN|分钟)/i;

function normalizeServiceName(name: string): string {
  return name.replace(/（[^）]*）|\([^)]*\)|\s+/g, '').trim();
}

function buildAllowedServiceSet(services: MerchantServiceItem[], rawText: string): Set<string> {
  const allowed = new Set<string>();
  for (const item of services) {
    const clean = normalizeServiceName(item.name);
    if (clean) allowed.add(clean);
  }
  if (allowed.size === 0 && rawText.trim()) {
    for (const token of rawText.split(/[、,，\n;；/]+/)) {
      const clean = normalizeServiceName(token);
      if (clean) allowed.add(clean);
    }
  }
  return allowed;
}

function isStepInMerchantPool(stepName: string, allowedPool: Set<string>): boolean {
  if (allowedPool.size === 0) return true;
  const clean = normalizeServiceName(stepName);
  if (!clean) return false;
  if (allowedPool.has(clean)) return true;
  for (const allowed of allowedPool) {
    if (clean.includes(allowed) || allowed.includes(clean)) {
      return true;
    }
  }
  return false;
}

/**
 * 纯函数硬校验（每次生成/修改后强制执行）
 * 分两级：
 * - errors：阻断导出，触发自动修正
 * - warnings：标黄提醒，不阻断
 */
export function validatePlan(input: ValidatePlanInput): ValidationResult {
  const { storeInfo, params, competitors, deals, cityBenchmarks } = input;
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  // 1. 团单数量校验（错误）
  const bounds = resolveDealCountBounds(storeInfo.categories, params);
  if (deals.length < bounds.min || deals.length > bounds.max) {
    errors.push({
      level: 'error',
      code: 'DEAL_COUNT_OUT_OF_RANGE',
      message: `当前共 ${deals.length} 个团单，不符合要求范围（${bounds.min}~${bounds.max} 个）`,
      field: 'deals',
    });
  }

  const allowedCategories = new Set(storeInfo.categories);

  if (params.categoryCounts) {
    for (const [cat, expected] of Object.entries(params.categoryCounts)) {
      if (allowedCategories.has(cat as Deal['category']) && typeof expected === 'number' && expected > 0) {
        const actual = deals.filter((d) => d.category === cat).length;
        if (actual !== expected) {
          errors.push({
            level: 'error',
            code: 'CATEGORY_COUNT_MISMATCH',
            message: `品类「${cat}」当前 ${actual} 个团单，要求为 ${expected} 个`,
            field: 'deals',
          });
        }
      }
    }
  }

  const allowedPool = buildAllowedServiceSet(
    storeInfo.merchantServices,
    storeInfo.merchantServicesRaw,
  );

  // 2. 逐团单校验
  deals.forEach((deal, idx) => {
    const label = `第 ${idx + 1} 个团单（${deal.title}）`;

    // 错误：品类必须属于门店勾选的主营品类
    if (!allowedCategories.has(deal.category)) {
      errors.push({
        level: 'error',
        code: 'DEAL_CATEGORY_NOT_ALLOWED',
        message: `${label}属于「${deal.category}」，不在门店主营品类（${storeInfo.categories.join(' / ')}）范围内`,
        dealIndex: idx,
        field: 'category',
      });
    }

    // 错误：价格梯度 门市价 > 团购价 > 优惠价
    if (!(deal.retailPrice > deal.groupPrice && deal.groupPrice > deal.discountPrice)) {
      errors.push({
        level: 'error',
        code: 'PRICE_GRADIENT_INVALID',
        message: `${label}价格梯度错误：必须满足 门市价(${deal.retailPrice}) > 团购价(${deal.groupPrice}) > 优惠价(${deal.discountPrice})`,
        dealIndex: idx,
        field: 'price',
      });
    }

    // 错误：所有步骤都填了分钟数时，总和必须等于项目时间
    const allHaveMinutes =
      deal.steps.length > 0 &&
      deal.steps.every((s) => typeof s.minutes === 'number' && s.minutes > 0);
    if (allHaveMinutes) {
      const sum = deal.steps.reduce((acc, s) => acc + (s.minutes ?? 0), 0);
      if (sum !== deal.durationMinutes) {
        errors.push({
          level: 'error',
          code: 'DURATION_SUM_MISMATCH',
          message: `${label}步骤总时长(${sum}分钟)与项目时间(${deal.durationMinutes}分钟)不一致`,
          dealIndex: idx,
          field: 'durationMinutes',
        });
      }
    } else {
      // 提醒：部分步骤缺少分钟数
      warnings.push({
        level: 'warning',
        code: 'STEP_MINUTES_PARTIAL',
        message: `${label}有部分服务步骤未填写分钟数，请运营确认项目时间(${deal.durationMinutes}分钟)`,
        dealIndex: idx,
        field: 'steps',
      });
    }

    // 错误：服务步骤只能来自商家项目池（或运营手动确认新增）
    if (allowedPool.size > 0) {
      const invalidSteps = deal.steps.filter(
        (s) => !s.manualConfirmed && !isStepInMerchantPool(s.name, allowedPool),
      );
      if (invalidSteps.length > 0) {
        errors.push({
          level: 'error',
          code: 'STEP_NOT_IN_MERCHANT_POOL',
          message: `${label}包含商家项目池之外的步骤：${invalidSteps.map((s) => s.name).join('、')}`,
          dealIndex: idx,
          field: 'steps',
        });
      }
    }

    // 提醒：优惠价 / 门市价 比例
    const ratioRange = params.discountRatioByCategory[deal.category];
    const ratio = deal.discountPrice / deal.retailPrice;
    if (ratio < ratioRange.min || ratio > ratioRange.max) {
      warnings.push({
        level: 'warning',
        code: 'DISCOUNT_RATIO_OUT_OF_RANGE',
        message: `${label}优惠价/门市价比例为 ${(ratio * 100).toFixed(1)}%，超出「${deal.category}」建议区间 ${(ratioRange.min * 100).toFixed(0)}%~${(ratioRange.max * 100).toFixed(0)}%`,
        dealIndex: idx,
        field: 'discountPrice',
      });
    }

    // 提醒：价格尾数规则
    if (
      params.retailPriceTail !== null &&
      Math.round(deal.retailPrice) % 10 !== params.retailPriceTail
    ) {
      warnings.push({
        level: 'warning',
        code: 'RETAIL_PRICE_TAIL',
        message: `${label}门市价 ${deal.retailPrice} 尾数非 ${params.retailPriceTail}`,
        dealIndex: idx,
        field: 'retailPrice',
      });
    }
    if (
      params.discountPriceTail !== null &&
      Math.round(deal.discountPrice) % 10 !== params.discountPriceTail
    ) {
      warnings.push({
        level: 'warning',
        code: 'DISCOUNT_PRICE_TAIL',
        message: `${label}优惠价 ${deal.discountPrice} 尾数非 ${params.discountPriceTail}`,
        dealIndex: idx,
        field: 'discountPrice',
      });
    }

    // 提醒：引流款 / 利润款优惠价是否超出参考价区间
    const benchmark = computePriceBenchmark({
      category: deal.category,
      durationMinutes: deal.durationMinutes,
      competitors,
      cityTier: storeInfo.cityTier,
      params,
      cityBenchmarks,
    });
    const range = deal.positioning === '引流款' ? benchmark.trafficRange : benchmark.profitRange;
    if (deal.discountPrice < range.min || deal.discountPrice > range.max) {
      warnings.push({
        level: 'warning',
        code: 'BENCHMARK_PRICE_OUT_OF_RANGE',
        message: `${label}（${deal.positioning}）优惠价 ${deal.discountPrice} 元超出参考区间 ${range.min}~${range.max} 元（依据：${benchmark.note}）`,
        dealIndex: idx,
        field: 'discountPrice',
      });
    }

    // 提醒：标题格式与时长一致性
    const titleMatch = deal.title.match(TITLE_PATTERN);
    if (!titleMatch) {
      warnings.push({
        level: 'warning',
        code: 'TITLE_FORMAT_WARNING',
        message: `${label}标题不符合规范格式「【卖点标签 · 系列名】核心功效/部位丨时长MIN」`,
        dealIndex: idx,
        field: 'title',
      });
    } else {
      const titleMinutes = Number(titleMatch[1]);
      if (titleMinutes !== deal.durationMinutes) {
        warnings.push({
          level: 'warning',
          code: 'TITLE_DURATION_MISMATCH',
          message: `${label}标题时长(${titleMinutes}分钟)与项目时间(${deal.durationMinutes}分钟)不一致`,
          dealIndex: idx,
          field: 'title',
        });
      }
    }
  });

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
