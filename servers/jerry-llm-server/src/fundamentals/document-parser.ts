/**
 * 文档解析模块
 * 支持解析 TXT、PDF、Word (.docx)、Excel (.xlsx) 格式的文档
 * 提取纯文本内容用于向量化存储
 *
 * PDF 解析策略：
 * 1. 优先使用 MinerU 在线 API（支持图片/代码块/表格/公式，文件上传方式，无需内网穿透）
 * 2. MinerU 不可用或失败时降级到本地 pdfjs-dist（仅提取纯文本）
 */

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'node:module';
import mammoth from 'mammoth';
import * as XLSX from 'xlsx';
import { config } from './config';
import { logger } from './logger';
import { getMineruEffectiveConfig } from './runtime-config';
import type { ParsedDocument } from './image-extractor';
import { extractImagesFromMineru } from './image-extractor/pdf-mineru';
import { extractImagesFromPdfjs } from './image-extractor/pdf-pdfjs';
import { extractFromWord } from './image-extractor/word';
import { explainFormulas } from './formula-explainer';
import {
  detectScannedPages,
  isScannedPdfDetectionEnabled,
  type PdfDocumentLike,
} from './scanned-pdf-detector';
import {
  assessPdfTextQuality,
  isPdfQualityGateError,
  logPdfQuality,
  PdfQualityGateError,
  type PdfQualityReport,
} from './pdf-quality-gate';

// --- pdfjs-dist 资源路径 ---
// 注意：pdfjs 要求 cMapUrl / standardFontDataUrl 必须以斜杠结尾，
// Windows 下 path.sep 是反斜杠，必须统一用正斜杠。
// 用 package.json 定位包根：legacy 构建位于 <包根>/legacy/build/ 子目录，
// 若从构建文件向上推会停在 legacy/ 层级，导致 cmaps / standard_fonts 找不到。
const PDFJS_ROOT_PATH = path.dirname(
  require.resolve('pdfjs-dist/package.json'),
);
/** pdfjs cMap 资源目录（中文等 CID 字体文本提取必需），导出供 pdf-outline 复用 */
export const PDFJS_CMAP_URL =
  path.join(PDFJS_ROOT_PATH, 'cmaps').replace(/\\/g, '/') + '/';
export const PDFJS_STANDARD_FONT_URL =
  path.join(PDFJS_ROOT_PATH, 'standard_fonts').replace(/\\/g, '/') + '/';

// --- DOMMatrix / DOMPoint polyfill ---
// pdf.js v6 的 canvas.js 在模块顶层执行 `new DOMMatrix()`，
// Node.js 没有这些浏览器 API，必须先 polyfill 再动态导入 pdfjs。
// 文本提取不走 canvas 渲染，polyfill 只需保证构造不报错。
function ensureBrowserApiPolyfill(): void {
  const g = globalThis as Record<string, unknown>;
  if (g.DOMMatrix) return;

  class DOMMatrix {
    a = 1;
    b = 0;
    c = 0;
    d = 1;
    e = 0;
    f = 0;
    m11 = 1;
    m12 = 0;
    m13 = 0;
    m14 = 0;
    m21 = 0;
    m22 = 1;
    m23 = 0;
    m24 = 0;
    m31 = 0;
    m32 = 0;
    m33 = 1;
    m34 = 0;
    m41 = 0;
    m42 = 0;
    m43 = 0;
    m44 = 1;
    constructor(_init?: unknown) {}
    multiply(): DOMMatrix {
      return new DOMMatrix();
    }
    multiplySelf(): DOMMatrix {
      return this;
    }
    scale(): DOMMatrix {
      return new DOMMatrix();
    }
    scaleSelf(): DOMMatrix {
      return this;
    }
    translate(): DOMMatrix {
      return new DOMMatrix();
    }
    translateSelf(): DOMMatrix {
      return this;
    }
    rotate(): DOMMatrix {
      return new DOMMatrix();
    }
    rotateSelf(): DOMMatrix {
      return this;
    }
    inverse(): DOMMatrix {
      return new DOMMatrix();
    }
    transformPoint(): { x: number; y: number; z: number; w: number } {
      return { x: 0, y: 0, z: 0, w: 1 };
    }
    toFloat32Array(): Float32Array {
      return new Float32Array(16);
    }
    toFloat64Array(): Float64Array {
      return new Float64Array(16);
    }
    toString(): string {
      return 'matrix(1, 0, 0, 1, 0, 0)';
    }
  }

  class DOMPoint {
    x = 0;
    y = 0;
    z = 0;
    w = 1;
    constructor(_x?: unknown, _y?: unknown, _z?: unknown, _w?: unknown) {}
    toPoint(): { x: number; y: number } {
      return { x: this.x, y: this.y };
    }
    matrixTransform(): DOMPoint {
      return new DOMPoint();
    }
  }

  g.DOMMatrix = DOMMatrix;
  g.DOMPoint = DOMPoint;
}

// --- 懒加载 pdfjs ---
type PdfjsModule = typeof import('pdfjs-dist');
let pdfjsLib: PdfjsModule | null = null;

/**
 * 获取 pdfjs 模块单例（含浏览器 API polyfill + legacy 构建降级逻辑）。
 * 导出复用：pdf-outline.ts（PDF 书签定位）等模块也需要 pdfjs，避免重复 polyfill 代码。
 */
