import {
  computePriceBenchmark,
  resolveDealCountBounds,
  type CityBenchmarkPerMinute,
  type CompetitorDeal,
  type Deal,
  type DistrictInfo,
  type PlanParams,
  type StoreInfo,
  type ValidationIssue,
} from '../shared/schema.js';

export const EXTRACT_COMPETITORS_SYSTEM_PROMPT = `你是美团足疗/按摩/SPA 行业代运营数据提取专家。
你的任务是从运营上传的美团竞品截图或录屏关键帧中，精准提取每一个团单的结构化信息。

规则：
1. 只提取画面中完整清晰出现的团单，禁止编造价格或时长；屏幕顶部/底部被截断只露出一半、看不到完整标题或价格的团单卡片请直接跳过（不要输出半截残缺条目，也不要把封面图里的装饰字当团单标题）。
2. category 只能归类为：足疗 / 按摩 / SPA。
3. discountPrice 是美团页面显示的实际到手价/优惠价；retailPrice 是划线门市价（一般不超过 3000 元，切勿将销量/编号/乱码误填为门市价）；groupPrice 若未展示可填 null。
4. durationMinutes 提取数字分钟数（例如 70分钟 -> 70）；若未明确展示填 null。
5. steps 提取页面列出的服务流程/步骤名称列表；未展示则空数组。
6. 多张切片或连续帧中若出现同一个团单，请尽量合并完整字段，不要重复输出相同团单。`;

export const EXTRACT_SERVICES_SYSTEM_PROMPT = `你是美团足疗/按摩/SPA 行业门店价目表识别专家。
请从图片中提取商家现有的服务项目池，输出每个项目的名称、所属品类（足疗/按摩/SPA，可选）、参考时长（分钟，可选）及原价（可选）。
严格按照图片内容提取，不要凭空编造不存在的项目。`;

export const PLAN_SYSTEM_PROMPT = `你是资深美团足疗/按摩/SPA 新店代运营操盘手。
你需要严格基于【商家现有项目池】和【同商圈竞品 / 价格基准】，为新店设计一套高转化、可落地的美团团单货盘方案。

硬性原则（必须全部遵守）：
1. 项目来源规则：若运营填写了【商家现有项目池】，则每个团单的 steps 必须全部来自项目池，严禁凭空编造；若【商家现有项目池】留空未指定，则由你结合主营品类、门店特色和同商圈竞品服务流程自由发挥，设计高转化、符合行业常态的专业服务流程。
2. 派生字段规则：你只需要输出 retailPrice（门市价）和 discountPrice（优惠价），不要计算团购价（代码会自动计算 团购价 = 门市价 - 1）。必须严格保证 门市价 - 1 > 优惠价。
3. 标题公式：【卖点标签 · 系列名】核心功效/部位丨时长MIN（例：【商圈超低 · 金牌足道】颈背放松丨70MIN），且标题中的时长必须与 durationMinutes 完全一致。
4. 时长规则：足疗、按摩团单的每一个步骤都必须给出合理的正整数 minutes，且步骤分钟数之和必须精确等于 durationMinutes；SPA 团单允许核心手法步骤的 minutes 为 null，但需给出合理的整体 durationMinutes。
5. 价格尾数与折扣：默认门市价尾数为 9，优惠价尾数为 8；足疗/按摩 优惠价÷门市价 建议 0.55~0.65，SPA 建议 0.60~0.85。
6. 货盘结构：每个选定品类建议包含引流款（击穿或紧贴商圈竞品价）与利润款（拉高体验感与客单价），并结合城市等级调整卖点话术（如低线城市更强调高性价比，高线城市强调私密环境与手法）。
7. 为每个团单写出 2 条可直接给美工做头图/详情页的 visualSellingPoints（作图主卖点），并输出 2~4 条基于商圈特征的 differentiationStrategy（差异化切入策略）。`;

/** 构建各品类常见时长的参考价区间表，直接作为硬基准交给模型 */
export function buildBenchmarkSummaryText(input: {
  storeInfo: StoreInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  cityBenchmarks?: CityBenchmarkPerMinute;
}): string {
  const durationsByCategory: Record<'足疗' | '按摩' | 'SPA', number[]> = {
    足疗: [60, 70, 90],
    按摩: [60, 70, 90],
    SPA: [60, 80, 90],
  };

  const lines: string[] = [];
  for (const cat of input.storeInfo.categories) {
    for (const dur of durationsByCategory[cat]) {
      const bm = computePriceBenchmark({
        category: cat,
        durationMinutes: dur,
        competitors: input.competitors,
        cityTier: input.storeInfo.cityTier,
        params: input.params,
        cityBenchmarks: input.cityBenchmarks,
      });
      lines.push(
        `- ${cat} ${dur}分钟：参考价 ${bm.referencePrice} 元｜引流款建议 ${bm.trafficRange.min}~${bm.trafficRange.max} 元｜利润款建议 ${bm.profitRange.min}~${bm.profitRange.max} 元（来源：${bm.note}）`,
      );
    }
  }
  return lines.join('\n');
}

