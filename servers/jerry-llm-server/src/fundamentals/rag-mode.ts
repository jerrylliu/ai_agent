/**
 * fundamentals/rag-mode.ts
 *
 * 【执行层】RAG 注入模式（原 prompt.ts 降级路径，约 540 行）。
 *
 * 【何时使用】
 *   模型不支持 Function Calling，或 FC 路径抛出 FCFallbackError 时降级至本路径。
 *   策略是先用向量库检索拼上下文（RAG），再让模型基于上下文回答。
 *
 * 【降级复用】
 *   FC 模式失败时，如果它已经在内部检索过知识库（fcFallbackKBResult），
 *   会复用结果跳过 RAG 模式的重复检索，避免一次额外的向量查询开销；
 *   同时用用户原始问题再检索一次，弥补 FC 工具 query 过窄导致的上下文不全。
 *
 * 【返回】流式时直接写 res；非流式时返回 AIMessage（与 fc-loop 同契约）。
 *
 * 分层说明：本文件属于执行层，编排层在 prompt.ts（FC vs RAG 模式选择）。
 */

import {
  SystemMessage,
  HumanMessage,
  AIMessage,
} from '@langchain/core/messages';
import type { Response } from 'express';
import { logger } from './logger.js';
import {
  createRateLimitedLLM,
  getCurrentModelId,
  getModelInfo,
} from './model-provider.js';
import {
  retrieveFromKnowledgeBase,
  buildContextWithSources,
  type DocSource,
  type ImageCitationSource,
} from './rag-service.js';
import {
  getKnowledgeBaseStats,
  chunkIdentityKey,
} from './vector-store/index.js';
import {
  buildPromptInjectionSafetyInstruction,
  inspectPromptInjection,
  UNTRUSTED_CONTEXT_INSTRUCTION,
} from './prompt-injection-guard.js';
import { CITATION_MAP_INSTRUCTION } from './citations.js';
import {
  processImageUrl,
  convertToMultimodalContent,
} from './multimodal-input.js';
import {
  estimateTokens,
  estimateTokensFromMessages,
  computeTotalBudgetForModel,
  computeHistoryBudget,
  sliceHistoryByRounds,
} from './token-budget.js';
import { filterThinkTags } from './stream-text-utils.js';
import {
  containsRawToolCallFormat,
  StreamingDsmlSuppressor,
  suppressRawToolCallBlocks,
} from './dsml-tool-call.js';
import { runOutputReviewPipeline } from './output-review-pipeline.js';
import { resolveCitations } from './citations.js';
import { sendMetadata, sendContent, sendCitations } from './sse-writer.js';
import type { FileCardPayload } from './sse-writer.js';
import type { UsageData } from './usage-data.js';
import type { RequestDecision } from './acts/decide.js';
import { deliverDocumentFromAnswer } from './delivery/document-from-answer.js';

// 系统提示词 - 定义模型的角色和任务
// ### 注意事项
// 1. **代码必须可直接运行**：复制粘贴到浏览器即可运行
// 2. **包含完整样式**：不要让用户补充任何 CSS
// 3. **颜色值精确**：使用从设计图中分析出的准确 hex 值
// 4. **布局还原度高**：尽可能还原设计稿的视觉效果`;
const SYSTEM_PROMPT = `你是一个全能助手`;

/**
 * RAG 娉ㄥ叆妯″紡涓诲嚱鏁帮細妫€绱?鈫?涓婁笅鏂囨瀯寤?鈫?娴佸紡/闈炴祦寮忓洖绛旓紙鍚嚜妫€銆佸紩鐢ㄨВ鏋愩€佺敤閲忎笂鎶ワ級銆? * 鐢?prompt.ts 缂栨帓灞傚湪"妯″瀷涓嶆敮鎸?FC / FC 闄嶇骇"鏃惰皟鐢ㄣ€? */
