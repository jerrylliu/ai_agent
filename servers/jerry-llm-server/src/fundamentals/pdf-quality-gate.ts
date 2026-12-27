/**
 * PDF 解析质量门禁（引用溯源方案 Phase 2.6，见 docs/citation-grounding-plan.md 4.6）
 *
 * 职责：在 PDF 解析完成后、内容入库前，对提取文本做质量度量与分级判定，
 * 拦截"扫描件/图片型 PDF"这类源头坏数据——chunk 从源头就是坏的时，
 * 再好的引用契约也只是"精确地定位到一段坏文本"。
 *
 * 三档判定（plan 4.6）：
 * - pass   ：extractableRatio ≥ passRatio → 正常入库
 * - low    ：lowRatio ≤ ratio < passRatio → 入库 + 标记"解析质量较低"
 * - reject ：ratio < lowRatio 或乱码率超限 → 拒绝入库（转投 MinerU 一次后仍失败才最终拒绝）
 *
 * 设计约束：
 * - 纯函数、不依赖 NestJS DI，供 document-parser 在解析出口调用；
 * - 度量与阈值全部可由环境变量配置（config.ts PdfQualityGateSchema）；
 * - 判定依据（reasons）随报告返回，日志与前端标记共用同一份事实。
 */

import { config } from './config.js';
import { logger } from './logger.js';

/** 质量判定三档结论 */
export type PdfQualityVerdict = 'pass' | 'low' | 'reject';

/** PDF 文本质量度量报告（落库 / 日志 / 前端标记共用） */
export interface PdfQualityReport {
  /**
   * 可提取文本占比 = 有效字符数 / (页数 × 每页基线字符数)。
   * 页数未知（MinerU 路径不返回页数）时为 null——此时不做占比判定，
   * 仅按乱码率与绝对字符数下限判定（见 verdict 计算逻辑）。
   */
  extractableRatio: number | null;
  /** 乱码率 = (U+FFFD 替换符 + 控制字符) / 总字符数（0~1，保留 4 位小数） */
  mojibakeRate: number;
  /** 三档判定结论 */
  verdict: PdfQualityVerdict;
  /** 判定依据（中文，写入日志与前端标记） */
  reasons: string[];
  /** 文本总字符数 */
  textChars: number;
  /** 用于占比估算的基线总字符数（页数 × 每页基线；页数未知为 null） */
  baselineChars: number | null;
}

/**
 * 门禁拒绝错误：解析质量不可接受且转投重试后仍失败时抛出。
 * 上传链路捕获后以 422 + 明确中文提示回执（plan 4.6"拒绝走上传失败回执"）。
 */
export class PdfQualityGateError extends Error {
  /** 触发拒绝的度量报告，供调用方记录审计日志 */
  readonly report: PdfQualityReport;

  constructor(report: PdfQualityReport) {
    // 消息按主因生成：乱码超限与文本过少是两类不同的用户可行动问题
    const mojibakePrimary =
      report.mojibakeRate > config.pdfQualityGate.maxMojibakeRate;
    super(
      mojibakePrimary
        ? `该 PDF 文本提取存在严重乱码（乱码率 ${(report.mojibakeRate * 100).toFixed(1)}%），无法用于知识库检索，请先通过 OCR 处理后上传`
        : `该 PDF 为扫描件或图片型文档，可提取文本过少（${report.textChars} 字符${report.baselineChars !== null ? ` / 基线 ${report.baselineChars}` : ''}），请先通过 OCR 处理后上传`,
    );
    this.name = 'PdfQualityGateError';
    this.report = report;
  }
}

/** 判断错误是否为质量门禁拒绝（调用方区分"门禁拒绝"与"解析器故障"） */
export function isPdfQualityGateError(
  err: unknown,
): err is PdfQualityGateError {
  return err instanceof PdfQualityGateError;
}

/**
 * 统计乱码字符数：U+FFFD 替换符 + 控制字符（排除 \n \r \t 这类结构性空白）。
 * 编码错误/字体映射失败是 PDF 解析坏数据的典型信号。
 */
function countMojibakeChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) {
      count++;
    } else if (code < 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) {
      count++;
    }
  }
  return count;
}

