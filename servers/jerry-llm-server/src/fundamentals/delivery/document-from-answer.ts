/**
 * fundamentals/delivery/document-from-answer.ts
 *
 * 【交付契约】把"已回答的正文"落成用户要求的文档文件。
 *
 * 背景（生产案例 2026-12-07）：
 *   用户要求"生成一个12月科技新闻的 PDF 文档"，请求决策已判定 create:document，
 *   但模型（尤其不支持 tool_choice 的）可能去搜索、画图，始终不调用 generate_document，
 *   最终用户只拿到一段文字。文档的本质是"把已生成正文落成文件"：正文由模型回答提供，
 *   文件由系统保证产出。因此这里按请求决策补登记导出意图，不再依赖模型是否调工具。
 *
 * 适用路径：
 *   - RAG 注入模式（模型不支持 Function Calling / FC 降级）：本模块直接落盘；
 *   - FC 主流式路径：有自己的延迟落盘管线（含 docIntents 收集与资产联动）；
 *   - FC 强制回答 / 流式异常回退路径：也复用本模块补交付（这两条路径没有
 *     主流式管线，若不补，工具预算耗尽时用户只会拿到一段文字、没有文件）。
 *
 * 与 FC 路径保持一致的契约条件（短追问、澄清、正文过短等一律不落盘），
 * 复用的底层能力也完全一致：doc-body 正文/标题/格式推导 + persistDocument + 文件卡片/失败回执。
 */

import type { Response } from 'express';
import { logger } from '../logger.js';
import type { RequestDecision } from '../acts/decide.js';
import {
  buildDocumentBody,
  extractDocumentBody,
  detectRequestedDocumentFormat,
  extractDocumentTitle,
} from '../doc-body.js';
import { persistDocument } from '../tools/generate-document.js';
import { sendFileCard, sendDocumentFailed } from '../sse-writer.js';
import {
  makeArtifactId,
  registerArtifacts,
} from '../artifacts/artifact-registry.js';

/** 文件卡片载荷（与 sse-writer.sendFileCard 的入参一致） */
export interface DeliveredFileCard {
  key: string;
  filename: string;
  format: string;
  sizeBytes: number;
  downloadUrl: string;
  previewUrl: string;
  expiresAt: number;
  favorited: boolean;
}

/** 落盘结果：produced=true 表示文件已产出并已推送文件卡片 */
export interface DeliverDocumentResult {
  produced: boolean;
  filename?: string;
  format?: string;
  /** 成功时的文件卡片：供调用方登记到会话资产缓存（刷新后仍可见） */
  card?: DeliveredFileCard;
  /** 失败原因：供调用方写入 chat_history.documentFailures（刷新后仍可回看） */
  failureReason?: string;
}

/**
 * 判断"回答正文 → 文档"的交付契约是否成立。
 *
 * 与 FC 路径的契约条件保持同一口径：
 * - 决策要求 generate_document；
 * - 非澄清状态；
 * - 正文足够长（短追问/道歉不落盘）；
 * - 以问号结尾且较短视为追问（FAQ 类长文档不受影响）。
 */
export function shouldDeliverDocument(
  decision: RequestDecision | undefined,
  answerText: string,
): boolean {
  if (!decision?.deliverableTools.includes('generate_document')) return false;
  if (decision.needsClarification) return false;
  const answer = (answerText || '').trim();
  if (answer.length < 40) return false;
  if (/[?？]\s*$/.test(answer) && answer.length < 120) return false;
  return true;
}

/**
 * 把最终回答正文落成文档（RAG 路径专用入口）。
 *
 * 不抛错：任何失败都转成 document_failed 回执，避免静默丢交付物。
 *
 * @param params.decision   请求决策（必须含 generate_document 才生效）
 * @param params.userText   用户本轮原话（用于推导格式与兜底标题）
 * @param params.answerText 最终回答正文（已过输出自检）
 * @param params.res        SSE 响应对象；不传则只落盘不发卡片
 * @param params.userId / sessionId 归属信息（下载鉴权 + 资产注册）
 * @param params.isCancelled 取消信号，落盘前检查，避免断连后产出孤儿文件
 * @param params.systemImageUrls 服务端注入的图片 URL 集合（清洗正文时排除，
 *        非 RAG 路径复用时需要传入，避免把 generate_image 产物写进文件）
 */
