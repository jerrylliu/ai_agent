/**
 * 文档生成器 —— Markdown → HTML / PDF / DOCX / MD
 *
 * 设计目标：
 *   提供统一的 Markdown 转换入口，让 generate_document 工具可以输出四种主流文档格式。
 *
 * 实现方案：
 *   - HTML：marked 渲染 Markdown，再包一层基础排版样式
 *   - PDF ：复用 multimodal-output 中的 puppeteer 单例，加载 HTML 后调用 page.pdf()
 *           （默认开启页脚页码 + 书签大纲，withPageNumbers/withOutline=false 可关闭）
 *   - DOCX：使用 docx 库逐段构造段落（支持标题/段落/列表/粗体/代码块/引用/
 *           Markdown 表格/图片(http/https/data URL)/超链接）
 *   - XLSX：正文按"sheet 结构化文本"协议（Sheet: 名称 + CSV 行）还原为 Excel
 *           工作簿，复用 document-parser 的 sheetTextToXlsx（含公式改写能力）
 *   - MD  ：原样输出 Markdown 字节（UTF-8，不写 BOM，参考 markdownToMd）
 *
 * 中文渲染：
 *   PDF 在 Docker 中依赖 fonts-noto-cjk（已在 Dockerfile 中安装）。
 *   本地 Windows 默认走系统字体，无需额外处理。
 *
 * 安全说明：
 *   marked 默认会保留内联 HTML，不要把不可信 content 直接传入；
 *   工具调用方应仅传递 LLM 生成的或可信的 Markdown 内容。
 */

import fs from 'node:fs';
import path from 'node:path';
import { marked } from 'marked';
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
  LevelFormat,
  Table,
  TableRow,
  TableCell,
  WidthType,
  ImageRun,
  ExternalHyperlink,
  Footer,
  PageNumber,
  Bookmark,
  InternalHyperlink,
} from 'docx';
import ExcelJS from 'exceljs';
import { PDFDocument } from 'pdf-lib';
import { getBrowser } from './tools/multimodal-output';
import { logger } from './logger';
import { config, runtimePaths } from './config';
import { isPrivateHost } from './url-guard';
import { SHEET_HEADING_RE, sheetTextToXlsx } from './document-parser.js';
import { addPdfOutline } from './pdf-outline.js';
import {
  renderMermaidToPng,
  replaceMermaidFencesWithImages,
  type MermaidPng,
} from './mermaid-render.js';

// ==================== DOCX 目录（静态链接式） ====================

/** 目录锚点前缀：书签 id 与内部超链接 anchor 共用，按标题出现顺序编号 */
const TOC_ANCHOR_PREFIX = 'toc-anchor-';

/** 目录条目：标题层级 + 文本 + 书签锚点 */
interface DocxTocHeading {
  level: number;
  text: string;
  anchor: string;
}

/**
 * 预扫描 markdown 收集标题生成目录条目（纯函数，便于测试）。
 *
 * 与主循环标题分支共享同一正则（#{1,4}\s+）与同一跳过代码块规则，
 * anchor 按出现顺序编号——主循环的 headingAnchorIndex 计数器与其严格配对，
 * 任何一处判定规则改动必须两处同步。
 */
export function collectDocxHeadings(markdown: string): DocxTocHeading[] {
  const headings: DocxTocHeading[] = [];
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = /^(#{1,4})\s+(.+)$/.exec(line);
    if (m) {
      headings.push({
        level: m[1].length,
        text: m[2].trim(),
        anchor: `${TOC_ANCHOR_PREFIX}${headings.length}`,
      });
    }
  }
  return headings;
}

// ==================== HTML 生成 ====================
/** 内置文档样式：黑白稳重，便于 PDF 打印和邮件查看 */
const DEFAULT_HTML_STYLE = `
  body { font-family: "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.7; color: #1f2937; max-width: 760px; margin: 40px auto; padding: 0 24px; }
  h1, h2, h3, h4 { color: #111827; line-height: 1.3; margin-top: 1.6em; }
  h1 { font-size: 1.9rem; border-bottom: 2px solid #e5e7eb; padding-bottom: 8px; }
  h2 { font-size: 1.5rem; border-bottom: 1px solid #e5e7eb; padding-bottom: 6px; }
  h3 { font-size: 1.2rem; }
  p { margin: 0.8em 0; }
  ul, ol { padding-left: 1.6em; }
  li { margin: 0.3em 0; }
  code { background: #f3f4f6; padding: 2px 6px; border-radius: 3px; font-family: "JetBrains Mono", Consolas, monospace; font-size: 0.9em; }
  pre { background: #f3f4f6; padding: 12px 16px; border-radius: 6px; overflow-x: auto; }
  pre code { background: transparent; padding: 0; }
  blockquote { border-left: 4px solid #d1d5db; padding-left: 14px; color: #6b7280; margin: 1em 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #e5e7eb; padding: 8px 12px; text-align: left; }
  th { background: #f9fafb; font-weight: 600; }
  hr { border: none; border-top: 1px solid #e5e7eb; margin: 2em 0; }
  .doc-title { text-align: center; font-size: 2.2rem; margin-bottom: 0; }
  .doc-meta { text-align: center; color: #6b7280; font-size: 0.9rem; margin-bottom: 2.4em; }
`;

export interface MarkdownToHtmlOptions {
  /** 文档标题（不传则使用内容中的第一个标题） */
  title?: string;
  /** 是否在正文上方插入标题与生成时间 */
  withHeader?: boolean;
  /** 自定义额外样式（追加在默认样式之后） */
  extraStyle?: string;
  /** 文字水印：斜向显示在每页中央（position:fixed 在打印时分页自动重复） */
  watermark?: string;
}

/**
 * 生成水印层 HTML（每页居中斜向文字）
 * 用 CSS 而非 pdf-lib 画水印的原因：pdf-lib 标准字体不支持中文，
 * 嵌入中文字体需要额外的 fontkit + 字体文件；CSS 方案零依赖且中文友好。
 */
/** 水印最大字符数：72px 斜向文本超过约 40 字符会横向溢出页面 */
const MAX_WATERMARK_LENGTH = 40;

