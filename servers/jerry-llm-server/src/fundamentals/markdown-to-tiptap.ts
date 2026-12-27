/**
 * markdown → Tiptap JSONContent 共享转换器（纯函数，零依赖）
 *
 * 为什么存在：AI 编辑器的文档导入链路（聊天文件卡"在编辑器中打开"、上传提取）
 * 原先用"按空行拆段落"的纯文本转换（document.service.textToTiptapJson /
 * upload.controller 的同源副本），表格 markdown 变成一坨竖线文本、
 * ![alt](url) 图片变成普通文字——2026-11-29 用户实测"表格、图片不能
 * 显示在编辑器里"。本模块按 GFM 子集解析，产出与编辑器节点模型一致的
 * Tiptap JSON：
 *   标题(#~####) / 表格(|..|) / 图片(独立行) / 围栏代码块 / 引用块 /
 *   无序·有序列表 / 段落；内联支持 加粗·斜体·行内代码·链接·行内图片。
 *
 * 消费方约定（客户端 DocumentEditor.tsx）：图片节点 type: 'image' 由客户端
 * 自定义 ImageNode 扩展渲染（StarterKit 不含图片节点），表格节点由 TableKit
 * 消费。两端的节点名/属性名必须保持本文件为准。
 */

import { parseHtmlTable } from './html-to-tiptap';
import { assignNodeIds } from './block-nodes';

/** 内联文本段：文字 + marks（与 Tiptap TextNode JSON 一致） */
export interface TiptapTextSegment {
  type: 'text';
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  link?: string;
}

/** Tiptap JSONContent（本文件只产出用到的节点形状，宽松索引便于组装） */

type TiptapNode = Record<string, any>;

/** 解析中间态：块级节点队列 */
interface ParseState {
  content: TiptapNode[];
  /** 已推入的顶层节点数 */
  pushed: number;
  /** 因超出 MAX_TOP_LEVEL_NODES 被丢弃的块数（0 = 未触发截断） */
  dropped: number;
}

/**
 * 顶层节点上限。审查修正：原值 500 是"防恶意大文档"时代的遗留——
 * 真实长文档（如 50 页指南）轻松超过 500 个段落/标题块，超出部分被
 * pushBlock **静默丢弃**，导致 contentText 是全文（向量库分块正常）
 * 而 contentJson 只有前 500 块（编辑器打开内容不完整，用户据此误判文档内容）。
 * 服务端转换器的输入是用户自己上传的文件而非不可信外部输入，
 * 放宽到 20000（约等于数万字文档的块数上限）；触发截断时通过
 * onTruncated 回调上报，由调用方写告警日志，不再无声丢弃。
 */
const MAX_TOP_LEVEL_NODES = 20000;

// ==================== 内联解析 ====================

/**
 * 行内 markdown 解析：加粗/斜体/行内代码/链接/行内图片。
 *
 * 实现说明：单遍扫描 + 简单 token 优先级（图片 > 链接 > 行内代码 > 加粗 >
 * 斜体）。不追求完整 CommonMark 规范（嵌套强调、转义等罕见形态按字面
 * 输出），够覆盖文档提取产物的 GFM 子集即可。
 *
 * @returns 文本段数组；行内图片以独立 image 节点插入 outNodes（image 是
 * 块级节点，无法嵌在 text 流里）
 */
function parseInline(
  text: string,
  outNodes: TiptapNode[],
): TiptapTextSegment[] {
  const segments: TiptapTextSegment[] = [];
  // 分词正则：行内图片 / 链接 / 行内代码 / 加粗 / 斜体（顺序即优先级）
  const tokenRe =
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)|\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      segments.push({ type: 'text', text: text.slice(last, m.index) });
    }
    if (m[1] !== undefined) {
      // 行内图片：以块级 image 节点挂到外层（见 JSDoc）
      outNodes.push({
        type: 'image',
        attrs: { src: m[2], alt: m[1], title: m[3] ?? null },
      });
    } else if (m[4] !== undefined) {
      segments.push({ type: 'text', text: m[4], link: m[5] });
    } else if (m[6] !== undefined) {
      segments.push({ type: 'text', text: m[6], code: true });
    } else if (m[7] !== undefined) {
      segments.push({ type: 'text', text: m[7], bold: true });
    } else if (m[8] !== undefined) {
      segments.push({ type: 'text', text: m[8], italic: true });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    segments.push({ type: 'text', text: text.slice(last) });
  }
  return segments;
}

