import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TMP_DIR, ensureDataDirs } from '../store/store.js';

const execFileAsync = promisify(execFile);

export interface ExtractFramesOptions {
  /** 每秒抽取帧数，默认 0.6（约每 1.67 秒 1 帧，减少滑动列表的大量重叠帧） */
  fps?: number;
  /** 最大保留帧数，默认 12 帧（3 批并发识图，兼顾完整度与速度） */
  maxFrames?: number;
  /** 最大输出宽度，默认 720px（保证美团小字清晰的同时显著减少视觉 Token 与传输耗时） */
  maxWidth?: number;
  /** 可选取消信号，前端取消时中止 ffmpeg 子进程 */
  signal?: AbortSignal;
}

export interface ExtractedFrame {
  filename: string;
  dataUrl: string;
  sizeBytes: number;
}

export interface ExtractFramesResult {
  frames: ExtractedFrame[];
  rawFrameCount: number;
}

/**
 * 使用本机 ffmpeg 从竞品录屏抽帧并去重：
 * - `fps=0.6` 约每 1.67 秒抽 1 帧
 * - `mpdecimate` 自动去除静止或高度相似帧
 * - 缩放到最大 720px 宽并输出 JPEG
 */
export async function extractKeyFramesFromVideo(
  videoPath: string,
  options: ExtractFramesOptions = {},
): Promise<ExtractFramesResult> {
  ensureDataDirs();
  const fps = options.fps ?? 0.6;
  const maxFrames = options.maxFrames ?? 12;
  const maxWidth = options.maxWidth ?? 720;
  const jobDir = join(TMP_DIR, `frames_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(jobDir, { recursive: true });

  const outPattern = join(jobDir, 'frame_%04d.jpg');

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        videoPath,
        '-vf',
        `fps=${fps},mpdecimate=hi=768:lo=320:frac=0.33,scale='min(${maxWidth},iw)':-2`,
        '-fps_mode',
        'vfr',
        '-q:v',
        '5',
        outPattern,
      ],
      { signal: options.signal },
    );

    const allFiles = readdirSync(jobDir)
      .filter((f) => f.endsWith('.jpg'))
      .sort();

    // 若抽帧总数超过上限，均匀采样保留首尾与中间帧（避免只截断前半段导致漏掉底部团单）
    const selectedFiles =
      allFiles.length <= maxFrames
        ? allFiles
        : Array.from({ length: maxFrames }, (_, i) => {
            const idx = Math.round((i * (allFiles.length - 1)) / (maxFrames - 1));
            return allFiles[idx]!;
          });

    const frames = selectedFiles.map((filename) => {
      const buf = readFileSync(join(jobDir, filename));
      return {
        filename,
        sizeBytes: buf.length,
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
      };
    });

    return {
      frames,
      rawFrameCount: allFiles.length,
    };
  } catch (err) {
    if (options.signal?.aborted) {
      throw new Error('已取消录屏抽帧');
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`ffmpeg 视频抽帧失败（请确认本机已安装 ffmpeg）：${message}`);
  } finally {
    if (existsSync(jobDir)) {
      rmSync(jobDir, { recursive: true, force: true });
    }
  }
}