function buildWatermarkHtml(text: string): string {
  // 源头截断：超长水印（如模型误把整句话当水印）不破坏页面布局
  const safeText = [...text].slice(0, MAX_WATERMARK_LENGTH).join('');
  const style = `
  .doc-watermark {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%) rotate(-45deg);
    font-size: 72px;
    font-weight: 600;
    color: rgba(0, 0, 0, 0.05);
    white-space: nowrap;
    pointer-events: none;
    user-select: none;
    z-index: 9999;
  }`;
  return `<style>${style}</style><div class="doc-watermark">${escapeHtml(safeText)}</div>`;
}

/** Markdown → 完整 HTML 字符串 */
export function markdownToHtml(
  markdown: string,
  options: MarkdownToHtmlOptions = {},
): string {
  const {
    title = '',
    withHeader = true,
    extraStyle = '',
    watermark = '',
  } = options;
  // marked 11+ 默认同步，但类型签名是 string | Promise<string>，统一转字符串
  const body = String(marked.parse(markdown, { async: false }));

  const headerHtml =
    withHeader && title
      ? `<h1 class="doc-title">${escapeHtml(title)}</h1>
       <div class="doc-meta">生成时间：${new Date().toLocaleString('zh-CN')}</div>`
      : '';

  const watermarkHtml = watermark ? buildWatermarkHtml(watermark) : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title || 'Document')}</title>
  <style>${DEFAULT_HTML_STYLE}${extraStyle}</style>
</head>
<body>
  ${watermarkHtml}
  ${headerHtml}
  ${body}
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== PDF 生成 ====================

export interface MarkdownToPdfOptions extends MarkdownToHtmlOptions {
  /** 纸张尺寸：默认读取 config.document.pdfFormat */
  format?: 'A4' | 'Letter' | 'Legal';
  /** 页边距 */
  margin?: { top?: string; right?: string; bottom?: string; left?: string };
  /** 是否在页脚显示页码（第 x / 共 y 页），默认开启 */
  withPageNumbers?: boolean;
  /** 是否生成书签大纲（按 Markdown 标题定位页码写入 /Outlines），默认开启 */
  withOutline?: boolean;
}

