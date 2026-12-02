import { z } from 'zod';
import { extractKeyFramesFromVideo } from '../media/frames.js';
import {
  deduplicateCompetitorDeals,
  isLikelySameShop,
} from '../shared/competitor.js';
import {
  CategorySchema,
  type AppConfig,
  type CompetitorDeal,
  type ExtractProgressEvent,
  type MerchantServiceItem,
} from '../shared/schema.js';
import { callStructuredLLM, type ChatContentPart } from './llm.js';
import {
  EXTRACT_COMPETITORS_SYSTEM_PROMPT,
  EXTRACT_SERVICES_SYSTEM_PROMPT,
} from './prompts.js';

/**
 * 严格兼容 OpenAI Structured Outputs（json_schema strict）的专用 Schema：
 * 所有字段均必填，不使用 .optional() / .default()，可空字段一律使用 .nullable()
 */
const StrictCompetitorDealSchema = z.object({
  shopName: z.string(),
  dealTitle: z.string(),
  category: CategorySchema,
  durationMinutes: z.number().int().nullable(),
  retailPrice: z.number().nullable(),
  groupPrice: z.number().nullable(),
  discountPrice: z.number().nullable(),
  steps: z.array(z.string()),
  salesVolume: z.string(),
  note: z.string(),
});

const CompetitorExtractOutputSchema = z.object({
  deals: z.array(StrictCompetitorDealSchema),
});

const StrictMerchantServiceSchema = z.object({
  name: z.string(),
  category: CategorySchema.nullable(),
  durationMinutes: z.number().int().nullable(),
  price: z.number().nullable(),
  note: z.string(),
});

const MerchantServiceExtractOutputSchema = z.object({
  services: z.array(StrictMerchantServiceSchema),
});

function buildImageContentParts(
  promptText: string,
  imageDataUrls: string[],
  detail: 'auto' | 'low' | 'high' = 'auto',
): ChatContentPart[] {
  const parts: ChatContentPart[] = [{ type: 'text', text: promptText }];
  for (const url of imageDataUrls) {
    parts.push({
      type: 'image_url',
      image_url: { url, detail },
    });
  }
  return parts;
}

export { deduplicateCompetitorDeals, isLikelySameShop };

/**
 * 归一同一门店的不同简称：
 * - assumeSingleShop=true（单段录屏场景）：默认录屏滑的是同一家店，统一归并到最完整有效店名
 * - assumeSingleShop=false（多图场景）：将疑似同店简称归并到更完整的店名
 */
export function normalizeShopNames(
  deals: CompetitorDeal[],
  assumeSingleShop = false,
): CompetitorDeal[] {
  if (deals.length <= 1) return deals;

  const validNames = Array.from(
    new Set(deals.map((d) => d.shopName.trim()).filter((n) => n && n !== '未命名竞品门店')),
  ).sort((a, b) => b.length - a.length);

  if (validNames.length === 0) return deals;

  if (assumeSingleShop) {
    const primaryName = validNames[0]!;
    return deals.map((d) => ({
      ...d,
      shopName: primaryName,
    }));
  }

  // 多图模式：按最完整店名作为规范名，合并简称
  const canonicals: string[] = [];
  const mapping = new Map<string, string>();

  for (const name of validNames) {
    const matched = canonicals.find((c) => isLikelySameShop(c, name));
    if (matched) {
      mapping.set(name, matched);
    } else {
      canonicals.push(name);
      mapping.set(name, name);
    }
  }

  return deals.map((d) => {
    const raw = d.shopName.trim();
    const mapped = mapping.get(raw) ?? (raw || canonicals[0] || '未命名竞品门店');
    return { ...d, shopName: mapped };
  });
}

function toPositiveOrNull(val: number | null): number | null {
  return typeof val === 'number' && val > 0 ? val : null;
}

/** 限制最大并发数执行异步任务 */
async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      if (signal?.aborted) {
        throw new Error('已取消识别任务');
      }
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

