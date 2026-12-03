/**
 * PDF 导出管线（方案①：模板管线扩展 PDF 出口）
 *
 * 与 docx 导出同源：tiptapToMarkdown 产出的 markdown（或回退的 contentText）
 * → 固定样式 HTML 模板 → puppeteer headless Chrome 打印（page.pdf）。
 *
 * 稳定性保证：
 *   - 样式全部写死在模板 CSS 中，不受内容/环境影响，编辑前后导出零样式漂移；
 *   - Chrome 打印排版是确定性的，中文（CJK）/表格/分页为生产级支持；
 *   - launchBrowser 复用 web-crawler 的基础设施（优先系统 Chrome，减少打包体积）。
 *
 * @format pdf 与 @format docx 语义一致：重造版面而非原始文件字节。
 */

import puppeteer, { type Browser } from 'puppeteer';
import { logger } from './logger.js';
import { launchBrowser } from './web-crawler.js';

/** 单例浏览器：打印任务复用同一个实例（Chrome 冷启动 1-2s，复用后近乎零开销） */
let sharedBrowser: Browser | null = null;
let launchingPromise: Promise<Browser> | null = null;

/**
 * 获取共享浏览器实例（懒加载 + 并发安全）。
 * 断开时（进程退出/浏览器崩溃）自动置空，下次调用重建。
 */
async function getSharedBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.connected) return sharedBrowser;
  if (!launchingPromise) {
    launchingPromise = launchBrowser()
      .then((browser) => {
        sharedBrowser = browser;
        // 浏览器异常断开时清理单例，下次调用重新拉起
        browser.once('disconnected', () => {
          sharedBrowser = null;
        });
        return browser;
      })
      .finally(() => {
        launchingPromise = null;
      });
  }
  return launchingPromise;
}

/** 进程退出时关闭浏览器（避免留下孤儿 Chrome 进程） */
export async function closePdfExportBrowser(): Promise<void> {
  if (sharedBrowser) {
    const browser = sharedBrowser;
    sharedBrowser = null;
    await browser.close().catch(() => undefined);
  }
}

// ==================== HTML 模板（固定样式，与文档生成侧风格统一） ====================

/**
 * markdown → 完整 HTML 文档。
 * 样式基调与 markdownToDocx 模板一致：中文正文宋体系、标题黑体系、
 * 表格细边框、代码等宽——同一内容在 docx/PDF 两个出口观感统一。
 */
function markdownToPrintableHtml(markdown: string, title?: string): string {
  const body = markdownToBasicHtml(markdown);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title ?? '文档')}</title>