/** Markdown → PDF Buffer（用 Puppeteer 渲染 HTML 为 PDF） */
export async function markdownToPdf(
  markdown: string,
  options: MarkdownToPdfOptions = {},
): Promise<Buffer> {
  // mermaid 围栏先渲染成 data URL 图片，marked 会将其转为 <img>；
  // 渲染失败的图表保留原围栏（源码仍可见，不丢内容）
  const prepared = await replaceMermaidFencesWithImages(markdown);
  const html = markdownToHtml(prepared, options);
  const format =
    options.format || (config.document.pdfFormat as 'A4' | 'Letter' | 'Legal');
  const margin = options.margin || {
    top: '20mm',
    right: '18mm',
    bottom: '20mm',
    left: '18mm',
  };
  // 页脚页码：Puppeteer 的 footerTemplate 只能渲染在页边距区域内，
  // 默认 20mm 下边距足够容纳；页码用 Chrome 内置 class（pageNumber/totalPages）
  const withPageNumbers = options.withPageNumbers !== false;
  // 书签大纲：按 Markdown 标题定位页码写入 /Outlines（pdf-outline 内部失败自动降级）
  const withOutline = options.withOutline !== false;

  const browser = await getBrowser();
  const page = await browser.newPage();
  let pdfBuffer: Buffer;
  try {
    await page.setContent(html, {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    // 等待字体加载，避免 PDF 中文字体未就绪
    await page.evaluateHandle('document.fonts.ready');

    const pdfData = await page.pdf({
      format,
      margin,
      printBackground: true,
      ...(withPageNumbers
        ? {
            displayHeaderFooter: true,
            // headerTemplate 必须给空内容占位，否则 Chrome 会渲染默认页头
            headerTemplate: '<div></div>',
            footerTemplate:
              '<div style="font-size:9px;color:#6b7280;width:100%;text-align:center;">' +
              '<span class="pageNumber"></span> / <span class="totalPages"></span>' +
              '</div>',
          }
        : {}),
    });
    // 统一返回 Node Buffer（在不同 puppeteer 版本中 page.pdf() 可能返回 Uint8Array）
    pdfBuffer = Buffer.from(pdfData);
  } finally {
    try {
      await page.close();
    } catch {
      /* ignore */
    }
  }

  // 后处理 1：书签大纲（pdfjs 定位标题落点 + pdf-lib 写 /Outlines，失败降级原样返回）
  const outlined = withOutline
    ? await addPdfOutline(pdfBuffer, markdown)
    : pdfBuffer;
  // 后处理 2：文档元数据（Title/Creator/创建时间，失败降级返回输入 buffer）
  return withPdfMetadata(outlined, {
    title: options.title,
    watermark: options.watermark,
  });
}

/**
 * pdf-lib 元数据后处理：为 PDF 写入 Title / Creator / Producer / 创建时间
 * @param pdfBuffer Puppeteer 产出的原始 PDF
 * @param meta.title 文档标题（同时作为 PDF Title 元数据）
 * @param meta.watermark 水印文字：仅用于决定 Creator 描述，水印本体由 HTML/CSS 层渲染
 */
async function withPdfMetadata(
  pdfBuffer: Buffer,
  meta: { title?: string; watermark?: string },
): Promise<Buffer> {
  try {
    const pdfDoc = await PDFDocument.load(pdfBuffer);
    if (meta.title) {
      pdfDoc.setTitle(meta.title);
      // pdf-lib 元数据字符串按 UTF-16 写入，中文标题无需字体即可保存
    }
    pdfDoc.setCreator(
      meta.watermark
        ? `jerry-llm-server (watermarked: ${meta.watermark.slice(0, 20)})`
        : 'jerry-llm-server',
    );
    pdfDoc.setProducer('jerry-llm-server / Puppeteer');
    pdfDoc.setCreationDate(new Date());
    const out = await pdfDoc.save();
    return Buffer.from(out);
  } catch (error) {
    // 元数据写入失败不阻断主流程：返回原始 PDF 并记录告警
    logger.warn('PDF 元数据写入失败，降级返回原始 PDF', {
      module: 'DocumentGenerator',
      error: error instanceof Error ? error.message : String(error),
    });
    return pdfBuffer;
  }
}

// ==================== DOCX 生成 ====================

export interface MarkdownToDocxOptions {
  title?: string;
  /**
   * 是否在标题后插入目录（TOC）：Word 打开后需按 Ctrl+A → F9 刷新域才会显示条目。
   * 注意：TOC 依附于标题块，title 为空时本选项不生效
   */
  withToc?: boolean;
}

/** 有序列表使用的 numbering reference 名称 */
const ORDERED_LIST_REF = 'doc-gen-ordered-list';
/** 列表最大嵌套层级（docx bullet/numbering 的 level 上限 8，取 3 层满足常规文档） */
const MAX_LIST_LEVEL = 2;

/**
 * 计算列表嵌套层级：Markdown 用前导空格缩进表达层级（2 空格一层）
 * 导出供单测使用；缩进按 2 空格折算并截断到 MAX_LIST_LEVEL，制表符按 4 空格折算
 */
export function computeListLevel(indent: string): number {
  const spaces = indent.replace(/\t/g, '    ').length;
  return Math.max(0, Math.min(MAX_LIST_LEVEL, Math.floor(spaces / 2)));
}

/**
 * Markdown → DOCX Buffer
 * 逐行解析，识别标题/列表（含缩进多级）/代码块/引用/表格/图片/普通段落
 *
 * 行内 Markdown 支持 **粗体** / *斜体* / `code` / [text](url) 超链接，
 * 不处理嵌套、转义（如 \*）；复杂场景请用 PDF / HTML。
 *
 * 表格：连续的 `| a | b |` 行按 Markdown 表格解析为 docx Table（首行为表头）。
 * 图片：整行 `![alt](url)`，支持 http(s) / data URL，其他协议降级为 alt 文本。
 * 多级列表：前导空格缩进（2 空格一层，最多 3 层）映射为 docx bullet/numbering level。
 *
 * 默认在页脚输出页码；withToc=true 时在标题后插入静态链接目录（书签 + 内部
 * 超链接，全查看器兼容，无需域更新）——选型原因见目录区块注释。
 *
 * 已知局限：不处理 \* 转义、不处理嵌套（如 ***bold italic***）
 * 当输入包含复杂格式时，会以最外层正则匹配结果为准，未匹配部分作为纯文本输出
 */
export async function markdownToDocx(
  markdown: string,
  options: MarkdownToDocxOptions = {},
): Promise<Buffer> {
  const { title = '', withToc = false } = options;
  // 段落与表格混排：docx 的 section children 同时接受 Paragraph 和 Table
  const paragraphs: (Paragraph | Table)[] = [];

  if (title) {
    paragraphs.push(
      new Paragraph({
        text: title,
        heading: HeadingLevel.TITLE,
        alignment: AlignmentType.CENTER,
      }),
      new Paragraph({
        children: [
          new TextRun({
            text: `生成时间：${new Date().toLocaleString('zh-CN')}`,
            color: '6B7280',
            size: 18,
          }),
        ],
        alignment: AlignmentType.CENTER,
      }),
      new Paragraph({ text: '' }),
    );
    // 目录（静态链接式）：必须在正文标题之前插入。为什么不用 TOC 域：
    // docx 库的 TableOfContents 把域 begin/instrText/separate 挤在同一个 run
    // 且域结果为空——Word 靠"打开时更新域"才能填充（还需 updateFields 弹窗），
    // WPS 直接报文件损坏、手机端只会看到空白目录（2026-11-29 部门手册实测）。
    // 静态目录 = 书签 + 内部超链接，所有查看器零依赖渲染，点击即跳转；
    // 代价是没有自动页码（服务端无法预知分页），对手册/报告类导航场景够用
    if (withToc) {
      const tocHeadings = collectDocxHeadings(markdown);
      paragraphs.push(
        new Paragraph({
          children: [new TextRun({ text: '目录', bold: true, size: 28 })],
        }),
      );
      if (tocHeadings.length === 0) {
        paragraphs.push(
          new Paragraph({
            children: [
              new TextRun({
                text: '（正文没有标题行，未生成目录条目）',
                color: '6B7280',
                size: 20,
              }),
            ],
          }),
        );
      } else {
        for (const h of tocHeadings) {
          paragraphs.push(
            new Paragraph({
              children: [
                new InternalHyperlink({
                  anchor: h.anchor,
                  children: [
                    new TextRun({
                      text: h.text,
                      color: '2E74B5',
                      bold: h.level <= 2,
                    }),
                  ],
                }),
              ],
              indent: { left: (h.level - 1) * 420 },
              spacing: { after: 60 },
            }),
          );
        }
      }
      paragraphs.push(new Paragraph({ text: '' }));
    }
  }

  const lines = markdown.split(/\r?\n/);
  let inCodeBlock = false;
  /** 当前代码块的语言标记（```mermaid → 'mermaid'） */
  let codeLang = '';
  const codeBuffer: string[] = [];
  // withToc 时与 collectDocxHeadings 按"遇到的标题顺序"一一配对（两处用同一
  // 标题正则 + 同一跳过代码块规则），锚点编号必须严格同步
  let headingAnchorIndex = 0;

  // 用索引遍历：表格块需要"向前吞掉"连续的 | 行，索引遍历比 for-of 更好控制
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 代码块（```）：mermaid 围栏渲染成图表图片，其余保持等宽段落
    if (line.trim().startsWith('```')) {
      if (inCodeBlock) {
        if (codeLang === 'mermaid') {
          const rendered = await renderMermaidToPng(codeBuffer.join('\n'));
          // 渲染失败降级为源码文本：图看不到，内容也不能丢
          paragraphs.push(
            rendered
              ? buildDocxMermaidParagraph(rendered)
              : buildDocxCodeParagraph(codeBuffer),
          );
        } else {
          paragraphs.push(buildDocxCodeParagraph(codeBuffer));
        }
        codeBuffer.length = 0;
        inCodeBlock = false;
        codeLang = '';
      } else {
        inCodeBlock = true;
        codeLang =
          line.trim().slice(3).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      }
      continue;
    }
    if (inCodeBlock) {
      codeBuffer.push(line);
      continue;
    }

    // 表格块：连续的 | 行整体收集后解析（必须在标题/列表判断之前）
    if (/^\s*\|.*\|/.test(line)) {
      const tableLines: string[] = [];
      while (i < lines.length && /^\s*\|.*\|/.test(lines[i])) {
        tableLines.push(lines[i]);
        i++;
      }
      // for 循环末尾还会 i++，这里回退一格保证下一轮读到表格后的第一行
      i--;
      const rows = parseMarkdownTable(tableLines);
      if (rows.length > 0) {
        paragraphs.push(buildDocxTable(rows));
      } else {
        // 全是分隔行等脏数据：降级为原样文本，不静默吞掉内容
        paragraphs.push(new Paragraph({ children: parseInlineRuns(line) }));
      }
      continue;
    }

    // 图片行：整行 ![alt](url)
    const imgMatch = /^!\[([^\]]*)\]\((\S+)\)\s*$/.exec(line.trim());
    if (imgMatch) {
      paragraphs.push(
        await buildDocxImageParagraph(imgMatch[1], imgMatch[2], line),
      );
      continue;
    }

    // 空行
    if (!line.trim()) {
      paragraphs.push(new Paragraph({ text: '' }));
      continue;
    }

    // 标题 # ## ### ####
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const heading = [
        HeadingLevel.HEADING_1,
        HeadingLevel.HEADING_2,
        HeadingLevel.HEADING_3,
        HeadingLevel.HEADING_4,
      ][level - 1];
      // withToc：标题文本包进书签，与目录条目的内部超链接锚点一一对应
      if (withToc) {
        paragraphs.push(
          new Paragraph({
            heading,
            children: [
              new Bookmark({
                id: `${TOC_ANCHOR_PREFIX}${headingAnchorIndex++}`,
                children: [new TextRun(text)],
              }),
            ],
          }),
        );
      } else {
        paragraphs.push(new Paragraph({ text, heading }));
      }
      continue;
    }

    // 引用块段落分隔（裸 >）：仅作分段标记，不产出文字
    if (/^>\s*$/.test(line)) {
      continue;
    }

    // 引用 > xxx
    if (/^>\s+/.test(line)) {
      paragraphs.push(
        new Paragraph({
          children: [
            new TextRun({
              text: line.replace(/^>\s+/, ''),
              italics: true,
              color: '6B7280',
            }),
          ],
          indent: { left: 360 },
        }),
      );
      continue;
    }

    // 无序列表 - * +（前导缩进决定层级）
    const ulMatch = /^(\s*)[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      paragraphs.push(
        new Paragraph({
          children: parseInlineRuns(ulMatch[2]),
          bullet: { level: computeListLevel(ulMatch[1]) },
        }),
      );
      continue;
    }

    // 有序列表 1. 2.（前导缩进决定层级）
    const olMatch = /^(\s*)\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      paragraphs.push(
        new Paragraph({
          children: parseInlineRuns(olMatch[2]),
          numbering: {
            reference: ORDERED_LIST_REF,
            level: computeListLevel(olMatch[1]),
          },
        }),
      );
      continue;
    }

    // 普通段落（支持 **粗体** / *斜体* / `code` / [text](url)）
    paragraphs.push(new Paragraph({ children: parseInlineRuns(line) }));
  }

  // 兜底：未闭合的代码块
  if (inCodeBlock && codeBuffer.length > 0) {
    paragraphs.push(
      new Paragraph({
        children: [
          new TextRun({
            text: codeBuffer.join('\n'),
            font: 'Consolas',
            size: 20,
          }),
        ],
      }),
    );
  }

  const doc = new Document({
    creator: 'jerry-llm-server',
    title: title || 'Document',
    // 注册有序列表 numbering 配置（3 级），与上方 ORDERED_LIST_REF 引用对应
    numbering: {
      config: [
        {
          reference: ORDERED_LIST_REF,
          levels: [0, 1, 2].map((level) => ({
            level,
            format: LevelFormat.DECIMAL,
            text: `%${level + 1}.`,
            alignment: AlignmentType.START,
            style: {
              paragraph: {
                indent: { left: 360 + level * 360, hanging: 260 },
              },
            },
          })),
        },
      ],
    },
    sections: [
      {
        properties: {},
        // 页脚页码：所有生成文档默认带"第 x 页 / 共 y 页"
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [
                  new TextRun({
                    children: [
                      '第 ',
                      PageNumber.CURRENT,
                      ' 页 / 共 ',
                      PageNumber.TOTAL_PAGES,
                      ' 页',
                    ],
                    size: 18,
                    color: '6B7280',
                  }),
                ],
              }),
            ],
          }),
        },
        children: paragraphs,
      },
    ],
  });

  // Packer.toBuffer 在 node 环境返回 Buffer，但类型在某些版本下声明为 Uint8Array
  // 显式包一层 Buffer.from 保证 nodemailer 等下游消费方拿到标准 Buffer
  const out = await Packer.toBuffer(doc);
  return Buffer.isBuffer(out) ? out : Buffer.from(out as unknown as Uint8Array);
}

