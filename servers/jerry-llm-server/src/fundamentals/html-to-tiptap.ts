/**
 * HTML → Tiptap JSONContent 结构化转换器（纯函数，依赖 cheerio）
 *
 * 为什么存在：Word 解析（mammoth）产出的是**带完整语义结构的 HTML**——
 * 表格/标题/列表/加粗/图片全在其中，但旧的 htmlToText 把它压成纯文本，
 * 结构在提取那一刻就丢了（2026-12-01 用户实测"合同表格只剩文字流"）。
 * 本模块直接消费 mammoth HTML 产出 Tiptap 节点，编辑模式的结构还原
 * 以此为准（方案三第一步；"视觉原模原样"由后续预览模式负责）。
 *
 * 同时服务 PDF（MinerU）路径：MinerU 对复杂表格（合并单元格等）输出
 * 内嵌 <table> HTML 片段，markdown-to-tiptap 检测到该块时委托本模块
 * 的 parseHtmlTable 解析。
 *
 * 图片：mammoth 的 <img src="data:..."> 体积巨大，word.ts 已把它替换为
 * <img data-asset-index="N">（指向 images 数组下标）；本模块遇 img 时用
 * 注入的 saveAsset 落盘换 URL（与 image-placeholder.ts 同一落盘约定）。
 *
 * 类型说明：cheerio 1.x 把 AST 节点类型放在 domhandler 包里，而 domhandler
 * 只是传递依赖（pnpm 隔离，不可直接 import）。这里定义**最小结构类型
 * AstNode** 与 cheerio 的真实节点做结构化衔接——cheerio 节点天然可赋值给
 * AstNode（type/tagName/childNodes/data 均兼容），回调 $ 时经
 * CheerioInput 恢复 cheerio 类型。
 */

import * as cheerio from 'cheerio';
import type { ImageAsset } from './image-extractor';
import { assignNodeIds } from './block-nodes';

/** cheerio AST 节点最小结构（domhandler 结构化替身，见文件头类型说明） */
interface AstNode {
  type: string;
  tagName?: string;
  childNodes?: AstNode[];
  data?: string;
}

/** cheerio $() 的入参类型（不 import domhandler 的具名引用方式） */
type CheerioInput = Parameters<cheerio.CheerioAPI>[0];

/** Tiptap JSONContent（宽松索引，与 markdown-to-tiptap 同约定） */

type TiptapNode = Record<string, any>;

/** 注入式落盘：buffer → 可访问 URL（复用 image-placeholder 的 saver 形状） */
export type AssetSaver = (buffer: Buffer, ext: string, seq: number) => string;

/** 转换上下文：图片资源 + 落盘回调 */
export interface HtmlToTiptapContext {
  images: ImageAsset[];
  saveAsset: AssetSaver;
}

// ==================== 内联元素 ====================

/**
 * 递归解析内联内容（p/h1~h6/li 内部）：b/strong/i/em/code/a/br/img。
 * @returns text/hardBreak/image 节点数组（image 是块级节点，调用方决定去留）
 */