<style>
  /* A4 打印基准：@page 控制页边距，Chrome 打印自动分页 */
  @page {
    size: A4;
    margin: 20mm 18mm;
  }
  * { box-sizing: border-box; }
  body {
    font-family: "SimSun", "Songti SC", "Noto Serif CJK SC", serif;
    font-size: 12pt;
    line-height: 1.7;
    color: #1f2937;
    margin: 0;
  }
  h1, h2, h3, h4, h5, h6 {
    font-family: "SimHei", "PingFang SC", "Noto Sans CJK SC", sans-serif;
    color: #111827;
    line-height: 1.4;
    /* 标题禁止与后文断页：打印分页时标题不会被孤悬页尾 */
    break-after: avoid;
  }
  h1 { font-size: 20pt; margin: 0 0 12pt; }
  h2 { font-size: 16pt; margin: 18pt 0 10pt; }
  h3 { font-size: 14pt; margin: 16pt 0 8pt; }
  h4 { font-size: 12.5pt; margin: 14pt 0 8pt; }
  p { margin: 6pt 0; }
  ul, ol { margin: 6pt 0; padding-left: 2em; }
  li { margin: 3pt 0; }
  blockquote {
    margin: 8pt 0;
    padding: 6pt 12pt;
    border-left: 3pt solid #9ca3af;
    color: #6b7280;
    background: #f9fafb;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 10pt 0;
    font-size: 10.5pt;
    /* 表格整体与行禁止断页（行多时整表后移，避免半行截断观感） */
    break-inside: avoid;
  }
  th, td {
    border: 0.5pt solid #6b7280;
    padding: 4pt 6pt;
    text-align: left;
    word-break: break-all;
  }
  th { background: #f3f4f6; font-family: "SimHei", "PingFang SC", sans-serif; }
  code {
    font-family: Consolas, "Courier New", monospace;
    font-size: 10.5pt;
    background: #f3f4f6;
    padding: 1pt 4pt;
  }
  pre {
    background: #f3f4f6;
    padding: 8pt 10pt;
    border-radius: 3pt;
    overflow-x: hidden;
    white-space: pre-wrap;
    word-break: break-all;
    break-inside: avoid;
  }
  pre code { background: none; padding: 0; }
  img { max-width: 100%; }
  hr { border: none; border-top: 0.5pt solid #d1d5db; margin: 12pt 0; }
</style>
</head>
<body>${body}</body>
</html>`;
}

/** markdown 基础 HTML 转换（不引依赖：覆盖本管线产出 markdown 的全部语法） */
function markdownToBasicHtml(md: string): string {
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inCode = false;
  let listType: 'ul' | 'ol' | null = null;
  let inTable = false;

  const inline = (text: string): string =>
    escapeHtml(text)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };
  const closeTable = () => {
    if (inTable) {
      out.push('</tbody></table>');
      inTable = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trimEnd();

    // 代码块围栏
    if (line.trim().startsWith('```')) {
      if (inCode) {
        out.push('</code></pre>');
        inCode = false;
      } else {
        closeList();
        closeTable();
        out.push('<pre><code>');
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      out.push(escapeHtml(raw));
      continue;
    }

    // 表格行：| a | b | 形态（含分隔行）
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => c.trim());
      // 分隔行（---|---）：跳过
      if (cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
      if (!inTable) {
        closeList();
        out.push('<table><tbody>');
        inTable = true;
        out.push(
          `<tr>${cells.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>`,
        );
      } else {
        out.push(
          `<tr>${cells.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`,
        );
      }
      continue;
    }
    closeTable();

    // 标题
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    // 分割线
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList();
      out.push('<hr />');
      continue;
    }

    // 引用
    if (/^>\s?/.test(line)) {
      closeList();
      out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`);
      continue;
    }

    // 无序列表（支持嵌套缩进：2/4 空格或 tab 视作层级，统一扁平渲染）
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }
    // 有序列表
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ol) {
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }
    closeList();

    // 空行
    if (!line.trim()) continue;

    // 普通段落
    out.push(`<p>${inline(line)}</p>`);
  }

  // 收尾闭合
  if (inCode) out.push('</code></pre>');
  closeList();
  closeTable();
  return out.join('\n');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==================== PDF 生成 ====================

/** PDF 导出超时（毫秒）：Chrome 启动 + 渲染 + 打印的预算上限 */
const PDF_EXPORT_TIMEOUT_MS = 60_000;

/**
 * markdown → PDF Buffer（打印管线）。
 * 由 DocumentService.exportVersion(format=pdf) 调用。
 */
export async function markdownToPdf(
  markdown: string,
  options?: { title?: string },
): Promise<Buffer> {
  const html = markdownToPrintableHtml(markdown, options?.title);
  const browser = await getSharedBrowser();

  const page = await browser.newPage();
  try {
    // 中文内容直 setContent 不走网络，等待 DOM 就绪即可（样式内联无外部资源）
    await page.setContent(html, {
      waitUntil: 'load',
      timeout: PDF_EXPORT_TIMEOUT_MS,
    });
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      // 与 @page 边距一致（Chrome 打印 margin 会覆盖 @page，保持双保险）
      margin: { top: '20mm', bottom: '20mm', left: '18mm', right: '18mm' },
      timeout: PDF_EXPORT_TIMEOUT_MS,
    });
    logger.info('PDF 导出成功（打印管线）', {
      module: 'PdfExport',
      markdownLength: markdown.length,
      pdfBytes: pdfBuffer.length,
    });
    return Buffer.from(pdfBuffer);
  } catch (err) {
    logger.error('PDF 导出失败', {
      module: 'PdfExport',
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    await page.close().catch(() => undefined);
  }
}