/**
 * 解析行内 Markdown 标记为 docx 段落子元素数组
 * 支持：**bold** / *italic* / `code` / [text](url) 超链接
 *
 * 已知局限：不处理 \* 转义、不处理嵌套（如 ***bold italic***）
 * 当输入包含复杂格式时，会以最外层正则匹配结果为准，未匹配部分作为纯文本输出
 * 注：行内的 ![alt](url) 图片语法不在此处理——`!` 会作为纯文本、
 * [alt](url) 部分按超链接输出；整行独立图片由 markdownToDocx 主循环优先拦截
 */
function parseInlineRuns(text: string): (TextRun | ExternalHyperlink)[] {
  const runs: (TextRun | ExternalHyperlink)[] = [];
  // 用一个统一正则切分行内格式，**粗体** 优先于 *斜体* 是因为正则按顺序尝试
  const regex =
    /(\*\*([^*]+)\*\*)|(\*([^*\s][^*]*?)\*)|(`([^`]+)`)|(\[([^\]]+)\]\(([^)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      runs.push(new TextRun({ text: text.slice(lastIndex, match.index) }));
    }
    if (match[2]) {
      runs.push(new TextRun({ text: match[2], bold: true }));
    } else if (match[4]) {
      runs.push(new TextRun({ text: match[4], italics: true }));
    } else if (match[6]) {
      runs.push(new TextRun({ text: match[6], font: 'Consolas' }));
    } else if (match[8] && match[9]) {
      // [text](url)：docx 内置 Hyperlink 样式自带蓝色下划线
      runs.push(
        new ExternalHyperlink({
          link: match[9],
          children: [new TextRun({ text: match[8], style: 'Hyperlink' })],
        }),
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    runs.push(new TextRun({ text: text.slice(lastIndex) }));
  }

  return runs.length > 0 ? runs : [new TextRun({ text })];
}

// ==================== DOCX 表格 / 图片支持 ====================

/**
 * 解析 Markdown 表格行集合为二维单元格数组（导出供单测使用）
 *
 * - 去掉首尾包裹的 `|` 后按未转义的 `|` 切分单元格
 * - 跳过分隔行（`| --- | :---: |`）与全空行
 * - `\|` 转义还原为字面 `|`
 */
export function parseMarkdownTable(lines: string[]): string[][] {
  const rows: string[][] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
    const body =
      inner.endsWith('|') && !inner.endsWith('\\|')
        ? inner.slice(0, -1)
        : inner;
    const cells = body
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'));
    // 分隔行（---，兼容单短横线 - 与对齐冒号）或全空行：跳过
    if (cells.every((c) => c === '' || /^:?-{1,}:?$/.test(c))) continue;
    rows.push(cells);
  }
  return rows;
}

/**
 * 按各列内容估宽（中文按 2 字符折算），分配 A4 内容区总宽（DXA/twips）。
 * 内部辅助：docx 库未提供 columnWidths 时生成的 tblGrid 是 100 twips/列的
 * 占位网格，Word/预览器按它布局 → 整表被压成约 0.5cm 宽的竖条纹
 * （2026-11-29 部门手册 1.2 节岗位职责表实测），必须显式给出真实列宽。
 *
 * @param rows 表格全部行（首行为表头）
 * @returns 每列宽度数组（DXA），总和不超过 A4 内容区 CONTENT_WIDTH
 */
export function estimateTableColumnWidths(rows: string[][]): number[] {
  // A4 内容区（页宽 11906 - 左右边距 2×1440）≈ 9026 twips
  const CONTENT_WIDTH = 9026;
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const maxTextLen = new Array<number>(colCount).fill(6); // 最短 6 字符位
  for (const row of rows) {
    row.forEach((cell, c) => {
      const width = [...cell].reduce(
        (w, ch) => w + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1),
        0,
      );
      maxTextLen[c] = Math.max(maxTextLen[c], width);
    });
  }
  const total = maxTextLen.reduce((a, b) => a + b, 0);
  // 按内容占比分配总宽，至少保留 720 twips（约 1.27cm）防止某列被挤没
  return maxTextLen.map((len) =>
    Math.max(720, Math.round((len / total) * CONTENT_WIDTH)),
  );
}

/**
 * 二维单元格数组 → docx Table
 * 首行作为表头（tableHeader 跨页重复 + 灰底），单元格复用行内解析（粗体/链接等）。
 * columnWidths + 单元格 DXA 宽度必须显式给出：见 estimateTableColumnWidths 的
 * 竖条纹事故说明
 */
function buildDocxTable(rows: string[][]): Table {
  const headerShading = {
    type: 'clear' as const,
    color: 'auto',
    fill: 'F3F4F6',
  };
  const columnWidths = estimateTableColumnWidths(rows);
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths,
    rows: rows.map(
      (cells, rowIndex) =>
        new TableRow({
          // tableHeader: 表格跨页时 Word 自动在每页重复表头
          tableHeader: rowIndex === 0,
          children: cells.map(
            (cell, colIndex) =>
              new TableCell({
                // 列宽同时落在 grid 与单元格上：Word 优先级 tblGrid < tcW，
                // 只给 grid 不给 tcW 时部分渲染器仍会按 tcW 缺省压缩列
                width: {
                  size: columnWidths[
                    Math.min(colIndex, columnWidths.length - 1)
                  ],
                  type: WidthType.DXA,
                },
                shading: rowIndex === 0 ? headerShading : undefined,
                margins: { top: 80, bottom: 80, left: 120, right: 120 },
                children: [new Paragraph({ children: parseInlineRuns(cell) })],
              }),
          ),
        }),
    ),
  });
}

/** docx 图片段落中允许的图片类型（docx 库 ImageRun 支持的类型子集） */
type EmbeddableImageType = 'png' | 'jpg' | 'gif' | 'bmp';

/**
 * 通过魔数识别图片类型；无法识别时返回 null（调用方降级为文本）
 * 不识别 webp/svg 等 docx 不支持的格式，避免产出损坏图片
 */
function detectImageType(data: Buffer): EmbeddableImageType | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50) return 'png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8) return 'jpg';
  if (data.length >= 6 && data.toString('ascii', 0, 3) === 'GIF') return 'gif';
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'bmp';
  return null;
}

/**
 * 读取图片固有像素尺寸（导出供单测使用）
 * PNG 读 IHDR、GIF 读逻辑屏幕、BMP 读信息头；JPEG 需扫描 SOF 段。
 * 解析失败时返回兜底尺寸，保证图片仍能嵌入（只是比例可能失真）。
 */
export function getImageDimensions(
  data: Buffer,
  type: EmbeddableImageType,
): { width: number; height: number } {
  try {
    if (type === 'png' && data.length >= 24) {
      return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    }
    if (type === 'gif' && data.length >= 10) {
      return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
    }
    if (type === 'bmp' && data.length >= 26) {
      // BMP 高度可能为负（自底向上存储），取绝对值；负宽度为脏数据，显式拒绝走兜底
      const width = data.readInt32LE(18);
      const height = Math.abs(data.readInt32LE(22));
      if (width <= 0 || height <= 0) return { width: 480, height: 320 };
      return { width, height };
    }
    if (type === 'jpg') {
      // JPEG：跳过 SOI 后逐段扫描，找到 SOF0~SOF15（排除 DHT/JPG/DAC）段读宽高
      let offset = 2;
      while (offset + 9 < data.length) {
        if (data[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = data[offset + 1];
        const isSof =
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc;
        if (isSof) {
          return {
            width: data.readUInt16BE(offset + 7),
            height: data.readUInt16BE(offset + 5),
          };
        }
        // 非独立标记（0x01 或 0xd0~0xd7）无长度字段，跳 2 字节
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        offset += 2 + data.readUInt16BE(offset + 2);
      }
    }
  } catch {
    /* 落到兜底尺寸 */
  }
  return { width: 480, height: 320 };
}

/**
 * 拉取图片二进制：支持 http(s) URL 与 data URL
 * 内部协议（fc:// 等）/ 相对路径 / 拉取失败一律返回 null，由调用方降级为文本
 *
 * 安全约束（URL 来自 LLM 生成的 Markdown，属于不可信输入）：
 *   - 禁止私网/环回/链路本地地址（SSRF 防护；DNS rebinding 需解析器级固定，超出本层能力）
 *   - 10 秒超时（AbortSignal.timeout），挂起的图片 URL 不能拖死整篇文档生成
 *   - 10MB 大小上限（Content-Length 预检 + 实际字节双重校验），防止内存暴涨
 */

/** 图片拉取超时（毫秒） */
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
/** 允许嵌入的图片最大字节数 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * 识别"本服务自己发布的 /files/ 静态资源"URL，返回对应的磁盘路径。
 *
 * 背景（2026-12-12 PDF 图片预览 bug）：文档解析把图片落盘 uploads 并生成
 * `${config.serverBaseUrl}/files/xxx.jpg` 的绝对 URL 存进 contentJson；
 * 导出 docx 时服务端自行拉取该 URL，却被下方 SSRF 私网防护拒绝
 * （dev 环境 serverBaseUrl 是 http://localhost:3000，生产私网部署同理），
 * 图片降级为字面文本 "![](url)"。自产 URL 不经第三方、无 SSRF 攻击面，
 * 直接读磁盘：统一修复 dev/私网/生产三种部署，还省一次 HTTP 自拉取。
 *
 * 安全约束（url 仍是不可信输入，可能来自 LLM 输出）：
 *   - origin 必须与 config.serverBaseUrl 完全一致（不匹配走通用 fetch + SSRF 防护）；
 *   - 仅接受 uploads 根目录的平面文件名（/files/ 静态服务的布局），
 *     basename 之外的任何成分（子目录、..、%2e 编码穿越）都不合法，直接拒绝；
 *   - 文件名白名单正则兜底，杜绝特殊字符拼出意外路径。
 *
 * @returns 磁盘文件绝对路径；不属于自产 URL 或形态非法返回 null（走原逻辑）
 */
export function resolveSelfFilesUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const selfOrigin = new URL(config.serverBaseUrl).origin;
    if (parsed.origin !== selfOrigin) return null;
    // 严格平面匹配：/files/<单个文件名>。/files/ 静态服务只挂 uploads 根目录，
    // 任何子路径（sub/a.jpg、..、%2e）都不存在于该布局——basename 截尾会产生
    // "猜测文件"的误读，必须在路径形态层就拒绝
    const flat = /^\/files\/([^/]+)$/.exec(parsed.pathname);
    if (!flat) return null;
    const name = flat[1];
    if (!/^[\w][\w.-]*$/.test(name)) return null;
    return path.join(runtimePaths.uploads, name);
  } catch {
    return null;
  }
}

async function resolveImageData(
  url: string,
): Promise<{ data: Buffer; type: EmbeddableImageType } | null> {
  try {
    let data: Buffer | null = null;
    if (/^data:image\//i.test(url)) {
      const m = /^data:image\/[a-z+.-]+;base64,([\s\S]+)$/i.exec(url);
      if (!m) return null;
      data = Buffer.from(m[1], 'base64');
    } else if (/^https?:\/\//i.test(url)) {
      // 自有 /files/ 资源直读磁盘（见 resolveSelfFilesUrl JSDoc）；
      // 文件不存在（已被清理）与 fetch 404 同样降级为文本段落
      const selfPath = resolveSelfFilesUrl(url);
      if (selfPath) {
        try {
          data = fs.readFileSync(selfPath);
        } catch {
          return null;
        }
      } else {
        // SSRF 防护：私网/环回地址直接拒绝（放行会被魔数检测兜底，但请求不该发出）
        const parsed = new URL(url);
        if (isPrivateHost(parsed.hostname)) {
          logger.warn('DOCX 图片 URL 指向私网/环回地址，已拒绝拉取', {
            module: 'DocumentGenerator',
            hostname: parsed.hostname,
          });
          return null;
        }
        // Node 18+ 全局 fetch；timeout 防挂起 + size cap 防内存暴涨
        const res = await fetch(url, {
          signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const declaredLength = Number(res.headers.get('content-length') ?? 0);
        if (declaredLength > MAX_IMAGE_BYTES) return null;
        data = Buffer.from(await res.arrayBuffer());
        if (data.length > MAX_IMAGE_BYTES) return null;
      }
    } else {
      return null;
    }
    if (!data || data.length === 0) return null;
    const type = detectImageType(data);
    if (!type) return null;
    return { data, type };
  } catch {
    return null;
  }
}

/**
 * 构造图片段落（居中，最大宽度 480px 等比缩放）
 * 图片不可用（协议不支持/拉取失败/格式不识别）时降级为原文本段落
 */
async function buildDocxImageParagraph(
  alt: string,
  url: string,
  rawLine: string,
): Promise<Paragraph> {
  const img = await resolveImageData(url);
  if (!img) {
    // 降级：保留原始行文本（含 alt），不静默丢内容
    return new Paragraph({ children: parseInlineRuns(rawLine) });
  }
  const natural = getImageDimensions(img.data, img.type);
  const maxWidth = 480;
  const scale = Math.min(1, maxWidth / natural.width);
  return new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [
      new ImageRun({
        data: img.data,
        type: img.type,
        transformation: {
          width: Math.max(1, Math.round(natural.width * scale)),
          height: Math.max(1, Math.round(natural.height * scale)),
        },
      }),
    ],
  });
}

/** 代码块 → 单个等宽段落（灰色底纹，与编辑器代码块观感一致） */
function buildDocxCodeParagraph(codeLines: string[]): Paragraph {
  return new Paragraph({
    children: [
      new TextRun({
        text: codeLines.join('\n'),
        font: 'Consolas',
        size: 20,
      }),
    ],
    shading: { type: 'clear', color: 'auto', fill: 'F3F4F6' },
  });
}

/**
 * mermaid 图表 → 居中图片段落。
 *
 * 宽度上限取 600px（A4 去掉 18mm/20mm 页边距后版心约 602px），
 * 比普通图片的 480px 更宽：图表信息密度高，应尽量用满版心。
 */
function buildDocxMermaidParagraph(rendered: MermaidPng): Paragraph {
  const maxWidth = 600;
  const scale = Math.min(1, maxWidth / rendered.width);
  return new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [
      new ImageRun({
        data: rendered.png,
        type: 'png',
        transformation: {
          width: Math.max(1, Math.round(rendered.width * scale)),
          height: Math.max(1, Math.round(rendered.height * scale)),
        },
      }),
    ],
  });
}

// ==================== MD 生成 ====================

/**
 * Markdown → Markdown Buffer
 *
 * 不做任何转换，直接把原始 Markdown 字符串作为 UTF-8 字节返回。
 * 如果传入了 title 且正文未以一级标题开头，则在最前面补一行 `# {title}`，
 * 保证文件打开后有清晰的标题。
 *
 * 注：不写 BOM —— GitHub / VSCode / Typora 等主流场景对无 BOM UTF-8 兼容性最佳，
 * 写 BOM 反而会让某些 Markdown 渲染器把首个 # 当作普通字符。
 */
