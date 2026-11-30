import ExcelJS from 'exceljs';
import type { Category, Deal, Plan } from '../shared/schema.js';

const CATEGORY_ORDER: Category[] = ['足疗', '按摩', 'SPA'];

const COLORS = {
  categoryBg: 'FF9BC2E6', // 浅蓝底
  subHeaderBg: 'FFFFD966', // 浅橙黄底
  highlightBg: 'FFFFFF00', // 亮黄底
  sheet2HeaderBg: 'FFD9E1F2',
  redFont: 'FFFF0000',
  blackFont: 'FF000000',
  borderDark: 'FF333333',
  borderLight: 'FFD9D9D9',
};

const FONT_FAMILY = 'Microsoft YaHei';

/** 计算中文字符串的 Excel 列宽（中文按 2 宽、ASCII 按 1.1 宽估算） */
export function calcVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 127 ? 2.1 : 1.1;
  }
  return width;
}

function solidFill(argb: string): ExcelJS.FillPattern {
  return {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb },
  };
}

function thinBorder(color = COLORS.borderDark): Partial<ExcelJS.Borders> {
  return {
    top: { style: 'thin', color: { argb: color } },
    left: { style: 'thin', color: { argb: color } },
    bottom: { style: 'thin', color: { argb: color } },
    right: { style: 'thin', color: { argb: color } },
  };
}

