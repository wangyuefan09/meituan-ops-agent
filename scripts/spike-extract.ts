/**
 * 任务 0：识图准确率摸底脚手架
 * 用法：
 *   pnpm spike:extract ./path/to/screenshot1.png ./path/to/screenshot2.jpg
 *   pnpm spike:extract ./path/to/recording.mp4
 * 可选环境变量覆盖测试不同候选模型：
 *   VISION_MODEL=qwen-vl-max pnpm spike:extract ./sample.png
 */
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  extractCompetitorsFromImages,
  extractCompetitorsFromVideo,
} from '../src/pipeline/extract.js';
import { readConfig } from '../src/store/store.js';

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v']);
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

async function main() {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) {
    console.log('用法: pnpm spike:extract <竞品截图或录屏路径...>');
    console.log('示例: VISION_MODEL=gpt-4o pnpm spike:extract ./docs/sample-plan-01.jpg');
    process.exit(0);
  }

  const config = readConfig();
  if (process.env.VISION_MODEL) {
    config.visionModel = process.env.VISION_MODEL;
  }
  if (!config.apiKey) {
    console.error('请先在 config.json 中配置 baseURL 与 apiKey 后再运行识图摸底脚本。');
    process.exit(1);
  }

  console.log(`[摸底测试] baseURL=${config.baseURL}, visionModel=${config.visionModel}`);
  const start = Date.now();

  const imageDataUrls: string[] = [];
  const videoPaths: string[] = [];

  for (const rawPath of inputs) {
    const absPath = resolve(rawPath);
    const ext = extname(absPath).toLowerCase();
    if (VIDEO_EXTS.has(ext)) {
      videoPaths.push(absPath);
    } else {
      const mime = IMAGE_MIME[ext] ?? 'image/jpeg';
      const base64 = readFileSync(absPath).toString('base64');
      imageDataUrls.push(`data:${mime};base64,${base64}`);
    }
  }

  const allDeals = [];

  if (imageDataUrls.length > 0) {
    const res = await extractCompetitorsFromImages(imageDataUrls, config);
    console.log(
      `[图片识图] 图片数=${imageDataUrls.length}, 批次数=${res.batchCount}, 模式=${res.mode}, 提取团单=${res.deals.length}`,
    );
    allDeals.push(...res.deals);
  }

  for (const vp of videoPaths) {
    const res = await extractCompetitorsFromVideo(vp, config);
    console.log(
      `[视频识图] 文件=${vp}, 抽帧去重=${res.frameCount}帧, 模式=${res.mode}, 提取团单=${res.deals.length}`,
    );
    allDeals.push(...res.deals);
  }

  console.log(`\n总耗时: ${((Date.now() - start) / 1000).toFixed(2)}s，共提取 ${allDeals.length} 条竞品团单：`);
  console.log(JSON.stringify(allDeals, null, 2));
}

main().catch((err) => {
  console.error('[摸底测试失败]', err);
  process.exit(1);
});