export function markdownToMd(
  markdown: string,
  options: { title?: string } = {},
): Buffer {
  const { title = '' } = options;
  const trimmed = markdown.trimStart();
  // 若用户已经在内容里写了 H1 则不重复加；否则用 title 补一个
  const needTitle = title && !/^#\s+/.test(trimmed);
  const finalText = needTitle ? `# ${title}\n\n${markdown}` : markdown;
  return Buffer.from(finalText, 'utf-8');
}

// ==================== XLSX 生成 ====================

/**
 * Markdown → XLSX Buffer
 *
 * 正文须按"sheet 结构化文本"协议编写（与 parseExcelFile 产物、前端 table-convert
 * 三方对齐，协议详见 document-parser.ts）：
 *   Sheet: 工作表名
 *   HeaderRow: 1            （可选：报表式表头锚点）
 *   列1,列2,列3              （CSV 数据行，首行一般为表头）
 *
 * 复用 sheetTextToXlsx：sheet 名清洗去重、TotalRow/LookupFill 指令、
 * INDEX/MATCH 公式改写（withFormulas）等能力全部继承。
 *
 * styled（默认 true）：用 exceljs 二次加工——品牌色表头（深蓝底白字加粗）、
 * 全表细边框、按内容自适应列宽、冻结首行。加载-改样式-另存的管线
 * 不触碰数据/公式单元格，公式改写结果原样保留。
 *
 * 与编辑器导出不同：聊天生成场景要求正文必须显式携带 `Sheet:` 标题行——
 * 没有 sheet 头时直接报错引导模型走协议，避免把普通 Markdown 静默转成单列散表。
 */