export async function getPdfjs(): Promise<PdfjsModule> {
  if (pdfjsLib) return pdfjsLib;
  ensureBrowserApiPolyfill();

  // polyfill Math.sumPrecise（pdf.js v6 使用，Node.js 22/24 可能缺失）
  const mathAny = Math as unknown as Record<string, unknown>;
  if (typeof mathAny.sumPrecise !== 'function') {
    mathAny.sumPrecise = function sumPrecise(values: number[]): number {
      let sum = 0;
      for (const v of values) sum += v;
      return sum;
    };
  }

  // 必须使用 legacy 构建：v6 现代构建运行时用了 Promise.try 等 ES2025 API，
  // Node.js 22 生产镜像上抛 "Promise.try is not a function" 且为未捕获异常，
  // 会直接击穿上传请求（甚至崩掉进程）。pdf.js 官方要求 Node.js 环境使用 legacy 构建，
  // 两者的模块导出面一致，仅编译目标语法不同。
  pdfjsLib =
    (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfjsModule;
  // 不使用 worker — Node.js 环境下 worker 线程缺少浏览器 API polyfill，
  // pdf.js 会自动降级为主线程 fake worker 模式，文本提取性能足够
  return pdfjsLib;
}

/**
 * 解析文档的额外选项
 */
export interface ParseDocumentOptions {
  /**
   * PDF 质量门禁模式（引用溯源方案 Phase 2.6）：
   * - 'observe'（默认）：只度量 + 打日志 + 附带 pdfQuality 元数据，不拦截——
   *   适用于 diff/重解析等已入库内容的再消费路径（拒绝会破坏既有流程）；
   * - 'enforce'：低质量 PDF 先转投另一引擎重试一次，仍不合格则抛
   *   PdfQualityGateError（上游转 422 明确回执）——适用于所有入库入口。
   * 仅影响 PDF 路径；其他格式不受影响。
   */
  pdfQualityGate?: 'enforce' | 'observe';
}

/**
 * 解析不同格式的文档，返回文本和图片资源
 *
 * 返回的 ParsedDocument 包含：
 * - text: 纯文本内容（含 Markdown 标记，供切分器使用）
 * - images: 图片资源数组（无图片的文档为空数组）
 *
 * 各解析器路径：
 * - PDF: MinerU 主路径（提取图片） / pdfjs 降级路径（不提取图片）
 * - Word/Excel/文本: 当前不提取图片，images 为空数组（后续 Slice 引入）
 *
 * @param filePath 文件的绝对路径
 * @param mimeType 文件的 MIME 类型
 * @param options 解析选项（PDF 质量门禁模式等）
 * @returns 解析结果
 */
export async function parseDocument(
  filePath: string,
  mimeType: string,
  options?: ParseDocumentOptions,
): Promise<ParsedDocument> {
  // 检查文件是否存在
  if (!fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`);
  }

  const gateMode = options?.pdfQualityGate ?? 'observe';

  // 根据文件类型选择解析方法
  switch (mimeType) {
    case 'text/plain':
    case 'text/markdown':
    case 'text/csv':
    case 'application/json':
    case 'text/html':
    case 'text/xml':
      return await parseTextFile(filePath);

    case 'application/pdf':
      return await parsePdfFile(filePath, gateMode);

    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/msword':
      return await parseWordFile(filePath);

    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    case 'application/vnd.ms-excel':
      return await parseExcelFile(filePath);

    default: {
      // 对于 application/octet-stream 等未知 MIME 类型，按扩展名回退解析。
      // 扩展名是比 mimeType 更可靠的信号：Tauri WebView / Windows 下大量
      // 文件的 Content-Type 恒为 octet-stream，若此处只认文本扩展名，
      // xlsx/docx/pdf 等二进制文档会被误报"不支持的文件类型"（而它们的
      // mimetype 分支根本走不到——multer 的 mimetype 恒 truthy，
      // upload.controller 的 getMimeType 兜底永远不会触发）
      const ext = path.extname(filePath).toLowerCase();
      const textExts = [
        '.txt',
        '.md',
        '.csv',
        '.json',
        '.html',
        '.htm',
        '.xml',
        '.log',
        '.yaml',
        '.yml',
        '.toml',
        '.ini',
        '.cfg',
        '.conf',
      ];
      if (textExts.includes(ext)) {
        return await parseTextFile(filePath);
      }
      // 已知二进制格式按扩展名路由（与上方 mimetype 分支同一解析器）
      const binaryExts: Array<[string[], () => Promise<ParsedDocument>]> = [
        [['.pdf'], () => parsePdfFile(filePath, gateMode)],
        [['.docx', '.doc'], () => parseWordFile(filePath)],
        [['.xlsx', '.xls'], () => parseExcelFile(filePath)],
      ];
      for (const [exts, parser] of binaryExts) {
        if (exts.includes(ext)) return await parser();
      }
      throw new Error(`不支持的文件类型: ${mimeType}（扩展名: ${ext}）`);
    }
  }
}

/**
 * 解析纯文本文件
 * 纯文本无图片资源，images 固定为空数组
 */
async function parseTextFile(filePath: string): Promise<ParsedDocument> {
  const text = await new Promise<string>((resolve, reject) => {
    fs.readFile(filePath, 'utf-8', (err, data) => {
      if (err) {
        reject(new Error(`读取文本文件失败: ${err.message}`));
        return;
      }
      resolve(data);
    });
  });
  return { text, images: [] };
}

/**
 * MinerU 解析 + 质量评估（编排公共步骤，消除三处复制粘贴）：
 * 解析成功后立即评估（MinerU 拿不到页数 → 占比不判，仅乱码率 + 绝对字符数兜底），
 * 报告写入 parsed.pdfQuality 并打日志。engine 用于日志区分主路径/转投重试。
 */
async function parsePdfWithMineruAssessed(
  filePath: string,
  engine: 'mineru' | 'mineru-retry',
  gateEnabled: boolean,
): Promise<ParsedDocument> {
  const fileName = path.basename(filePath);
  const parsed = await parsePdfWithMineru(filePath);
  if (gateEnabled) {
    const report = assessPdfTextQuality(parsed.text, null);
    logPdfQuality(report, fileName, engine);
    parsed.pdfQuality = report;
  }
  return parsed;
}

/**
 * 解析 PDF 文件
 * 优先使用 MinerU API（支持图片/代码块/表格/公式），失败降级到 pdfjs-dist
 *
 * 降级触发条件：
 * - MinerU 未启用或未配置 Token -> 直接降级
 * - MinerU 调用抛出任何异常（网络错误、超时、配额超限、解析失败等）-> 降级
 * - MinerU 返回空 markdown -> 抛错后降级
 *
 * 图片提取：
 * - MinerU 路径：从 result.images 提取，构造 ImageAsset 数组
 * - pdfjs 降级路径：不提取图片（Slice 4 会引入页面渲染方案）
 *
 * 质量门禁（Phase 2.6，pdf-quality-gate.ts）：
 * - observe（默认）：所有路径只度量 + 打日志 + 附带 pdfQuality，不拦截
 * - enforce：解析结果为 reject 级时先转投另一引擎重试一次（pdfjs 拒绝 → 试 MinerU；
 *   MinerU 拒绝 → 试 pdfjs），仍 reject 才抛 PdfQualityGateError。
 *   MinerU 是 OCR 通道，纯扫描件只有它能救——"有 OCR 能力却直接拒绝"是体验断层
 */
async function parsePdfFile(
  filePath: string,
  gateMode: 'enforce' | 'observe',
): Promise<ParsedDocument> {
  const fileName = path.basename(filePath);
  const gateEnabled = config.pdfQualityGate.enabled;
  const mineruAvailable = isMineruAvailable();

  // MinerU 主路径
  if (mineruAvailable) {
    try {
      logger.info('使用 MinerU API 解析 PDF', {
        module: 'DocumentParser',
        filePath: fileName,
      });
      const mineruParsed = await parsePdfWithMineruAssessed(
        filePath,
        'mineru',
        gateEnabled,
      );
      const mineruReport = mineruParsed.pdfQuality ?? null;

      if (mineruReport?.verdict === 'reject' && gateMode === 'enforce') {
        // MinerU 主路径产出坏数据（enforce）：转投 pdfjs 一次换引擎重试。
        // pdfjs 无 OCR 能力，若同样 reject 则最终拒绝—— MinerU 都救不了的
        // 文本层，非 OCR 引擎更救不了，此时快速失败比静默返回垃圾更诚实。
        // 抛错用 pdfjsReport（最后一次真实度量，页数已知、占比可判），
        // 它比 mineruReport 信息更完整，不能随手复用旧报告
        logger.warn('MinerU 解析质量不合格，转投 pdfjs 重试', {
          module: 'DocumentParser',
          fileName,
          reasons: mineruReport.reasons.join('; '),
        });
        const { parsed: pdfjsParsed, pdfQuality: pdfjsReport } =
          await parsePdfWithPdfjs(filePath);
        if (pdfjsReport && pdfjsReport.verdict !== 'reject') {
          return pdfjsParsed;
        }
        throw new PdfQualityGateError(pdfjsReport ?? mineruReport);
      }

      return mineruParsed;
    } catch (err: unknown) {
      // 门禁拒绝必须向上传播（上游转 422 回执），不能被降级逻辑吞掉
      if (isPdfQualityGateError(err)) {
        throw err;
      }
      // MinerU 失败的常见原因：网络错误、超时、Token 失效、配额超限、文件格式不支持
      // 无论什么原因，都降级到本地 pdfjs-dist，保证 PDF 解析可用
      const errMsg = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack : undefined;
      logger.warn('MinerU 解析失败，降级到 pdfjs-dist', {
        module: 'DocumentParser',
        error: errMsg,
        stack: errStack,
        filePath: fileName,
      });
    }
  }

  // pdfjs 路径（MinerU 不可用 / 失败降级）
  const { parsed: pdfjsParsed, pdfQuality: pdfjsReport } =
    await parsePdfWithPdfjs(filePath);

  if (pdfjsReport?.verdict === 'reject' && gateMode === 'enforce') {
    // pdfjs 降级路径产出坏数据（enforce）：转投 MinerU 一次（OCR 能救扫描件）。
    // MinerU 已失败过也允许重试——降级可能是网络抖动等瞬时原因；
    // 重试仍失败/不可用才最终拒绝（plan 4.6"仍失败才拒绝"）。
    // 抛错始终用 pdfjsReport（本路径的真实度量），不混用重试路径的报告
    if (mineruAvailable) {
      logger.warn('pdfjs 解析质量不合格，转投 MinerU 重试（OCR）', {
        module: 'DocumentParser',
        fileName,
        reasons: pdfjsReport.reasons.join('; '),
      });
      try {
        const retryParsed = await parsePdfWithMineruAssessed(
          filePath,
          'mineru-retry',
          gateEnabled,
        );
        const retryReport = retryParsed.pdfQuality ?? null;
        if (retryReport?.verdict !== 'reject') {
          return retryParsed;
        }
        logger.warn('MinerU 转投重试后质量仍不合格，最终拒绝', {
          module: 'DocumentParser',
          fileName,
          reasons: retryReport.reasons.join('; '),
        });
      } catch (err: unknown) {
        if (isPdfQualityGateError(err)) {
          throw err;
        }
        logger.warn('MinerU 转投重试失败', {
          module: 'DocumentParser',
          fileName,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    throw new PdfQualityGateError(pdfjsReport);
  }

  return pdfjsParsed;
}

/**
 * 检查 MinerU 是否可用（开关已开启 + Token 已配置）
 * 注意：文件上传方式不需要公网 URL，本地文件直接上传给 MinerU
 *
 * 配置来源：运行时配置（前端设置面板）优先，.env 兜底——
 * 用户在前端填 Token/切开关后立即生效，无需改 .env + 重建容器
 */
function isMineruAvailable(): boolean {
  const mineruCfg = getMineruEffectiveConfig();
  if (!mineruCfg.enabled) return false;
  if (!mineruCfg.apiToken) return false;
  return true;
}

/**
 * 使用 MinerU 在线 API 解析 PDF（通过官方 SDK，文件上传方式，无需内网穿透）
 *
 * SDK 内部自动完成：申请上传链接 → 上传文件 → 轮询任务 → 下载 ZIP → 解压提取 Markdown
 */
async function parsePdfWithMineru(filePath: string): Promise<ParsedDocument> {
  const { MinerU } = await import('mineru-open-sdk');
  const fileName = path.basename(filePath);

  // Token / 模型版本走运行时配置（.env 兜底）；超时暂不支持前端调整，保持 .env
  const mineruCfg = getMineruEffectiveConfig();

  // SDK 超时参数是秒，配置里是毫秒
  const timeoutSec = Math.floor(config.mineru.timeoutMs / 1000);

  const client = new MinerU(mineruCfg.apiToken);

  logger.info('使用 MinerU SDK 解析 PDF', {
    module: 'DocumentParser',
    fileName,
    model: mineruCfg.modelVersion,
    timeoutSec,
  });

  const result = await client.extract(filePath, {
    model: mineruCfg.modelVersion,
    timeout: timeoutSec,
  });

  if (!result.markdown) {
    throw new Error(
      `MinerU 解析完成但未返回 Markdown 内容（taskId: ${result.taskId}, state: ${result.state}）`,
    );
  }

  // 从 MinerU 结果中提取图片资源（含图注、章节、前后文等上下文信息）
  const images = extractImagesFromMineru(result.markdown, result.images);

  // 替换 MinerU markdown 中的图片引用为占位符（同时记录占位符↔图片路径配对）
  // 原因：MinerU 返回的 ![](images/xxx.jpg) 是内部相对路径，前端无法访问，
  // 且 LLM 看到后会原样复制到回复中导致图片裂图。图片详情已通过独立的图片描述块提供。
  const { markdown: replacedMd, refPaths } = replaceMineruImageRefs(
    result.markdown,
  );

  // 公式解释：MinerU 已将公式转为 LaTeX，启用后追加自然语言描述
  // 失败不阻塞主流程，仅影响公式检索质量
  // S3-1 修复：传入 text（已替换图片引用）而非 result.markdown，避免公式解释覆盖图片替换结果
  let text = replacedMd;
  if (config.formula.enabled) {
    try {
      const formulaResult = await explainFormulas(text, fileName);
      text = formulaResult.text;
      logger.info('公式解释完成', {
        module: 'DocumentParser',
        taskId: result.taskId,
        fileName,
        totalFormulas: formulaResult.totalFormulas,
        explainedCount: formulaResult.explainedCount,
        skippedCount: formulaResult.skippedCount,
        failedCount: formulaResult.failedCount,
      });
    } catch (err: any) {
      logger.warn('公式解释失败，保留原始 markdown', {
        module: 'DocumentParser',
        taskId: result.taskId,
        fileName,
        error: err.message,
      });
    }
  }

  logger.info('MinerU 解析成功', {
    module: 'DocumentParser',
    taskId: result.taskId,
    fileName,
    markdownLength: result.markdown.length,
    finalTextLength: text.length,
    imagesCount: result.images.length,
    extractedImagesCount: images.length,
    imagesWithCaption: images.filter((img) => img.caption !== null).length,
  });

  return {
    text,
    images,
    // 占位符↔图片路径配对表：供 image-placeholder 把 [图片 N] 还原为可访问 URL
    imageRefPaths: refPaths,
  };
}

/**
 * 使用本地 pdfjs-dist 解析 PDF（降级方案）
 *
 * 流程：
 * 1. 提取每页纯文本（基于 Y 坐标重建换行结构）
 * 2. 如果扫描件检测开启：检测扫描件页面（字符数低于阈值）
 * 3. 如果检测到扫描件页面：从这些页面提取嵌入图片（通过 getOperatorList）
 *    - 扫描件页面通常是整页图片，提取后走 VLM 翻译
 *    - 非扫描件页面不提取图片（MinerU 路径才处理嵌入图表）
 *
 * 注意：pdfjs 降级路径不提取非扫描件页面的嵌入图片，原因：
 * - getOperatorList 遍历所有页面开销大
 * - MinerU 路径已覆盖嵌入图片提取
 * - 降级路径优先保证文本可用，图片是增强项
 *
 * 质量评估：文本拼接完成后立即 assess（页数已知，占比可判），报告随返回值
 * 交给 parsePdfFile 做门禁裁决（observe 只打日志 / enforce 决定转投或拒绝）
 */
async function parsePdfWithPdfjs(filePath: string): Promise<{
  parsed: ParsedDocument;
  pdfQuality: PdfQualityReport | null;
}> {
  const pdfjs = await getPdfjs();

  const dataBuffer = fs.readFileSync(filePath);
  const data = new Uint8Array(dataBuffer);

  const loadingTask = pdfjs.getDocument({
    data,
    cMapUrl: PDFJS_CMAP_URL,
    cMapPacked: true,
    standardFontDataUrl: PDFJS_STANDARD_FONT_URL,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableWorker: true, // Node.js 下 worker 线程缺浏览器 API，强制主线程运行
  } as Record<string, unknown>);

  try {
    const pdfDocument = await loadingTask.promise;
    const pageTexts: string[] = [];

    for (let pageNum = 1; pageNum <= pdfDocument.numPages; pageNum++) {
      const page = await pdfDocument.getPage(pageNum);
      const textContent = await page.getTextContent();

      // 基于 Y 坐标重建文本，保留换行结构
      let lastY: number | null = null;
      let lastItem: { maxX: number } | null = null;
      let pageText = '';

      for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const ti = item as {
          str: string;
          transform: number[];
          width: number;
          height: number;
          hasEOL?: boolean;
        };

        if (ti.str === '') continue;

        const y = ti.transform[5];
        const x = ti.transform[4];

        // Y 坐标变化超过行高一半 → 换行
        if (
          lastY !== null &&
          Math.abs(y - lastY) > Math.max(ti.height * 0.5, 2)
        ) {
          if (!pageText.endsWith('\n')) {
            pageText += '\n';
          }
        } else if (lastItem !== null && lastY === y) {
          // 同一行，检查 X 间距判断是否需要空格
          const gap = x - lastItem.maxX;
          if (gap > 1 && !pageText.endsWith(' ') && !pageText.endsWith('\n')) {
            pageText += ' ';
          }
        }

        pageText += ti.str;
        lastY = y;
        lastItem = { maxX: x + ti.width };

        if (ti.hasEOL) {
          if (!pageText.endsWith('\n')) {
            pageText += '\n';
          }
          lastY = null;
          lastItem = null;
        }
      }

      pageTexts.push(pageText.trim());
      // cleanup 为同步释放（类型签名非 Promise），无需 await
      page.cleanup();
    }

    const text = pageTexts.join('\n\n');

    // 扫描件检测 + 图片提取
    let images: import('./image-extractor/index.js').ImageAsset[] = [];
    if (isScannedPdfDetectionEnabled()) {
      try {
        const detectionResult = await detectScannedPages(
          pdfDocument as unknown as PdfDocumentLike,
        );

        if (detectionResult.scannedPageNumbers.length > 0) {
          logger.info('检测到扫描件页面，开始提取图片', {
            module: 'DocumentParser',
            fileName: path.basename(filePath),
            scannedPages: detectionResult.scannedPageNumbers,
            totalPages: detectionResult.totalPages,
          });

          images = await extractImagesFromPdfjs(
            pdfDocument as unknown as PdfDocumentLike,
            detectionResult.scannedPageNumbers,
            detectionResult.scannedPageNumbers,
          );

          logger.info('扫描件图片提取完成', {
            module: 'DocumentParser',
            fileName: path.basename(filePath),
            extractedImages: images.length,
          });
        }
      } catch (err: any) {
        logger.warn('扫描件检测/图片提取失败，仅返回文本', {
          module: 'DocumentParser',
          fileName: path.basename(filePath),
          error: err.message,
        });
      }
    }

    await loadingTask.destroy();

    // 质量评估（页数已知，extractableRatio 可判）：observe 只打日志，
    // enforce 由 parsePdfFile 依据报告裁决转投/拒绝
    let pdfQuality: PdfQualityReport | null = null;
    if (config.pdfQualityGate.enabled) {
      pdfQuality = assessPdfTextQuality(text, pdfDocument.numPages);
      logPdfQuality(pdfQuality, path.basename(filePath), 'pdfjs');
    }

    return { parsed: { text, images }, pdfQuality };
  } catch (err: unknown) {
    try {
      await loadingTask.destroy();
    } catch {
      /* ignore */
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`解析 PDF 文件失败: ${errMsg}`);
  }
}

/**
 * 解析 Word 文件 (.docx)
 *
 * 使用 mammoth.convertToHtml 将 docx 转为 HTML，然后用 cheerio：
 * 1. 提取 <img> 标签中的 base64 图片（含图注、章节、前后文）
 * 2. 从 HTML 提取纯文本（保留段落结构）
 *
 * 比 extractRawText 多了图片提取能力，文本质量也更好（保留段落结构）。
 */
async function parseWordFile(filePath: string): Promise<ParsedDocument> {
  try {
    const { text, images, html } = await extractFromWord(filePath);
    return {
      text,
      images,
      // Word 占位符 [图片] 无编号，按 DOM 顺序与 images 一一对应（word.ts
      // 按文档顺序提取），配对表直接用 originalPath 顺序
      imageRefPaths: images.map((img) => img.originalPath),
      // 结构化 HTML：编辑器 contentJson 优先走 html-to-tiptap 直转
      html,
    };
  } catch (err: any) {
    // convertToHtml 失败时降级到 extractRawText（至少保证文本可用）
    logger.warn('convertToHtml 解析失败，降级到 extractRawText', {
      module: 'DocumentParser',
      fileName: path.basename(filePath),
      error: err.message,
    });

    try {
      const result = await mammoth.extractRawText({ path: filePath });
      return { text: result.value, images: [] };
    } catch (fallbackErr: any) {
      throw new Error(`解析 Word 文件失败: ${fallbackErr.message}`);
    }
  }
}

/**
 * 解析 Excel 文件 (.xlsx)
 * 将每个 sheet 转换为 "Sheet: sheetName\n" + CSV-like 文本，多 sheet 之间用空行分隔
 *
 * 暂不提取嵌入图片（xl/media/ 下的图片），仅返回纯文本。后续如需图片提取，
 * 可在 image-extractor/ 下新增 excel.ts 解压 xlsx 读取 xl/media/。
 */
async function parseExcelFile(filePath: string): Promise<ParsedDocument> {
  try {
    const workbook = XLSX.readFile(filePath);
    const sheets: string[] = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const csv = XLSX.utils.sheet_to_csv(sheet);
      // 上传时结构识别（保守启发式落成声明指令，声明优于推断）：
      // HeaderRow 锚定报表式表头（说明行不进数据）、TotalRow 锚定汇总行
      // （聚合结果行不参与填充/规则/条件）——后端解析器与前端网格据此对齐
      sheets.push(buildSheetBlockText(sheetName, csv));
    }
    return {
      text: sheets.join('\n\n'),
      images: [],
      // 标记来源为 Excel：前端编辑器据此把 sheet 结构化文本转为网格表格；
      // 聊天/检索链路只消费 text 字段，不受该标记影响
      sourceFormat: 'xlsx',
      sheetNames: [...workbook.SheetNames],
    };
  } catch (err: any) {
    throw new Error(`解析 Excel 文件失败: ${err.message}`);
  }
}

// ==================== sheet 结构化文本 → xlsx 导出 ====================

/**
 * 单行 CSV 解析（RFC 4180 子集：支持引号包裹与 "" 转义）。
 * 与前端 table-convert.ts 的 parseCsvLine 逻辑保持一致——
 * 两侧都只处理"本项目生成的 CSV"（sheet_to_csv / 前端 escapeCsvCell 产物），
 * 多行引号单元格这类极端输入是已接受的 M1 边界。
 * 导出供 table-ops 执行器复用（AI 表格指令在文本层读写同一格式）。
 */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

/**
 * 纯数字 CSV 单元格数值化（导出生效，读取路径不变）。
 *
 * 为什么必须转：sheet 结构化文本里的一切都是字符串，aoa_to_sheet 会把
 * "120000" 写成文本单元格——Excel 中 SUM/公式对文本无效，用户改明细数字
 * 汇总也不联动（2026-11-29 测试 2.2 事故）。
 *
 * 护栏（保持文本的边界）：
 *   - "26.67%"、"1月" 这类非纯数值；
 *   - 前导零编号（"007"、"-007"，转了会丢零）；
 *   - 中国大陆手机号（11 位纯数字，转数值后失去编号语义）；
 *   - 超过 11 字符的数字（Excel 对 12 位以上的数字显示为科学计数法，
 *     单据号/身份证号会被显示毁掉；≤11 位远在 2^53 精度安全区内）。
 *
 * @param cell 原始 CSV 单元格字符串
 * @returns 可安全转为 number 的返回 number，否则原样返回
 */
export function coerceNumericCell(cell: string): string | number {
  const t = cell.trim();
  if (!t || t.length > 11) return cell;
  // 中国大陆手机号：11 位纯数字，保持文本语义
  if (/^1[3-9]\d{9}$/.test(t)) return cell;
  // /^-?0\d/ 排除前导零编号（"007"、"-007"），避免编号被转成 7
  if (/^-?0\d/.test(t)) return cell;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t)) return Number(t);
  return cell;
}

// ==================== 行内公式安全防护（R2 越界引用 / R3 危险函数） ====================
//
// 背景与决策（2026-11-29 风险评审）：withFormulas 开启后模型输出的 "=..." 会写成
// 真实 Excel 公式，引入两个风险面：
//   R2 模型数错行号 → 公式引用越界，Excel 显示 #REF!/错误值；
//   R3 提示注入可诱导模型写 WEBSERVICE/INDIRECT 等外部引用类函数（数据外传面）。
// 防护策略（fail-safe 可见）：校验失败的单元格**保持文本原样**——用户能看到模型
// 写了什么（错误可见、可重问），绝静默丢弃数据，也绝不写入必然报错的公式。

/** 外部引用/任意代码执行类危险函数黑名单：公式体命中任一即不写成公式 */
const DANGEROUS_FORMULA_RE =
  /\b(?:WEBSERVICE|FILTERXML|HYPERLINK|RTD|CALL|REGISTER(?:\.\w+)?|INDIRECT|DGET|SQL\.REQUEST)\s*\(/i;

/** 已知"字母+数字"形态的 Excel 函数名（扫描引用前剔除，避免 LOG10 被误判为 LOG 列第 10 行） */
const DIGIT_FUNC_RE = /\bLOG10\s*\(/gi;

/**
 * 校验公式中的**同表**引用是否越界（纯函数，便于测试）。
 *
 * 只校验不带 "!" 前缀的同表引用：跨表引用无法从公式文本可靠归属目标表边界
 * （LookupFill 生成的跨表公式由系统按实际行数构造，天然安全，不经过本函数）。
 * 引用扫描前先剔除引号内容（sheet 名可能含 A1 形态字样）与已知含数字函数名。
 *
 * @param formula 不带等号的公式体
 * @param maxRow 本表最大内容行号（1 起，含表头）
 * @param maxCol 本表最大列索引（0 起）
 * @returns true = 存在越界引用（调用方应保持文本不写公式）
 */
export function hasOutOfBoundsRef(
  formula: string,
  maxRow: number,
  maxCol: number,
): boolean {
  // 引号内容（跨表 sheet 名）、跨表引用整段（含 range 尾部）与含数字函数名先剔除，
  // 防止误扫描。跨表 range 必须整段剔除：`明细表!$B$2:$B$4` 中只有 $B$2 紧邻 "!"，
  // 尾部 $B$4 前面是 ":"——若不整段剔除，尾部会被误当**本表**引用参与边界校验，
  // 模型写跨表 SUMIF 时必然被误判越界而保持文本（2026-11-29 生产案例）
  const cleaned = formula
    .replace(/'[^']*'/g, '')
    .replace(
      /[A-Za-z0-9_\u4e00-\u9fff]+\s*!\s*\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\s*\$?[A-Za-z]{1,3}\$?\d{1,7})?/g,
      '',
    )
    .replace(DIGIT_FUNC_RE, 'LOGX(');
  // A1/R1C1 里的 A1 形态：列 1-3 个字母 + 行号；前后不能是标识符字符（防命中
  // 变量名片段），列字母上限 Excel 硬约束 XFD（16384 列）
  const refRe =
    /(?<![A-Za-z0-9_$.])\$?([A-Za-z]{1,3})\$?(\d{1,7})(?![A-Za-z0-9_])/g;
  let m: RegExpExecArray | null;
  while ((m = refRe.exec(cleaned)) !== null) {
    // 前一字符是 ! → 跨表引用，边界归属不明，跳过
    if (m.index > 0 && cleaned.charAt(m.index - 1) === '!') continue;
    const col = XLSX.utils.decode_col(m[1].toUpperCase());
    const row = Number(m[2]);
    if (row < 1 || row > maxRow) return true;
    if (col > maxCol || col >= 16384) return true;
  }
  return false;
}

/** sheet 标题行格式（与 parseExcelFile 产物、前端 table-convert.ts 三方对齐） */
export const SHEET_HEADING_RE = /^#{0,4}\s*Sheet\s*[:：]\s*(.+)$/;

/**
 * 表头行指令（报表式表格锚点）：出现在 `Sheet: 名称` 行之后的第一个非空行，
 * 值 N = 表头所在的内容行号（1 起，按含说明行的完整行序数）。
 * 指令之后的第 1..N-1 个非空行是说明行（标题/日期范围等，不当数据），
 * 第 N 个非空行是表头，其后是数据行。缺省 = 1（首行为表头，旧格式完全兼容）。
 * 与前端 table-convert.ts 的同名正则保持一致（三方对齐，勿单侧修改）。
 */
export const HEADER_ROW_RE = /^HeaderRow\s*[:：]\s*(\d+)$/i;

/**
 * 汇总行指令（聚合结果行锚点）：出现在 `Sheet: 名称` 行之后、与 HeaderRow
 * 同处的块首结构指令区，值 = 汇总行内容行号列表（逗号分隔，1 起按含说明行
 * 的完整行序数，与 HeaderRow 同口径），支持分组小计多个行号。
 * 汇总行不是明细数据：语义填充/规则校验/条件匹配/派生列自动跳过。
 * 与前端 table-convert.ts 的同名正则保持一致（三方对齐，勿单侧修改）。
 */
export const TOTAL_ROW_RE = /^TotalRow\s*[:：]\s*(\d+(?:\s*[,，]\s*\d+)*)$/i;

/**
 * 跨表关联填充溯源指令（三方对齐勿单侧改：executor.parseSheetData /
 * sheetTextToXlsx / 前端 table-convert）：
 * `LookupFill: 目标列|目标键列|源表|源键列|源值列`——记录某列最近一次由哪张表
 * 按哪个键关联填充。与 HeaderRow/TotalRow 同在块首结构指令区（顺序不限、可多条）。
 * 导出 xlsx 时（withFormulas 开启）据此把目标列数据格改写为 INDEX/MATCH 公式；
 * 目标列被其他操作改写时声明自动失效（executor invalidateLookupFills）。
 * 单元格值含竖线会破坏分隔——写入侧过滤含竖线的部分（宁可不声明，不可声明错）。
 */
export const LOOKUP_FILL_RE = /^LookupFill\s*[:：]\s*(.+)$/i;

/**
 * 汇总行标签正则（行首单元格整格匹配）：总计/合计/小计/汇总（可带冒号）。
 * 仅用于上传时的保守自动检测；运行期一律以声明的 TotalRow 指令 /
 * setTotalRows 操作为准（声明优于推断，与 HeaderRow 同架构）。
 */
export const TOTAL_LABEL_RE = /^(?:总计|合计|小计|汇总)[:：]?$/;

/** 该行首格是否命中汇总行标签（检测用；消费方请用声明的汇总行标记） */
export function isTotalLabelRow(cells: string[]): boolean {
  const first = cells.find((c) => c.trim() !== '');
  return first !== undefined && TOTAL_LABEL_RE.test(first.trim());
}

/**
 * 汇总行保守自动识别（上传时启发式，宁可漏判不可误判）：
 * 数据区中首格恰为 总计/合计/小计/汇总 单词（可带冒号）的行判为汇总行。
 * 标签必须整格精确命中（"合计（含税）"这类不触发），误判可由
 * setTotalRows 操作纠正；未命中的非标准标签可手动声明。
 *
 * @param csv              sheet 的 CSV 文本
 * @param headerRowContent 表头内容行号（detectReportHeaderRow 的产出；null 按 1）
 * @returns 汇总行内容行号列表（升序）；无则空数组
 */
export function detectTotalRowIndexes(
  csv: string,
  headerRowContent: number | null,
): number[] {
  const headerIdx = headerRowContent ?? 1;
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const results: number[] = [];
  for (let i = headerIdx; i < lines.length; i++) {
    const cells = parseCsvLine(lines[i]);
    const first = cells.find((c) => c.trim() !== '');
    if (first !== undefined && TOTAL_LABEL_RE.test(first.trim())) {
      results.push(i + 1);
    }
  }
  return results;
}

/**
 * 由 sheet 名 + CSV 组装"sheet 结构化文本"块（parseExcelFile 的产出单元）。
 * 上传时在此完成两项保守结构识别并落成指令（声明优于推断，运行期一律
 * 以指令声明的结构为准）：报表式表头锚定（HeaderRow）+ 汇总行锚定（TotalRow）。
 */
export function buildSheetBlockText(sheetName: string, csv: string): string {
  const headerRow = detectReportHeaderRow(csv);
  const totalRows = detectTotalRowIndexes(csv, headerRow);
  const directiveLines: string[] = [];
  if (headerRow !== null) directiveLines.push(`HeaderRow: ${headerRow}`);
  if (totalRows.length > 0)
    directiveLines.push(`TotalRow: ${totalRows.join(',')}`);
  const directiveText =
    directiveLines.length > 0 ? `${directiveLines.join('\n')}\n` : '';
  return `Sheet: ${sheetName}\n${directiveText}${csv}`;
}

/**
 * 说明行格子判定（键值对特征）：格子形如 "制表人:张三" / "日期：2026-10-01"
 * （短键 + 全/半角冒号）即视为说明性内容——报表顶部的制表人/审核人/单位等
 * 落款行即使占多个格子也不是表头。键必须含非数字字符：时间值 "10:30"/"9:00"
 * 的键是纯数字，不算键值对（否则无表头排班表的首行时间数据会被误跳过，
 * 导致下一行数据被误锚定为表头）。
 */
function isKeyValueCell(cell: string): boolean {
  // (?![\d]{1,20}[:：])：键全为数字（如 "10:"）不算键值对
  return /^(?![\d]{1,20}[:：])[^:：]{1,20}[:：]\S/.test(cell.trim());
}

/**
 * 表头特征校验（防把数据行误判成表头）：真表头的格子几乎都是
 * 短文本、不含纯数字、列名互不重复。候选行任一特征不满足 → 放弃猜测
 * （宁可漏判维持默认，不可安错表头）。
 */
function looksLikeHeaderRow(cells: string[]): boolean {
  const trimmed = cells.map((c) => c.trim());
  // 表头不会是纯数字（"序号"可以，"1"不行）
  if (trimmed.some((c) => /^-?\d+(?:[.,]\d+)?$/.test(c))) return false;
  // 列名都是短文本
  if (trimmed.some((c) => c.length > 30)) return false;
  // 列名不重复
  if (new Set(trimmed).size !== trimmed.length) return false;
  return true;
}

/**
 * 报表式表头保守自动识别（上传时启发式，宁可漏判不可误判）：
 * 从上往下找首个"非说明行"：说明行 = 单非空格行（大标题/日期等合并单元格
 * 特征）或全键值对行（"制表人:张三,审核人:李四"落款特征）；候选行还需通过
 * 表头特征校验（短文本/无纯数字/不重复）。支持任意行数的连续说明行
 * （如"销售汇总报告 / 2026-10-01~11 / 产品类别,金额小计"→ 表头在第 3 行）。
 * 无表头候选或候选不像表头 → 返回 null（不产生指令行，维持默认）。
 * 说明：SheetJS 产出的 CSV 中含逗号的单元格必然带引号包裹，因此单列表
 * 不会被误判出"≥2 非空格"的行。
 *
 * @returns 表头行号（1 起）；无法识别返回 null（不产生指令行，维持默认）
 */
export function detectReportHeaderRow(csv: string): number | null {
  const rows = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map(parseCsvLine);
  if (rows.length < 3) return null;
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i].filter((c) => c.trim().length > 0);
    if (cells.length === 0) continue;
    if (cells.length === 1) continue; // 单格说明行
    if (cells.every(isKeyValueCell)) continue; // 键值对落款行
    // 首个非说明行 = 表头候选；特征不符 → 放弃（不继续向下找，防把数据行当表头）
    if (!looksLikeHeaderRow(cells)) return null;
    // i=0 即第 1 行就是表头（常规表，不产生指令）；否则锚定 i+1（上方全是说明行）
    return i === 0 ? null : i + 1;
  }
  return null;
}

/** Excel sheet 名的非法字符（Excel 规范禁止 : \ / ? * [ ]） */
const SHEET_NAME_INVALID_CHARS = /[:\\/?*[\]]/g;

/** Excel sheet 名最大长度（Excel 规范 31 字符；留 3 位给去重后缀 "(9)"） */
const SHEET_NAME_MAX_LENGTH = 28;

/**
 * 清洗 sheet 名称：替换非法字符、截断、去空，保证是合法且不重复的 Excel sheet 名
 */
function dedupeSheetName(rawName: string, used: Set<string>): string {
  let base = rawName.replace(SHEET_NAME_INVALID_CHARS, '_').trim() || 'Sheet1';
  if (base.length > SHEET_NAME_MAX_LENGTH)
    base = base.slice(0, SHEET_NAME_MAX_LENGTH);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let i = 2;
  while (used.has(`${base}(${i})`)) i++;
  const name = `${base}(${i})`;
  used.add(name);
  return name;
}

/**
 * 把"sheet 结构化文本"还原为 xlsx 二进制（编辑器 Excel 导出用）。
 *
 * 输入格式与 parseExcelFile 的产物一致：`Sheet: 名称` 行 + CSV 行，sheet 间空行分隔。
 * 编辑器保存产生的版本（contentText 落盘为 txt 版本文件）与原始 xlsx 版本
 * 经 parseVersionText 后都是该格式，因此导出统一走本函数，无需区分版本种类。
 *
 * 容错（宁肯多保数据，不可导出报错）：
 *   - 标题前的散行归入 "Sheet1"；普通文本行按单列数据保留（数据不丢）；
 *   - 空行是 sheet 分隔符，跳过；
 *   - sheet 名非法/重复自动清洗去重；
 *   - 无任何数据行时返回 null，调用方给业务错误提示。
 *
 * @param text sheet 结构化文本
 * @param options.withFormulas 为 true 时把块首 LookupFill 声明改写为 INDEX/MATCH
 *   真实公式（只写空格、不覆盖已有值，与 executor.lookupFill 同语义）；声明引用的
 *   源表/列不可定位时跳过该声明（宁缺勿错）。缺省 false 保持纯值导出
 * @returns xlsx 文件 Buffer；无表格数据时返回 null
 */
export function sheetTextToXlsx(
  text: string,
  options?: { withFormulas?: boolean },
): Buffer | null {
  interface LookupFillDirective {
    targetColumn: string;
    targetKeyColumn: string;
    sourceSheet: string;
    sourceKeyColumn: string;
    sourceValueColumn: string;
  }
  interface OutSheet {
    name: string;
    /** 数值化后单元格可能是 number（coerceNumericCell），AOA 两种类型并存 */
    rows: Array<Array<string | number>>;
    /** 块首指令区捕获的 TotalRow 内容行号（1 起含说明行；rows[n-1] 即内容行 n）。
     *  指令本身不写进 Excel，但公式导出需要它跳过汇总行（与 executor.lookupFill 同语义） */
    totalLines: number[];
    /** 块首指令区捕获的 LookupFill 声明（withFormulas 时改写为 INDEX/MATCH 公式） */
    lookupFills: LookupFillDirective[];
  }
  const sheets: OutSheet[] = [];
  let current: OutSheet | null = null;
  // 当前 sheet 块是否仍处于块首结构指令区（与 parseSheetData 口径一致：
  // HeaderRow / TotalRow / LookupFill 指令是元数据不是数据，跳过不写进 Excel，
  // 否则导出产物混入指令行，再上传还会造成二次错位）
  let directiveZone = true;

  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.trim().match(SHEET_HEADING_RE);
    if (m) {
      current = {
        name: m[1].trim(),
        rows: [],
        totalLines: [],
        lookupFills: [],
      };
      directiveZone = true;
      sheets.push(current);
      continue;
    }
    if (!rawLine.trim()) continue;
    // 标题前的散行（无所属 sheet）归入默认 sheet
    if (!current) {
      current = { name: 'Sheet1', rows: [], totalLines: [], lookupFills: [] };
      directiveZone = true;
      sheets.push(current);
    }
    if (directiveZone) {
      const trimmed = rawLine.trim();
      const tr = trimmed.match(TOTAL_ROW_RE);
      if (tr && current) {
        // 汇总行号只用于公式导出时跳行：段数/范围容错（非法段丢弃，宁缺勿错）
        for (const seg of tr[1].split(/[,，]/)) {
          const n = Number(seg.trim());
          if (Number.isInteger(n) && n >= 1) current.totalLines.push(n);
        }
        continue;
      }
      if (HEADER_ROW_RE.test(trimmed)) continue;
      const lf = trimmed.match(LOOKUP_FILL_RE);
      if (lf) {
        // 与 executor.parseSheetData 同口径：5 段齐全且非空才收，脏标记丢弃（宁可不声明不可声明错）
        const parts = lf[1].split('|').map((p) => p.trim());
        if (parts.length === 5 && parts.every((p) => p.length > 0) && current) {
          current.lookupFills.push({
            targetColumn: parts[0],
            targetKeyColumn: parts[1],
            sourceSheet: parts[2],
            sourceKeyColumn: parts[3],
            sourceValueColumn: parts[4],
          });
        }
        continue;
      }
      directiveZone = false; // 第一个非指令行：结构区结束
    }
    current.rows.push(parseCsvLine(rawLine).map(coerceNumericCell));
  }

  const validSheets = sheets.filter((s) => s.rows.length > 0);
  if (validSheets.length === 0) return null;

  const usedNames = new Set<string>();
  const workbook = XLSX.utils.book_new();
  for (const sheet of validSheets) {
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    // 行内公式（withFormulas 时生效）：CSV 单元格以 = 开头写成真实 Excel 公式，
    // 占比/合计这类同行计算才能随数据联动。纯值导出（withFormulas=false）保持
    // 文本语义不变——编辑器里用户手打的 "=xx" 文本不静默变公式
    if (options?.withFormulas) {
      // R2 防护边界：本表最大内容行号（1 起含表头）与最大列索引（0 起），
      // 行内公式的同表引用越界时保持文本不写公式（见 hasOutOfBoundsRef JSDoc）
      const maxRow = sheet.rows.length;
      const maxCol =
        sheet.rows.reduce((mx, r) => Math.max(mx, r.length), 0) - 1;
      for (const addr of Object.keys(ws)) {
        if (addr.startsWith('!')) continue;
        const cell = ws[addr];
        if (
          cell &&
          typeof cell === 'object' &&
          cell.t === 's' &&
          typeof cell.v === 'string' &&
          cell.v.startsWith('=') &&
          cell.v.length > 1
        ) {
          const formula = cell.v.slice(1);
          // R5 防护：括号不平衡 = 公式被 CSV 解析腰斩。模型把含逗号的公式写进
          // CSV 却未用双引号包裹时，parseCsvLine 会按逗号把它切成多格（生产案例
          // 2026-11-29 18:32：SUMIF(明细表!$B$2:$B$4 缺条件与闭合括号写入 <f>），
          // Excel 打开必判损坏弹修复对话框并删除公式。不平衡的片段保持文本
          //（宁缺勿错：文件可正常打开，损失的只是这条公式）
          const opens = (formula.match(/\(/g) ?? []).length;
          const closes = (formula.match(/\)/g) ?? []).length;
          if (opens !== closes) {
            logger.warn('行内公式括号不平衡（疑似被 CSV 切断），保持文本', {
              module: 'DocumentParser',
              sheet: sheet.name,
              addr,
              formula,
            });
            continue;
          }
          // R3 防护：外部引用类危险函数（提示注入面）→ 保持文本
          if (DANGEROUS_FORMULA_RE.test(formula)) {
            logger.warn('行内公式命中危险函数黑名单，保持文本不写公式', {
              module: 'DocumentParser',
              sheet: sheet.name,
              addr,
            });
            continue;
          }
          // R2 防护：同表引用越界（模型数错行号）→ 保持文本，错误可见而非 #REF!
          if (hasOutOfBoundsRef(formula, maxRow, maxCol)) {
            logger.warn('行内公式引用越界，保持文本不写公式', {
              module: 'DocumentParser',
              sheet: sheet.name,
              addr,
              formula,
              maxRow,
            });
            continue;
          }
          // SheetJS 公式格式：f 不带等号。缓存值占位 0 必须写：SheetJS 会丢弃
          // 无 v 的公式单元格（round-trip 丢失），exceljs 产物由 fullCalcOnLoad
          // 保证 Excel 打开时重算出真实结果。R4 已知边界：服务端无公式求值引擎，
          // 占位 0 只会被不执行重算的轻量预览器看到；Excel/WPS 打开即重算
          ws[addr] = { t: 'n', f: formula, v: 0 };
        }
      }
    }
    // withFormulas（opt-in）：把 LookupFill 声明改写为真实 Excel 公式——
    // 用户在 Excel 中可验证、可续算，公式与数据不分离（决策 4：本期做公式导出）
    if (options?.withFormulas && sheet.lookupFills.length > 0) {
      const header = sheet.rows[0] ?? [];
      for (const d of sheet.lookupFills) {
        const targetColIdx = header.indexOf(d.targetColumn);
        const targetKeyIdx = header.indexOf(d.targetKeyColumn);
        // 源表必须在同一工作簿中且列可定位；任一条件不满足就跳过该声明（宁缺勿错）
        const src =
          d.sourceSheet === sheet.name
            ? sheet
            : validSheets.find((s) => s.name === d.sourceSheet);
        if (!src || targetColIdx < 0 || targetKeyIdx < 0) continue;
        const srcHeader = src.rows[0] ?? [];
        const srcKeyIdx = srcHeader.indexOf(d.sourceKeyColumn);
        const srcValIdx = srcHeader.indexOf(d.sourceValueColumn);
        if (srcKeyIdx < 0 || srcValIdx < 0) continue;

        // Excel 引用（1-based，含表头行）：数据区 = 第 2 行 ~ 第 rows.length 行
        const srcRef = `'${src.name.replace(/'/g, "''")}'`;
        const valueRange = `${srcRef}!$${XLSX.utils.encode_col(srcValIdx)}$2:$${XLSX.utils.encode_col(srcValIdx)}$${src.rows.length}`;
        const keyRange = `${srcRef}!$${XLSX.utils.encode_col(srcKeyIdx)}$2:$${XLSX.utils.encode_col(srcKeyIdx)}$${src.rows.length}`;
        const keyCol = XLSX.utils.encode_col(targetKeyIdx);
        let written = 0;
        for (let r = 1; r < sheet.rows.length; r++) {
          // 与 executor.lookupFill 同语义：目标表已声明汇总行不填公式
          //（TotalRow 指令导出时已消费、行留在数据区；内容行 n ↔ rows[n-1]）
          if (sheet.totalLines.includes(r + 1)) continue;
          const row = sheet.rows[r] ?? [];
          // 数值化后单元格可能是 number，统一 String 化再判空（避免 .trim() 崩溃）
          const targetCell = row[targetColIdx];
          const keyCell = row[targetKeyIdx];
          // 与 executor.lookupFill 同语义：只给空格写公式（不覆盖已有值），键为空的行跳过
          if (targetCell !== undefined && String(targetCell).trim()) continue;
          const keyVal = String(keyCell ?? '').trim();
          if (!keyVal) continue;
          // 首个命中行（与 executor 关联语义一致）；未命中留空——不写必然 #N/A 的公式
          const hitRow = src.rows
            .slice(1)
            .find((r2) => String(r2[srcKeyIdx] ?? '').trim() === keyVal);
          if (!hitRow) continue;
          const rawVal = String(hitRow[srcValIdx] ?? '').trim();
          if (!rawVal) continue;
          // 缓存值必须随公式一起写：SheetJS 会丢弃无 v 的公式单元格（round-trip 丢失），
          // 且不重算公式的预览工具也能直接读到值；Excel 打开后可重算验证
          const addr = XLSX.utils.encode_cell({ r, c: targetColIdx });
          const formula = `INDEX(${valueRange},MATCH(${keyCol}${r + 1},${keyRange},0))`;
          const num = Number(rawVal.replace(/,/g, ''));
          ws[addr] = Number.isFinite(num)
            ? { t: 'n', v: num, f: formula }
            : { t: 's', v: rawVal, f: formula };
          written++;
        }
        if (written > 0) {
          logger.info('导出 xlsx 写入 INDEX/MATCH 公式', {
            module: 'DocumentParser',
            sheet: sheet.name,
            targetColumn: d.targetColumn,
            formulaCount: written,
          });
        }
      }
    }
    XLSX.utils.book_append_sheet(
      workbook,
      ws,
      dedupeSheetName(sheet.name, usedNames),
    );
  }
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