export interface ExtractCompetitorOptions {
  batchSize?: number;
  concurrency?: number;
  assumeSingleShop?: boolean;
  progressStart?: number;
  progressEnd?: number;
  onProgress?: (event: ExtractProgressEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

/**
 * 识图提取竞品团单（分批并发调用多模态模型，随后统一门店全称并模糊去重）
 */
export async function extractCompetitorsFromImages(
  imageDataUrls: string[],
  config: AppConfig,
  options: ExtractCompetitorOptions = {},
): Promise<{ deals: CompetitorDeal[]; mode: 'json_schema' | 'json_fallback'; batchCount: number }> {
  if (imageDataUrls.length === 0) {
    return { deals: [], mode: 'json_schema', batchCount: 0 };
  }

  const emit = async (evt: ExtractProgressEvent) => {
    if (options.signal?.aborted) return;
    await options.onProgress?.(evt);
  };

  const batchSize = options.batchSize ?? 4;
  const concurrency = options.concurrency ?? 4;
  const progressStart = options.progressStart ?? 20;
  const progressEnd = options.progressEnd ?? 92;
  const batches: string[][] = [];
  for (let i = 0; i < imageDataUrls.length; i += batchSize) {
    batches.push(imageDataUrls.slice(i, i + batchSize));
  }

  const effectiveConcurrency = Math.min(concurrency, batches.length);
  await emit({
    step: 'vision',
    status: 'running',
    progress: progressStart,
    title: `视觉模型并发识图中（0/${batches.length} 批）`,
    message: `共 ${imageDataUrls.length} 张画面，拆分为 ${batches.length} 批并发识别（每批最多 ${batchSize} 张，并发 ${effectiveConcurrency}）`,
  });

  const totalStart = Date.now();
  let completedBatches = 0;

  const batchResults = await runWithConcurrency(
    batches,
    concurrency,
    async (batch, idx) => {
      const batchStart = Date.now();
      const { data, mode } = await callStructuredLLM({
        config,
        model: config.visionModel,
        schemaName: 'competitor_deals_extract',
        schema: CompetitorExtractOutputSchema,
        systemPrompt: EXTRACT_COMPETITORS_SYSTEM_PROMPT,
        userContent: buildImageContentParts(
          `请提取这 ${batch.length} 张美团竞品截图/视频帧中的所有完整团单信息（第 ${idx + 1}/${batches.length} 批）。`,
          batch,
          'auto',
        ),
        temperature: 0.1,
        signal: options.signal,
      });

      const elapsedSec = ((Date.now() - batchStart) / 1000).toFixed(1);
      completedBatches += 1;
      const pct = Math.round(
        progressStart + ((progressEnd - progressStart) * completedBatches) / batches.length,
      );

      const previewTitles = data.deals
        .map((d) => d.dealTitle.trim())
        .filter(Boolean)
        .slice(0, 2);
      const previewText =
        previewTitles.length > 0
          ? `含：${previewTitles.join('、')}${data.deals.length > 2 ? ' 等' : ''}`
          : '本批未检测到完整团单';
      const modeTag = mode === 'json_fallback' ? ' · JSON 兼容模式' : '';

      console.log(
        `[竞品识图] 第 ${idx + 1}/${batches.length} 批（${batch.length}张）完成，耗时 ${elapsedSec}s，提取 ${data.deals.length} 条（${mode}）`,
      );

      await emit({
        step: 'vision',
        status: 'running',
        progress: pct,
        title: `视觉模型并发识图中（${completedBatches}/${batches.length} 批）`,
        message: `第 ${idx + 1}/${batches.length} 批（${batch.length}张）完成，耗时 ${elapsedSec}s，提取 ${data.deals.length} 条${modeTag}`,
        detail: previewText,
      });

      return { deals: data.deals, mode };
    },
    options.signal,
  );

  const collected: CompetitorDeal[] = [];
  let lastMode: 'json_schema' | 'json_fallback' = 'json_schema';

  for (const res of batchResults) {
    lastMode = res.mode;
    for (const raw of res.deals) {
      if (!raw.dealTitle.trim()) continue;
      collected.push({
        shopName: raw.shopName.trim() || '未命名竞品门店',
        dealTitle: raw.dealTitle.trim(),
        category: raw.category,
        durationMinutes: toPositiveOrNull(raw.durationMinutes),
        retailPrice: toPositiveOrNull(raw.retailPrice),
        groupPrice: toPositiveOrNull(raw.groupPrice),
        discountPrice: toPositiveOrNull(raw.discountPrice),
        steps: raw.steps.map((s) => s.trim()).filter(Boolean),
        salesVolume: raw.salesVolume.trim(),
        note: raw.note.trim(),
      });
    }
  }

  await emit({
    step: 'merge',
    status: 'running',
    progress: 95,
    title: '正在归一门店全称并去重合并...',
    message: `全部 ${batches.length} 批识图完成，共提取 ${collected.length} 条原始记录，开始门店归一与模糊去重`,
  });

  const normalized = normalizeShopNames(collected, Boolean(options.assumeSingleShop));
  const deduped = deduplicateCompetitorDeals(normalized);
  const shopCount = new Set(deduped.map((d) => d.shopName)).size;
  const totalSec = ((Date.now() - totalStart) / 1000).toFixed(1);

  console.log(
    `[竞品识图] 全部 ${batches.length} 批并发完成，总耗时 ${totalSec}s，去重后 ${deduped.length} 条`,
  );

  await emit({
    step: 'merge',
    status: 'done',
    progress: 98,
    title: '去重合并完成',
    message: `去重合并完成：${collected.length} 条 → ${deduped.length} 条（涉及 ${shopCount} 家门店，识图耗时 ${totalSec}s）`,
  });

  return {
    deals: deduped,
    mode: lastMode,
    batchCount: batches.length,
  };
}

/** 从录屏视频抽帧并识图提取竞品团单（单段录屏默认归属同一门店并归一全称） */
export async function extractCompetitorsFromVideo(
  videoPath: string,
  config: AppConfig,
  options: {
    onProgress?: (event: ExtractProgressEvent) => void | Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<{
  deals: CompetitorDeal[];
  frameCount: number;
  batchCount: number;
  mode: 'json_schema' | 'json_fallback';
}> {
  const emit = async (evt: ExtractProgressEvent) => {
    if (options.signal?.aborted) return;
    await options.onProgress?.(evt);
  };

  await emit({
    step: 'frames',
    status: 'running',
    progress: 10,
    title: '正在从录屏抽帧去重...',
    message: '调用 ffmpeg 按 0.6 fps 抽帧并自动剔除静止重复画面',
  });

  const frameStart = Date.now();
  const { frames, rawFrameCount } = await extractKeyFramesFromVideo(videoPath, {
    signal: options.signal,
  });
  const frameSec = ((Date.now() - frameStart) / 1000).toFixed(1);

  console.log(
    `[录屏抽帧] 去重采样得到 ${frames.length} 帧（原始去重 ${rawFrameCount} 帧），耗时 ${frameSec}s`,
  );

  if (frames.length === 0) {
    await emit({
      step: 'frames',
      status: 'warning',
      progress: 100,
      title: '未抽取到有效视频帧',
      message: `ffmpeg 抽帧耗时 ${frameSec}s，但未检测到有效画面`,
    });
    return { deals: [], frameCount: 0, batchCount: 0, mode: 'json_schema' };
  }

  const sampleDesc =
    rawFrameCount > frames.length
      ? `去重后 ${rawFrameCount} 帧，均匀采样保留 ${frames.length} 帧`
      : `去重保留 ${frames.length} 帧`;
  await emit({
    step: 'frames',
    status: 'done',
    progress: 25,
    title: '录屏抽帧完成，准备并发识图...',
    message: `ffmpeg 抽帧完成：${sampleDesc}（耗时 ${frameSec}s）`,
  });

  const result = await extractCompetitorsFromImages(
    frames.map((f) => f.dataUrl),
    config,
    {
      assumeSingleShop: true,
      progressStart: 25,
      progressEnd: 92,
      onProgress: options.onProgress,
      signal: options.signal,
    },
  );
  return {
    deals: result.deals,
    frameCount: frames.length,
    batchCount: result.batchCount,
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

  const seen = new Set<string>();
  const unique: MerchantServiceItem[] = [];
  for (const item of data.services) {
    const key = item.name.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push({
      name: key,
      category: item.category ?? undefined,
      durationMinutes: toPositiveOrNull(item.durationMinutes),
      price: toPositiveOrNull(item.price),
      note: item.note.trim() || undefined,
    });
  }

  return { services: unique, mode };
}