/** 文本段 → Tiptap text 节点数组（marks 组装；空段丢弃） */
function segmentsToTextNodes(segments: TiptapTextSegment[]): TiptapNode[] {
  const nodes: TiptapNode[] = [];
  for (const seg of segments) {
    const marks: TiptapNode[] = [];
    if (seg.code) marks.push({ type: 'code' });
    if (seg.bold) marks.push({ type: 'bold' });
    if (seg.italic) marks.push({ type: 'italic' });
    if (seg.link !== undefined) {
      marks.push({ type: 'link', attrs: { href: seg.link } });
    }
    if (seg.text.length === 0) continue;
    nodes.push(
      marks.length > 0
        ? { type: 'text', text: seg.text, marks }
        : { type: 'text', text: seg.text },
    );
  }
  return nodes;
}

/** 单行内联 → text 节点数组（行内图片直接内联挂 image 节点数组返回） */
function inlineLine(line: string): {
  texts: TiptapNode[];
  images: TiptapNode[];
} {
  const images: TiptapNode[] = [];
  const texts = segmentsToTextNodes(parseInline(line, images));
  return { texts, images };
}

/** 单个 block 容器的内联内容（paragraph/heading 单行） */
function inlineBlocks(
  lines: string[],
  nodeType: string,
  attrs?: TiptapNode,
): TiptapNode[] {
  const nodes: TiptapNode[] = [];
  for (const line of lines) {
    const { texts, images } = inlineLine(line);
    if (texts.length > 0) {
      nodes.push({ type: nodeType, ...(attrs ?? {}), content: texts });
    }
    nodes.push(...images);
  }
  return nodes;
}

/**
 * 引用块：把连续的 > 行按"空引用行（裸 >）"切分为多个段落。
 *
 * 为什么必须按空引用行切：CommonMark 中引用块内的连续行属于**同一个段落**
 * （软换行），只有空 `>` 行才是段落分隔。此前实现"逐行一个段落"，
 * 再配合反序列化的逐行 `> line` 输出，导致多段落引用被压成一个段落
 * （实测真实文档往返后 `<p>` 少 12 个）。这里按空引用行切组，组内行
 * 按空格合并（软换行在渲染时本就等价于空格），组间才是段落边界。
 */
function buildBlockquote(quoteLines: string[]): TiptapNode {
  const paragraphs: TiptapNode[] = [];
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    const images: TiptapNode[] = [];
    const texts = segmentsToTextNodes(parseInline(buffer.join(' '), images));
    if (texts.length > 0) {
      paragraphs.push({ type: 'paragraph', content: texts });
    }
    paragraphs.push(...images);
    buffer = [];
  };
  for (const line of quoteLines) {
    const t = line.trim();
    if (t === '') flush();
    else buffer.push(t);
  }
  flush();
  return { type: 'blockquote', content: paragraphs };
}

// ==================== 表格解析 ====================

/** 是否为表格分隔行（| --- | :---: | 等） */
function isTableSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes('-') || !t.includes('|')) return false;
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(t);
}

/** 拆一行表格行 → 单元格文本数组（容忍首尾竖线与转义竖线） */
function splitTableRow(line: string): string[] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  // \| 是单元格内的字面竖线（GFM 转义），先换占位再拆
  return t
    .replace(/\\\|/g, '\u0000')
    .split('|')
    .map((c) => c.trim().replace(/\u0000/g, '|'));
}

/** markdown 表格块 → table 节点（首行为表头；数据行短于表头时空格补齐） */
function buildTable(lines: string[]): TiptapNode | null {
  // 分隔行（| --- |）不是数据行，剔除后再按行建表
  const rows = lines.filter((l) => !isTableSeparator(l)).map(splitTableRow);
  if (rows.length === 0) return null;
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const cell = (
    text: string,
    type: 'tableHeader' | 'tableCell',
  ): TiptapNode => ({
    type,
    content: [
      {
        type: 'paragraph',
        content: segmentsToTextNodes(parseInline(text, [])),
      },
    ],
  });
  const content: TiptapNode[] = [
    {
      type: 'tableRow',
      content: Array.from({ length: colCount }, (_, i) =>
        cell(rows[0][i] ?? '', 'tableHeader'),
      ),
    },
  ];
  for (let r = 1; r < rows.length; r++) {
    content.push({
      type: 'tableRow',
      content: Array.from({ length: colCount }, (_, i) =>
        cell(rows[r][i] ?? '', 'tableCell'),
      ),
    });
  }
  return { type: 'table', content };
}

