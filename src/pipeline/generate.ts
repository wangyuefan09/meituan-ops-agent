import { z } from 'zod';
import {
  CategorySchema,
  DealPositioningSchema,
  PriceBenchmarkSourceSchema,
  type AppConfig,
  type CompetitorDeal,
  type Deal,
  type DealDraft,
  type DistrictInfo,
  type PlanParams,
  type StoreInfo,
  type ValidationIssue,
} from '../shared/schema.js';
import { callStructuredLLM } from './llm.js';
import {
  PLAN_SYSTEM_PROMPT,
  buildGeneratePlanUserPrompt,
  buildRefinePlanUserPrompt,
  buildRetryFixPrompt,
} from './prompts.js';

/**
 * 严格兼容 OpenAI Structured Outputs（json_schema strict）的生成输出 Schema：
 * 所有字段均必填，不使用 .optional() / .default()，可空字段使用 .nullable()
 */
const StrictDealDraftSchema = z.object({
  category: CategorySchema,
  title: z.string(),
  positioning: DealPositioningSchema,
  durationMinutes: z.number().int(),
  retailPrice: z.number(),
  discountPrice: z.number(),
  steps: z.array(
    z.object({
      name: z.string(),
      minutes: z.number().int().nullable(),
    }),
  ),
  visualSellingPoints: z.array(z.string()),
  benchmarkSource: PriceBenchmarkSourceSchema.nullable(),
  benchmarkPrice: z.number().nullable(),
  benchmarkNote: z.string(),
});

const StrictPlanGenerationOutputSchema = z.object({
  deals: z.array(StrictDealDraftSchema),
  differentiationStrategy: z.array(z.string()),
});

export interface PlanGenerationOutput {
  deals: DealDraft[];
  differentiationStrategy: string[];
}

function mapStrictOutputToDraft(
  data: z.infer<typeof StrictPlanGenerationOutputSchema>,
): PlanGenerationOutput {
  return {
    deals: data.deals.map((d) => ({
      category: d.category,
      title: d.title.trim(),
      positioning: d.positioning,
      durationMinutes: Math.max(1, Math.round(d.durationMinutes)),
      retailPrice: Math.max(1, Math.round(d.retailPrice)),
      discountPrice: Math.max(1, Math.round(d.discountPrice)),
      steps: d.steps.map((s) => ({
        name: s.name.trim(),
        minutes: typeof s.minutes === 'number' && s.minutes > 0 ? Math.round(s.minutes) : null,
      })),
      visualSellingPoints: d.visualSellingPoints.map((v) => v.trim()).filter(Boolean),
      benchmarkSource: d.benchmarkSource ?? undefined,
      benchmarkPrice:
        typeof d.benchmarkPrice === 'number' && d.benchmarkPrice > 0 ? d.benchmarkPrice : null,
      benchmarkNote: d.benchmarkNote.trim() || undefined,
    })),
    differentiationStrategy: data.differentiationStrategy.map((s) => s.trim()).filter(Boolean),
  };
}

export async function generatePlanDraft(input: {
  config: AppConfig;
  storeInfo: StoreInfo;
  districtInfo: DistrictInfo;
  params: PlanParams;
  competitors: CompetitorDeal[];
  previousDeals?: Deal[];
  validationErrors?: ValidationIssue[];
}): Promise<{ draft: PlanGenerationOutput; mode: 'json_schema' | 'json_fallback' }> {
  const basePrompt = buildGeneratePlanUserPrompt({
    storeInfo: input.storeInfo,
    districtInfo: input.districtInfo,
    params: input.params,
    competitors: input.competitors,
    cityBenchmarks: input.config.cityBenchmarks,
  });

  const userContent =
    input.previousDeals && input.validationErrors && input.validationErrors.length > 0
      ? `${basePrompt}\n\n${buildRetryFixPrompt(input.previousDeals, input.validationErrors)}`
      : basePrompt;

  const { data, mode } = await callStructuredLLM({
    config: input.config,
    model: input.config.textModel,
    schemaName: 'meituan_plan_generation',
    schema: StrictPlanGenerationOutputSchema,
    systemPrompt: PLAN_SYSTEM_PROMPT,
    userContent,
    temperature: input.validationErrors?.length ? 0.15 : 0.35,
  });

  return { draft: mapStrictOutputToDraft(data), mode };
}

export async function refinePlanDraft(input: {
  config: AppConfig;
  storeInfo: StoreInfo;
  deals: Deal[];
  differentiationStrategy: string[];
  instruction: string;
}): Promise<{ draft: PlanGenerationOutput; mode: 'json_schema' | 'json_fallback' }> {
  const userContent = buildRefinePlanUserPrompt({
    deals: input.deals,
    differentiationStrategy: input.differentiationStrategy,
    instruction: input.instruction,
    storeInfo: input.storeInfo,
  });

  const { data, mode } = await callStructuredLLM({
    config: input.config,
    model: input.config.textModel,
    schemaName: 'meituan_plan_refine',
    schema: StrictPlanGenerationOutputSchema,
    systemPrompt: PLAN_SYSTEM_PROMPT,
    userContent,
    temperature: 0.2,
  });

  return { draft: mapStrictOutputToDraft(data), mode };
}

export type { DealDraft };
