/**
 * fundamentals/output-review-pipeline.ts
 *
 * 【执行层】AI 输出自检管线（方案 C：草稿态显示）。
 * 流结束后的最终答案审核 + 不通过时让原对话模型重写热替换。
 *
 * 为什么抽成独立函数：FC 流式 / FC 流式 fallback / FC 强制回答 / RAG 流式
 * 四条面向用户的交互路径都要接入审核，各路径作用域变量（llm / messages /
 * fullResponse 等）不同，参数化后统一走本函数，避免四处复制粘贴审核与重写逻辑。
 * headless/bench 路径（无 res，benchmark 评测）不会调用本函数，评测基线不受影响。
 *
 * fail-open 契约：开关关闭 / 客户端已取消 → 跳过审核且不发 review_result；
 * 重写流异常 → 恢复原答案全文 + revised(reviewPassed=false)，绝不给用户空白页。
 *
 * 关联：fundamentals/output-review.ts（审核与重写指令）、
 *       fundamentals/fc-loop.ts / rag-mode.ts（调用方）。
 */

import type { Response } from 'express';
import {
  HumanMessage,
  AIMessage,
} from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { logger } from './logger.js';
import { config } from './config.js';
import {
  reviewFinalAnswer,
  buildRewriteInstruction,
  extractPreservedAssetBlocks,
  dedupeSalvagedAssetBlocks,
  createVisualFenceSuppressor,
  isProtocolResidueReason,
  isContentInvalidReason,
} from './output-review.js';
import { sendContentReset, sendContent, sendReviewResult } from './sse-writer.js';
import { StreamingDsmlSuppressor } from './dsml-tool-call.js';
import { stripMarkdownImages } from './feishu/feishu-markdown-image.js';
import { filterThinkTags } from './stream-text-utils.js';
import { splitCitationMapBlock } from './citation-map.js';

/**
 * ============================================================================
 * 【AI 输出自检管线】（方案 C：草稿态显示）
 * 流结束后的最终答案审核 + 不通过时让原对话模型重写热替换。
 *
 * 为什么抽成模块级函数：FC 流式 / FC 流式 fallback / FC 强制回答 / RAG 流式
 * 四条面向用户的交互路径都要接入审核，各路径作用域变量（llm / messages /
 * fullResponse 等）不同，参数化后统一走本函数，避免四处复制粘贴审核与重写逻辑。
 * headless/bench 路径（无 res，benchmark 评测）不会调用本函数，评测基线不受影响。
 *
 * fail-open 契约：开关关闭 / 客户端已取消 → 跳过审核且不发 review_result；
 * 重写流异常 → 恢复原答案全文 + revised(reviewPassed=false)，绝不给用户空白页。
 * ============================================================================
 */