// ==================== 块级解析主循环 ====================

/**
 * 分隔线：三个以上同种符号（- / * / _），符号之间允许空格。
 * 之所以要求"整行只有这些符号"，是为了不把 `***加粗***` 之类的强调写法误判。
 */
const HR_LINE_RE = /^([-*_])(?:\s*\1){2,}$/;

function pushBlock(state: ParseState, node: TiptapNode | null): void {
  if (!node) return;
  if (state.pushed >= MAX_TOP_LEVEL_NODES) {
    state.dropped++;
    return;
  }
  state.pushed++;
  state.content.push(node);
}

/** 列表项分组：把连续的列表行归并为 [{indent, ordered, text}] */
interface ListLine {
  ordered: boolean;
  text: string;
}

/**
 * 带缩进的列表行（嵌套列表用）：与生成侧 markdownToDocx 的缩进约定一致
 * （2 空格一层，tab 按 2 空格计，最多 3 层）。
 */
interface NestedListLine {
  ordered: boolean;
  text: string;
  /** 嵌套层级 0~2（0 = 顶层） */
  level: number;
  /** 有序列表的显式序号（无序列表为 undefined），用于保留 start 语义 */
  number?: number;
}

function tryMatchListLineEx(line: string): NestedListLine | null {
  const m = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, '  ').length;
  const ordered = /\d/.test(m[2]);
  return {
    ordered,
    text: m[3],
    level: Math.min(Math.floor(indent / 2), 2),
    number: ordered ? parseInt(m[2], 10) : undefined,
  };
}

/**
 * 把一层列表行构建为 bulletList/orderedList 节点（递归处理嵌套层级）。
 *
 * 嵌套语义（与 CommonMark 及生成侧约定对齐）：
 * - 同层级连续同类型（ordered 一致）的行归入同一个 list 的 listItem；
 * - 类型切换（有序↔无序）在同层级断开成相邻两个 list；
 * - level 更深的行递归为上一条 listItem 的子 list（Tiptap listItem
 *   内容模型允许 paragraph + list 混排）；
 * - level 跳跃（如 0 层后直接 2 层）按"比上一行深一层"解读（宽容处理）。
 *
 * @param items 本组列表行（连续行，已由调用方收集）
 * @returns 列表节点数组（类型切换时可能产出多个）与未消费行的起始下标
 */
function buildNestedList(items: NestedListLine[]): {
  nodes: TiptapNode[];
  next: number;
} {
  const nodes: TiptapNode[] = [];
  let i = 0;
  while (i < items.length) {
    const ordered = items[i].ordered;
    const level = items[i].level;
    // 有序列表起始序号：CommonMark 只认首项编号（后续编号在渲染时被忽略），
    // 保留下来才能让"从 3. 开始的列表"往返后仍然从 3 开始
    const start = items[i].number ?? 1;
    const listItems: TiptapNode[] = [];
    while (
      i < items.length &&
      items[i].level === level &&
      items[i].ordered === ordered
    ) {
      const text = items[i].text;
      i++;
      // 收集更深层的行，递归构建子 list 挂进本条 listItem
      const childStart = i;
      while (i < items.length && items[i].level > level) i++;
      const liContent: TiptapNode[] = inlineBlocks([text], 'paragraph');
      if (i > childStart) {
        const sub = buildNestedList(items.slice(childStart, i));
        liContent.push(...sub.nodes);
      }
      listItems.push({ type: 'listItem', content: liContent });
    }
    if (listItems.length > 0) {
      nodes.push(
        ordered
          ? {
              type: 'orderedList',
              // start 为 1 时省略，保持与 Tiptap 默认 attrs 一致（文档更干净）
              ...(start !== 1 ? { attrs: { start } } : {}),
              content: listItems,
            }
          : { type: 'bulletList', content: listItems },
      );
    }
    // level 比当前浅（本层结束由外层 while 处理）或同层类型切换 → 开新组
  }
  return { nodes, next: i };
}