/**
 * 评估 PDF 提取文本的质量（纯函数，阈值来自 config）
 *
 * @param text 解析出的文本（各引擎原始产物，调用前不要做截断）
 * @param pageCount PDF 页数；MinerU 路径拿不到页数时传 null
 */
export function assessPdfTextQuality(
  text: string,
  pageCount: number | null,
): PdfQualityReport {
  const gate = config.pdfQualityGate;
  const textChars = text.length;
  const mojibakeCount = countMojibakeChars(text);
  const mojibakeRate =
    textChars > 0 ? Number((mojibakeCount / textChars).toFixed(4)) : 0;
  const reasons: string[] = [];

  // 占比度量：页数已知时才计算（MinerU 不返回页数，无法估算基线）
  const baselineChars =
    pageCount !== null ? pageCount * gate.charsPerPageBaseline : null;
  const extractableRatio =
    baselineChars !== null && baselineChars > 0
      ? Number((textChars / baselineChars).toFixed(4))
      : null;

  // 乱码率超限 → 直接 reject（无论占比如何：满屏 U+FFFD 的文本没有索引价值）
  if (textChars > 0 && mojibakeRate > gate.maxMojibakeRate) {
    reasons.push(
      `乱码率 ${(mojibakeRate * 100).toFixed(1)}% 超过上限 ${(gate.maxMojibakeRate * 100).toFixed(0)}%`,
    );
  }

  if (extractableRatio !== null) {
    if (extractableRatio < gate.lowRatio) {
      reasons.push(
        `可提取文本占比 ${(extractableRatio * 100).toFixed(1)}% 低于拒绝线 ${(gate.lowRatio * 100).toFixed(0)}%（基线 ${baselineChars} 字符，实际 ${textChars} 字符）`,
      );
    } else if (extractableRatio < gate.passRatio) {
      reasons.push(
        `可提取文本占比 ${(extractableRatio * 100).toFixed(1)}% 介于低质量线与通过线之间（${(gate.lowRatio * 100).toFixed(0)}%~${(gate.passRatio * 100).toFixed(0)}%）`,
      );
    }
  } else if (textChars < gate.minAbsoluteChars) {
    // 页数未知时的兜底：绝对字符数过低同样视为坏数据
    reasons.push(
      `提取文本仅 ${textChars} 字符，低于下限 ${gate.minAbsoluteChars} 字符`,
    );
  }

  let verdict: PdfQualityVerdict;
  // 显式标志位判定（不用字符串匹配 reasons，保证可测试性）：
  // reject = 乱码超限 或 占比低于拒绝线 或 绝对字符数低于下限
  const mojibakeExceeded = textChars > 0 && mojibakeRate > gate.maxMojibakeRate;
  const ratioBelowReject =
    extractableRatio !== null && extractableRatio < gate.lowRatio;
  const belowAbsoluteFloor =
    extractableRatio === null && textChars < gate.minAbsoluteChars;
  if (mojibakeExceeded || ratioBelowReject || belowAbsoluteFloor) {
    verdict = 'reject';
  } else if (reasons.length > 0) {
    // 仅剩"介于低质量线与通过线之间"一类原因 → low
    verdict = 'low';
  } else {
    verdict = 'pass';
  }

  return {
    extractableRatio,
    mojibakeRate,
    verdict,
    reasons,
    textChars,
    baselineChars,
  };
}

/**
 * 记录质量度量日志（plan 4.6 可观测：module: 'DocumentParser'，低质量率 Loki 可聚合）
 *
 * @param report 质量报告
 * @param fileName 文件名（日志上下文）
 * @param engine 产出该文本的解析引擎（'mineru' | 'pdfjs' | 'mineru-retry'）
 */
export function logPdfQuality(
  report: PdfQualityReport,
  fileName: string,
  engine: string,
): void {
  const payload = {
    module: 'DocumentParser',
    fileName,
    engine,
    verdict: report.verdict,
    extractableRatio: report.extractableRatio,
    mojibakeRate: report.mojibakeRate,
    textChars: report.textChars,
    baselineChars: report.baselineChars,
    reasons: report.reasons.join('; '),
  };
  if (report.verdict === 'pass') {
    logger.info('PDF 解析质量通过', payload);
  } else if (report.verdict === 'low') {
    logger.warn('PDF 解析质量较低（low）', payload);
  } else {
    logger.warn('PDF 解析质量不可接受（reject）', payload);
  }
}