export async function deliverDocumentFromAnswer(params: {
  decision?: RequestDecision;
  userText: string;
  answerText: string;
  res?: Response;
  userId?: string;
  sessionId?: string;
  isCancelled?: () => boolean;
  systemImageUrls?: ReadonlySet<string>;
}): Promise<DeliverDocumentResult> {
  const {
    decision,
    userText,
    answerText,
    res,
    userId,
    sessionId,
    isCancelled,
    systemImageUrls,
  } = params;

  if (!shouldDeliverDocument(decision, answerText)) {
    return { produced: false };
  }
  if (isCancelled?.()) {
    logger.info('交付契约：请求已取消，跳过文档落盘', {
      module: 'Delivery:DocumentFromAnswer',
    });
    return { produced: false };
  }

  const format = detectRequestedDocumentFormat(userText);
  const title = extractDocumentTitle(answerText, userText);
  // 与 FC 延迟落盘保持同一口径：先取 <!--doc-body--> 标记区间，
  // 再统一过一次 buildDocumentBody 清洗（标记区内的 echarts/mermaid 围栏、
  // 系统资产图片同样要剥离），不能因为"有标记"就跳过清洗。
  const marked = extractDocumentBody(answerText);
  const body = buildDocumentBody(
    marked ?? answerText,
    systemImageUrls ?? new Set<string>(),
  );

  if (!body.trim()) {
    sendDocumentFailed(res, {
      filename: `${title}.${format}`,
      format,
      reason: '文档正文为空，未生成文件',
    });
    logger.warn('交付契约：文档正文为空，已推送失败回执', {
      module: 'Delivery:DocumentFromAnswer',
      title,
      format,
    });
    return {
      produced: false,
      filename: `${title}.${format}`,
      format,
      failureReason: '文档正文为空，未生成文件',
    };
  }

  let result: Awaited<ReturnType<typeof persistDocument>>;
  try {
    result = await persistDocument({
      title,
      content: body,
      format,
      userId,
      sessionId,
    });
  } catch (persistError: unknown) {
    // 落盘属于"尽力而为"的交付动作，绝不能把异常抛回 RAG 流式主流程导致整段回答失败
    const reason =
      (persistError as { message?: string })?.message || String(persistError);
    sendDocumentFailed(res, { filename: `${title}.${format}`, format, reason });
    logger.error('交付契约：文档落盘抛异常，已推送失败回执', {
      module: 'Delivery:DocumentFromAnswer',
      title,
      format,
      reason,
    });
    return {
      produced: false,
      filename: `${title}.${format}`,
      format,
      failureReason: reason,
    };
  }

  if (result.success && result.type === 'document') {
    const {
      key,
      filename,
      format: outFormat,
      sizeBytes,
      downloadUrl,
      previewUrl,
      expiresAt,
      fileUrl,
    } = result;
    // 成功分支的字段在类型上是可选的（与失败分支共用一个联合类型），
    // 这里做一次完整性校验，避免把半成品卡片推给前端。
    if (
      !key ||
      !filename ||
      !downloadUrl ||
      !previewUrl ||
      !fileUrl ||
      typeof sizeBytes !== 'number' ||
      typeof expiresAt !== 'number'
    ) {
      const reason = '文档已生成但元数据不完整';
      sendDocumentFailed(res, { filename: `${title}.${format}`, format, reason });
      logger.error('交付契约：文档元数据不完整，已推送失败回执', {
        module: 'Delivery:DocumentFromAnswer',
        title,
        format,
        reason,
      });
      return {
        produced: false,
        filename: `${title}.${format}`,
        format,
        failureReason: reason,
      };
    }

    const card: DeliveredFileCard = {
      key,
      filename,
      format: outFormat ?? format,
      sizeBytes,
      downloadUrl,
      previewUrl,
      expiresAt,
      favorited: false,
    };
    sendFileCard(res, card);
    // 登记到会话资产注册表：后续"把这个 PDF 发我邮箱"可用 assetId 引用
    void registerArtifacts(sessionId, [
      { kind: 'document', url: fileUrl, title: filename },
    ]);
    logger.info('交付契约：回答正文已落盘为文档', {
      module: 'Delivery:DocumentFromAnswer',
      title,
      format,
      filename,
      sizeBytes,
      assetId: makeArtifactId('document', fileUrl),
    });
    return { produced: true, filename, format: outFormat ?? format, card };
  }

  const reason = result.message || '文档生成失败';
  sendDocumentFailed(res, { filename: `${title}.${format}`, format, reason });
  logger.error('交付契约：文档落盘失败，已推送失败回执', {
    module: 'Delivery:DocumentFromAnswer',
    title,
    format,
    reason,
  });
  return {
    produced: false,
    filename: `${title}.${format}`,
    format,
    failureReason: reason,
  };
}
