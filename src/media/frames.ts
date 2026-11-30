import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { TMP_DIR, ensureDataDirs } from '../store/store.js';

const execFileAsync = promisify(execFile);

export interface ExtractFramesOptions {
  /** 每秒抽取帧数，默认 1 */
  fps?: number;
  /** 最大保留帧数，避免超长录屏消耗过多 Token，默认 20 */
  maxFrames?: number;
}

export interface ExtractedFrame {
  filename: string;
  dataUrl: string;
  sizeBytes: number;
}

/**
 * 使用本机 ffmpeg 从竞品录屏抽帧并去重：
 * - `fps=1` 每秒抽 1 帧
 * - `mpdecimate` 自动去除静止或高度相似帧
 * - 输出高清晰度 JPEG 并转为 base64 dataUrl 供多模态识图使用
 */
export async function extractKeyFramesFromVideo(
  videoPath: string,
  options: ExtractFramesOptions = {},
): Promise<ExtractedFrame[]> {
  ensureDataDirs();
  const fps = options.fps ?? 1;
  const maxFrames = options.maxFrames ?? 20;
  const jobDir = join(TMP_DIR, `frames_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(jobDir, { recursive: true });

  const outPattern = join(jobDir, 'frame_%04d.jpg');

  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      videoPath,
      '-vf',
      `fps=${fps},mpdecimate=hi=768:lo=320:frac=0.33,scale='min(1080,iw)':-2`,
      '-vsync',
      'vfr',
      '-q:v',
      '3',
      outPattern,
    ]);

    const files = readdirSync(jobDir)
      .filter((f) => f.endsWith('.jpg'))
      .sort()
      .slice(0, maxFrames);

    return files.map((filename) => {
      const buf = readFileSync(join(jobDir, filename));
      return {
        filename,
        sizeBytes: buf.length,
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
      };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`ffmpeg 视频抽帧失败（请确认本机已安装 ffmpeg）：${message}`);
  } finally {
    if (existsSync(jobDir)) {
      rmSync(jobDir, { recursive: true, force: true });
    }
  }
}
