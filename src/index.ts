import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { extname, join } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { exportPlanToExcelBuffer } from './excel/exporter.js';
import {
  extractCompetitorsFromImages,
  extractCompetitorsFromVideo,
  extractMerchantServicesFromImages,
} from './pipeline/extract.js';
import { testModelConnection } from './pipeline/llm.js';
import { runGeneratePipeline, runRefinePipeline } from './pipeline/runner.js';
import { validatePlan } from './pipeline/validate.js';
import {
  CompetitorDealSchema,
  DealDraftSchema,
  DistrictInfoSchema,
  PlanParamsSchema,
  PlanSchema,
  StoreInfoSchema,
  computeDealDerived,
  formatStoreHeader,
  type Plan,
} from './shared/schema.js';
import {
  TMP_DIR,
  ensureDataDirs,
  getPlan,
  listCompetitorLibraries,
  listPlans,
  loadFixtureJson,
  readConfig,
  saveCompetitorLibrary,
  savePlan,
  toPublicConfig,
  writeConfig,
} from './store/store.js';

ensureDataDirs();

const app = new Hono();

// 局域网访问口令校验中间件
app.use('/api/*', async (c, next) => {
  if (c.req.path === '/api/health') {
    return next();
  }
  const config = readConfig();
  const required = config.accessPasscode.trim();
  if (!required) {
    return next();
  }
  const provided = c.req.header('x-passcode') ?? c.req.query('passcode') ?? '';
  if (provided !== required) {
    return c.json({ error: '访问口令无效或缺失，请在页面右上角输入正确口令' }, 401);
  }
  return next();
});

app.get('/api/health', (c) => {
  const config = readConfig();
  return c.json({
    ok: true,
    requiresPasscode: config.accessPasscode.trim().length > 0,
    hasApiKey: config.apiKey.trim().length > 0,
  });
});

// 配置读写（脱敏，不返回明文 API Key）
app.get('/api/config', (c) => {
  return c.json(toPublicConfig(readConfig()));
});

app.put('/api/config', async (c) => {
  const body = await c.req.json();
  const updated = writeConfig(body);
  return c.json(toPublicConfig(updated));
});