/**
 * 替换 MinerU markdown 中的图片引用为占位符
 *
 * MinerU 返回的 markdown 中图片以 `![](images/xxx.jpg)` 形式引用，
 * 这些路径是 MinerU 内部相对路径，前端无法访问。若保留在文本中：
 * 1. LLM 看到后会原样复制到回复中，导致前端渲染裂图
 * 2. 占用 token 且无实际价值
 *
 * 替换为 `[图片 N]` 占位符，图片详情通过独立的图片描述块（VLM 生成）提供。
 * 只替换相对路径引用，不影响合法的网络图片 URL（http/https 开头）。
 *
 * 同时按替换顺序记录每个占位符对应的图片原始路径（refPaths）：
 * 占位符编号 N ↔ refPaths[N-1] ↔ images 中 originalPath 匹配项——
 * MinerU images 数组顺序是 API 返回顺序，与文中出现顺序不一定一致，
 * 消费方（image-placeholder.ts）必须靠 path 精确配对而非位置索引。
 *
 * @param markdown MinerU 返回的原始 markdown
 * @returns markdown（图片引用变为 [图片 N] 占位符）与按序引用路径
 */
function replaceMineruImageRefs(markdown: string): {
  markdown: string;
  refPaths: string[];
} {
  let imgIdx = 0;
  const refPaths: string[] = [];
  // 匹配 ![alt](path) 格式，排除 http:// 和 https:// 开头的完整 URL
  // MinerU 图片引用都是相对路径（如 images/abc.jpg 或 abc.jpg）
  const replaced = markdown.replace(
    /!\[[^\]]*\]\((?!https?:\/\/)([^)]+)\)/g,
    (_full, refPath: string) => {
      refPaths.push(refPath.trim());
      return `[图片 ${++imgIdx}]`;
    },
  );
  return { markdown: replaced, refPaths };
}

/**
 * 根据文件扩展名获取 MIME 类型
 */
export function getMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();

  const mimeTypes: Record<string, string> = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.csv': 'text/csv',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx':
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx':
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.json': 'application/json',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.xml': 'text/xml',
  };

  return mimeTypes[ext] || 'application/octet-stream';
}