function tryMatchListLine(line: string): ListLine | null {
  const ex = tryMatchListLineEx(line);
  return ex ? { ordered: ex.ordered, text: ex.text } : null;
}

// ==================== HTML 表格抽取层 ====================

/** 表格占位符行（extractHtmlTables 产出，行解析据此回填表格节点） */
const TABLE_PLACEHOLDER_PREFIX = '<!--TIPTAP-TABLE-';
const TABLE_PLACEHOLDER_RE = /^<!--TIPTAP-TABLE-(\d+)-->$/;

/**
 * 字符级平衡扫描抽取全部 <table>...</table> 片段，替换为占位符行。
 *
 * 为什么必须在这一层做（2026-12-06 #102 事故根源）：MinerU 产出的表格
 * 是 markdown 正文里的裸 HTML 片段，形态多样——单行整表（起止标签同一行）、
 * 跨行、行中起始、闭合标签后跟文字。此前行循环用"起始行入队后从下一行找
 * </table>"的行级前瞻收集，对形态敏感：单行整表会让收集循环一路吞到文档
 * 中下一张表的闭合标签，两张表之间的整章正文被静默吃掉。
 * 字符级扫描按标签配对（含嵌套深度计数）切分，与断行形态完全解耦——
 * 任何形态下都能精确取到"一对 table 标签之间（含标签自身）"的原文。
 *
 * 边界处理：
 * - 围栏代码块（```）内的 <table> 是示例代码，按奇偶计数跳过不抽取；
 * - 未闭合的 <table>（无配对闭合标签）留在原文中，行解析按普通文本呈现
 *   （比静默吞掉更诚实——用户能在编辑器里看到原始标记）；
 * - 表格前后的同行文字用换行隔开，各自成为独立段落行。
 */