export async function markdownToXlsx(
  markdown: string,
  options: { withFormulas?: boolean; styled?: boolean } = {},
): Promise<Buffer> {
  const hasSheetHeading = markdown
    .split(/\r?\n/)
    .some((line) => SHEET_HEADING_RE.test(line.trim()));
  if (!hasSheetHeading) {
    throw new Error(
      '未检测到 Excel 表格定义：生成 xlsx 时，正文必须按 sheet 结构化文本编写——每个工作表以"Sheet: 工作表名"标题行开头，随后每行一条 CSV 数据（第一行为表头），多个工作表之间用空行分隔',
    );
  }
  const buffer = sheetTextToXlsx(markdown, {
    withFormulas: options.withFormulas === true,
  });
  if (!buffer) {
    throw new Error(
      'sheet 结构化文本中未解析到表格数据行，无法生成 Excel 文件',
    );
  }
  // 默认美化；显式传 styled=false 保持 SheetJS 原始输出
  if (options.styled !== false) {
    return styleXlsx(buffer);
  }
  return buffer;
}

/** xlsx 表头底色（Word/PDF 表头灰底的同族深色，白字对比清晰） */
const XLSX_HEADER_BG = 'FF2E74B5';
/** 斑马纹偶数行底色（浅灰蓝） */
const XLSX_ZEBRA_BG = 'FFF2F6FB';
/** 自适应列宽上下限（Excel 字符宽度单位） */
const XLSX_COL_MIN_WIDTH = 8;
const XLSX_COL_MAX_WIDTH = 50;
/** 逐格样式（边框/斑马纹）的单元格数上限，超过则跳过只保留表头/列宽/冻结 */
const XLSX_MAX_STYLED_CELLS = 20_000;