app.post('/api/config/test', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const current = readConfig();
  const merged = {
    ...current,
    ...(body?.baseURL ? { baseURL: String(body.baseURL) } : {}),
    ...(body?.apiKey ? { apiKey: String(body.apiKey) } : {}),
    ...(body?.textModel ? { textModel: String(body.textModel) } : {}),
    ...(body?.visionModel ? { visionModel: String(body.visionModel) } : {}),
  };
  try {
    const result = await testModelConnection(merged);
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 演示模式样例数据
app.get('/api/demo-fixture', (c) => {
  const fixture = PlanSchema.parse(loadFixtureJson<Plan>('demo-plan.json'));
  return c.json(fixture);
});

// 竞品识图提取（支持切片数组 JSON 或录屏 multipart 上传）
app.post('/api/extract/competitors', async (c) => {
  const config = readConfig();
  const contentType = c.req.header('content-type') ?? '';
  const demoMode = c.req.query('demo') === '1' || !config.apiKey.trim();

  if (demoMode) {
    const fixture = PlanSchema.parse(loadFixtureJson<Plan>('demo-plan.json'));
    return c.json({
      deals: fixture.competitors,
      isDemo: true,
      message: '演示模式：已载入样例商圈竞品数据',
    });
  }

  try {
    if (contentType.includes('multipart/form-data')) {
      const formData = await c.req.formData();
      const file = formData.get('video');
      if (!(file instanceof File)) {
        return c.json({ error: '请上传录屏视频文件（字段名 video）' }, 400);
      }
      const ext = extname(file.name) || '.mp4';
      const tmpPath = join(TMP_DIR, `upload_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);
      const arrayBuf = await file.arrayBuffer();
      writeFileSync(tmpPath, Buffer.from(arrayBuf));
      try {
        const result = await extractCompetitorsFromVideo(tmpPath, config);
        return c.json({ ...result, isDemo: false });
      } finally {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      }
    }

    const body = await c.req.json();
    const parsed = z.object({ images: z.array(z.string().min(1)).min(1) }).parse(body);
    const result = await extractCompetitorsFromImages(parsed.images, config);
    return c.json({ ...result, isDemo: false });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 商家价目表拍照识图提取
app.post('/api/extract/services', async (c) => {
  const config = readConfig();
  const demoMode = c.req.query('demo') === '1' || !config.apiKey.trim();

  if (demoMode) {
    const fixture = PlanSchema.parse(loadFixtureJson<Plan>('demo-plan.json'));
    return c.json({
      services: fixture.storeInfo.merchantServices,
      isDemo: true,
      message: '演示模式：已载入样例商家项目池',
    });
  }

  try {
    const body = await c.req.json();
    const parsed = z.object({ images: z.array(z.string().min(1)).min(1) }).parse(body);
    const result = await extractMerchantServicesFromImages(parsed.images, config);
    return c.json({ ...result, isDemo: false });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 商圈竞品库复用与保存
app.get('/api/competitors', (c) => {
  return c.json({ libraries: listCompetitorLibraries() });
});

app.post('/api/competitors', async (c) => {
  try {
    const body = await c.req.json();
    const parsed = z
      .object({
        city: z.string().default(''),
        districtName: z.string().min(1, '请填写商圈名称'),
        deals: z.array(CompetitorDealSchema),
      })
      .parse(body);
    const saved = saveCompetitorLibrary(parsed);
    return c.json(saved);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 生成货盘方案（SSE 流式推送进度）
const GenerateRequestSchema = z.object({
  storeInfo: StoreInfoSchema,
  districtInfo: DistrictInfoSchema.default({}),
  params: PlanParamsSchema.default({}),
  competitors: z.array(CompetitorDealSchema).default([]),
  demoMode: z.boolean().optional(),
});

app.post('/api/plans/generate', async (c) => {
  const config = readConfig();
  let parsed: z.infer<typeof GenerateRequestSchema>;
  try {
    parsed = GenerateRequestSchema.parse(await c.req.json());
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '请求参数不合法' }, 400);
  }

  return streamSSE(c, async (stream) => {
    const send = async (payload: unknown) => {
      await stream.writeSSE({
        event: 'progress',
        data: JSON.stringify(payload),
      });
    };

    try {
      await runGeneratePipeline({
        config,
        storeInfo: parsed.storeInfo,
        districtInfo: parsed.districtInfo,
        params: { ...config.defaultParams, ...parsed.params },
        competitors: parsed.competitors,
        demoMode: parsed.demoMode,
        onProgress: (evt) => send(evt),
      });
    } catch (err) {
      await send({
        step: 'error',
        status: 'error',
        progress: 100,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
});

// 历史方案读写与卡片手动微调
app.get('/api/plans', (c) => {
  return c.json({ plans: listPlans() });
});

app.get('/api/plans/:id', (c) => {
  const plan = getPlan(c.req.param('id'));
  if (!plan) return c.json({ error: '方案不存在' }, 404);
  return c.json(plan);
});

app.put('/api/plans/:id', async (c) => {
  const existing = getPlan(c.req.param('id'));
  if (!existing) return c.json({ error: '方案不存在' }, 404);

  try {
    const body = await c.req.json();
    const parsed = z
      .object({
        storeInfo: StoreInfoSchema.optional(),
        districtInfo: DistrictInfoSchema.optional(),
        deals: z.array(DealDraftSchema),
        differentiationStrategy: z.array(z.string()).optional(),
      })
      .parse(body);

    const storeInfo = parsed.storeInfo ?? existing.storeInfo;
    const config = readConfig();
    const recomputedDeals = parsed.deals.map((d, idx) =>
      computeDealDerived(d, existing.params.groupPriceDelta, d.id ?? `deal-${idx + 1}`),
    );
    const validation = validatePlan({
      storeInfo,
      params: existing.params,
      competitors: existing.competitors,
      deals: recomputedDeals,
      cityBenchmarks: config.cityBenchmarks,
    });

    const updated = savePlan({
      ...existing,
      storeTitle: formatStoreHeader(storeInfo),
      storeInfo,
      districtInfo: parsed.districtInfo ?? existing.districtInfo,
      deals: recomputedDeals,
      differentiationStrategy: parsed.differentiationStrategy ?? existing.differentiationStrategy,
      validation,
    });
    return c.json(updated);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 一句话修改方案
app.post('/api/plans/:id/refine', async (c) => {
  const existing = getPlan(c.req.param('id'));
  if (!existing) return c.json({ error: '方案不存在' }, 404);

  try {
    const body = await c.req.json();
    const { instruction, demoMode } = z
      .object({
        instruction: z.string().min(1, '请输入修改指令'),
        demoMode: z.boolean().optional(),
      })
      .parse(body);
    const config = readConfig();
    const updated = await runRefinePipeline({
      config,
      plan: existing,
      instruction,
      demoMode,
    });
    return c.json(updated);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// 一键导出 1:1 复刻模板 .xlsx（存在硬校验错误时阻断导出）
app.get('/api/plans/:id/export', async (c) => {
  const plan = getPlan(c.req.param('id'));
  if (!plan) return c.json({ error: '方案不存在' }, 404);

  const config = readConfig();
  const validation = validatePlan({
    storeInfo: plan.storeInfo,
    params: plan.params,
    competitors: plan.competitors,
    deals: plan.deals,
    cityBenchmarks: config.cityBenchmarks,
  });

  if (!validation.valid) {
    return c.json(
      {
        error: '方案存在硬校验错误，请修复后再导出 Excel',
        errors: validation.errors,
      },
      400,
    );
  }

  const buffer = await exportPlanToExcelBuffer(plan);
  const fileName = encodeURIComponent(`${plan.storeTitle}-新店货盘方案.xlsx`);

  return new Response(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename*=UTF-8''${fileName}`,
      'Content-Length': String(buffer.length),
    },
  });
});

// 静态前端资源托管（由 esbuild 构建到 public/）
app.use('/*', serveStatic({ root: './public' }));

function getLanAddresses(): string[] {
  const nets = networkInterfaces();
  const urls: string[] = [];
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(net.address);
      }
    }
  }
  return urls;
}

export { app };

const isMainModule = process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js');

if (isMainModule) {
  const config = readConfig();
  const port = Number(process.env.PORT ?? config.port ?? 3000);

  serve(
    {
      fetch: app.fetch,
      hostname: '0.0.0.0',
      port,
    },
    (info) => {
      console.log(`\n美团足疗/按摩/SPA 新店智能出案工具已启动`);
      console.log(`- 本机访问: http://localhost:${info.port}`);
      for (const ip of getLanAddresses()) {
        console.log(`- 局域网访问: http://${ip}:${info.port}`);
      }
      console.log(
        `- 运行状态: ${config.apiKey.trim() ? `已配置模型 (${config.textModel})` : '未配置 API Key（默认演示模式可用）'} | 访问口令: ${config.accessPasscode.trim() ? '已开启' : '未开启'}\n`,
      );
    },
  );
}
