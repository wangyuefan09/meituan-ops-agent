import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import { z, type ZodTypeAny } from 'zod';
import type { AppConfig } from '../shared/schema.js';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface StructuredCallOptions<TSchema extends ZodTypeAny> {
  config: AppConfig;
  model: string;
  schemaName: string;
  schema: TSchema;
  systemPrompt: string;
  userContent: string | ChatContentPart[];
  temperature?: number;
  signal?: AbortSignal;
}

export interface ConnectionTestResult {
  text: { ok: boolean; latencyMs: number; message: string };
  vision: { ok: boolean; latencyMs: number; message: string };
  structured: { ok: boolean; mode: 'json_schema' | 'json_fallback' | 'failed'; latencyMs: number; message: string };
}

export function createOpenAIClient(config: AppConfig): OpenAI {
  if (!config.apiKey.trim()) {
    throw new Error('未配置 API Key，请先点击右上角「模型与配置」填写接口信息');
  }
  return new OpenAI({
    apiKey: config.apiKey.trim(),
    baseURL: config.baseURL.trim() || 'https://api.openai.com/v1',
    timeout: 90_000,
    maxRetries: 1,
  });
}

/** 从模型返回文本中提取 JSON 字符串（兼容 ```json 代码块包裹） */
export function extractJsonString(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * OpenAI 兼容结构化输出封装：
 * 1. 优先使用 `response_format: json_schema`
 * 2. 中转站或模型不支持时，自动降级为 `json_object` / 提示词约束 + Zod 校验
 */
export async function callStructuredLLM<TSchema extends ZodTypeAny>(
  options: StructuredCallOptions<TSchema>,
): Promise<{ data: z.infer<TSchema>; mode: 'json_schema' | 'json_fallback' }> {
  const client = createOpenAIClient(options.config);
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.userContent as OpenAI.Chat.Completions.ChatCompletionUserMessageParam['content'] },
  ];

  // 方案 A：原生 json_schema 结构化输出
  const reqOpts = options.signal ? { signal: options.signal } : undefined;
  try {
    const response = await client.chat.completions.create(
      {
        model: options.model,
        messages,
        temperature: options.temperature ?? 0.3,
        response_format: zodResponseFormat(options.schema, options.schemaName),
      },
      reqOpts,
    );
    const content = response.choices[0]?.message?.content ?? '';
    const parsed = options.schema.parse(JSON.parse(extractJsonString(content)));
    return { data: parsed, mode: 'json_schema' };
  } catch (primaryErr) {
    if (options.signal?.aborted) {
      throw primaryErr;
    }
    // 方案 B：自动降级为 JSON 模式 + 严格提示词 + Zod 解析
    const fallbackMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content: `${options.systemPrompt}\n\n重要要求：必须且仅输出合法的 JSON 对象，不要包含 Markdown 代码块之外的任何解释文字。`,
      },
      { role: 'user', content: options.userContent as OpenAI.Chat.Completions.ChatCompletionUserMessageParam['content'] },
    ];

    let content = '';
    try {
      const response = await client.chat.completions.create(
        {
          model: options.model,
          messages: fallbackMessages,
          temperature: options.temperature ?? 0.2,
          response_format: { type: 'json_object' },
        },
        reqOpts,
      );
      content = response.choices[0]?.message?.content ?? '';
    } catch (jsonModeErr) {
      if (options.signal?.aborted) {
        throw jsonModeErr;
      }
      // 某些中转站连 json_object 也不支持，回退到纯文本 JSON 约束
      const response = await client.chat.completions.create(
        {
          model: options.model,
          messages: fallbackMessages,
          temperature: options.temperature ?? 0.2,
        },
        reqOpts,
      );
      content = response.choices[0]?.message?.content ?? '';
    }

    try {
      const parsed = options.schema.parse(JSON.parse(extractJsonString(content)));
      return { data: parsed, mode: 'json_fallback' };
    } catch (fallbackErr) {
      const msgPrimary = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      const msgFallback = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      throw new Error(`结构化输出解析失败（主模式: ${msgPrimary}；降级模式: ${msgFallback}）`);
    }
  }
}

// 16x16 像素白色 RGB PNG（已通过 PNG CRC32 与 ffmpeg 解码校验），用于测试视觉接口连通性
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGP4TyJgGNUwqmH4agAAr639H708R/EAAAAASUVORK5CYII=';

/** 配置页「测试连接」：分别检测文本、识图、结构化输出三项能力 */
export async function testModelConnection(config: AppConfig): Promise<ConnectionTestResult> {
  const client = createOpenAIClient(config);

  const testText = async () => {
    const start = Date.now();
    try {
      const res = await client.chat.completions.create({
        model: config.textModel,
        messages: [{ role: 'user', content: '回复 OK 两字即可' }],
        max_tokens: 16,
      });
      const reply = res.choices[0]?.message?.content?.trim() ?? '';
      return { ok: reply.length > 0, latencyMs: Date.now() - start, message: `连通正常（${reply.slice(0, 20)}）` };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const testVision = async () => {
    const start = Date.now();
    try {
      const res = await client.chat.completions.create({
        model: config.visionModel,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '这是一张测试图片，请回复「收到」' },
              { type: 'image_url', image_url: { url: TINY_PNG_DATA_URL, detail: 'low' } },
            ],
          },
        ],
        max_tokens: 16,
      });
      const reply = res.choices[0]?.message?.content?.trim() ?? '';
      return { ok: reply.length > 0, latencyMs: Date.now() - start, message: `识图可用（${reply.slice(0, 20)}）` };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const testStructured = async () => {
    const start = Date.now();
    const PingSchema = z.object({ ok: z.boolean(), note: z.string() });
    try {
      const { mode } = await callStructuredLLM({
        config,
        model: config.textModel,
        schemaName: 'ping_test',
        schema: PingSchema,
        systemPrompt: '你是连接测试助手，请返回 JSON: {"ok": true, "note": "ready"}',
        userContent: '执行连接测试',
      });
      return {
        ok: true,
        mode,
        latencyMs: Date.now() - start,
        message: mode === 'json_schema' ? '原生 json_schema 支持' : '已自动降级为 JSON 兼容模式',
      };
    } catch (err) {
      return {
        ok: false,
        mode: 'failed' as const,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const [text, vision, structured] = await Promise.all([testText(), testVision(), testStructured()]);
  return { text, vision, structured };
}