/**
 * exceljs 美化管线：加载 SheetJS 产出的工作簿 → 套样式 → 另存
 *
 * 只改外观不改数据：单元格值/公式/多 sheet 结构原样保留；
 * 美化失败降级返回原始 buffer（有文件总比没有强，样式是加分项）。
 */
async function styleXlsx(buffer: Buffer): Promise<Buffer> {
  try {
    const wb = new ExcelJS.Workbook();
    // SheetJS 与 exceljs 同为 OOXML 标准产物，互相 load 兼容
    // exceljs 的 load 类型签名是 Buffer<ArrayBuffer>（旧泛型），与当前 Buffer 泛型不兼容；
    // 运行时接受任意 Buffer（真实冒烟已验证），此处仅需最小断言
    await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);

    wb.eachSheet((ws) => {
      // OOXML 契约：sheetFormatPr 的 defaultRowHeight 是必需属性。exceljs 从
      // SheetJS 产物 load 时该值为空，写出 <sheetFormatPr customHeight="1"/>（缺
      // defaultRowHeight），Excel 打开会判"内容有问题"弹出修复对话框，修复过程
      // 会丢弃公式——2026-11-29 销售报表.xlsx 生产事故根因，实测复现钉死。
      if (!ws.properties.defaultRowHeight) {
        ws.properties.defaultRowHeight = 15;
      }
      const header = ws.getRow(1);
      const hasHeader = header && header.cellCount > 0;
      if (hasHeader) {
        header.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } };
        header.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: XLSX_HEADER_BG },
        };
        header.alignment = { vertical: 'middle', horizontal: 'center' };
        header.height = 22;
      }

      const colCount = Math.max(ws.columnCount, 1);
      // 规模护栏：逐格边框/斑马纹是 O(rows×cols) 且每格创建多个对象，
      // 超大表（>2 万格）跳过逐格样式，只保留表头/列宽/冻结这些 O(cols) 的部分
      const totalCells = ws.rowCount * colCount;
      if (totalCells <= XLSX_MAX_STYLED_CELLS) {
        // 全表细边框 + 斑马纹（跳过表头，从数据首行开始）
        for (let r = hasHeader ? 2 : 1; r <= ws.rowCount; r++) {
          const row = ws.getRow(r);
          const isEvenDataRow = (r - (hasHeader ? 2 : 1)) % 2 === 1;
          for (let c = 1; c <= colCount; c++) {
            const cell = row.getCell(c);
            cell.border = {
              top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
              left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
              bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
              right: { style: 'thin', color: { argb: 'FFD9D9D9' } },
            };
            // 不覆盖已有填充（公式改写/高亮单元格可能自带底色）；
            // Fill 是 pattern/gradient 联合类型，pattern 分支才有 fgColor，需收窄
            const existingFill = cell.fill as
              | { fgColor?: { argb?: string } }
              | undefined;
            if (isEvenDataRow && !existingFill?.fgColor?.argb) {
              cell.fill = {
                type: 'pattern',
                pattern: 'solid',
                fgColor: { argb: XLSX_ZEBRA_BG },
              };
            }
          }
        }
      } else {
        logger.info('xlsx 美化：单元格数超上限，跳过逐格边框/斑马纹', {
          module: 'DocumentGenerator',
          sheet: ws.name,
          totalCells,
        });
      }

      // 自适应列宽：按各列最长单元格内容折算，截断到 [8, 50]
      const asText = (
        val: string | number | boolean | null | undefined,
      ): string => (val == null ? '' : String(val));
      for (let c = 1; c <= colCount; c++) {
        let maxWidth = 0;
        for (let r = 1; r <= ws.rowCount; r++) {
          const v = ws.getRow(r).getCell(c).value;
          // 对象（公式 { formula, result } / 富文本）不直接参与估宽，取公式 result 估
          const text =
            v !== null && typeof v === 'object'
              ? asText(
                  (v as { result?: string | number | boolean | null }).result,
                )
              : asText(v);
          // 中文按 2 个字符宽度估
          const width = [...text].reduce(
            (w, ch) => w + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1),
            0,
          );
          if (width > maxWidth) maxWidth = width;
        }
        ws.getColumn(c).width = Math.min(
          XLSX_COL_MAX_WIDTH,
          Math.max(XLSX_COL_MIN_WIDTH, maxWidth + 2),
        );
      }

      // 冻结首行：滚动浏览数据时表头常驻
      ws.views = [{ state: 'frozen', ySplit: hasHeader ? 1 : 0 }];
    });

    // SheetJS 产出的公式单元格（LookupFill / 行内 = 公式）可能无缓存值，
    // 强制 Excel 打开时全量重算，保证公式结果立即可见
    wb.calcProperties.fullCalcOnLoad = true;
    const out = await wb.xlsx.writeBuffer();
    return Buffer.from(out);
  } catch (error) {
    // 美化失败不阻断主流程：返回未美化的原始工作簿
    logger.warn('xlsx 美化失败，降级返回原始工作簿', {
      module: 'DocumentGenerator',
      error: error instanceof Error ? error.message : String(error),
    });
    return buffer;
  }
}