function buildSheet1(workbook: ExcelJS.Workbook, plan: Plan): void {
  const sheet = workbook.addWorksheet('新店货盘方案', {
    views: [{ showGridLines: true }],
  });

  // 1. 顶部大标题行（合并 A1:G1）
  const titleRow = sheet.addRow([plan.storeTitle]);
  titleRow.height = 34;
  sheet.mergeCells('A1:G1');
  const titleCell = sheet.getCell('A1');
  titleCell.font = { name: FONT_FAMILY, size: 18, bold: true, color: { argb: COLORS.blackFont } };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  titleCell.border = {
    bottom: { style: 'medium', color: { argb: COLORS.borderDark } },
  };

  // 按品类分组（保持 足疗 -> 按摩 -> SPA 顺序）
  const grouped = new Map<Category, Deal[]>();
  for (const cat of CATEGORY_ORDER) {
    const list = plan.deals.filter((d) => d.category === cat);
    if (list.length > 0) {
      grouped.set(cat, list);
    }
  }

  let maxStepWidth = 22;
  let maxTitleWidth = 42;

  for (const [category, deals] of grouped.entries()) {
    // 2. 品类横条（合并 A:G，浅蓝底 #9BC2E6）
    const catRow = sheet.addRow([category]);
    const catRowNum = catRow.number;
    catRow.height = 24;
    sheet.mergeCells(`A${catRowNum}:G${catRowNum}`);
    for (let c = 1; c <= 7; c++) {
      const cell = catRow.getCell(c);
      cell.fill = solidFill(COLORS.categoryBg);
      cell.font = { name: FONT_FAMILY, size: 12, bold: true, color: { argb: COLORS.blackFont } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = thinBorder();
    }

    for (const deal of deals) {
      maxTitleWidth = Math.max(maxTitleWidth, calcVisualWidth(deal.title));

      // 3. 子表头行（浅橙黄底 #FFD966）
      const subRow = sheet.addRow(['项目名称', '', '', '项目时间', '门市价', '团购价', '优惠价']);
      const subRowNum = subRow.number;
      subRow.height = 22;
      sheet.mergeCells(`A${subRowNum}:C${subRowNum}`);
      for (let c = 1; c <= 7; c++) {
        const cell = subRow.getCell(c);
        cell.fill = solidFill(COLORS.subHeaderBg);
        cell.font = { name: FONT_FAMILY, size: 11, bold: false, color: { argb: COLORS.blackFont } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = thinBorder();
      }

      // 4. 团单行（名称与时长亮黄底红字、门市/团购白底黑字、优惠价亮黄底黑字加粗）
      const dealRow = sheet.addRow([
        deal.title,
        '',
        '',
        deal.durationMinutes,
        deal.retailPrice,
        deal.groupPrice,
        deal.discountPrice,
      ]);
      const dealRowNum = dealRow.number;
      dealRow.height = 24;
      sheet.mergeCells(`A${dealRowNum}:C${dealRowNum}`);

      for (let c = 1; c <= 7; c++) {
        const cell = dealRow.getCell(c);
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = thinBorder();
      }

      const nameCell = dealRow.getCell(1);
      nameCell.fill = solidFill(COLORS.highlightBg);
      nameCell.font = { name: FONT_FAMILY, size: 11, bold: true, color: { argb: COLORS.redFont } };

      const durationCell = dealRow.getCell(4);
      durationCell.fill = solidFill(COLORS.highlightBg);
      durationCell.font = { name: FONT_FAMILY, size: 11, bold: false, color: { argb: COLORS.redFont } };

      const retailCell = dealRow.getCell(5);
      retailCell.font = { name: FONT_FAMILY, size: 11, bold: false, color: { argb: COLORS.blackFont } };

      const groupCell = dealRow.getCell(6);
      groupCell.font = { name: FONT_FAMILY, size: 11, bold: false, color: { argb: COLORS.blackFont } };

      const discountCell = dealRow.getCell(7);
      discountCell.fill = solidFill(COLORS.highlightBg);
      discountCell.font = { name: FONT_FAMILY, size: 11, bold: true, color: { argb: COLORS.blackFont } };

      // 5. 服务流程区（A列竖向合并、B列步骤名、C列分钟数、D~G合并留白）
      const steps = deal.steps.length > 0 ? deal.steps : [{ name: '待补充步骤', minutes: null }];
      const startRowNum = sheet.rowCount + 1;

      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        maxStepWidth = Math.max(maxStepWidth, calcVisualWidth(step.name));
        const row = sheet.addRow([
          i === 0 ? '服务流程' : '',
          step.name,
          step.minutes ?? '',
          '',
          '',
          '',
          '',
        ]);
        row.height = 20;

        row.getCell(1).font = { name: FONT_FAMILY, size: 11, color: { argb: COLORS.blackFont } };
        row.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };

        row.getCell(2).font = { name: FONT_FAMILY, size: 11, color: { argb: COLORS.blackFont } };
        row.getCell(2).alignment = { horizontal: 'left', vertical: 'middle' };
        row.getCell(2).border = thinBorder(COLORS.borderLight);

        row.getCell(3).font = { name: FONT_FAMILY, size: 11, color: { argb: COLORS.blackFont } };
        row.getCell(3).alignment = { horizontal: 'center', vertical: 'middle' };
        row.getCell(3).border = thinBorder(COLORS.borderLight);
      }

      const endRowNum = sheet.rowCount;
      if (endRowNum > startRowNum) {
        sheet.mergeCells(`A${startRowNum}:A${endRowNum}`);
        sheet.mergeCells(`D${startRowNum}:G${endRowNum}`);
      } else {
        sheet.mergeCells(`D${startRowNum}:G${startRowNum}`);
      }

      // 服务流程区外框细黑线
      for (let r = startRowNum; r <= endRowNum; r++) {
        const row = sheet.getRow(r);
        const isFirst = r === startRowNum;
        const isLast = r === endRowNum;

        row.getCell(1).border = {
          left: { style: 'thin', color: { argb: COLORS.borderDark } },
          right: { style: 'thin', color: { argb: COLORS.borderLight } },
          top: isFirst ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
          bottom: isLast ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
        };
        row.getCell(3).border = {
          ...row.getCell(3).border,
          right: { style: 'thin', color: { argb: COLORS.borderDark } },
          bottom: isLast
            ? { style: 'thin', color: { argb: COLORS.borderDark } }
            : { style: 'thin', color: { argb: COLORS.borderLight } },
        };
        if (isLast) {
          row.getCell(2).border = {
            ...row.getCell(2).border,
            bottom: { style: 'thin', color: { argb: COLORS.borderDark } },
          };
        }
        for (let c = 4; c <= 7; c++) {
          row.getCell(c).border = {
            top: isFirst ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
            bottom: isLast ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
            left: c === 4 ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
            right: c === 7 ? { style: 'thin', color: { argb: COLORS.borderDark } } : undefined,
          };
        }
      }
    }
  }

  // 手动计算中文列宽（保证 A+B+C 能完整放下团单标题）
  const colAWidth = 14;
  const colCWidth = 12;
  const minBForTitle = Math.ceil(maxTitleWidth - colAWidth - colCWidth + 4);
  const colBWidth = Math.max(28, Math.ceil(maxStepWidth + 4), minBForTitle);

  sheet.columns = [
    { width: colAWidth },
    { width: colBWidth },
    { width: colCWidth },
    { width: 12 },
    { width: 11 },
    { width: 11 },
    { width: 16 },
  ];
}

