import { z } from 'zod';
import {
  DealDraftSchema,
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

const PlanGenerationOutputSchema = z.object({
  deals: z.array(DealDraftSchema).min(1),
  differentiationStrategy: z.array(z.string()).default([]),
});

export type PlanGenerationOutput = z.infer<typeof PlanGenerationOutputSchema>;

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
    schema: PlanGenerationOutputSchema,
    systemPrompt: PLAN_SYSTEM_PROMPT,
    userContent,
    temperature: input.validationErrors?.length ? 0.15 : 0.35,
  });

  return { draft: data, mode };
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
    schema: PlanGenerationOutputSchema,
    systemPrompt: PLAN_SYSTEM_PROMPT,
    userContent,
    temperature: 0.2,
  });

  return { draft: data, mode };
}

export type { DealDraft };
