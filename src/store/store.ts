import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AppConfigSchema,
  CompetitorLibraryRecordSchema,
  PlanSchema,
  type AppConfig,
  type CompetitorDeal,
  type CompetitorLibraryRecord,
  type Plan,
  type PublicConfig,
} from '../shared/schema.js';

const ROOT_DIR = resolve(process.cwd());
export const CONFIG_PATH = join(ROOT_DIR, 'config.json');
export const DATA_DIR = join(ROOT_DIR, 'data');
export const FIXTURES_DIR = join(DATA_DIR, 'fixtures');
export const SAMPLES_DIR = join(DATA_DIR, 'samples');
export const COMPETITORS_DIR = join(DATA_DIR, 'competitors');
export const PLANS_DIR = join(DATA_DIR, 'plans');
export const TMP_DIR = join(DATA_DIR, 'tmp');

export function ensureDataDirs(): void {
  for (const dir of [DATA_DIR, FIXTURES_DIR, SAMPLES_DIR, COMPETITORS_DIR, PLANS_DIR, TMP_DIR]) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function readConfig(): AppConfig {
  ensureDataDirs();
  if (!existsSync(CONFIG_PATH)) {
    return AppConfigSchema.parse({});
  }
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  return AppConfigSchema.parse(raw);
}

export function toPublicConfig(config: AppConfig): PublicConfig {
  const { apiKey, ...rest } = config;
  return {
    ...rest,
    hasApiKey: apiKey.trim().length > 0,
    apiKeyMasked: maskApiKey(apiKey),
  };
}

export function writeConfig(partial: Partial<AppConfig>): AppConfig {
  const current = readConfig();
  const nextApiKey =
    typeof partial.apiKey === 'string' && partial.apiKey.trim() !== ''
      ? partial.apiKey.trim()
      : current.apiKey;

  const merged = AppConfigSchema.parse({
    ...current,
    ...partial,
    apiKey: nextApiKey,
    defaultParams: {
      ...current.defaultParams,
      ...(partial.defaultParams ?? {}),
    },
    cityBenchmarks: {
      ...current.cityBenchmarks,
      ...(partial.cityBenchmarks ?? {}),
    },
  });

  writeFileSync(CONFIG_PATH, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8');
  return merged;
}

// ============================================================================
// 历史方案持久化
// ============================================================================

export function savePlan(plan: Plan): Plan {
  ensureDataDirs();
  const parsed = PlanSchema.parse({
    ...plan,
    updatedAt: new Date().toISOString(),
  });
  const filePath = join(PLANS_DIR, `${sanitizeId(parsed.id)}.json`);
  writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf-8');
  return parsed;
}

export function getPlan(id: string): Plan | null {
  ensureDataDirs();
  const filePath = join(PLANS_DIR, `${sanitizeId(id)}.json`);
  if (!existsSync(filePath)) return null;
  return PlanSchema.parse(JSON.parse(readFileSync(filePath, 'utf-8')));
}

export function listPlans(): Array<{
  id: string;
  storeTitle: string;
  createdAt: string;
  updatedAt: string;
  dealCount: number;
  isDemo: boolean;
}> {
  ensureDataDirs();
  const files = readdirSync(PLANS_DIR).filter((f) => f.endsWith('.json'));
  const items = files
    .map((file) => {
      try {
        const plan = PlanSchema.parse(JSON.parse(readFileSync(join(PLANS_DIR, file), 'utf-8')));
        return {
          id: plan.id,
          storeTitle: plan.storeTitle,
          createdAt: plan.createdAt,
          updatedAt: plan.updatedAt,
          dealCount: plan.deals.length,
          isDemo: plan.isDemo,
        };
      } catch {
        return null;
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ============================================================================
// 商圈竞品库持久化（超过 30 天提示更新）
// ============================================================================

export function saveCompetitorLibrary(input: {
  city: string;
  districtName: string;
  deals: CompetitorDeal[];
}): CompetitorLibraryRecord {
  ensureDataDirs();
  const districtKey = `${input.city.trim() || '未填城市'}-${input.districtName.trim() || '默认商圈'}`;
  const id = sanitizeId(districtKey);
  const record = CompetitorLibraryRecordSchema.parse({
    id,
    districtKey,
    city: input.city.trim(),
    districtName: input.districtName.trim() || '默认商圈',
    updatedAt: new Date().toISOString(),
    deals: input.deals,
  });
  writeFileSync(join(COMPETITORS_DIR, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
  return record;
}

export function listCompetitorLibraries(): Array<
  CompetitorLibraryRecord & { isStale: boolean; ageDays: number }
> {
  ensureDataDirs();
  const files = readdirSync(COMPETITORS_DIR).filter((f) => f.endsWith('.json'));
  const now = Date.now();
  const records: Array<CompetitorLibraryRecord & { isStale: boolean; ageDays: number }> = [];

  for (const file of files) {
    try {
      const parsed = CompetitorLibraryRecordSchema.parse(
        JSON.parse(readFileSync(join(COMPETITORS_DIR, file), 'utf-8')),
      );
      const ageDays = Math.floor((now - new Date(parsed.updatedAt).getTime()) / (1000 * 60 * 60 * 24));
      records.push({
        ...parsed,
        ageDays: Math.max(0, ageDays),
        isStale: ageDays > 30,
      });
    } catch {
      // 跳过格式损坏的旧文件
    }
  }

  return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function loadFixtureJson<T>(filename: string): T {
  const filePath = join(FIXTURES_DIR, filename);
  return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
  return cleaned || `item_${Date.now()}`;
}