function parseInlineNodes(
  $: cheerio.CheerioAPI,
  el: AstNode,
  ctx: HtmlToTiptapContext,
): TiptapNode[] {
  const nodes: TiptapNode[] = [];

  const walk = (node: AstNode, marks: TiptapNode[]): void => {
    if (node.type === 'text') {
      const raw = node.data ?? '';
      // 折叠空白（HTML 语义）；纯空白节点跳过（块间缩进/换行不产生空段落）
      const text = raw.replace(/\s+/g, ' ');
      if (text.trim().length === 0) return;
      nodes.push(
        marks.length > 0
          ? { type: 'text', text, marks }
          : { type: 'text', text },
      );
      return;
    }
    if (node.type !== 'tag') return;
    const el = node;
    switch (el.tagName) {
      case 'br':
        nodes.push({ type: 'hardBreak' });
        return;
      case 'img': {
        const imgNode = buildImageNode($, el, ctx);
        if (imgNode) nodes.push(imgNode);
        return;
      }
      case 'b':
      case 'strong':
        el.childNodes?.forEach((c) => walk(c, [...marks, { type: 'bold' }]));
        return;
      case 'i':
      case 'em':
        el.childNodes?.forEach((c) => walk(c, [...marks, { type: 'italic' }]));
        return;
      case 'code':
        el.childNodes?.forEach((c) => walk(c, [...marks, { type: 'code' }]));
        return;
      case 'a': {
        const href = $(el as unknown as CheerioInput).attr('href') ?? '';
        el.childNodes?.forEach((c) =>
          walk(c, [...marks, { type: 'link', attrs: { href } }]),
        );
        return;
      }
      case 'span':
        // mammoth 用 span 包高亮等语义，无对应 mark，透明穿透
        el.childNodes?.forEach((c) => walk(c, marks));
        return;
      default: {
        // 未知行内元素：取纯文本降级（不丢内容）
        const text = $(el as unknown as CheerioInput)
          .text()
          .replace(/\s+/g, ' ')
          .trim();
        if (text) nodes.push({ type: 'text', text });
        return;
      }
    }
  };

  el.childNodes?.forEach((c) => walk(c, []));
  return nodes;
}

/** <img data-asset-index="N"> → image 节点（落盘换 URL）；无法配对时返回 null */
function buildImageNode(
  $: cheerio.CheerioAPI,
  el: AstNode,
  ctx: HtmlToTiptapContext,
): TiptapNode | null {
  const indexStr = $(el as unknown as CheerioInput).attr('data-asset-index');
  if (indexStr === undefined) return null; // 占位 img（已被移除的小图标等）
  const idx = Number(indexStr);
  const asset = ctx.images[idx];
  if (!asset || !asset.buffer || asset.buffer.length === 0) return null;
  const ext = inferExtension(asset.originalPath);
  const url = ctx.saveAsset(asset.buffer, ext, idx + 1);
  const alt = (asset.caption ?? '').replace(/[[\]]/g, '').trim();
  // imageIndex = data-asset-index（0 基，与 images 数组下标/ImageAsset.sourceIndex
  // /图片描述块 image_source_index 元数据同源，plan 4.5）：编辑器图片节点据此
  // 被引用定位按属性精确查找
  return {
    type: 'image',
    attrs: { src: url, alt, title: null, imageIndex: idx },
  };
}

function inferExtension(originalPath: string | undefined): string {
  const ext = (originalPath ?? '').split('.').pop()?.toLowerCase() ?? '';
  if (/^(png|jpe?g|gif|bmp|webp|tiff)$/.test(ext)) {
    return ext === 'jpeg' ? 'jpg' : ext;
  }
  return 'png';
}

// ==================== 表格 ====================

/**
 * 解析 HTML 表格片段 → Tiptap table 节点（供本模块与 markdown-to-tiptap 共用）。
 * 支持 thead/tbody/混合 tr、td/th（th→tableHeader）、colspan/rowspan。
 * @param tableHtml 以 <table 开头的 HTML 片段
 * @returns table 节点；无法解析返回 null
 */