function extractHtmlTables(text: string): { text: string; tables: string[] } {
  const tables: string[] = [];
  const tagRe = /<\/?table\b[^>]*>/gi;
  let out = '';
  /** 已累计围栏奇偶的扫描边界（围栏判定只看新增片段，不重复扫全文） */
  let scanned = 0;
  /** 0=代码块外 1=代码块内（``` 奇偶） */
  let fenceParity = 0;
  /** 已扫描到的原文边界（闭合标签结束后） */
  let pos = 0;
  let depth = 0;
  let openStart = -1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text)) !== null) {
    // 围栏奇偶按段累计：代码块内的 <table> 不抽取
    const seg = text.slice(scanned, m.index);
    fenceParity = (fenceParity + (seg.match(/```/g)?.length ?? 0)) % 2;
    scanned = m.index + m[0].length;
    if (fenceParity === 1) continue;
    if (m[0][1] === '/') {
      // 闭合标签：深度归零时回收从起始标签到闭合标签的完整片段
      if (depth > 0) {
        depth--;
        if (depth === 0 && openStart >= 0) {
          const end = m.index + m[0].length;
          tables.push(text.slice(openStart, end));
          out += `${text.slice(pos, openStart)}\n${TABLE_PLACEHOLDER_PREFIX}${tables.length - 1}-->\n`;
          pos = end;
          openStart = -1;
        }
      }
    } else {
      // 起始标签：仅最外层记录片段起点（嵌套表格由深度计数收进同一片段）
      if (depth === 0) {
        openStart = m.index;
      }
      depth++;
    }
  }
  out += text.slice(pos);
  return { text: out, tables };
}

/**
 * markdownToTiptapJson 选项（plan 4.5 图片引用定位）
 */
export interface MarkdownToTiptapOptions {
  /**
   * 占位符 → 图片 sourceIndex 配对表（substituteImagePlaceholders 产出，
   * 按占位符出现顺序，-1 = 该占位符配对失败）。转换完成后按文档序把第 i 个
   * image 节点的 imageIndex 属性赋为 imageIndexes[i]（无效项不赋值）——
   * 编辑器图片节点据此与图片描述块的 image_source_index 元数据建立稳定
   * 映射，引用定位可精确到图片节点。
   * 未提供时按文档序顺序编号（0 起）——适用于无占位符配对信息的直转场景
   * （markdown 内原生 `![..](..)` 图片，文档序即其唯一稳定标识）。
   */
  imageIndexes?: number[];
}

/**
 * 后处理：按文档序为 image 节点赋 imageIndex（plan 4.5）。
 * pre-order 遍历（文档序 = 节点树先序），image 是块级 atom 节点（无 content），
 * 不会嵌套在行内 text 流里出现，只可能作为块级节点挂在 content 数组上。
 */
function assignImageIndexes(
  content: TiptapNode[],
  imageIndexes?: number[],
): void {
  let seq = 0;
  const walk = (nodes: TiptapNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'image') {
        const provided = imageIndexes?.[seq];
        if (imageIndexes) {
          // 有配对表：严格按表赋值（无效项不赋值——宁可不定位，不给错定位）
          if (typeof provided === 'number' && provided >= 0) {
            node.attrs = { ...node.attrs, imageIndex: provided };
          }
        } else {
          // 无配对表：文档序顺序编号
          node.attrs = { ...node.attrs, imageIndex: seq };
        }
        seq++;
        continue;
      }
      if (Array.isArray(node.content)) walk(node.content);
    }
  };
  walk(content);
}

/**
 * 解析 markdown 文本为 Tiptap doc JSON（主入口）。
 * 空文本返回 null（调用方决定空文档兜底）。
 *
 * @param markdown markdown 子集文本（可含 MinerU 的 <table> HTML 片段，
 *        由 extractHtmlTables 在行解析前统一抽取）
 * @param onTruncated 触发顶层节点上限截断时的回调（纯函数不依赖 logger，
 *        由调用方决定如何告警）；回调参数为被丢弃的块数。未截断不回调。
 * @param options 图片索引配对（见 MarkdownToTiptapOptions）
 */
export function markdownToTiptapJson(
  markdown: string,
  onTruncated?: (droppedBlocks: number) => void,
  options?: MarkdownToTiptapOptions,
): unknown {
  const state: ParseState = { content: [], pushed: 0, dropped: 0 };
  // 行解析前先抽取 HTML 表格（根治见 extractHtmlTables JSDoc）——
  // 行循环只认占位符，不再有任何表格形态分支
  const { text: extracted, tables } = extractHtmlTables(markdown);
  const lines = extracted.split(/\r?\n/);
  let i = 0;
  let inFence = false;
  let fenceLang = '';
  /** 开栏行的缩进空格数：按 CommonMark 规则从内容行里剥掉同等数量缩进 */
  let fenceIndent = 0;
  const fenceBuffer: string[] = [];

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // ---- 围栏代码块（``` 开闭，开栏可带语言）----
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        inFence = true;
        fenceLang = trimmed.slice(3).trim();
        fenceIndent = /^\s*/.exec(line)?.[0].length ?? 0;
        fenceBuffer.length = 0;
        i++;
        continue;
      }
      // 闭栏：产出 codeBlock（保留原始换行，单 text 节点）
      inFence = false;
      pushBlock(state, {
        type: 'codeBlock',
        attrs: { language: fenceLang || null },
        content:
          fenceBuffer.length > 0
            ? [{ type: 'text', text: fenceBuffer.join('\n') }]
            : undefined,
      });
      i++;
      continue;
    }
    if (inFence) {
      // 缩进的围栏（如列表项里的 ```）按 CommonMark 剥掉开栏同等的缩进，
      // 否则代码内容会平白多出前导空格（列表里写代码时实测 +3 空格）
      fenceBuffer.push(
        fenceIndent > 0
          ? line.replace(new RegExp(`^ {0,${fenceIndent}}`), '')
          : line,
      );
      i++;
      continue;
    }

    // ---- 空行 ----
    if (trimmed === '') {
      i++;
      continue;
    }

    // ---- 标题 ----
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const level = Math.min(heading[1].length, 4); // 编辑器仅配 1~4 级样式
      const discarded: TiptapNode[] = []; // 标题内不承载块级图片，行内图片丢弃
      pushBlock(state, {
        type: 'heading',
        attrs: { level },
        content: segmentsToTextNodes(parseInline(heading[2], discarded)),
      });
      i++;
      continue;
    }

    // ---- 独立行图片 ----
    const image = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)$/.exec(trimmed);
    if (image) {
      pushBlock(state, {
        type: 'image',
        attrs: { src: image[2], alt: image[1], title: image[3] ?? null },
      });
      i++;
      continue;
    }

    // ---- HTML 表格占位符 → parseHtmlTable 产出表格节点 ----
    // （片段已在入口由 extractHtmlTables 字符级抽取，行循环无形态分支）
    const tablePlaceholder = TABLE_PLACEHOLDER_RE.exec(trimmed);
    if (tablePlaceholder) {
      const tableNode = parseHtmlTable(
        tables[Number(tablePlaceholder[1])] ?? '',
      );
      if (tableNode) {
        pushBlock(state, tableNode);
      }
      i++;
      continue;
    }

    // ---- 表格（首行含 | 且下一行是分隔行）----
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const sep = lines[i + 1].trim();
      if (isTableSeparator(sep) && !/^\s*[-*+]\s/.test(line)) {
        const tableLines = [trimmed, sep];
        i += 2;
        while (
          i < lines.length &&
          lines[i].trim().includes('|') &&
          lines[i].trim() !== ''
        ) {
          tableLines.push(lines[i].trim());
          i++;
        }
        pushBlock(state, buildTable(tableLines));
        continue;
      }
    }

    // ---- 引用块（连续 > 行归并；空引用行 = 段落分隔）----
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      pushBlock(state, buildBlockquote(quoteLines));
      continue;
    }

    // ---- 分隔线（--- / *** / ___ 独立成行；三段以上才成立）----
    if (HR_LINE_RE.test(trimmed)) {
      pushBlock(state, { type: 'horizontalRule' });
      i++;
      continue;
    }

    // ---- 列表（连续列表行收集；嵌套缩进 → Tiptap 嵌套 list，与生成侧
    //      markdownToDocx 的 3 级缩进约定对齐）----
    const firstList = tryMatchListLineEx(line);
    if (firstList) {
      const items: NestedListLine[] = [];
      while (i < lines.length) {
        const l = tryMatchListLineEx(lines[i]);
        if (l) {
          items.push(l);
          i++;
          continue;
        }
        // loose 列表：空行不终止列表——CommonMark 中"空行 + 仍是列表行"只是
        // 松散列表（渲染为多个 <p>），仍是同一个列表。此前遇空行即中断，
        // 把松散有序列表拆成多个列表并重置编号（实测 <ol> 9→17）。
        if (lines[i].trim() === '') {
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === '') j++;
          if (j < lines.length && tryMatchListLineEx(lines[j])) {
            i = j;
            continue;
          }
        }
        break;
      }
      // 宽容处理：首行缩进层级不为 0 时整体左移（顶层列表不应悬空缩进）
      const baseLevel = items[0].level;
      for (const it of items) it.level -= baseLevel;
      const { nodes } = buildNestedList(items);
      for (const n of nodes) pushBlock(state, n);
      continue;
    }

    // ---- 缩进代码块（4 空格 / 1 tab 起行）----
    // 只认"块级起始位置"（上一行是空行或文档开头）：列表项的缩进续行
    // （`- 项\n    说明`）属于列表内容，不能误判成代码块。
    if ((i === 0 || lines[i - 1].trim() === '') && /^(\t| {4})/.test(line)) {
      const codeLines: string[] = [];
      while (i < lines.length) {
        const raw = lines[i];
        if (raw.trim() === '') {
          // 代码块内的空行：后面仍跟缩进行才算块内空行
          let j = i + 1;
          while (j < lines.length && lines[j].trim() === '') j++;
          if (j < lines.length && /^(\t| {4})/.test(lines[j])) {
            for (let k = i; k < j; k++) codeLines.push('');
            i = j;
            continue;
          }
          break;
        }
        if (!/^(\t| {4})/.test(raw)) break;
        codeLines.push(raw.replace(/^\t/, '    ').replace(/^ {4}/, ''));
        i++;
      }
      pushBlock(state, {
        type: 'codeBlock',
        attrs: { language: null },
        content:
          codeLines.length > 0
            ? [{ type: 'text', text: codeLines.join('\n') }]
            : undefined,
      });
      continue;
    }

    // ---- 普通段落 / setext 标题（连续非空、非结构行归并）----
    const paraLines: string[] = [];
    /** 与 paraLines 等长：该行行尾是否有"两个以上空格"（CommonMark 硬换行） */
    const hardBreakAfter: boolean[] = [];
    /** 非 null 表示本段被下一行的 === / --- 下划线升级为 setext 标题 */
    let setextLevel: number | null = null;
    while (i < lines.length) {
      const raw = lines[i];
      const t = raw.trim();
      if (t === '') break;
      // setext 标题：段落文字之后紧跟 ===（h1）或 ---（h2）下划线
      if (paraLines.length > 0) {
        if (/^=+\s*$/.test(t)) {
          setextLevel = 1;
          i++;
          break;
        }
        if (/^-+\s*$/.test(t)) {
          setextLevel = 2;
          i++;
          break;
        }
      }
      if (
        t.startsWith('```') ||
        /^(#{1,6})\s/.test(t) ||
        t.startsWith('>') ||
        tryMatchListLine(raw) ||
        HR_LINE_RE.test(t) ||
        /^!\[[^\]]*\]\([^)\s]+\)$/.test(t) ||
        // 表格占位符行是结构行：段落收集遇到必须断开，否则占位符会被
        // 吞进前一段文字（表格节点丢失）
        TABLE_PLACEHOLDER_RE.test(t)
      ) {
        break;
      }
      paraLines.push(t);
      hardBreakAfter.push(/ {2,}$/.test(raw));
      i++;
    }
    if (paraLines.length > 0) {
      if (setextLevel !== null) {
        // 标题内不承载块级图片，行内图片丢弃（与 ATX 标题一致）
        const discarded: TiptapNode[] = [];
        pushBlock(state, {
          type: 'heading',
          attrs: { level: setextLevel },
          content: segmentsToTextNodes(
            parseInline(paraLines.join(' '), discarded),
          ),
        });
      } else {
        const images: TiptapNode[] = []; // 行内图片：先文后图，保持阅读顺序
        // 末行的行尾空格无意义（段尾不需要换行），只看除末行之外的行
        const hasHardBreak = hardBreakAfter.slice(0, -1).some(Boolean);
        let nodes: TiptapNode[];
        if (!hasHardBreak) {
          // 纯软换行：先合并再解析，产出最少的 text 节点（与旧行为一致）
          nodes = segmentsToTextNodes(parseInline(paraLines.join(' '), images));
        } else {
          nodes = [];
          for (let k = 0; k < paraLines.length; k++) {
            const { texts, images: lineImages } = inlineLine(paraLines[k]);
            if (k > 0) {
              // 上一行行尾两个空格 = 硬换行；否则软换行按空格合并（渲染等价）
              if (hardBreakAfter[k - 1]) {
                nodes.push({ type: 'hardBreak' });
              } else if (texts.length > 0 && nodes.length > 0) {
                nodes.push({ type: 'text', text: ' ' });
              }
            }
            nodes.push(...texts);
            images.push(...lineImages);
          }
        }
        if (nodes.length > 0) {
          pushBlock(state, { type: 'paragraph', content: nodes });
        }
        for (const img of images) pushBlock(state, img);
      }
    }
  }

  // 未闭合的围栏（残缺文档）：剩余内容按 codeBlock 兜底
  if (inFence && fenceBuffer.length > 0) {
    pushBlock(state, {
      type: 'codeBlock',
      attrs: { language: fenceLang || null },
      content: [{ type: 'text', text: fenceBuffer.join('\n') }],
    });
  }

  // 截断可观测：触发上限时回调上报（调用方写告警日志），不再静默丢弃
  if (state.dropped > 0) {
    onTruncated?.(state.dropped);
  }

  if (state.content.length === 0) return null;
  // plan 4.5：为 image 节点赋 imageIndex（配对表或文档序），供编辑器按节点
  // 属性精确定位图片引用
  assignImageIndexes(state.content, options?.imageIndexes);
  // plan 5.3：为块级节点赋 nodeId（导入源头即分配，编辑保存后随 contentJson
  // 持久化，入库分块据此记录 node_id 实现引用定位的坐标化找块）
  assignNodeIds({ type: 'doc', content: state.content });
  return { type: 'doc', content: state.content };
}
