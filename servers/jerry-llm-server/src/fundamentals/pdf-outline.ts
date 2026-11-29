/**
 * PDF 书签/大纲（Outline）生成器
 *
 * 背景：Chrome page.pdf() 不产出书签，pdf-lib 也无高层 Outline API。
 * 本模块用两步补齐：
 *   1. 定位：pdfjs 逐页提取文本，用"单调游标"把每个 Markdown 标题映射到所在页码
 *   2. 写入：pdf-lib 底层 API（PDFContext.assign / PDFDict）手工构建
 *      /Outlines 字典树（First/Last/Prev/Next/Parent/Count 链），并设置
 *      /PageMode /UseOutlines 让阅读器打开时显示导航面板
 *
 * 失败策略：大纲是阅读体验加分项，任何一步失败（pdfjs 不可用 / 结构异常）
 * 都降级返回原始 PDF，绝不阻断文档生成主流程。
 */

import { PDFDocument, PDFName, PDFHexString, PDFRef, PDFDict } from 'pdf-lib';
import { logger } from './logger.js';
import {
  getPdfjs,
  PDFJS_CMAP_URL,
  PDFJS_STANDARD_FONT_URL,
} from './document-parser.js';

/** Markdown 标题（level 已做父子连续性收敛） */
export interface HeadingNode {
  level: number;
  text: string;
}

// ==================== Markdown 标题收集 ====================

/**
 * 从 Markdown 收集 H1~H4 标题（导出供单测使用）
 *
 * - 代码块内的 # 行不视为标题
 * - 行内标记（**bold** / `code` 等）剥离后作为书签标题
 * - 层级收敛：# 后直接跟 ### 时，### 视为 ##（保证书签树父子连续，
 *   否则会出现没有父节点的深层书签，部分阅读器渲染异常）
 */
export function collectHeadings(markdown: string): HeadingNode[] {
  const headings: HeadingNode[] = [];
  let inCodeBlock = false;
  let prevLevel = 0;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine;
    if (line.trim().startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const match = /^(#{1,4})\s+(.+)$/.exec(line.trim());
    if (!match) continue;

    // 层级收敛：新标题层级最多比上一个深一级
    const level = Math.min(match[1].length, prevLevel + 1);
    prevLevel = level;
    // 剥离行内 Markdown 标记：粗体/斜体/行内代码/删除线
    const text = match[2]
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .trim();
    if (text) headings.push({ level, text });
  }
  return headings;
}

// ==================== 标题落点定位 ====================

/**
 * 定位每个标题所在页（0-based；导出供单测使用）
 *
 * 定位算法：单调游标——标题在文档中按出现顺序排列，
 * 从上一个命中页开始向后搜索，天然处理同名标题与乱序风险。
 * 找不到的标题返回 null（写大纲时跳过该节点）。
 *
 * 文本匹配：两侧都去掉全部空白（PDF 提取常在字间插空格，
 * 中文标题去空白比对最稳）。
 */
export async function locateHeadingPages(
  pdfBuffer: Buffer,
  headings: HeadingNode[],
): Promise<Array<number | null>> {
  if (headings.length === 0) return [];
  const pdfjs = await getPdfjs();
  // 参数与 document-parser 完全同口径：cMap/standardFont 是中文 CID 字体
  // 文本提取的必需资源（缺了会导致中文标题提取乱码 → 定位全部失灵）；
  // disableWorker 强制主线程（Node 下 worker 缺浏览器 API）；
  // 其余选项走 as-cast——pdfjs v6 的类型声明滞后
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(pdfBuffer),
    cMapUrl: PDFJS_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDFJS_STANDARD_FONT_URL,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableWorker: true,
  } as Record<string, unknown>);
  const doc = await loadingTask.promise;
  try {
    // 逐页提取并归一化文本
    const pageTexts: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      pageTexts.push(
        content.items.map((it) => ('str' in it ? it.str : '')).join(''),
      );
      // cleanup 的返回类型在 pdfjs v6 声明为 void（实现可能返回 Promise）：
      // 尽力而为的页面释放即可，资源最终由 finally 中的 loadingTask.destroy() 兜底
      page.cleanup();
    }
    const normalizedPages = pageTexts.map((t) => t.replace(/\s+/g, ''));

    const result: Array<number | null> = [];
    let cursor = 0; // 上一个命中的页码（含，不同标题可在同页连续命中）
    let lastNeedle = '';
    for (const h of headings) {
      const needle = h.text.replace(/\s+/g, '');
      // 与上一个标题同文本时从下一页开始搜：同名标题（如多个"总结"）
      // 是不同章节，不应重复命中同一页；代价是同页双同名标题的场景会漏第二个
      const start = needle === lastNeedle ? cursor + 1 : cursor;
      let found: number | null = null;
      for (let p = start; p < normalizedPages.length; p++) {
        if (normalizedPages[p].includes(needle)) {
          found = p;
          cursor = p;
          break;
        }
      }
      lastNeedle = needle;
      result.push(found);
    }
    return result;
  } finally {
    // 释放 loadingTask（fake worker 模式下持有全部页面数据）
    await loadingTask.destroy();
  }
}

// ==================== 大纲写入（pdf-lib 底层） ====================

/** 待写大纲的扁平节点：标题 + 命中页码 */
interface OutlineFlatNode {
  level: number;
  text: string;
  page: number;
}