export function parseHtmlTable(tableHtml: string): TiptapNode | null {
  const $ = cheerio.load(tableHtml);
  const table = $('table').first();
  if (table.length === 0) return null;

  // 单元格内不落盘图片（表格单元格里的内嵌图罕见；配对复杂度不值得），
  // 传空 images + 空 saver 使 img 节点自然缺失
  const cellCtx: HtmlToTiptapContext = { images: [], saveAsset: () => '' };

  const cellToNode = (
    el: AstNode,
    type: 'tableHeader' | 'tableCell',
  ): TiptapNode => {
    const $cell = $(el as unknown as CheerioInput);
    const paras: TiptapNode[] = [];
    const children = el.childNodes ?? [];
    if (children.length > 0) {
      for (const child of children) {
        if (child.type !== 'tag') continue;
        const content = parseInlineNodes($, child, cellCtx);
        paras.push({
          type: 'paragraph',
          content: content.length > 0 ? content : undefined,
        });
      }
    }
    if (paras.length === 0) {
      const inline = parseInlineNodes($, el, cellCtx);
      paras.push({
        type: 'paragraph',
        content: inline.length > 0 ? inline : undefined,
      });
    }
    const colspan = Number($cell.attr('colspan') ?? 1);
    const rowspan = Number($cell.attr('rowspan') ?? 1);
    const hasSpan = colspan > 1 || rowspan > 1;
    return {
      type,
      ...(hasSpan
        ? {
            attrs: {
              ...(colspan > 1 ? { colspan } : {}),
              ...(rowspan > 1 ? { rowspan } : {}),
            },
          }
        : {}),
      content: paras,
    };
  };

  const rows: TiptapNode[] = [];
  table.find('tr').each((_, tr) => {
    const $tr = $(tr);
    const cells: TiptapNode[] = [];
    $tr
      .children()
      .toArray()
      .forEach((c) => {
        const cel = c as unknown as AstNode;
        if (cel.type !== 'tag') return;
        if (cel.tagName === 'td' || cel.tagName === 'th') {
          cells.push(
            cellToNode(cel, cel.tagName === 'th' ? 'tableHeader' : 'tableCell'),
          );
        }
      });
    if (cells.length > 0) rows.push({ type: 'tableRow', content: cells });
  });
  if (rows.length === 0) return null;
  return { type: 'table', content: rows };
}

// ==================== 块级主循环 ====================

/** 块级元素 → Tiptap 节点（列表/引用递归）；返回 null 表示跳过 */
function parseBlock(
  $: cheerio.CheerioAPI,
  el: AstNode,
  ctx: HtmlToTiptapContext,
  out: TiptapNode[],
  pushed: { n: number; dropped: number },
  maxNodes: number,
): void {
  const push = (node: TiptapNode | null): void => {
    if (!node) return;
    if (pushed.n < maxNodes) {
      pushed.n++;
      out.push(node);
    } else {
      pushed.dropped++;
    }
  };
  const inlineContent = (): TiptapNode[] | undefined => {
    const content = parseInlineNodes($, el, ctx);
    return content.length > 0 ? content : undefined;
  };

  switch (el.tagName) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      // 编辑器仅配 1~4 级标题样式，5/6 截断为 4（与 markdown 转换器一致）
      const level = Math.min(Number(el.tagName?.slice(1)), 4);
      push({ type: 'heading', attrs: { level }, content: inlineContent() });
      return;
    }
    case 'p':
      push({ type: 'paragraph', content: inlineContent() });
      return;
    case 'blockquote': {
      const inner: TiptapNode[] = [];
      el.childNodes?.forEach((c) => {
        if (c.type === 'tag') {
          parseBlock($, c, ctx, inner, pushed, maxNodes);
        }
      });
      push({
        type: 'blockquote',
        content: inner.length > 0 ? inner : [{ type: 'paragraph' }],
      });
      return;
    }
    case 'ul':
    case 'ol': {
      const items: TiptapNode[] = [];
      el.childNodes?.forEach((c) => {
        const li = c;
        if (li.type !== 'tag' || li.tagName !== 'li') return;
        const liContent: TiptapNode[] = [];
        li.childNodes?.forEach((cc) => {
          if (cc.type !== 'tag') return;
          // 嵌套列表拍平到外层（够用即可，深层嵌套手册极少见）
          parseBlock($, cc, ctx, liContent, pushed, maxNodes);
        });
        // li 只有裸文本时包一段；有块级子元素但无段落时补空段（Tiptap 要求
        // listItem 首子节点为 paragraph）
        if (liContent.length === 0) {
          const content = parseInlineNodes($, li, ctx);
          liContent.push({
            type: 'paragraph',
            content: content.length > 0 ? content : undefined,
          });
        } else if (!liContent.some((n) => n.type === 'paragraph')) {
          liContent.unshift({ type: 'paragraph', content: undefined });
        }
        items.push({ type: 'listItem', content: liContent });
      });
      if (items.length > 0) {
        push({
          type: el.tagName === 'ol' ? 'orderedList' : 'bulletList',
          content: items,
        });
      }
      return;
    }
    case 'pre': {
      const code = $(el as unknown as CheerioInput)
        .text()
        .replace(/\r\n/g, '\n');
      const langClass =
        $(el as unknown as CheerioInput)
          .find('code')
          .attr('class') ?? '';
      const lang = /language-([\w+-]+)/.exec(langClass)?.[1] ?? null;
      push({
        type: 'codeBlock',
        attrs: { language: lang },
        content: code.length > 0 ? [{ type: 'text', text: code }] : undefined,
      });
      return;
    }
    case 'table':
      // $.html(el) 返回外层 HTML（含 <table> 本体）；$(el).html() 只有内部
      // 片段，parseHtmlTable 会因找不到 <table> 而返回 null
      push(parseHtmlTable($.html(el as unknown as CheerioInput)));
      return;
    case 'img': {
      const img = buildImageNode($, el, ctx);
      if (img) push(img);
      return;
    }
    case 'hr':
      push({ type: 'horizontalRule' });
      return;
    default: {
      // div 等容器：递归子块；纯文本容器包段落（不丢内容）
      const blockChildren = (el.childNodes ?? []).filter(
        (c) => c.type === 'tag',
      );
      if (blockChildren.length > 0) {
        for (const c of blockChildren) {
          parseBlock($, c, ctx, out, pushed, maxNodes);
        }
      } else {
        const content = parseInlineNodes($, el, ctx);
        if (content.length > 0) {
          push({ type: 'paragraph', content });
        }
      }
      return;
    }
  }
}

