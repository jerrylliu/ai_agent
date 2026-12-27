/**
 * fundamentals/content-text.ts
 *
 * 【引用溯源 plan 5.3 根因修复】contentText 序列化单一事实源（服务端镜像）。
 *
 * 背景（2026-12-27 用户实测 docx 表格引用错块）：docx 的入库文本此前由
 * word.ts 的 htmlToText 独立拍平（单元格空格直连），与 html-to-tiptap 产出
 * 的 contentJson（真实表格结构）**不同源**——违反 plan 5.3"nodeId 必须产生
 * 在 contentText 与 contentJson 的共同源头"约束。后果链：
 *   1. 表格行文本（无逗号分隔）进不了 text-splitter 的表格行条目化检测
 *      （detectTableRowsStructure 只认 CSV 形态）→ 行不是独立子块；
 *   2. extractBlockNodes 的行文本（逗号连接）与 contentText 行文本对不上
 *      → matchChildChunkToBlocks 拿不到 nodeId → 引用无"找块"坐标；
 *   3. 引用 span 只能指向模型实际摘录的叙述块 → 前端高亮错块。
 *
 * 修复口径：与前端完全对齐——前端编辑器保存时用 buildContentText 产
 * contentText（含表文档走 tableDocToSheetText 的 sheet 结构化文本协议：
 * `Sheet: 名称` + CSV 行 + HeaderRow/TotalRow 指令；无表走 extractText）。
 * 本模块逐字镜像该序列化（来源：clients/jerry-ai-app/src/lib/table-convert.ts
 * 与 DocumentEditorPage.extractText），服务端上传入库（document.service）用
 * 它从 contentJson 再生 contentText，此后**入库文本 ≡ 块列表文本**（同一
 * 序列化器产出），nodeId 对齐从"概率匹配"变成"构造保证"。
 *
 * 一处有意的分歧：图片占位符输出裸 `[图片]`（前端 extractText 会输出
 * `[图片: alt]`）。原因：rag-service 的图片补查正则只认 `\[图片(?:\s*\d+)?\]`
 * （[图片: alt] 不匹配），且 word.ts 初始占位符就是裸形态——保持裸占位
 * 避免 docx 图片补查回归；alt 语义已由图片描述块（image_source_index）承载。
 * 该分歧不影响 nodeId 对齐（image 节点无 nodeId，见 extractBlockNodes）。
 */

/** CSV 单元格转义（与前端 table-convert.escapeCsvCell 逐字一致） */
export function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** 宽松节点形状（与 block-nodes.ts 同构，转换器输入为服务端产出的 contentJson） */
type TiptapNode = Record<string, any>;

/** 递归提取节点内全部文本（不含块级换行，供表格单元格/标题取纯文本） */
function flattenJsonText(node: TiptapNode | undefined | null): string {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? '');
  const parts: string[] = [];
  for (const child of node.content ?? []) parts.push(flattenJsonText(child));
  return parts.join('');
}

/** 单个表格单元格的纯文本（递归拼接，无 trim——与前端 tableNodeToCsvRows 一致） */
function tableCellText(cell: TiptapNode | undefined | null): string {
  if (!cell || typeof cell !== 'object') return '';
  const parts: string[] = [];
  const walk = (node: TiptapNode): void => {
    if (node.type === 'text' && node.text !== undefined) {
      parts.push(String(node.text));
    }
    for (const child of node.content ?? []) walk(child);
  };
  for (const child of cell.content ?? []) walk(child);
  return parts.join('');
}

/**
 * 单个 tableRow → CSV 行文本（escapeCsvCell 转义 + 逗号连接）。
 * 与 tableNodeToCsvRows + tableNodeToCsv 的行序列化同一实现——入库块列表
 * （extractBlockNodes）与 contentText 行文本必须逐字一致，nodeId 匹配靠它。
 */
export function tableRowToCsvText(row: TiptapNode): string {
  const cells: string[] = [];
  for (const cell of row.content ?? []) cells.push(tableCellText(cell));
  return cells.map(escapeCsvCell).join(',');
}

/** doc 顶层是否存在 table 节点（表格只出现在顶层，与前端口径一致） */
export function docContainsTable(doc: TiptapNode | undefined | null): boolean {
  return (doc?.content ?? []).some((n: TiptapNode) => n.type === 'table');
}

/**
 * 判断表格行是否"整行加粗"（TotalRow 反向检测载体，与前端实现一致）：
 * 行内至少一个非空文本，且所有非空 text 节点都带 bold 标记；
 * 空单元格（无 text 节点）不参与判定。
 */
function tableRowIsAllBold(row: TiptapNode): boolean {
  let hasText = false;
  let allBold = true;
  const visit = (node: TiptapNode): void => {
    if (
      node.type === 'text' &&
      node.text !== undefined &&
      String(node.text).trim() !== ''
    ) {
      hasText = true;
      if (!(node.marks ?? []).some((m: TiptapNode) => m.type === 'bold')) {
        allBold = false;
      }
    }
    for (const child of node.content ?? []) visit(child);
  };
  for (const cell of row.content ?? []) visit(cell);
  return hasText && allBold;
}

/** table 节点 → CSV 行数组（每行 = 单元格文本数组，与前端 tableNodeToCsvRows 一致） */
function tableNodeToCsvRows(table: TiptapNode): string[][] {
  const rows: string[][] = [];
  for (const row of table.content ?? []) {
    if (row.type !== 'tableRow') continue;
    const cells: string[] = [];
    for (const cell of row.content ?? []) cells.push(tableCellText(cell));
    rows.push(cells);
  }
  return rows;
}