/** 按层级把扁平节点组建成树（层级已连续，直接栈式建树） */
interface TreeNode extends OutlineFlatNode {
  children: TreeNode[];
}

function buildTree(nodes: OutlineFlatNode[]): TreeNode[] {
  const top: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (const node of nodes) {
    const wrapped: TreeNode = { ...node, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    if (stack.length === 0) top.push(wrapped);
    else stack[stack.length - 1].children.push(wrapped);
    stack.push(wrapped);
  }
  return top;
}

/** 书签标题最大字符数：超长标题只撑宽阅读器侧边栏，无信息增益 */
const MAX_OUTLINE_TITLE_LENGTH = 200;

/**
 * 把书签树写入 PDF（导出供单测使用）
 *
 * @param pdfBuffer 原始 PDF
 * @param flatNodes 已定位页码的扁平标题列表（page 为 0-based）
 * @returns 带 /Outlines 的新 PDF Buffer
 */
export async function addOutline(
  pdfBuffer: Buffer,
  flatNodes: OutlineFlatNode[],
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
  const pageRefs = pdfDoc.getPages().map((p) => p.ref);
  if (pageRefs.length === 0) return pdfBuffer;

  const context = pdfDoc.context;
  const tree = buildTree(flatNodes);

  const outlinesRef = context.nextRef();

  // 页码越界时钳到最后一页（防御 pdfjs 页数与 pdf-lib 页数不一致的极端情况）
  const destPageRef = (page: number): PDFRef =>
    pageRefs[Math.min(Math.max(page, 0), pageRefs.length - 1)];

  interface Built {
    ref: PDFRef;
    /** 该节点及全部后代总数（全部展开可见） */
    count: number;
  }

  const buildLevel = (
    nodes: TreeNode[],
    parentRef: PDFRef,
  ): { first: PDFRef; last: PDFRef; count: number } | null => {
    if (nodes.length === 0) return null;
    const built: Built[] = [];
    for (const node of nodes) {
      const ref = context.nextRef();
      const childInfo = buildLevel(node.children, ref);
      // Count = 全部展开时的可见后代数；buildLevel 返回值已含直接子节点，直接取用
      const count = childInfo ? childInfo.count : 0;
      // 书签标题截断（按码点切，中文/emoji 不产生半个字符）
      const title = [...node.text].slice(0, MAX_OUTLINE_TITLE_LENGTH).join('');
      context.assign(
        ref,
        context.obj({
          Type: PDFName.of('Outline'),
          Title: PDFHexString.fromText(title),
          Parent: parentRef,
          Dest: context.obj([destPageRef(node.page), PDFName.of('Fit')]),
          ...(childInfo
            ? {
                First: childInfo.first,
                Last: childInfo.last,
                Count: count,
              }
            : {}),
        }),
      );
      built.push({ ref, count });
    }
    // 兄弟链：Prev/Next 双向链接
    for (let i = 0; i < built.length; i++) {
      const dict = context.lookup(built[i].ref) as PDFDict;
      if (i > 0) dict.set(PDFName.of('Prev'), built[i - 1].ref);
      if (i < built.length - 1) dict.set(PDFName.of('Next'), built[i + 1].ref);
    }
    return {
      first: built[0].ref,
      last: built[built.length - 1].ref,
      count: built.reduce((acc, b) => acc + 1 + b.count, 0),
    };
  };

  const rootInfo = buildLevel(tree, outlinesRef);
  if (rootInfo) {
    context.assign(
      outlinesRef,
      context.obj({
        Type: PDFName.of('Outlines'),
        First: rootInfo.first,
        Last: rootInfo.last,
        Count: rootInfo.count,
      }),
    );
    pdfDoc.catalog.set(PDFName.of('Outlines'), outlinesRef);
    // 打开 PDF 时自动显示书签导航面板
    pdfDoc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  }

  const out = await pdfDoc.save();
  return Buffer.from(out);
}

// ==================== 编排入口 ====================

/**
 * 为 PDF 添加书签大纲（markdownToPdf 的后处理步骤）
 *
 * 流程：收集标题 → 无标题直接返回 → pdfjs 定位页码 → pdf-lib 写大纲。
 * 任一步骤失败降级返回原始 buffer（大纲是加分项，不阻断主流程）。
 */
export async function addPdfOutline(
  pdfBuffer: Buffer,
  markdown: string,
): Promise<Buffer> {
  try {
    const headings = collectHeadings(markdown);
    if (headings.length === 0) return pdfBuffer;

    const pages = await locateHeadingPages(pdfBuffer, headings);
    const located: OutlineFlatNode[] = [];
    for (let i = 0; i < headings.length; i++) {
      const page = pages[i];
      if (page != null) located.push({ ...headings[i], page });
    }
    if (located.length === 0) {
      logger.warn('PDF 书签定位全部未命中，跳过大纲写入', {
        module: 'PdfOutline',
        headingCount: headings.length,
      });
      return pdfBuffer;
    }

    const out = await addOutline(pdfBuffer, located);
    logger.info('PDF 书签大纲写入完成', {
      module: 'PdfOutline',
      total: located.length,
      topLevel: located.filter((n) => n.level === 1).length,
    });
    return out;
  } catch (error) {
    logger.warn('PDF 书签大纲写入失败，降级返回原始 PDF', {
      module: 'PdfOutline',
      error: error instanceof Error ? error.message : String(error),
    });
    return pdfBuffer;
  }
}