/**
 * HTML → Tiptap doc JSON（主入口，Word mammoth HTML 消费方）。
 * 空/无块级内容返回 null（调用方兜底）。
 *
 * @param html mammoth 产出的 HTML
 * @param ctx 图片落盘上下文
 * @param onTruncated 触发节点上限截断时的回调（参数为被丢弃的块数）；
 *        未截断不回调。审查修正：原上限 1500 且静默丢弃，长 Word 文档
 *        编辑器打开内容不完整（与 markdown 路径同款问题），放宽到 20000
 *        并把截断可观测化。
 */
export function htmlToTiptapJson(
  html: string,
  ctx: HtmlToTiptapContext,
  onTruncated?: (droppedBlocks: number) => void,
): unknown {
  const $ = cheerio.load(html);
  const MAX_NODES = 20000; // HTML 含大量小元素，上限放宽于 markdown 路径
  const out: TiptapNode[] = [];
  const pushed = { n: 0, dropped: 0 };

  // 分别取 body / root 的 contents（两者 Cheerio 泛型不同，不能共用中间变量）
  const rootNodes: unknown[] =
    $('body').length > 0
      ? ($('body').contents().toArray() as unknown[])
      : ($.root().contents().toArray() as unknown[]);
  rootNodes.forEach((node) => {
    const el = node as AstNode;
    if (el.type === 'text') {
      const text = (el.data ?? '').replace(/\s+/g, ' ').trim();
      if (text) {
        if (pushed.n >= MAX_NODES) {
          pushed.dropped++;
        } else {
          pushed.n++;
          out.push({ type: 'paragraph', content: [{ type: 'text', text }] });
        }
      }
      return;
    }
    if (el.type !== 'tag') return;
    parseBlock($, el, ctx, out, pushed, MAX_NODES);
  });

  // 截断可观测：触发上限时回调上报（调用方写告警日志），不再静默丢弃
  if (pushed.dropped > 0) {
    onTruncated?.(pushed.dropped);
  }

  if (out.length === 0) return null;
  // plan 5.3：块级 nodeId 注入（三类导入路径统一走 assignNodeIds）
  const doc = { type: 'doc', content: out };
  assignNodeIds(doc);
  return doc;
}
