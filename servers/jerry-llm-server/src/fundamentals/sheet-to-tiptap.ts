/**
 * sheet 结构化文本 → Tiptap JSONContent（纯函数，Excel 上传专用）
 *
 * 为什么存在（2026-12-23 事故）：Excel 解析产物是逐行 CSV 的 "Sheet: 名称" 文本，
 * 此前与 md/pdf 共用 markdownToTiptapJson——markdown 段落规则会把连续行合并成
 * 一个段落（空格连接），换行结构在 contentJson 里直接丢失；前端再按 sheet 结构做
 * 网格化转换时整行被 `Sheet: xxx` 贪婪匹配成标题名，表格完全塌成一坨文字。
 * Excel 文本不是 markdown，必须走专用转换：sheet 名 → h3 标题、CSV → table 节点，
 * 与服务端 table-ops 的 SheetData 结构、前端 table-convert.ts 的节点形态三方对齐。
 */

import { SHEET_HEADING_RE } from './document-parser.js';
import { parseSheetData } from './table-ops/executor.js';
import type { SheetData } from './table-ops/executor.js';
import { assignNodeIds } from './block-nodes';

/** 与前端 table-convert.ts 的 TABLE_HARD_ROW_LIMIT 保持一致（超限降级纯文本，防编辑器卡死） */
const TABLE_HARD_ROW_LIMIT = 2000;

/** Tiptap 节点（本文件只产出用到的形状） */
interface TiptapNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: TiptapNode[];
  text?: string;
  marks?: Array<{ type: string }>;
}

/** CSV 单元格转义（与前端 escapeCsvCell 一致，仅超限降级回写文本时用） */
function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 单元格数组 → table 行（空单元格 content 为空数组，与前端 rowsToTableNode 形态一致） */
function buildTableRow(
  cells: string[],
  type: 'tableHeader' | 'tableCell',
  bold: boolean,
): TiptapNode {
  return {
    type: 'tableRow',
    content: cells.map((cellText) => ({
      type,
      content:
        cellText === ''
          ? []
          : [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: cellText,
                    ...(bold ? { marks: [{ type: 'bold' }] } : {}),
                  },
                ],
              },
            ],
    })),
  };
}

/** 单个 sheet → Tiptap 节点序列（heading + LookupFill 段落 + table / 超限降级段落） */
function sheetToNodes(sheet: SheetData): TiptapNode[] {
  const nodes: TiptapNode[] = [];

  // 标题前的无名散行：按普通段落保留（与前端 splitSheetBlocks 的无名块处理一致）
  if (!sheet.name) {
    const lines = [...sheet.preambleRows, sheet.headers, ...sheet.rows].map(
      (cells) => cells.map(escapeCsvCell).join(','),
    );
    if (lines.length > 0) {
      nodes.push({
        type: 'paragraph',
        content: lines.flatMap((line, idx) =>
          idx === lines.length - 1
            ? [{ type: 'text', text: line }]
            : [{ type: 'text', text: line }, { type: 'hardBreak' }],
        ),
      });
    }
    return nodes;
  }

  // sheet 名称保留为 heading（编辑器保存时按 h3 拆回 sheet，与 tableDocToSheetText 对齐）
  nodes.push({
    type: 'heading',
    attrs: { level: 3 },
    content: [{ type: 'text', text: sheet.name }],
  });

  // LookupFill 指令 → 普通段落（指令的编辑器载体，反向序列化自然落回块首指令区）
  for (const lf of sheet.lookupFills) {
    const parts = [
      lf.targetColumn,
      lf.targetKeyColumn,
      lf.sourceSheet,
      lf.sourceKeyColumn,
      lf.sourceValueColumn,
    ];
    if (parts.every((p) => p.trim().length > 0 && !p.includes('|'))) {
      nodes.push({
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: `LookupFill: ${parts.map((p) => p.trim()).join('|')}`,
          },
        ],
      });
    }
  }

  // 全部内容行：说明行（preamble）+ 表头 + 数据行
  const preambleRows = sheet.preambleRows;
  const allRows = [...preambleRows, sheet.headers, ...sheet.rows];

  if (allRows.length > TABLE_HARD_ROW_LIMIT) {
    // 保险丝：超硬限行数 → 降级为逐行纯文本段落（保留数据，放弃网格）
    for (const cells of allRows) {
      const line = cells.map(escapeCsvCell).join(',');
      if (line.trim()) {
        nodes.push({
          type: 'paragraph',
          content: [{ type: 'text', text: line }],
        });
      }
    }
    return nodes;
  }

  // 汇总行下标（0 起，相对 allRows）：TotalRow 指令行号按内容行序数换算
  //（parseSheetData 的 totalRowIndexes 相对数据行数组，需加上表头所在的偏移）
  const totalRowSet = new Set<number>();
  for (const dataIdx of sheet.totalRowIndexes) {
    totalRowSet.add(sheet.headerRowIndex + dataIdx);
  }

  // 列数取全表最大值，短行补空（与前端 rowsToTableNode 的矩形化一致）
  const colCount = Math.max(...allRows.map((r) => r.length), 1);
  const headerIdx = sheet.headerRowIndex - 1;
  const tableRows = allRows.map((cells, rowIdx) => {
    const padded = [...cells];
    while (padded.length < colCount) padded.push('');
    return buildTableRow(
      padded,
      rowIdx === headerIdx ? 'tableHeader' : 'tableCell',
      totalRowSet.has(rowIdx),
    );
  });
  nodes.push({ type: 'table', content: tableRows });
  return nodes;
}

/**
 * Excel 解析产物（sheet 结构化文本）→ Tiptap doc JSON。
 *
 * 判定：文本中存在以 `Sheet: 名称` 开头的行才视为 sheet 结构化文本；
 * 否则返回 null（调用方回退 markdown 转换器，避免误伤普通文档）。
 *
 * @param text parseExcelFile 产出的结构化文本（contentText 口径）
 * @returns Tiptap doc；非 sheet 结构化文本或无有效内容时返回 null
 */
export function sheetTextToTiptapJson(text: string): unknown {
  if (!text || !text.trim()) return null;
  const hasSheetHeading = text
    .split(/\r?\n/)
    .some((line) => SHEET_HEADING_RE.test(line.trim()));
  if (!hasSheetHeading) return null;

  const content: TiptapNode[] = [];
  for (const sheet of parseSheetData(text)) {
    content.push(...sheetToNodes(sheet));
  }
  if (content.length === 0) return null;

  // 文档以 table 结尾时补空段落（Tiptap 表格后无节点则光标无法落到表下方）
  if (content[content.length - 1]?.type === 'table') {
    content.push({ type: 'paragraph' });
  }
  const doc = { type: 'doc', content };
  // plan 5.3：块级 nodeId 注入（tableRow 逐行赋 id，表格行子块可按 nodeId 定位）
  assignNodeIds(doc);
  return doc;
}