export async function runOutputReviewPipeline(params: {
  /** 原对话模型（重写用，与主回答同一模型保证口径一致） */
  llm: BaseChatModel;
  /** 主回答的消息序列（重写时在其上追加原回答 + 重写指令） */
  messages: BaseMessage[];
  res: Response;
  /** 用户原始问题（审核与重写的判定锚点） */
  question: string;
  /** 抑制后的最终回答文本（审核对象永远是抑制后的文本） */
  answer: string;
  /** 检索上下文（各路径作用域内现成变量，无则不传——不为此新加收集逻辑） */
  contexts?: string[];
  isCancelled?: () => boolean;
  abortSignal?: AbortSignal;
  /** 重写流是否剥离 LLM 重复输出的图片 Markdown（服务端注入过图片时与主路径 emitSafeText 同口径） */
  stripImages?: boolean;
  /**
   * 额外保全的资产块（fallback 路径专用）：资产已通过 emitNewAssets 发给前端、
   * 但不在 answer 文本内时，由收集数组重建传入。提供时优先于 answer 内提取
   * （fallback 文本若含模型自行编写的围栏块属应抑制内容，不作为保全来源）。
   */
  extraPreservedAssets?: string;
  /**
   * 协议残留补执行回调（方案 B 兜底，FC 各路径传入）：审核 reason 命中协议残留时，
   * 用 answer 原文重新解析工具调用并由调用方真实执行（未知 DSML 变体漏过主流
   * 抑制器时，工具从未运行，纯文字重写只能产出"图表已生成"的假文案）。
   * 返回补执行产出的资产块文本（空串表示无可补执行），内部自带白名单与异常兜底。
   */
  salvageAssets?: (answer: string, reason: string) => Promise<string>;
}): Promise<{ finalText: string }> {
  const {
    llm,
    messages,
    res,
    question,
    answer,
    contexts,
    isCancelled,
    abortSignal,
    stripImages,
    extraPreservedAssets,
    salvageAssets,
  } = params;

  // 守卫：开关关闭或客户端已取消 → 跳过审核且不发 review_result
  // （前端流结束时对仍处草稿态的消息会清掉标记，等价于放行）
  if (!config.outputReview.enabled || (isCancelled && isCancelled())) {
    return { finalText: answer };
  }

  // citation-map 协议块是给引用解析器的结构化元数据，不是用户可见正文：
  // - 审核只针对可见正文，避免审核模型把合法协议块误判为"协议文本泄漏"；
  // - 若确实因其它硬伤触发重写，重写正文已不含工具/历史协议块，需要把原协议块
  //   保留下来交回引用解析器（否则所有引用退化为句级对齐兜底，角标大面积不可定位）。
  const citationSplit = splitCitationMapBlock(answer);
  const preservedCitationBlock = citationSplit.block;
  const attachCitationBlock = (text: string): string => {
    if (!preservedCitationBlock) return text;
    const rewrittenSplit = splitCitationMapBlock(text);
    // 重写模型自行产出了完整协议块：以其为准（与重写后的正文/角标顺序匹配）
    if (rewrittenSplit.block) return text;
    const visible = rewrittenSplit.truncated
      ? rewrittenSplit.cleanText
      : text;
    const trimmed = visible.replace(/\s+$/, '');
    return trimmed
      ? `${trimmed}\n\n${preservedCitationBlock}`
      : preservedCitationBlock;
  };

  // 第一次审核：审核对象是抑制后的最终文本（剥离 citation-map 协议块后的可见正文）
  const review = await reviewFinalAnswer({
    question,
    answer: citationSplit.cleanText,
    contexts,
  });
  if (review.pass) {
    // 通过（含 fail-open reviewed=false）→ 通知前端草稿转正
    sendReviewResult(res, { status: 'passed' });
    return { finalText: answer };
  }

  logger.warn('输出自检：回答未通过，触发原对话模型重写', {
    module: 'PromptService',
    reason: review.reason,
    answerLength: answer.length,
  });
  sendReviewResult(res, { status: 'revising', reason: review.reason });

  // 资产保全：content_reset 会把前端已渲染的图表/思维导图/图片一并清掉，
  // 而这些块是工具产出/服务端注入的真实数据（重写模型既不会原样复述大段 JSON，
  // 也不允许它篡改数据），必须由服务端保全后原样重发。
  // 来源二选一：主路径/强制回答路径的 answer 文本内含资产块（extract 提取）；
  // fallback 路径资产不在 answer 内（extraPreservedAssets 传入，优先级更高）。
  let preservedAssets =
    extraPreservedAssets ?? extractPreservedAssetBlocks(answer);

  // 方案 B：协议残留兜底——未知 DSML 变体漏过主流抑制器时协议文本进了 answer、
  // 对应工具从未真正执行，纯文字重写只能产出"图表已生成"的假文案。命中残留类
  // reason 时先由代码补执行资产工具，产出真实图表/导图/图片并入保全队列。
  // 顺序在 sendContentReset 之前：补执行的工具状态事件期间旧文案保持可见，
  // 用户体验优于"先清屏再长时间空白"
  if (salvageAssets && isProtocolResidueReason(review.reason)) {
    try {
      const salvaged = await salvageAssets(answer, review.reason);
      if (salvaged) {
        // 内容级去重：剔除与已有保全资产同数据/同内容的块（精确/语义去重拦不住
        // 的"同数据换措辞再生成"在此兜底），防止前端出现两份相同的图
        const freshBlocks = dedupeSalvagedAssetBlocks(
          preservedAssets,
          salvaged,
        );
        if (freshBlocks) {
          preservedAssets = preservedAssets
            ? freshBlocks + '\n\n' + preservedAssets
            : freshBlocks;
        }
      }
    } catch (e: any) {
      // 补执行失败不阻塞重写：降级为纯文字重写（假文案劣于空白，更劣于崩溃）
      logger.warn('输出自检：协议残留补执行失败，降级为纯文字重写', {
        module: 'PromptService',
        error: e?.message,
      });
    }
  }

  // 先清空前端草稿正文，再流式重写（前端热替换，避免新旧内容拼接）
  sendContentReset(res);

  // 重写上下文：原对话消息 + 占位 AIMessage（保持消息序列合法）+ 重写指令。
  // 用新数组而非修改外层 messages：避免污染调用方后续的 inputTokens 估算口径
  // hasContexts 传给重写指令：编造类硬伤需告诉模型"细节无依据就省略/明示，
  // 不许声称去核实"（重写轮无工具，"核实"只能产出意图声明空话）
  const rewriteMessages: BaseMessage[] = [
    ...messages,
    new AIMessage(answer),
    new HumanMessage(
      buildRewriteInstruction(review.reason, (contexts?.length ?? 0) > 0),
    ),
  ];

  const suppressor = new StreamingDsmlSuppressor();
  // 视觉围栏抑制器：重写指令虽禁止模型输出 echarts/mermaid 块，但模型可能无视
  // 指令复述原回答的图表 → "服务端恢复的资产 + 模型复述块"双份图表，此处硬抑制兜底
  const visualSuppressor = createVisualFenceSuppressor();
  let revised = '';
  // 懒发送：首个有效重写文本到来时先发资产块再发文字——
  //   1) 空重写走"恢复原答案全文"兜底时资产尚未重发，不会出现图表重复；
  //   2) 保持与主路径"资产注入在文字之前"一致的排版顺序。
  let preservedAssetsEmitted = false;
  // 最终修正文本 = 已重发的资产块 + 重写文字（二次审核与落库口径与首次审核含资产一致）
  const composedRevised = (): string =>
    preservedAssetsEmitted ? preservedAssets + revised : revised;
  // 首个有效重写文本输出前，把保全的资产块原样重发给前端（只发一次）
  const emitPreservedAssetsOnce = (): void => {
    if (!preservedAssets || preservedAssetsEmitted) return;
    preservedAssetsEmitted = true;
    sendContent(res, preservedAssets);
    process.stdout.write(preservedAssets);
  };
  let imageMarkdownBuffer = '';
  let inThinkBlock = false;
  let rewriteCancelled = false;
  // 重写轮 token 用量：从 chunk.usage_metadata 读取后 logger 留痕即可（不为此重构 UsageService）
  let rewriteUsage: unknown;
  // 重写流硬超时：content_reset 已把前端草稿清空，若重写模型 stall 永久挂起，
  // 用户会停在空内容且落库/[DONE] 都不会发生——到点中断走下方 catch 恢复原答案。
  // 取值远大于正常重写耗时（秒级），只兜"模型挂死"的极端场景
  const REWRITE_TIMEOUT_MS = 120_000;

  // 重写 delta 输出：与主路径 emitSafeText 同款逻辑——
  // 抑制器产出安全文本 →（可选）图片 Markdown 缓冲剥离 → SSE 发送 + 累加到重写文本。
  // 剥离判定不能只看调用方传入的 stripImages：它是补执行之前算好的快照，若
  // 补执行新增了图片资产（保全文本里出现 ![ 字样），重写模型回显的图片 Markdown
  // 也必须剥离，否则前端出现"恢复的图片 + 模型回显"双份
  const shouldStripRewriteImages =
    stripImages || preservedAssets.includes('![');
  const emitRewriteDelta = (text: string): void => {
    if (!shouldStripRewriteImages) {
      emitPreservedAssetsOnce();
      revised += text;
      sendContent(res, text);
      process.stdout.write(text);
      return;
    }
    // 图片 Markdown 可能跨 chunk，遇到未闭合的 `![` 时先缓冲，等闭合再剥离
    imageMarkdownBuffer += text;
    const lastOpen = imageMarkdownBuffer.lastIndexOf('![');
    const hasUnclosedImage =
      lastOpen !== -1 && imageMarkdownBuffer.indexOf(')', lastOpen) === -1;
    if (hasUnclosedImage && imageMarkdownBuffer.length < 2000) return;
    const cleaned = stripMarkdownImages(imageMarkdownBuffer);
    imageMarkdownBuffer = '';
    if (cleaned) {
      emitPreservedAssetsOnce();
      revised += cleaned;
      sendContent(res, cleaned);
      process.stdout.write(cleaned);
    }
  };

  try {
    // 重写流绑定：客户端取消信号 + 硬超时（AbortSignal.any 聚合，任一触发即中断）
    const rewriteSignals: AbortSignal[] = [
      AbortSignal.timeout(REWRITE_TIMEOUT_MS),
    ];
    if (abortSignal) rewriteSignals.push(abortSignal);
    const stream = await llm.stream(rewriteMessages, {
      signal: AbortSignal.any(rewriteSignals),
    });
    for await (const chunk of stream) {
      if (isCancelled && isCancelled()) {
        rewriteCancelled = true;
        break;
      }
      if (chunk.usage_metadata) {
        rewriteUsage = chunk.usage_metadata;
      }
      const filtered = filterThinkTags(
        chunk.content?.toString() || '',
        inThinkBlock,
      );
      inThinkBlock = filtered.inThinkBlock;
      if (!filtered.text) continue;
      const safeText = suppressor.push(filtered.text);
      if (!safeText) continue;
      // DSML 抑制后再过视觉围栏抑制（DSML 捕获块内可能嵌 echarts 调用参数，
      // 已被 DSML 层吞掉；此层只管模型复述的独立视觉围栏块）
      const visualSafe = visualSuppressor.push(safeText);
      if (visualSafe) emitRewriteDelta(visualSafe);
    }
    const tailSafe = suppressor.flush();
    if (tailSafe && !rewriteCancelled) {
      // DSML 层 flush 的残留同样要过视觉围栏抑制（块开头可能恰在尾部）
      const visualFiltered = visualSuppressor.push(tailSafe);
      if (visualFiltered) emitRewriteDelta(visualFiltered);
    }
    const visualTail = visualSuppressor.flush();
    if (visualTail && !rewriteCancelled) emitRewriteDelta(visualTail);
    // 残留处理：图片缓冲里未闭合的尾巴（与主路径同口径）。
    // 判定必须用 shouldStripRewriteImages（含补执行新增图片的动态结果），
    // 用旧快照 stripImages 会导致该场景下尾部残留被静默吞掉
    if (shouldStripRewriteImages && imageMarkdownBuffer && !rewriteCancelled) {
      const cleaned = stripMarkdownImages(imageMarkdownBuffer);
      imageMarkdownBuffer = '';
      if (cleaned) emitRewriteDelta(cleaned);
    }

    logger.info('输出自检：重写流结束', {
      module: 'PromptService',
      rewriteCancelled,
      revisedLength: revised.length,
      preservedAssetChars: preservedAssets.length,
      rewriteUsage,
    });

    // 客户端断开：放弃重写（连接已断，无需恢复推送）。落库口径与前端所见一致：
    // 断开前已有部分重写文本流出（资产块必已随首段文本重发）→ 保存"资产+部分修正"；
    // 一个字都没流出（content_reset 后前端为空）→ 保存原答案供历史回看完整内容
    if (rewriteCancelled) {
      return {
        finalText: revised.trim() ? attachCitationBlock(composedRevised()) : answer,
      };
    }

    // 重写输出为空（模型抽风）：绝不给用户空白页，恢复原答案全文
    if (!revised.trim()) {
      logger.warn('输出自检：重写输出为空，恢复原答案', {
        module: 'PromptService',
      });
      sendContent(res, answer);
      sendReviewResult(res, { status: 'revised', reviewPassed: false });
      return { finalText: answer };
    }

    // 二次审核：默认照发重写稿（绝不空白），仅把结果如实告知前端。
    // 兜底（"我重新核实一下"教训）：重写稿若因"内容无效/空泛"再次失败
    // 且信息量远小于原答案（重写模型只输出了意图声明），恢复原答案全文——
    // 原答案虽有硬伤（前端亮"仅供参考"徽章）但内容完整，远优于 30 字废稿
    // （审核对象与首次审核同口径：含保全资产块的完整修正文本）
    const composed = composedRevised();
    const second = await reviewFinalAnswer({
      question,
      answer: composed,
      contexts,
    });
    if (
      !second.pass &&
      isContentInvalidReason(second.reason) &&
      answer.trim().length > revised.trim().length
    ) {
      logger.warn('输出自检：重写稿反而空泛，恢复原答案全文', {
        module: 'PromptService',
        originalLength: answer.length,
        revisedLength: revised.length,
        secondReason: second.reason,
      });
      // 恢复序列：清屏（抹掉空泛重写稿）→ 重发"资产块+原答案"（content_reset
      // 会把已重发的资产一并清掉，必须拼回，否则资产丢失）
      sendContentReset(res);
      sendContent(
        res,
        preservedAssets ? `${preservedAssets}\n\n${answer}` : answer,
      );
      sendReviewResult(res, { status: 'revised', reviewPassed: false });
      return { finalText: answer };
    }
    sendReviewResult(res, { status: 'revised', reviewPassed: second.pass });
    return { finalText: attachCitationBlock(composed) };
  } catch (e) {
    // 重写流异常（含客户端断开触发的 abort）：恢复原答案全文，保证用户始终有完整内容
    logger.error('输出自检：重写流程异常，恢复原答案', {
      module: 'PromptService',
      error: (e as Error).message,
      stack: (e as Error).stack,
    });
    try {
      if (!res.writableEnded) {
        if (revised.trim()) {
          // 已有部分重写内容流出：不重发原答案（避免"半截修正+全文旧答案"拼接重复），
          // 如实标记修正未通过（前端亮"仅供参考"徽章），保留已输出的部分修正文本
          sendReviewResult(res, { status: 'revised', reviewPassed: false });
        } else {
          // 尚无任何重写内容流出：完整恢复原答案，用户始终有内容
          sendContent(res, answer);
          sendReviewResult(res, { status: 'revised', reviewPassed: false });
        }
      }
    } catch {
      // res 已不可写（客户端断开导致的写失败），忽略——最终文本仍返回原答案
    }
    // 部分修正文本优于带硬伤的原答案（重写本就是为了修硬伤），二者取其一时优先修正稿
    // （composedRevised：部分修正文本流出时资产块必已重发，最终文本需含资产块）
    return {
      finalText: revised.trim() ? attachCitationBlock(composedRevised()) : answer,
    };
  }
}