/** table 节点 → CSV 文本（header 行不特殊处理，首行即表头；escapeCsvCell 转义） */
function tableNodeToCsv(table: TiptapNode): string {
  return tableNodeToCsvRows(table)
    .map((cells) => cells.map(escapeCsvCell).join(','))
    .join('\n');
}

/**
 * 序列化单个 table 节点为 CSV 文本（contentText 持久化用，与前端
 * tableNodeToCsvWithHeader 一致）：
 * - 检测 tableHeader 单元格所在行为真表头锚点，不在第 1 行时输出
 *   `HeaderRow: N` 指令行；
 * - 表头之后整行加粗的数据行判为汇总行，输出 `TotalRow: a,b` 指令行；
 * - 指令行顺序与后端 sheetToText 对齐：HeaderRow 在前、TotalRow 在后。
 */
function tableNodeToCsvWithHeader(table: TiptapNode): string {
  const rows: TiptapNode[] = table.content ?? [];
  let headerRowIndex = 1;
  let found = false;
  const totalLineNums: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type !== 'tableRow') continue;
    if (
      !found &&
      (rows[i].content ?? []).some((c: TiptapNode) => c.type === 'tableHeader')
    ) {
      headerRowIndex = i + 1;
      found = true;
      continue;
    }
    if (found && tableRowIsAllBold(rows[i])) {
      totalLineNums.push(i + 1);
    }
  }
  const csv = tableNodeToCsv(table);
  const directives: string[] = [];
  if (headerRowIndex > 1) directives.push(`HeaderRow: ${headerRowIndex}`);
  if (totalLineNums.length > 0) {
    directives.push(`TotalRow: ${totalLineNums.join(',')}`);
  }
  return directives.length > 0 ? `${directives.join('\n')}\n${csv}` : csv;
}

/**
 * Tiptap doc → 纯文本（前端 DocumentEditorPage.extractText 的服务端镜像）。
 * 块级节点之间补换行恢复源文本行结构；表格按行提取（单元格裸逗号连接）；
 * image 节点输出裸 `[图片]`（分歧说明见文件头注释）。
 */
export function extractTextFromJson(
  node: TiptapNode | undefined | null,
): string {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? '');
  // image 块节点：输出占位符保证重存后 contentText 仍标注图片位置
  if (node.type === 'image') return '[图片]';
  if (node.type === 'table') {
    const rows: TiptapNode[] = (node.content ?? []).filter(
      (r: TiptapNode) => r.type === 'tableRow',
    );
    if (rows.length === 0) return '';
    const lines = rows.map((row) =>
      (row.content ?? [])
        .map((cell: TiptapNode) =>
          extractTextFromJson(cell).replace(/\n+$/, ''),
        )
        .join(','),
    );
    return lines.join('\n') + '\n';
  }
  const blockTypes = new Set([
    'paragraph',
    'heading',
    'blockquote',
    'codeBlock',
    'listItem',
    'taskItem',
  ]);
  const childTexts: string[] = [];
  for (const child of node.content ?? [])
    childTexts.push(extractTextFromJson(child));
  const joined = childTexts.join('');
  return blockTypes.has(node.type ?? '') ? joined + '\n' : joined;
}

/**
 * Tiptap doc → sheet 结构化文本（前端 table-convert.tableDocToSheetText 的
 * 服务端镜像，contentText 持久化口径，数据无损）：
 * - h1~h3 heading → `Sheet: 名称`（sheet 边界；xlsx 导出据此拆分）；
 * - h4~h6 heading / 段落 / 列表等 → 纯文本行；
 * - table → CSV（含 HeaderRow/TotalRow 指令行与引号转义）。
 * @returns sheet 结构化文本；doc 无 table 或结果为空时返回 null（调用方回退
 *          extractTextFromJson 路径，保证不丢内容）
 */
export function tableDocToSheetText(
  doc: TiptapNode | undefined | null,
): string | null {
  if (!docContainsTable(doc)) return null;

  const lines: string[] = [];
  for (const node of doc?.content ?? []) {
    if (node.type === 'heading') {
      const text = flattenJsonText(node).trim();
      // h3 及以下视为 sheet 边界（与前端 sheetTextToTableDoc 正向产物对齐）
      if ((Number(node.attrs?.level) || 0) <= 3) {
        lines.push(`Sheet: ${text || 'Sheet1'}`);
      } else if (text) {
        lines.push(text);
      }
    } else if (node.type === 'table') {
      lines.push(tableNodeToCsvWithHeader(node));
    } else {
      const text = flattenJsonText(node);
      if (text.trim()) lines.push(text);
    }
  }

  const result = lines.join('\n');
  return result.length > 0 ? result : null;
}

/**
 * contentText 序列化总入口（前端 DocumentEditorPage.buildContentText 的服务端
 * 镜像，plan 5.3"contentText 与 contentJson 共同源头"的落点）：
 * 含表文档优先走 sheet 结构化文本协议；序列化失败或无表回退纯文本提取。
 * 调用方（document.service 上传入库）以本函数产物持久化 contentText，
 * 入库分块的块列表（extractBlockNodes）与该文本逐字同源。
 */
export function extractContentText(doc: TiptapNode | undefined | null): string {
  if (docContainsTable(doc)) {
    const sheetText = tableDocToSheetText(doc);
    if (sheetText) return sheetText;
  }
  return extractTextFromJson(doc).trim();
}
