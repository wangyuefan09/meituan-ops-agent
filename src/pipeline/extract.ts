import { z } from 'zod';
import { extractKeyFramesFromVideo } from '../media/frames.js';
import {
  CompetitorDealSchema,
  MerchantServiceItemSchema,
  type AppConfig,
  type CompetitorDeal,
  type MerchantServiceItem,
} from '../shared/schema.js';
import { callStructuredLLM, type ChatContentPart } from './llm.js';
import {
  EXTRACT_COMPETITORS_SYSTEM_PROMPT,
  EXTRACT_SERVICES_SYSTEM_PROMPT,
} from './prompts.js';

const CompetitorExtractOutputSchema = z.object({
  deals: z.array(CompetitorDealSchema),
});

const MerchantServiceExtractOutputSchema = z.object({
  services: z.array(MerchantServiceItemSchema),
});

function buildImageContentParts(promptText: string, imageDataUrls: string[]): ChatContentPart[] {
  const parts: ChatContentPart[] = [{ type: 'text', text: promptText }];
  for (const url of imageDataUrls) {
    parts.push({
      type: 'image_url',
      image_url: { url, detail: 'high' },
    });
  }
  return parts;
}

/** 按店名 + 团单名去重合并多个切片/帧中识别出的竞品团单 */
export function deduplicateCompetitorDeals(deals: CompetitorDeal[]): CompetitorDeal[] {
  const map = new Map<string, CompetitorDeal>();

  for (const deal of deals) {
    const key = `${deal.shopName.trim().toLowerCase()}::${deal.dealTitle.trim().toLowerCase()}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...deal,
        id: deal.id ?? `comp-${map.size + 1}`,
      });
    } else {
      map.set(key, {
        ...existing,
        durationMinutes: existing.durationMinutes ?? deal.durationMinutes,
        retailPrice: existing.retailPrice ?? deal.retailPrice,
        groupPrice: existing.groupPrice ?? deal.groupPrice,
        discountPrice: existing.discountPrice ?? deal.discountPrice,
        salesVolume: existing.salesVolume || deal.salesVolume,
        steps: Array.from(new Set([...existing.steps, ...deal.steps])),
        note: existing.note || deal.note,
      });
    }
  }

  return Array.from(map.values());
}

/**
 * 识图提取竞品团单（支持多张切片，分批送入多模态模型避免单次图片过多）
 */
export async function extractCompetitorsFromImages(
  imageDataUrls: string[],
  config: AppConfig,
  batchSize = 4,
): Promise<{ deals: CompetitorDeal[]; mode: 'json_schema' | 'json_fallback'; batchCount: number }> {
  if (imageDataUrls.length === 0) {
    return { deals: [], mode: 'json_schema', batchCount: 0 };
  }

  const collected: CompetitorDeal[] = [];
  let lastMode: 'json_schema' | 'json_fallback' = 'json_schema';
  let batchCount = 0;

  for (let i = 0; i < imageDataUrls.length; i += batchSize) {
    batchCount += 1;
    const batch = imageDataUrls.slice(i, i + batchSize);
    const { data, mode } = await callStructuredLLM({
      config,
      model: config.visionModel,
      schemaName: 'competitor_deals_extract',
      schema: CompetitorExtractOutputSchema,
      systemPrompt: EXTRACT_COMPETITORS_SYSTEM_PROMPT,
      userContent: buildImageContentParts(
        `请提取这 ${batch.length} 张美团竞品截图/视频帧中的所有团单信息（第 ${batchCount} 批）。`,
        batch,
      ),
      temperature: 0.1,
    });
    lastMode = mode;
    collected.push(...data.deals);
  }

  return {
    deals: deduplicateCompetitorDeals(collected),
    mode: lastMode,
    batchCount,
  };
}

/** 从录屏视频抽帧并识图提取竞品团单 */
export async function extractCompetitorsFromVideo(
  videoPath: string,
  config: AppConfig,
): Promise<{
  deals: CompetitorDeal[];
  frameCount: number;
  mode: 'json_schema' | 'json_fallback';
}> {
  const frames = await extractKeyFramesFromVideo(videoPath);
  if (frames.length === 0) {
    return { deals: [], frameCount: 0, mode: 'json_schema' };
  }

  const result = await extractCompetitorsFromImages(
    frames.map((f) => f.dataUrl),
    config,
  );
  return {
    deals: result.deals,
    frameCount: frames.length,
    mode: result.mode,
  };
}

/** 从商家价目表拍照中识图提取现有服务项目池 */
export async function extractMerchantServicesFromImages(
  imageDataUrls: string[],
  config: AppConfig,
): Promise<{ services: MerchantServiceItem[]; mode: 'json_schema' | 'json_fallback' }> {
  if (imageDataUrls.length === 0) {
    return { services: [], mode: 'json_schema' };
  }

  const { data, mode } = await callStructuredLLM({
    config,
    model: config.visionModel,
    schemaName: 'merchant_services_extract',
    schema: MerchantServiceExtractOutputSchema,
    systemPrompt: EXTRACT_SERVICES_SYSTEM_PROMPT,
    userContent: buildImageContentParts(
      `请识别这 ${imageDataUrls.length} 张商家价目表/项目单图片，提取所有现有服务项目。`,
      imageDataUrls,
    ),
    temperature: 0.1,
  });

  // 按名称去重
  const seen = new Set<string>();
  const unique = data.services.filter((item) => {
    const key = item.name.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { services: unique, mode };
}
