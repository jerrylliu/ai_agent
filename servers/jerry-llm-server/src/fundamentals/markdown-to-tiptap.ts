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
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TiptapNode = Record<string, any>;

/** 解析中间态：块级节点队列 */
interface ParseState {
  content: TiptapNode[];
  /** 最多 500 个顶层节点，防恶意大文档（与旧实现上限一致） */
  pushed: number;
}

const MAX_TOP_LEVEL_NODES = 500;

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

function pushBlock(state: ParseState, node: TiptapNode | null): void {
  if (!node) return;
  if (state.pushed >= MAX_TOP_LEVEL_NODES) return;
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
}

function tryMatchListLineEx(line: string): NestedListLine | null {
  const m = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
  if (!m) return null;
  const indent = m[1].replace(/\t/g, '  ').length;
  return {
    ordered: /\d/.test(m[2]),
    text: m[3],
    level: Math.min(Math.floor(indent / 2), 2),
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
      nodes.push({
        type: ordered ? 'orderedList' : 'bulletList',
        content: listItems,
      });
    }
    // level 比当前浅（本层结束由外层 while 处理）或同层类型切换 → 开新组
  }
  return { nodes, next: i };
}

function tryMatchListLine(line: string): ListLine | null {
  const ex = tryMatchListLineEx(line);
  return ex ? { ordered: ex.ordered, text: ex.text } : null;
}

/**
 * 解析 markdown 文本为 Tiptap doc JSON（主入口）。
 * 空文本返回 null（调用方决定空文档兜底）。
 */
export function markdownToTiptapJson(markdown: string): unknown {
  const state: ParseState = { content: [], pushed: 0 };
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  let inFence = false;
  let fenceLang = '';
  const fenceBuffer: string[] = [];

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // ---- 围栏代码块（``` 开闭，开栏可带语言）----
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        inFence = true;
        fenceLang = trimmed.slice(3).trim();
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
      fenceBuffer.push(line);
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

    // ---- HTML 表格块（MinerU 对合并单元格等复杂表格输出 <table> HTML 片段，
    //      不是 markdown 管道表格）→ 委托 html-to-tiptap 的表格解析 ----
    if (/^<table[\s>]/i.test(trimmed)) {
      const htmlLines: string[] = [line];
      i++;
      while (i < lines.length) {
        htmlLines.push(lines[i].trim());
        const t = lines[i].trim();
        i++;
        if (/<\/table>/i.test(t)) break;
      }
      const tableNode = parseHtmlTable(htmlLines.join('\n'));
      if (tableNode) {
        pushBlock(state, tableNode);
      }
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

    // ---- 引用块（连续 > 行归并）----
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      pushBlock(state, {
        type: 'blockquote',
        content: inlineBlocks(quoteLines, 'paragraph'),
      });
      continue;
    }

    // ---- 列表（连续列表行收集；嵌套缩进 → Tiptap 嵌套 list，与生成侧
    //      markdownToDocx 的 3 级缩进约定对齐）----
    const firstList = tryMatchListLineEx(line);
    if (firstList) {
      const items: NestedListLine[] = [];
      while (i < lines.length) {
        const l = tryMatchListLineEx(lines[i]);
        if (!l) break;
        items.push(l);
        i++;
      }
      // 宽容处理：首行缩进层级不为 0 时整体左移（顶层列表不应悬空缩进）
      const baseLevel = items[0].level;
      for (const it of items) it.level -= baseLevel;
      const { nodes } = buildNestedList(items);
      for (const n of nodes) pushBlock(state, n);
      continue;
    }

    // ---- 普通段落（连续非空、非结构行归并）----
    const paraLines: string[] = [];
    while (i < lines.length) {
      const t = lines[i].trim();
      if (
        t === '' ||
        t.startsWith('```') ||
        /^(#{1,6})\s/.test(t) ||
        t.startsWith('>') ||
        tryMatchListLine(lines[i]) ||
        /^!\[[^\]]*\]\([^)\s]+\)$/.test(t)
      ) {
        break;
      }
      paraLines.push(t);
      i++;
    }
    if (paraLines.length > 0) {
      const images: TiptapNode[] = []; // 行内图片：先文后图，保持阅读顺序
      const texts = segmentsToTextNodes(
        parseInline(paraLines.join(' '), images),
      );
      if (texts.length > 0) {
        pushBlock(state, { type: 'paragraph', content: texts });
      }
      for (const img of images) pushBlock(state, img);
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

  if (state.content.length === 0) return null;
  return { type: 'doc', content: state.content };
}