function buildSheet2(workbook: ExcelJS.Workbook, plan: Plan): void {
  const sheet = workbook.addWorksheet('竞品对照与作图建议');

  // 区块 1：竞品团单价格带对照表
  const sec1 = sheet.addRow(['一、同商圈竞品团单价格带对照表']);
  sec1.font = { name: FONT_FAMILY, size: 13, bold: true };
  sec1.height = 26;

  const compHeaders = ['品类', '竞品店名', '团单名称', '时长(分)', '门市价', '团购价', '到手价', '销量', '备注'];
  const headerRow = sheet.addRow(compHeaders);
  headerRow.height = 22;
  headerRow.eachCell((cell) => {
    cell.fill = solidFill(COLORS.sheet2HeaderBg);
    cell.font = { name: FONT_FAMILY, size: 10, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = thinBorder();
  });

  const sortedCompetitors = [...plan.competitors].sort((a, b) => {
    const catCmp = CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category);
    if (catCmp !== 0) return catCmp;
    return (a.durationMinutes ?? 999) - (b.durationMinutes ?? 999);
  });

  if (sortedCompetitors.length === 0) {
    const emptyRow = sheet.addRow(['暂无竞品数据（本次方案按城市等级基准价生成）']);
    sheet.mergeCells(`A${emptyRow.number}:I${emptyRow.number}`);
    emptyRow.getCell(1).font = { name: FONT_FAMILY, size: 10, italic: true };
  } else {
    for (const c of sortedCompetitors) {
      const row = sheet.addRow([
        c.category,
        c.shopName,
        c.dealTitle,
        c.durationMinutes ?? '-',
        c.retailPrice ?? '-',
        c.groupPrice ?? '-',
        c.discountPrice ?? '-',
        c.salesVolume || '-',
        c.note || '',
      ]);
      row.height = 20;
      row.eachCell((cell, colNumber) => {
        cell.font = { name: FONT_FAMILY, size: 10 };
        cell.alignment = {
          horizontal: colNumber === 2 || colNumber === 3 || colNumber === 9 ? 'left' : 'center',
          vertical: 'middle',
        };
        cell.border = thinBorder(COLORS.borderLight);
      });
    }
  }

  sheet.addRow([]);

  // 区块 2：差异化切入策略
  const sec2 = sheet.addRow([
    `二、商圈差异化切入策略（${plan.districtInfo.districtName || '当前商圈'}｜${plan.districtInfo.districtTypes.join(' / ') || '常规商圈'}）`,
  ]);
  sec2.font = { name: FONT_FAMILY, size: 13, bold: true };
  sec2.height = 26;

  const strategies =
    plan.differentiationStrategy.length > 0
      ? plan.differentiationStrategy
      : ['暂无补充策略，请结合门店特色调整。'];
  strategies.forEach((line, idx) => {
    const row = sheet.addRow([`${idx + 1}. ${line}`]);
    sheet.mergeCells(`A${row.number}:I${row.number}`);
    row.height = 22;
    row.getCell(1).font = { name: FONT_FAMILY, size: 10 };
    row.getCell(1).alignment = { vertical: 'middle', wrapText: true };
  });

  sheet.addRow([]);

  // 区块 3：各团单价格基准与作图主卖点
  const sec3 = sheet.addRow(['三、各团单价格基准来源与作图主卖点建议']);
  sec3.font = { name: FONT_FAMILY, size: 13, bold: true };
  sec3.height = 26;

  const dealHeaders = ['品类', '定位', '团单名称', '时长(分)', '优惠价', '价格基准来源', '作图主卖点文案'];
  const dealHeaderRow = sheet.addRow(dealHeaders);
  dealHeaderRow.height = 22;
  sheet.mergeCells(`G${dealHeaderRow.number}:I${dealHeaderRow.number}`);
  for (let c = 1; c <= 9; c++) {
    const cell = dealHeaderRow.getCell(c);
    cell.fill = solidFill(COLORS.sheet2HeaderBg);
    cell.font = { name: FONT_FAMILY, size: 10, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = thinBorder();
  }

  for (const deal of plan.deals) {
    const row = sheet.addRow([
      deal.category,
      deal.positioning,
      deal.title,
      deal.durationMinutes,
      deal.discountPrice,
      deal.benchmarkNote || deal.benchmarkSource || '-',
      deal.visualSellingPoints.join('\n') || '待补充作图卖点',
    ]);
    sheet.mergeCells(`G${row.number}:I${row.number}`);
    row.height = Math.max(24, deal.visualSellingPoints.length * 18);
    for (let c = 1; c <= 9; c++) {
      const cell = row.getCell(c);
      cell.font = { name: FONT_FAMILY, size: 10 };
      cell.alignment = {
        horizontal: c === 3 || c === 6 || c >= 7 ? 'left' : 'center',
        vertical: 'middle',
        wrapText: true,
      };
      cell.border = thinBorder(COLORS.borderLight);
    }
  }

  sheet.columns = [
    { width: 10 },
    { width: 22 },
    { width: 38 },
    { width: 10 },
    { width: 10 },
    { width: 32 },
    { width: 18 },
    { width: 18 },
    { width: 22 },
  ];
}

/** 将完整货盘方案渲染为 1:1 复刻模板的 Excel Buffer */
export async function exportPlanToExcelBuffer(plan: Plan): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'meituan-ops-agent';
  workbook.created = new Date();

  buildSheet1(workbook, plan);
  buildSheet2(workbook, plan);

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
