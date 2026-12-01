import type { CompetitorDeal } from './schema.js';

/** 清洗店名用于相似性比较（去除括号、中点、空白等符号） */
export function cleanShopKey(name: string): string {
  return name.replace(/[\s·•・\-_()（）【】\[\].,，。]/g, '').toLowerCase();
}

/** 清洗团单标题用于去重比较（去除标点、空格、省略号等） */
export function cleanTitleKey(title: string): string {
  return title
    .replace(/[\s·•・.\-_|丨｜()（）【】\[\]…,:：，。/!！?？~～]/g, '')
    .toLowerCase();
}

/** 判断两个店名是否指向同一门店（如全称与吸顶简称） */
export function isLikelySameShop(a: string, b: string): boolean {
  const ca = cleanShopKey(a);
  const cb = cleanShopKey(b);
  if (!ca || !cb) return false;
  if (ca === cb || ca.includes(cb) || cb.includes(ca)) return true;
  return ca.length >= 3 && cb.length >= 3 && ca.slice(0, 3) === cb.slice(0, 3);
}

/** Levenshtein 编辑距离 */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const chA = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = chA === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

/** 字符相似度 [0, 1] */
function titleSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

function valuesCompatible(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return true;
  return Math.abs(a - b) < 0.01;
}

/**
 * 判断同门店下的两条竞品团单是否为同一团单的重复识别：
 * 1. 归一化标题完全一致（消除 `.60min` vs `·60min` 等符号差异）
 * 2. 前缀截断包含（消除 `[口碑之选]尊享足道·全身按...` 半截帧）
 * 3. 价格与时长兼容且编辑距离相似度 >= 0.78（消除 OCR 形近字差异，如 `意染` vs `意柒`、`慢煎` vs `慢愈`）
 */
export function isLikelySameDeal(a: CompetitorDeal, b: CompetitorDeal): boolean {
  const ta = cleanTitleKey(a.dealTitle);
  const tb = cleanTitleKey(b.dealTitle);
  if (!ta || !tb) return false;

  // 若两者均有到手价且明显不同（如单次卡 vs 3次卡），绝不误合并
  if (!valuesCompatible(a.discountPrice, b.discountPrice)) {
    return false;
  }

  // 1. 去除标点后标题完全一致
  if (ta === tb && valuesCompatible(a.durationMinutes, b.durationMinutes)) {
    return true;
  }

  // 2. 前缀截断（如屏幕滚动导致末尾出现 "..."）
  const shorterLen = Math.min(ta.length, tb.length);
  if (
    shorterLen >= 6 &&
    (ta.startsWith(tb) || tb.startsWith(ta)) &&
    valuesCompatible(a.durationMinutes, b.durationMinutes)
  ) {
    return true;
  }

  // 3. OCR 形近字容错（同价/缺价 + 同时长/缺时长 + 高相似度）
  if (valuesCompatible(a.durationMinutes, b.durationMinutes)) {
    const sim = titleSimilarity(ta, tb);
    if (sim >= 0.78) {
      return true;
    }
  }

  return false;
}

/** 评估一条识别结果的信息完整度（完整度高者作为主记录） */
function dealCompletenessScore(d: CompetitorDeal): number {
  let score = 0;
  if (d.discountPrice !== null) score += 4;
  if (d.retailPrice !== null) score += 2;
  if (d.durationMinutes !== null) score += 2;
  if (d.salesVolume.trim()) score += 1;
  if (!/[.…]{2,}\s*$/.test(d.dealTitle.trim())) score += 2;
  score += Math.min(2, d.dealTitle.trim().length / 20);
  return score;
}

/** 合并两条重复团单，保留完整度更高者的标题并补齐缺失字段 */
export function mergeTwoDeals(a: CompetitorDeal, b: CompetitorDeal): CompetitorDeal {
  const [primary, secondary] =
    dealCompletenessScore(a) >= dealCompletenessScore(b) ? [a, b] : [b, a];

  return {
    ...primary,
    id: a.id ?? b.id,
    shopName:
      primary.shopName.length >= secondary.shopName.length ? primary.shopName : secondary.shopName,
    durationMinutes: primary.durationMinutes ?? secondary.durationMinutes,
    retailPrice: primary.retailPrice ?? secondary.retailPrice,
    groupPrice: primary.groupPrice ?? secondary.groupPrice,
    discountPrice: primary.discountPrice ?? secondary.discountPrice,
    salesVolume: primary.salesVolume || secondary.salesVolume,
    steps: Array.from(new Set([...primary.steps, ...secondary.steps])),
    note: primary.note || secondary.note,
  };
}

/** 对竞品团单列表执行同店模糊去重并合并缺失字段 */
export function deduplicateCompetitorDeals(deals: CompetitorDeal[]): CompetitorDeal[] {
  const result: CompetitorDeal[] = [];

  for (const deal of deals) {
    const matchIdx = result.findIndex(
      (existing) =>
        isLikelySameShop(existing.shopName, deal.shopName) && isLikelySameDeal(existing, deal),
    );
    if (matchIdx === -1) {
      result.push({
        ...deal,
        id: deal.id ?? `comp-${result.length + 1}`,
      });
    } else {
      result[matchIdx] = mergeTwoDeals(result[matchIdx]!, deal);
    }
  }

  return result;
}