// ==================== 工具函数 ====================

/** 文档格式联合类型：与 generate_document 工具 schema 保持一致 */
export type DocumentFormat = 'pdf' | 'docx' | 'html' | 'md' | 'xlsx';

/** 根据格式获取标准 MIME 类型 */
export function getDocumentMimeType(format: DocumentFormat): string {
  switch (format) {
    case 'pdf':
      return 'application/pdf';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'html':
      return 'text/html';
    case 'md':
      // RFC 7763 定义 text/markdown 为标准 MIME 类型
      return 'text/markdown';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
}

/**
 * 在文件名末尾确保有正确的扩展名
 * - 已经是目标扩展名：原样返回
 * - 已有其他文件扩展名（如 .txt / .md）：剥离后追加目标扩展名
 * - 没有扩展名：直接追加
 */
export function ensureExtension(
  filename: string,
  format: DocumentFormat,
): string {
  const target = `.${format}`;
  if (filename.toLowerCase().endsWith(target)) return filename;

  // 仅当末尾点号后是 1-5 个非空白字符时才视作扩展名（避免误删 "v1.0 报告" 末尾的 ".0 报告"）
  const extMatch = /\.([A-Za-z0-9]{1,5})$/.exec(filename);
  if (extMatch) {
    return filename.slice(0, filename.length - extMatch[0].length) + target;
  }
  return filename + target;
}

logger.info('文档生成器模块已加载', { module: 'DocumentGenerator' });