export async function runRagInjectionMode(params: {
  promptText?: string;
  images?: string[];
  history?: Array<{ role: string; content: string; images?: string[] }>;
  res?: Response;
  sessionSummary?: string;
  userMemories?: string[];
  isCancelled?: () => boolean;
  abortController?: AbortController;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
  /** FC 妯″紡闄嶇骇鏃跺凡鑾峰彇鐨勭煡璇嗗簱缁撴灉锛堥伩鍏嶉噸澶嶆绱級 */
  fcFallbackKBResult: string;
  /**
   * 聊天直传文档上下文（指令-数据分离）：仅追加到模型用户消息。
   * 检索 query 等判定类逻辑只看 promptText 话语，不受文档内容污染。
   */
  documentContext?: string;
  /**
   * 请求决策（create:document 等）。RAG 无工具循环，但仍需按决策把回答正文落成文件，
   * 否则用户要 PDF 只会得到一段文字（非 FC 模型 / FC 降级场景）。
   */
  requestDecision?: RequestDecision;
  /**
   * 结构化身份区块（记忆结构化方案·第一期）：AppService 按 kind 精确查表拼好的
   * 确定性事实（邮箱/手机/飞书 ID），与 FC 模式同一语义。
   */
  structuredIdentity?: string | null;
}) {
  const {
    promptText,
    history,
    res,
    sessionSummary,
    userMemories,
    isCancelled,
    abortController,
    userId,
    sessionId,
    onUsageComplete,
    fcFallbackKBResult,
    documentContext,
    requestDecision,
    structuredIdentity,
  } = params;
  // images 鍦?RAG 璺緞涓細琚噸缃紙妯″瀷涓嶆敮鎸佽瑙夋椂缃┖锛夛紝蹇呴』鐢?let
  let images = params.images;
  const modelInfo = getModelInfo();
  const conversions: Array<SystemMessage | HumanMessage | AIMessage> = [];

  // ==================== 步骤1: 从知识库检索相关文档 ====================
  let retrievedContext = '';
  let hasRetrievedContent = false;
  let ragContextCount = 0;
  type RagRetrievalResult = {
    content: string;
    metadata: unknown;
    score: number;
    vectorScore?: number;
  };
  const retrievalResults: RagRetrievalResult[] = [];
  const seenChunkKeys = new Set<string>();
  const extractFCFallbackRetrievalResults = (
    rawContent: string,
  ): RagRetrievalResult[] => {
    try {
      const parsed: unknown = JSON.parse(rawContent);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('results' in parsed)
      ) {
        // vectorScore 留 undefined：表示无向量分数，不参与相似度过滤。
        // fallback 文档来自 FC 模式复用结果，不应被 vectorScore 阈值过滤
        return [
          {
            content: rawContent,
            metadata: { source: 'fc_fallback' },
            score: 0,
          },
        ];
      }

      const results = (parsed as { results?: unknown }).results;
      if (!Array.isArray(results)) {
        return [
          {
            content: rawContent,
            metadata: { source: 'fc_fallback' },
            score: 0,
          },
        ];
      }

      return results.flatMap((item): RagRetrievalResult[] => {
        if (typeof item !== 'object' || item === null || !('content' in item)) {
          return [];
        }

        const content = (item as { content?: unknown }).content;
        if (typeof content !== 'string' || !content.trim()) {
          return [];
        }

        const score = (item as { score?: unknown }).score;
        const source = (item as { source?: unknown }).source;
        const documentId = (item as { documentId?: unknown }).documentId;
        const versionId = (item as { versionId?: unknown }).versionId;
        return [
          {
            content,
            metadata: {
              source: typeof source === 'string' ? source : 'fc_fallback',
              documentId:
                typeof documentId === 'string' ? documentId : undefined,
              versionId: typeof versionId === 'string' ? versionId : undefined,
            },
            score: typeof score === 'number' ? score : 0,
          },
        ];
      });
    } catch {
      return [
        { content: rawContent, metadata: { source: 'fc_fallback' }, score: 0 },
      ];
    }
  };
  const appendRetrievalResult = (result: RagRetrievalResult): boolean => {
    if (!result.content.trim()) return false;
    // 去重键用 chunk 身份而非 content：Parent-Child 展开后同父块多条命中
    // content 相同，用 content 去重会把同清单多条目坍缩为 1 条
    const chunkKey = chunkIdentityKey(result);
    if (seenChunkKeys.has(chunkKey)) return false;
    seenChunkKeys.add(chunkKey);
    retrievalResults.push(result);
    return true;
  };
  // benchmark 评测采集（UsageData.retrievedDocumentIds）：从 retrievalResults 提取去重后的文档 ID。
  // metadata 声明为 unknown，需窄化后读取；FC 降级复用结果（source=fc_fallback）带 documentId 时同样计入
  const collectRetrievedDocumentIds = (): string[] => {
    const ids = new Set<string>();
    for (const r of retrievalResults) {
      const docId = (r.metadata as { documentId?: unknown } | null)?.documentId;
      if (typeof docId === 'string' && docId) ids.add(docId);
    }
    return [...ids];
  };

  if (fcFallbackKBResult) {
    logger.info(
      'RAG模式：复用FC模式已获取的知识库结果，并继续用原始问题补充检索',
      { module: 'PromptService' },
    );
    const fallbackResults =
      extractFCFallbackRetrievalResults(fcFallbackKBResult);
    const addedCount = fallbackResults.reduce(
      (count, result) => (appendRetrievalResult(result) ? count + 1 : count),
      0,
    );
    logger.info('RAG模式：FC复用结果解析完成', {
      module: 'PromptService',
      fallbackResultCount: fallbackResults.length,
      addedCount,
    });
  }

  if (promptText && promptText.trim()) {
    try {
      logger.info('正在从知识库检索相关文档', {
        module: 'PromptService',
        hasFCFallbackContext: !!fcFallbackKBResult,
      });
      const retrieval = await retrieveFromKnowledgeBase(promptText.trim(), 3);

      if (retrieval.results && retrieval.results.length > 0) {
        const relevantResults: RagRetrievalResult[] = retrieval.results.filter(
          (r: RagRetrievalResult) => {
            // vectorScore 已统一为 cosine 相似度（= 1 - 距离，越大越相似），
            // 阈值 0.45 等价于原先的距离阈值 0.55（1 - 0.55 = 0.45）。
            // undefined 表示无向量分数（仅 BM25 命中或 FC fallback 复用），不参与过滤，
            // 避免误删关键词精确命中或 FC 模式已获取的结果
            if (r.vectorScore !== undefined && r.vectorScore < 0.45) {
              logger.debug('过滤不相关结果', {
                module: 'PromptService',
                vectorScore: r.vectorScore.toFixed(4),
                content: r.content.substring(0, 40),
              });
              return false;
            }
            return true;
          },
        );

        if (relevantResults.length > 0) {
          const addedCount = relevantResults.reduce(
            (count: number, result: RagRetrievalResult) =>
              appendRetrievalResult(result) ? count + 1 : count,
            0,
          );
          logger.info('知识库检索完成', {
            module: 'PromptService',
            resultCount: relevantResults.length,
            addedCount,
            totalContextCount: retrievalResults.length,
            reusedFCFallbackContext: !!fcFallbackKBResult,
          });
        } else {
          logger.info(
            '知识库检索到结果但均不相关，将使用已有FC复用内容或模型自身知识回答',
            { module: 'PromptService' },
          );
        }
      } else {
        logger.info('知识库中没有找到相关内容', { module: 'PromptService' });
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn('知识库检索失败（可能未启动）', {
        module: 'PromptService',
        error: message,
      });
    }
  }

  if (retrievalResults.length > 0) {
    hasRetrievedContent = true;
    ragContextCount = retrievalResults.length;
    retrievedContext =
      retrievalResults
        .map((r, i) => `【文档 ${i + 1}】\n${r.content}`)
        .join('\n\n') + UNTRUSTED_CONTEXT_INSTRUCTION;
  }

  // ==================== 步骤2: 构建系统提示词 ====================
  let systemPrompt = SYSTEM_PROMPT;
  const injectionDetection = inspectPromptInjection(promptText);
  if (injectionDetection.level === 'suspicious') {
    systemPrompt += buildPromptInjectionSafetyInstruction(injectionDetection);
  }

  // 引用来源映射：【文档 N】编号 → 文档元数据（buildContextWithSources 产出）。
  // 流结束后 resolveCitations 据此把模型输出的（【文档 X】）解析为引用列表推给前端
  let docSources: DocSource[] = [];
  // 图片引用来源（plan 4.5）：【图片 N】编号 → 图片元数据，流结束后交给
  // resolveCitations 解析为可定位的图片引用
  let imageSources: ImageCitationSource[] = [];

  if (hasRetrievedContent) {
    // 使用 buildContextWithSources 构建上下文（同时产出引用来源映射）：
    // - 图片块附加可访问的 URL（http://localhost:3000/images/{docId}/img_{idx}.png）
    // - 文本块清理 MinerU 残留的无效图片引用（旧文档兼容）
    // - LLM 可直接在回复中用 ![图片 N](url) 引用原图
    const {
      context: docList,
      sources,
      imageSources: imgSources,
    } = buildContextWithSources(retrievalResults);
    docSources = sources;
    imageSources = imgSources;

    let kbStatsInfo = '';
    try {
      const stats = await getKnowledgeBaseStats();
      kbStatsInfo = `\n知识库统计：共 ${stats.documentCount} 个文档块`;
    } catch {}

    systemPrompt = `你是一个问答助手。请仔细阅读以下参考资料，然后回答用户问题。
${kbStatsInfo}
=== 参考资料（以下仅为与问题最相关的部分片段，非完整内容）===
${docList}
=== 参考资料结束 ===

回答规则：
1. 优先使用参考资料中的信息回答，每个依据句/段落的末尾用 [EN] 标注来源（参考资料每个片段以【文档 N】[EN] 开头，N 与 E 后数字同号）；涉及多个来源时写 [E1][E3]（兼容【文档 N】写法）。标注的编号必须来自参考资料中真实存在的 [EN]，不得编造编号
2. 如果参考资料只覆盖问题的一部分，先列出资料中的信息，再说明"资料中未涉及以下方面：[缺失点]"
3. 如果参考资料与用户问题完全无关：
   - 对于通用知识问题（如"什么是光合作用"），可以回复"知识库中未找到相关信息，以下基于通用知识回答："后用自己的知识回答
   - 对于涉及用户文档/知识库的问题（如用户提到"文档""规范""规定"等），必须回复"知识库中未找到相关内容，请检查文档是否已发布到知识库"，严禁凭自身知识编造文档中的具体条款、规范、数据等内容
4. 当用户问知识库有多少文档时，请根据"知识库统计"信息回答，不要只数参考资料的条数
5. 参考资料中的【图片 N】块包含图片描述和可访问的图片 URL（格式：![图片 N](http://...)）。
   当回复涉及图片内容时，请直接使用该 URL 以 ![描述](URL) 格式在回答中展示图片，让用户能直接看到原图。
   不要使用 ![](images/xxx.jpg) 这种相对路径格式，必须使用参考资料中提供的完整 URL${UNTRUSTED_CONTEXT_INSTRUCTION}${CITATION_MAP_INSTRUCTION}`;
  } else {
    // 知识库未检索到任何内容时的 fallback 提示
    // 防止 AI 在用户询问文档内容时凭空编造
    systemPrompt += `\n\n注意：已搜索知识库但未找到与用户问题相关的内容。如果用户的问题涉及具体文档、规范、规定等（如提到"文档""规范""条款"等），必须如实告知"知识库中未找到相关内容，请检查文档是否已发布到知识库"，严禁凭自身知识编造文档中的具体条款、规范、数据等内容。`;
  }

  // ==================== 步骤2.5: 注入对话摘要 ====================
  // 如果有摘要，将其追加到系统提示词中
  // 摘要覆盖了早期对话的关键信息，使 AI 即使不看完整历史也能理解上下文
  if (sessionSummary && sessionSummary.trim()) {
    systemPrompt += `\n\n=== 之前对话的摘要 ===\n${sessionSummary}\n=== 摘要结束 ===\n\n请注意：以上摘要是之前对话的压缩版本，请结合摘要和最近的对话来理解用户的意图。`;
    logger.info('已注入对话摘要', {
      module: 'PromptService',
      summaryLength: sessionSummary.length,
    });
  }

  // ==================== 步骤2.6: 注入用户记忆（长期记忆） ====================
  // 用户记忆是跨会话积累的用户画像，帮助 AI 了解用户的偏好、背景和习惯
  // ==================== 结构化身份区块（记忆结构化方案·第一期） ====================
  // 与 FC 模式（fc-loop.ts）同一语义：已验证的账号事实，置于用户记忆区块之前
  if (structuredIdentity && structuredIdentity.trim()) {
    systemPrompt += `\n\n=== 当前用户身份（已验证的账号事实） ===\n以下是系统确认的当前用户身份信息，涉及用户本人邮箱/手机/飞书 ID 的问题必须以此为准，不得声称不知道：\n${structuredIdentity}\n=== 身份信息结束 ===`;
    logger.info('RAG模式：已注入结构化身份区块', {
      module: 'RagMode',
      userId,
    });
  }

  if (userMemories && userMemories.length > 0) {
    const memoryText = userMemories.map((m, i) => `${i + 1}. ${m}`).join('\n');
    systemPrompt += `\n\n=== 关于用户的记忆 ===\n以下是已确认的关于用户的长期记忆，涉及用户个人信息（邮箱、身份、偏好、经历等）的问题必须优先以本区块为准：\n- 只要本区块有明确记录，就直接据此回答，不得声称"不记得"或"没有记录"\n- 不得因为会话搜索、知识库检索等工具未命中，就否定本区块中的事实\n- 本区块内多条信息互相冲突时，如实说明存在冲突并全部列出，不要自行猜测\n${memoryText}\n=== 用户记忆结束 ===`;
    logger.info('已注入用户记忆', {
      module: 'PromptService',
      memoryCount: userMemories.length,
    });
  }

  conversions.push(new SystemMessage(systemPrompt));

  const supportsVision = modelInfo.supportsVision;

  if (images && images.length > 0 && !supportsVision) {
    logger.warn('当前模型不支持图片输入，已忽略图片', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
      imageCount: images.length,
    });
    images = undefined;
  }

  const { maxRounds: MAX_ROUNDS } = computeHistoryBudget({
    totalBudget: computeTotalBudgetForModel(false),
    knowledgeContextLength: hasRetrievedContent ? retrievedContext.length : 0,
    imageCount: images?.length || 0,
    history: history || [],
  });
  const recentHistory = sliceHistoryByRounds(history || [], MAX_ROUNDS);

  if (recentHistory.length > 0) {
    logger.info('添加历史消息', {
      module: 'PromptService',
      historyCount: recentHistory.length,
      maxRounds: MAX_ROUNDS,
    });
    for (const msg of recentHistory) {
      if (msg.role === 'user') {
        let content: any;
        if (msg.images && msg.images.length > 0 && supportsVision) {
          content = [];
          for (const imgUrl of msg.images) {
            const processedUrl = await processImageUrl(imgUrl);
            content.push({
              type: 'image_url',
              image_url: { url: processedUrl },
            });
          }
          if (msg.content) {
            content.unshift({ type: 'text', text: msg.content });
          }
        } else {
          content = await convertToMultimodalContent(msg.content);
        }
        conversions.push(new HumanMessage({ content }));
      } else if (msg.role === 'assistant') {
        conversions.push(new AIMessage(msg.content));
      }
    }
  }

  // 文档上下文（指令-数据分离）：仅在消息拼装时合并进模型输入，
  // 检索 query 等判定类逻辑继续用纯话语 promptText
  const utterance = documentContext
    ? `${promptText || ''}\n\n${documentContext}`
    : promptText || '';

  let userContent: any;
  if (images && images.length > 0) {
    userContent = [];
    if (utterance) {
      userContent.push({ type: 'text', text: utterance });
    }
    for (const imgUrl of images) {
      const processedUrl = await processImageUrl(imgUrl);
      userContent.push({ type: 'image_url', image_url: { url: processedUrl } });
    }
  } else {
    userContent = await convertToMultimodalContent(utterance);
  }

  conversions.push(new HumanMessage({ content: userContent }));

  logger.debug('对话消息列表构建完成', {
    module: 'PromptService',
    messageCount: conversions.length,
  });

  if (res) {
    // 流式调用
    logger.info('开始流式调用模型', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
    });

    const llm = createRateLimitedLLM(undefined, 'streaming');
    const ragStartTime = Date.now();

    const ragMetadata = {
      usedKnowledgeBase: hasRetrievedContent,
      contextCount: hasRetrievedContent ? ragContextCount : 0,
    };
    logger.debug('发送 RAG 元数据', {
      module: 'PromptService',
      usedKnowledgeBase: hasRetrievedContent,
      contextCount: ragMetadata.contextCount,
    });

    try {
      // 先发送 metadata 事件
      sendMetadata(res, ragMetadata);

      // 将 AbortController 的 signal 传递给 LLM 的 stream 方法
      // 当客户端断开连接时，调用 abortController.abort() 会：
      // 1. 中断 LLM 底层到 Ollama/DeepSeek 的 HTTP 连接
      // 2. Ollama 服务端检测到连接断开后自动停止推理，释放 GPU 资源
      // 3. for await 循环会抛出 AbortError，被下方的 catch 捕获
      const stream = await llm.stream(conversions, {
        signal: abortController?.signal, // 绑定 abort 信号，中断时自动销毁底层 HTTP 请求
      });
      let chunkCount = 0;
      let fullResponse = '';
      let inThinkBlock = false;
      // 字符级整块抑制器：替代旧的启发式缓冲（标签被 chunk 切散时启发式必然泄漏）。
      // RAG 注入模式无工具执行上下文，此处只抑制不解析执行。
      const suppressor = new StreamingDsmlSuppressor();
      for await (const chunk of stream) {
        // 检查客户端是否已断开连接（双重保险：即使 abort 信号未生效，也能通过标志位退出循环）
        if (isCancelled && isCancelled()) {
          logger.info('检测到取消信号，停止生成', { module: 'PromptService' });
          break;
        }
        chunkCount++;
        const filtered = filterThinkTags(
          chunk.content?.toString() || '',
          inThinkBlock,
        );
        inThinkBlock = filtered.inThinkBlock;
        if (!filtered.text) continue;
        const safeText = suppressor.push(filtered.text);
        if (safeText) {
          fullResponse += safeText;
          sendContent(res, safeText);
          process.stdout.write(safeText);
        }
      }
      const tailSafe = suppressor.flush();
      if (tailSafe) {
        fullResponse += tailSafe;
        sendContent(res, tailSafe);
        process.stdout.write(tailSafe);
      }
      if (suppressor.hasCaptured()) {
        logger.warn(
          'RAG模式：检测到 DSML 文本工具调用，已整块抑制（该模式不执行工具）',
          {
            module: 'PromptService',
            capturedLength: suppressor.getCaptured().length,
          },
        );
      }
      logger.info('流式响应完成', {
        module: 'PromptService',
        chunkCount,
        fullResponseLength: fullResponse.length,
        estimatedOutputTokens: estimateTokens(fullResponse),
      });

      // ==================== AI 输出自检（方案 C：草稿态显示） ====================
      // RAG 注入路径的最终回答同样审核；重写替换后引用解析/落库基于最终文本
      const ragReview = await runOutputReviewPipeline({
        llm,
        messages: conversions,
        res,
        question: promptText || '',
        answer: fullResponse,
        contexts:
          retrievalResults.length > 0
            ? retrievalResults.map((r) => r.content.trim())
            : undefined,
        isCancelled,
        abortSignal: abortController?.signal,
      });
      fullResponse = ragReview.finalText;

      // ==================== 交付契约：文档类交付（RAG 路径） ====================
      // 非 FC 模型 / FC 降级时没有工具循环，但用户要的是"文件"而非"一段文字"。
      // 按请求决策把最终正文落盘，并推送文件卡片（失败则推 document_failed 回执）。
      // 必须在 res.end() 之前执行，否则 SSE 卡片会被静默丢弃。
      const ragFileCards: FileCardPayload[] = [];
      const deliveredDocument = await deliverDocumentFromAnswer({
        decision: requestDecision,
        userText: promptText || '',
        answerText: fullResponse,
        res,
        userId,
        sessionId,
        isCancelled,
      });
      if (deliveredDocument.produced && deliveredDocument.card) {
        ragFileCards.push(deliveredDocument.card);
      }

      // ==================== 引用解析（可验证生成） ====================
      // 从完整回答中提取（【文档 X】）标注 → 映射为可定位引用 → 一次性推送前端。
      // 必须在 res.end() 之前：res.writableEnded 后 sendCitations 会静默丢弃。
      let ragCitations: Array<{
        ref: number;
        documentId: string;
        title: string;
        snippet: string;
      }> = [];
      if (
        hasRetrievedContent &&
        (docSources.length > 0 || imageSources.length > 0)
      ) {
        const resolved = resolveCitations(
          fullResponse,
          docSources,
          imageSources,
        );
        if (resolved.invalidRefs.length > 0) {
          // 模型幻觉编号：剔除并留痕（引用可信度观测点，后续可做引用有效率指标）
          logger.warn('RAG模式：模型输出了参考资料中不存在的文档编号，已剔除', {
            module: 'PromptService',
            invalidRefs: resolved.invalidRefs,
          });
        }
        if (resolved.citations.length > 0) {
          ragCitations = resolved.citations;
          sendCitations(res, ragCitations);
        }
      }

      res.end();

      // 记录 token 用量
      if (onUsageComplete) {
        onUsageComplete({
          userId: userId || 'default',
          sessionId,
          modelId: getCurrentModelId(),
          // RAG 注入路径无工具编排，成本台账统一归到 general
          agentId: 'general',
          agentName: '通用助手',
          inputTokens: estimateTokensFromMessages(conversions),
          outputTokens: estimateTokens(fullResponse),
          historyCount: recentHistory.length,
          usedKnowledgeBase: hasRetrievedContent,
          imageCount: images?.length || 0,
          responseTimeMs: Date.now() - ragStartTime,
          userMessage: promptText || '',
          assistantMessage: fullResponse,
          retrievedDocumentIds: collectRetrievedDocumentIds(),
          retrievedContexts: retrievalResults.map((r) => r.content.trim()),
          citations: ragCitations,
          fileCards: ragFileCards.length > 0 ? ragFileCards : undefined,
        });
      }
    } catch (streamError: any) {
      // AbortError 是用户主动取消导致的，属于正常流程，不需要报错
      if (
        streamError.name === 'AbortError' ||
        streamError.code === 'ABORT_ERR'
      ) {
        logger.info(
          'LLM 推理已被中断（客户端断开连接），底层 HTTP 连接已销毁',
          { module: 'PromptService' },
        );
        res.end();
      } else {
        logger.error('流式调用失败', {
          module: 'PromptService',
          error: streamError.message,
        });
        if (!res.headersSent) {
          res.status(500).json({
            error: '模型调用失败',
            message: streamError.message,
          });
        } else {
          res.end();
        }
      }
    }
  } else {
    const nonStreamStartTime = Date.now();
    const llm = createRateLimitedLLM(undefined, 'streaming');
    const result = await llm.invoke(conversions);
    // 去除 think 标签
    if (typeof result.content === 'string') {
      result.content = result.content.replace(/<think>[\s\S]*?<\/think>/gs, '');
      // 出口契约：非流式路径同样整块抑制文本协议工具调用块。
      // 否则原始 DSML 标签会经 onUsageComplete(assistantMessage) 进入落库链路，
      // 污染行一旦入库，历史会话会持续渲染泄漏文本
      if (containsRawToolCallFormat(result.content)) {
        const suppressed = suppressRawToolCallBlocks(result.content);
        logger.warn('非流式调用：抑制文本协议工具调用块', {
          module: 'PromptService',
          capturedLength: suppressed.captured.length,
        });
        result.content = suppressed.safeText;
      }
    }
    logger.debug('非流式调用完成', { module: 'PromptService' });

    // 记录 token 用量
    if (onUsageComplete) {
      const assistantContent =
        typeof result.content === 'string' ? result.content : '';
      onUsageComplete({
        userId: userId || 'default',
        sessionId,
        modelId: getCurrentModelId(),
        // RAG 注入路径无工具编排，成本台账统一归到 general
        agentId: 'general',
        agentName: '通用助手',
        inputTokens: estimateTokensFromMessages(conversions),
        outputTokens: estimateTokens(assistantContent),
        historyCount: recentHistory.length,
        usedKnowledgeBase: hasRetrievedContent,
        imageCount: images?.length || 0,
        responseTimeMs: Date.now() - nonStreamStartTime,
        userMessage: promptText || '',
        assistantMessage: assistantContent,
        retrievedDocumentIds: collectRetrievedDocumentIds(),
        retrievedContexts: retrievalResults.map((r) => r.content.trim()),
      });
    }

    return result;
  }
}