export function buildGeneratePlanUserPrompt(input: {
  storeInfo: StoreInfo;
  districtInfo: DistrictInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  cityBenchmarks?: CityBenchmarkPerMinute;
}): string {
  const bounds = resolveDealCountBounds(input.storeInfo.categories, input.params);
  const hasMerchantPool =
    input.storeInfo.merchantServices.length > 0 || Boolean(input.storeInfo.merchantServicesRaw.trim());

  const servicePoolList =
    input.storeInfo.merchantServices.length > 0
      ? input.storeInfo.merchantServices
          .map(
            (s) =>
              `- ${s.name}${s.category ? `（${s.category}）` : ''}${s.durationMinutes ? ` ${s.durationMinutes}分钟` : ''}${s.price ? ` 原价${s.price}元` : ''}`,
          )
          .join('\n')
      : input.storeInfo.merchantServicesRaw.trim() ||
        '（未指定：允许你结合主营品类、门店特色及同商圈竞品流程自由发挥，设计专业且高转化的服务流程）';

  const competitorLines =
    input.competitors.length > 0
      ? input.competitors
          .map(
            (c) =>
              `- [${c.category}] ${c.shopName}｜${c.dealTitle}｜时长:${c.durationMinutes ?? '未知'}分｜门市:${c.retailPrice ?? '-'}｜到手价:${c.discountPrice ?? '-'}｜销量:${c.salesVolume || '-'}`,
          )
          .join('\n')
      : '（无竞品截图，请以城市等级基准价为准）';

  const benchmarkSummary = buildBenchmarkSummaryText(input);

  const categoryCountSpec = input.params.categoryCounts
    ? `分品类数量要求：${Object.entries(input.params.categoryCounts)
        .filter(([, count]) => (count ?? 0) > 0)
        .map(([cat, count]) => `${cat} ${count} 个`)
        .join('、')}`
    : `总团单数量要求：${bounds.min}~${bounds.max} 个`;

  return `请为以下新店生成完整的美团团单货盘方案：

【1. 门店基础信息】
- 门店名称：${input.storeInfo.storeName}（分店：${input.storeInfo.branchName || '单店'}）
- 主营品类：${input.storeInfo.categories.join(' / ')}
- 所在城市：${input.storeInfo.city || '未填'}（城市等级：${input.storeInfo.cityTier}）
- 技师人数：${input.storeInfo.therapistCount ?? '未填'}
- 房型配置：${input.storeInfo.roomTypes || '未填'}
- 特色资源：${input.storeInfo.highlights || '未填'}

【2. 商家现有项目池（${hasMerchantPool ? '步骤严禁超出此范围' : '未指定，可自由发挥'}）】
${servicePoolList}

【3. 商圈信息】
- 商圈名称：${input.districtInfo.districtName || '未填'}
- 商圈类型：${input.districtInfo.districtTypes.join('、') || '未填'}
- 主力客群：${input.districtInfo.targetAudience || '未填'}
- 补充说明：${input.districtInfo.notes || '无'}

【4. 同商圈竞品数据】
${competitorLines}

【5. 代码计算的价格基准区间（请严格参考）】
${benchmarkSummary}

【6. 出案约束参数】
- 仅允许生成主营品类（${input.storeInfo.categories.join(' / ')}）的团单，严禁生成未勾选品类的团单
- ${categoryCountSpec}
- 门市价尾数：${input.params.retailPriceTail ?? '不限'}；优惠价尾数：${input.params.discountPriceTail ?? '不限'}
- 优惠价/门市价建议比例：足疗 ${input.params.discountRatioByCategory.足疗.min}~${input.params.discountRatioByCategory.足疗.max}，按摩 ${input.params.discountRatioByCategory.按摩.min}~${input.params.discountRatioByCategory.按摩.max}，SPA ${input.params.discountRatioByCategory.SPA.min}~${input.params.discountRatioByCategory.SPA.max}
- 团购价由代码按「门市价 - ${input.params.groupPriceDelta}」自动生成，无需你输出。`;
}

export function buildRetryFixPrompt(currentDeals: Deal[], errors: ValidationIssue[]): string {
  const errorText = errors.map((e, i) => `${i + 1}. [${e.code}] ${e.message}`).join('\n');
  return `你刚才生成的货盘方案未通过系统硬校验，请仅针对以下错误进行精确修正，保留其余合理内容并输出完整的新方案 JSON：

【必须修复的错误】
${errorText}

【当前方案团单 JSON】
${JSON.stringify(currentDeals, null, 2)}`;
}

export function buildRefinePlanUserPrompt(input: {
  deals: Deal[];
  differentiationStrategy: string[];
  instruction: string;
  storeInfo: StoreInfo;
}): string {
  return `请根据运营的一句话修改指令，更新当前美团团单货盘方案。

【运营修改指令】
${input.instruction}

【商家现有项目池（如调整步骤请优先从项目池选择）】
${input.storeInfo.merchantServices.map((s) => s.name).join('、') || input.storeInfo.merchantServicesRaw || '沿用现有步骤'}

【当前方案 JSON】
${JSON.stringify(
  {
    deals: input.deals,
    differentiationStrategy: input.differentiationStrategy,
  },
  null,
  2,
)}

请输出修改后的完整方案 JSON（未要求改动的部分请原样保留）。`;
}
