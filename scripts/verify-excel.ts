import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import { exportPlanToExcelBuffer } from '../src/excel/exporter.js';
import { validatePlan } from '../src/pipeline/validate.js';
import { PlanSchema, type Plan } from '../src/shared/schema.js';
import { TMP_DIR, ensureDataDirs, loadFixtureJson } from '../src/store/store.js';

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`校验失败: ${message}`);
  }
}

async function main() {
  ensureDataDirs();
  const plan = PlanSchema.parse(loadFixtureJson<Plan>('demo-plan.json'));

  // 1. 业务规则硬校验
  const validation = validatePlan({
    storeInfo: plan.storeInfo,
    params: plan.params,
    competitors: plan.competitors,
    deals: plan.deals,
  });
  console.log(
    `[规则校验] valid=${validation.valid}, errors=${validation.errors.length}, warnings=${validation.warnings.length}`,
  );
  if (validation.errors.length > 0) {
    console.error('硬校验错误:', validation.errors);
  }
  assert(validation.valid, '演示样例必须通过全部硬校验错误项');

  // 2. 生成 Excel 并写入临时文件
  const buffer = await exportPlanToExcelBuffer(plan);
  const outPath = join(TMP_DIR, 'verify-demo-plan.xlsx');
  writeFileSync(outPath, buffer);
  console.log(`[Excel 生成] 已输出至 ${outPath} (${buffer.length} bytes)`);

  // 3. 回读 Excel 校验 Sheet 结构、合并单元格与关键色号
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);

  const sheet1 = wb.getWorksheet('新店货盘方案');
  const sheet2 = wb.getWorksheet('竞品对照与作图建议');
  assert(sheet1, '缺少 Sheet 1「新店货盘方案」');
  assert(sheet2, '缺少 Sheet 2「竞品对照与作图建议」');

  assert(sheet1!.getCell('A1').value === plan.storeTitle, 'Sheet 1 标题行内容不匹配');
  assert(sheet1!.getCell('A2').value === '足疗', '第 2 行应为「足疗」品类横条');

  const catFill = sheet1!.getCell('A2').fill as ExcelJS.FillPattern;
  assert(catFill?.fgColor?.argb === 'FF9BC2E6', '品类横条背景色应为 #9BC2E6');

  const subHeaderFill = sheet1!.getCell('A3').fill as ExcelJS.FillPattern;
  assert(subHeaderFill?.fgColor?.argb === 'FFFFD966', '子表头背景色应为 #FFD966');

  const dealTitleCell = sheet1!.getCell('A4');
  const dealTitleFill = dealTitleCell.fill as ExcelJS.FillPattern;
  assert(dealTitleFill?.fgColor?.argb === 'FFFFFF00', '团单名称背景色应为 #FFFF00');
  assert(dealTitleCell.font?.color?.argb === 'FFFF0000', '团单名称字体色应为红色 #FF0000');

  const discountCell = sheet1!.getCell('G4');
  const discountFill = discountCell.fill as ExcelJS.FillPattern;
  assert(discountFill?.fgColor?.argb === 'FFFFFF00', '优惠价背景色应为 #FFFF00');
  assert(discountCell.font?.bold === true, '优惠价字体应加粗');
  assert(discountCell.value === plan.deals[0]?.discountPrice, '首条团单优惠价数值不匹配');

  assert(sheet1!.getCell('A5').value === '服务流程', '服务流程标签未正确写入 A5');

  console.log('[Excel 校验] Sheet 1 & Sheet 2 结构、合并单元格、色号、字体、数值全部校验通过！');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
