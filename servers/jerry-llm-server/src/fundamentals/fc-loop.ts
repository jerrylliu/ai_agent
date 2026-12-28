/**
 * fundamentals/fc-loop.ts
 *
 * 【执行层】Function Calling 模式的工具调用主循环（原 prompt.ts 核心，约 2500 行）。
 *
 * 【作用】
 *   当模型支持 Function Calling（如 OpenAI / DeepSeek / Qwen 等）时使用此路径。
 *   它把"用户输入 → LLM 调工具 → 工具执行 → 结果回填 LLM → 流式输出"整个链路串起来，
 *   并在中间穿插：意图检测、工具熔断、嘴炮防御、思考标签过滤、SSE 推流、token 计费等。
 *
 * 【参数说明】
 *   - promptText        当前用户输入的文本（可能为空，例如纯图片消息）。
 *   - images            随当前消息上传的图片 URL 列表（多模态模型才使用）。
 *   - history           历史对话数组，每项 { role, content, images }。role 取值：'user' / 'assistant'。
 *   - res               Express 原生 Response 对象。SSE 流式响应必须用它，
 *                       不传则返回完整 AIMessage（非流式调用方使用）。
 *   - sessionSummary    早期对话的压缩摘要（控制上下文 token 占用）。
 *   - userMemories      跨会话累积的用户画像（口味、习惯、背景等长期记忆）。
 *   - isCancelled       由调用方传入的取消信号判断函数，每个轮次都会检查。
 *   - abortController   AbortController.signal 透传给底层 fetch / LLM SDK。
 *   - userId / sessionId 用户与会话标识（计费、缓存键、计划匹配都用得到）。
 *   - onUsageComplete   流式输出完成回调，传出 token 用量供 Service 写入 DB。
 *   - imageModel        用户在前端选择的图片生成模型（透传给 generate_image 工具）。
 *   - autoOpenDisk      客户端是否已开启"识别到磁盘意图自动打开分析窗口"（仅影响工具回复措辞）。
 *
 * 【返回值】
 *   - 当传入 res（流式模式）：直接通过 SSE 写回客户端，函数返回 undefined。
 *   - 当不传 res（非流式模式）：返回 AIMessage（一次性结果）。
 *   - 抛出 FCFallbackError：表示 FC 路径走不通，外层 promptTemplate 会捕获并降级到 RAG 模式。
 *
 * 【核心流程总览】
 *   1) 构建 FC System Prompt（动态根据已注册工具 + Agent 路由 + 摘要 + 记忆 + 上一轮资产）。
 *   2) 拼装历史消息 + 当前用户消息（含多模态图片）。
 *   3) bindTools 绑定工具 schema 到 LLM 客户端，根据意图设置 tool_choice（防嘴炮·防线 1）。
 *   4) 进入工具调用循环（最多 MAX_TOOL_ITERATIONS 次）：
 *        a. 调 LLM 拿到响应，判断是否含 tool_calls。
 *        b. 含工具调用 → 去重 / 熔断 / 数据绑定 / 并行执行 / 收集多媒体资产 → 回填 ToolMessage。
 *        c. 不含工具调用 → 三道嘴炮防线（显式/隐式正则 + LLM-as-Judge）→ 通过则进入流式输出。
 *   5) 流式输出阶段：先注入图片/思维导图/图表/文件卡，再 stream LLM 文字（带 think 过滤 + 图片去重）。
 *   6) 异常路径：达到最大轮数 → 清空工具上下文，强制让模型用自然语言总结。
 *
 * 分层说明：本文件属于执行层（怎么做完一次任务），编排层在 prompt.ts
 * （FC vs RAG 模式选择）与未来的 supervisor/（LangGraph 图编排）。
 */

import {
  HumanMessage,
  AIMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { logger } from './logger.js';
import { config } from './config.js';
import { isSideEffectDenied, type RequestDecision } from './acts/decide.js';
import {
  sendToolStatus,
  startHeartbeat,
  stopHeartbeat,
  sendMetadata,
  sendSessionAction,
  sendContent,
  sendFileCard,
  sendDocumentFailed,
  sendCitations,
  sendDeliveryReceipt,
} from './sse-writer.js';
import type {
  DiskActionCardPayload,
  DocumentFailurePayload,
  FileCardPayload,
} from './sse-writer.js';
import type { WorkflowProgressCard } from './workflow/workflow-engine.js';
import {
  buildContextFromResults,
  buildContextWithSources,
  type DocSource,
  type ImageCitationSource,
} from './rag-service.js';
import { resolveCitations, CITATION_MAP_INSTRUCTION } from './citations.js';
import { appendSideEffectReceiptForSession } from './turn/session-job-store.js';
import {
  createRateLimitedLLM,
  buildModelConfig,
  getCurrentModelId,
  getModelInfo,
  getModelCapabilities,
} from './model-provider.js';
import {
  getToolSchemasForModel,
  executeTool,
  hasTool,
  getAvailableToolNames,
} from './tools/index.js';
import {
  resolveDataBindings,
  getSessionPlan,
  storeStepOutput,
  findMatchingStep,
  preloadSessionPlan,
} from './tools/plan-execute.js';
import {
  routeRequest,
  applyAgentToolPriority,
  getAgent,
  type RoutingResult,
} from './router/agent-router.js';
import { formatSearchResultAsSummary } from './tools/search-web.js';
import { searchWebResultSchema } from './tools/search-web.js';
import {
  generateImageResultSchema,
  createMindmapResultSchema,
  generateChartResultSchema,
} from './tools/multimodal-output.js';
import {
  generateDocumentResultSchema,
  persistDocument,
  type GenerateDocumentIntent,
} from './tools/generate-document.js';
import { type DeliveryPlan } from './delivery/delivery-plan.js';
import {
  type DeliveryWorkspace,
  executeDeliveryPlans,
} from './delivery/delivery-executor.js';
import { clearPendingPlan } from './delivery/delivery-plan-store.js';
import { resolveFcAssetFromStores } from './delivery/asset-resolver.js';
import { parseLlmJson, parseToolResultJson } from './llm-json-parser.js';
import {
  containsRawToolCallFormat,
  parseDSMLToolCalls,
  StreamingDsmlSuppressor,
  suppressRawToolCallBlocks,
} from './dsml-tool-call.js';
import {
  buildPromptInjectionSafetyInstruction,
  inspectPromptInjection,
} from './prompt-injection-guard.js';
import { SemanticDedupTracker } from './semantic-dedup.js';
import { SearchResultDedupTracker } from './search-result-dedup.js';
import {
  buildDocumentBody,
  extractDocumentBody,
  detectRequestedDocumentFormat,
  extractDocumentTitle,
} from './doc-body.js';
import { deliverDocumentFromAnswer } from './delivery/document-from-answer.js';
import { stripMarkdownImages } from './feishu/feishu-markdown-image.js';
import { cleanMessagesForFinalSummary } from './prompt-message-cleaner.js';
import {
  saveSessionAssets,
  getSessionAssets,
  renderCollectedAssetBlocks,
} from './session-assets.js';
import {
  detectToolIntent,
  SAFE_LOCKABLE_TOOLS,
  TOOL_ONLY_DELIVERABLES,
  isPureGreeting,
  isSubstantiveQuery,
  type ToolIntentDetection,
} from './fc-intent.js';
import { detectMouthCannonLayer3 } from './mouth-cannon-guard.js';
import { filterThinkTags } from './stream-text-utils.js';
import { runOutputReviewPipeline } from './output-review-pipeline.js';
import {
  estimateTokens,
  estimateTokensFromMessages,
  computeTotalBudgetForModel,
  computeHistoryBudget,
  sliceHistoryByRounds,
} from './token-budget.js';
import { buildFCSystemPrompt } from './system-prompts.js';
import type { UsageData } from './usage-data.js';
import {
  processImageUrl,
  convertToMultimodalContent,
} from './multimodal-input.js';

/**
 * FC 模式降级错误：FC（Function Calling）路径走不通时抛出，
 * 携带「已经检索到的知识库结果」一并带出来，避免外层重复检索浪费一次向量查询。
 * 编排层（prompt.ts）捕获后降级到 RAG 注入模式。
 */
export class FCFallbackError extends Error {
  knowledgeBaseResult: string;
  constructor(message: string, knowledgeBaseResult: string = '') {
    super(message);
    this.name = 'FCFallbackError';
    this.knowledgeBaseResult = knowledgeBaseResult;
  }
}

/**
 * 格式化工具结果为模型友好的内容
 * search_web：使用结构化摘要（保留url，去掉engine/total，snippet完整，Top-K限制）
 * 其他工具：保持原始内容不变
 */
function formatToolResult(
  toolName: string,
  content: string,
  modelId: string,
): string {
  if (toolName === 'search_web') {
    const parsed = parseToolResultJson(content, searchWebResultSchema, {
      module: 'PromptService:formatToolResult',
      toolName,
    });
    if (!parsed.success) {
      return content;
    }
    const caps = getModelCapabilities(modelId);
    const isSmallContext = caps.contextLength < 8192;
    const maxResults = isSmallContext ? 3 : 5;
    return formatSearchResultAsSummary(parsed.data, maxResults);
  }

  if (toolName === 'generate_image') {
    const parsed = parseToolResultJson(content, generateImageResultSchema, {
      module: 'PromptService:formatToolResult',
      toolName,
    });
    if (!parsed.success) {
      return content;
    }
    const data = parsed.data;
    if (data.type === 'image' && data.images && data.images.length > 0) {
      // 图片已在流式输出前由服务端注入，LLM 只需用文字描述结果
      const imageCount = data.images.length;
      // 保留图片 URL，LLM 可传给 send_notification.attachments
      const imageUrlLines = data.images
        .map(
          (img, i: number) =>
            `图片${imageCount > 1 ? ` ${i + 1}` : ''} URL：${img.url}`,
        )
        .join('\n');
      return `图片生成成功！共生成 ${imageCount} 张图片，实际使用模型：${data.model || '未知'}。\n${imageUrlLines}\n\n请用文字描述图片内容，并告知用户实际使用的模型名称。如果用户要求发邮件，把上面的图片 URL 传给 send_notification 的 attachments 字段即可。重要：图片已自动展示给用户，不要在回答中再输出任何 ![...](...) 格式的图片 Markdown，只需文字描述即可。`;
    }
    return data.message || content;
  }

  if (toolName === 'create_mindmap') {
    const parsed = parseToolResultJson(content, createMindmapResultSchema, {
      module: 'PromptService:formatToolResult',
      toolName,
    });
    if (!parsed.success) {
      return content;
    }
    const data = parsed.data;
    if (data.type === 'mindmap' && data.mermaidCode) {
      // 把 imageUrl 放在最前面，LLM 必须看到并传给 send_notification.attachments
      const imageUrlLine = data.imageUrl
        ? `**静态图片链接**（传给 send_notification.attachments 用）：${data.imageUrl}\n\n`
        : '';
      return `思维导图生成成功！${imageUrlLine}思维导图已自动展示给用户，请用文字简要描述内容即可，不要再输出任何 \`\`\`mermaid 代码块（前端会自动渲染）。如果用户要求发邮件，把 imageUrl 传给 send_notification.attachments 字段。`;
    }
    // 失败路径（mermaidCode 为空时落到此处）：禁止模型复述空 mermaid 块，
    // 前端对空块不渲染，但复述行为本身会误导用户以为导图已生成
    return (
      (data.message || content) +
      '\n【注意】本次思维导图生成失败，前端没有展示任何导图。绝对不要在回复中输出 ```mermaid 代码块（尤其禁止输出空的 ```mermaid 块）。请根据上述原因修正参数后重试；若重试仍失败，请用 Markdown 列表向用户展示内容结构并说明导图生成失败。'
    );
  }

  if (toolName === 'generate_chart') {
    const parsed = parseToolResultJson(content, generateChartResultSchema, {
      module: 'PromptService:formatToolResult',
      toolName,
    });
    if (!parsed.success) {
      return content;
    }
    const data = parsed.data;
    // 成功判定必须以 imageUrl 为准：失败路径返回 echartsOption:{}（真值），
    // 只判 echartsOption 会把失败误报成"图表生成成功"，导致模型对用户声称
    // "图表已展示"并复述空 echarts 块（生产案例 2026-11-19 09:19）
    if (data.type === 'chart' && data.imageUrl) {
      // 把 imageUrl 放在最前面，LLM 必须看到并传给 send_notification.attachments
      const imageUrlLine = `**静态图片链接**（传给 send_notification.attachments 用）：${data.imageUrl}\n\n`;
      return `图表生成成功！${data.chartType ? `类型：${data.chartType}。` : ''}${imageUrlLine}图表已自动以交互式形式展示给用户，请用文字简要描述图表内容即可，不要再输出任何 \`\`\`echarts 代码块（前端会自动渲染）。如果用户要求发邮件，把 imageUrl 传给 send_notification.attachments 字段。`;
    }
    // 失败路径：原样回传失败原因，并明确禁止模型复述空 echarts 块
    return (
      (data.message || content) +
      '\n【注意】本次图表生成失败，前端没有展示任何图表。绝对不要在回复中输出 ```echarts 代码块（尤其禁止输出空的 ```echarts {} 块，前端会渲染成空白框）。请根据上述原因修正参数后重试；若重试仍失败，请用 Markdown 表格向用户展示数据并说明图表生成失败。'
    );
  }

  if (toolName === 'generate_document') {
    const parsed = parseToolResultJson(content, generateDocumentResultSchema, {
      module: 'PromptService:formatToolResult',
      toolName,
    });
    if (!parsed.success) {
      return content;
    }
    const data = parsed.data;
    if (data.success && data.type === 'document' && data.deferred) {
      // 延迟落盘：只登记了意图，文件要等本轮回复正文写完才生成
      return `已登记生成${data.format?.toUpperCase()}文档"${data.filename}"。请把该文档的正文完整写在你的回复正文里（Markdown 格式），系统会在本轮回复结束后自动取用正文生成文件并推送文件卡片。不要再在工具参数里重复提供正文，也不要再重复调用本工具。`;
    }
    if (data.success && data.type === 'document') {
      // fileUrl 必须保留：用户要求邮件发送时，LLM 需要把它填入 send_notification.attachments
      return `文档"${data.filename}"（${data.format?.toUpperCase()}，${((data.sizeBytes ?? 0) / 1024).toFixed(1)} KB）已生成成功。\n**fileUrl**（发邮件用）：${data.fileUrl}\n\n文件卡片已自动展示给用户，包含下载和预览按钮，请用一两句话简要说明文档内容即可，不要再列出文档结构或重复描述章节。如果用户要求发邮件，把上面的 fileUrl 传给 send_notification.attachments[].url 字段。`;
    }
    return data.message || content;
  }

  if (toolName === 'search_knowledge_base') {
    // 知识库搜索结果：用 buildContextFromResults 处理
    // - 图片块（metadata.chunk_type === 'image'）附加可访问 URL
    // - 文本块清理 MinerU 残留的无效图片引用
    try {
      const parsed = JSON.parse(content);
      if (parsed && parsed.results && Array.isArray(parsed.results)) {
        // 保留 metadata 字段，让 buildContextFromResults 能识别图片块
        const results = parsed.results.map((r: any) => ({
          content: r.content || '',
          metadata: r.metadata || {},
        }));
        return buildContextFromResults(results);
      }
    } catch {
      // JSON 解析失败，直接清理字符串
    }
    return content.replace(/!\[[^\]]*\]\((?!https?:\/\/)([^)]+)\)/g, '[图片]');
  }

  // 其他工具保持原始内容
  return content;
}
/**
 * ============================================================================
 * Function Calling 模式的主调度函数（本文件最核心的方法，约 900 行）。
 *
 * 【作用】
 *   当模型支持 Function Calling（如 OpenAI / DeepSeek / Qwen 等）时使用此路径。
 *   它把"用户输入 → LLM 调工具 → 工具执行 → 结果回填 LLM → 流式输出"整个链路串起来，
 *   并在中间穿插：意图检测、工具熔断、嘴炮防御、思考标签过滤、SSE 推流、token 计费等。
 *
 * 【参数说明】
 *   - promptText        当前用户输入的文本（可能为空，例如纯图片消息）。
 *   - images            随当前消息上传的图片 URL 列表（多模态模型才使用）。
 *   - history           历史对话数组，每项 { role, content, images }。
 *                       role 取值：'user' / 'assistant'。
 *   - res               Express 原生 Response 对象。SSE 流式响应必须用它，
 *                       不传则返回完整 AIMessage（非流式调用方使用）。
 *   - sessionSummary    早期对话的压缩摘要（控制上下文 token 占用）。
 *   - userMemories      跨会话累积的用户画像（口味、习惯、背景等长期记忆）。
 *   - isCancelled       由调用方传入的取消信号判断函数，每个轮次都会检查。
 *   - abortController   AbortController.signal 透传给底层 fetch / LLM SDK。
 *   - userId / sessionId 用户与会话标识（计费、缓存键、计划匹配都用得到）。
 *   - onUsageComplete   流式输出完成回调，传出 token 用量供 Service 写入 DB。
 *   - imageModel        用户在前端选择的图片生成模型（透传给 generate_image 工具）。
 *
 * 【返回值】
 *   - 当传入 res（流式模式）：直接通过 SSE 写回客户端，函数返回 undefined。
 *   - 当不传 res（非流式模式）：返回 AIMessage（一次性结果）。
 *   - 抛出 FCFallbackError：表示 FC 路径走不通，外层 promptTemplate 会捕获并降级到 RAG 模式。
 *
 * 【核心流程总览】
 *   1) 构建 FC System Prompt（动态根据已注册工具 + Agent 路由 + 摘要 + 记忆 + 上一轮资产）。
 *   2) 拼装历史消息 + 当前用户消息（含多模态图片）。
 *   3) bindTools 绑定工具 schema 到 LLM 客户端，根据意图设置 tool_choice（防嘴炮·防线 1）。
 *   4) 进入工具调用循环（最多 MAX_TOOL_ITERATIONS 次）：
 *        a. 调 LLM 拿到响应，判断是否含 tool_calls。
 *        b. 含工具调用 → 去重 / 熔断 / 数据绑定 / 并行执行 / 收集多媒体资产 → 回填 ToolMessage。
 *        c. 不含工具调用 → 三道嘴炮防线（显式/隐式正则 + LLM-as-Judge）→ 通过则进入流式输出。
 *   5) 流式输出阶段：先注入图片/思维导图/图表/文件卡，再 stream LLM 文字（带 think 过滤 + 图片去重）。
 *   6) 异常路径：达到最大轮数 → 清空工具上下文，强制让模型用自然语言总结。
 * ============================================================================
 */
export async function promptWithFunctionCalling(
  promptText?: string,
  images?: string[],
  history?: Array<{ role: string; content: string; images?: string[] }>,
  res?: Response,
  sessionSummary?: string,
  userMemories?: string[],
  isCancelled?: () => boolean,
  abortController?: AbortController,
  userId?: string,
  sessionId?: string,
  onUsageComplete?: (usage: UsageData) => void,
  imageModel?: string,
  /** 客户端是否已开启"识别到磁盘意图自动打开分析窗口"（仅影响工具回复措辞） */
  autoOpenDisk?: boolean,
  /**
   * 编排层路由覆盖（方案第④项）：Supervisor 图的 LLM 决策结果。
   * 传入时跳过关键词路由（routeRequest）直接采用；不传 = 现有关键词路由行为。
   */
  routingOverride?: RoutingResult,
  /**
   * 聊天直传文档上下文（指令-数据分离）：仅追加到模型用户消息。
   * 判定类逻辑（意图检测/路由/注入检测/工具选择/磁盘守卫）只看 promptText 话语，
   * 避免文档内容误触发工具意图（生产案例：文档含"磁盘""分析"误调磁盘工具）。
   */
  documentContext?: string,
  /**
   * 请求级行为决策（P1）：由 prompt.ts 的 Act Router 统一产出。
   * 传入时覆盖关键词意图检测，并在执行层做"副作用工具默认拒绝"。
   */
  requestDecision?: RequestDecision,
  /**
   * 本轮逻辑回合 ID：优先使用持久化的 SessionTurnJob.id（同一用户请求的
   * 重复提交/重试共享同一 ID），缺失时内部生成 UUID。
   * 用途：交付幂等键作用域，绝不能使用会重置的 FC iteration。
   */
  turnScopeId?: string,
  /**
   * 结构化身份区块（记忆结构化方案·第一期）：AppService 按 kind 精确查表
   * 拼好的确定性事实（邮箱/手机/飞书 ID）。注入位置在用户记忆区块之前，
   * 与 send_notification 收件人解析共用同一真相源。
   */
  structuredIdentity?: string | null,
) {
  // 读取当前激活模型的元信息（厂商、是否支持多模态/FC、上下文长度等）
  const modelInfo = getModelInfo();
  // supportsVision：是否支持图片输入。若 false 则丢弃所有上传图片，避免 LLM 报错
  const supportsVision = modelInfo.supportsVision;

  // 1) 动态构建 FC 模式的系统提示词（按当前已注册工具列表）
  let fcSystemPrompt = buildFCSystemPrompt();
  // 2) 检查用户输入是否疑似 prompt injection（如"忽略以上指令"等攻击模式）
  //    suspicious 等级时，追加一段安全防护说明到系统提示词
  const injectionDetection = inspectPromptInjection(promptText);
  if (injectionDetection.level === 'suspicious') {
    fcSystemPrompt += buildPromptInjectionSafetyInstruction(injectionDetection);
  }

  // ==================== Agent Router：意图路由 ====================
  // 编排层覆盖优先：Supervisor 图的 LLM 决策（routingOverride）> 关键词路由
  // 路由失败时回落到 general Agent，不阻断主流程
  const routing: RoutingResult = routingOverride ?? routeRequest(promptText);

  /**
   * 统一在用量上抛处补齐 Agent 归因（P0-4 成本台账）。
   * 6 条完成路径（流式/中断/强制回答/headless）都经此出口，
   * agentId/agentName 取 routing.agent —— 若中途因能力协商回落 general，
   * 这里读到的是回落后的最终 Agent，归因与真实执行者一致。
   */
  const reportUsage = (usage: UsageData): void => {
    onUsageComplete?.({
      ...usage,
      agentId: routing.agent.role,
      agentName: routing.agent.name,
    });
  };
  // 注意：extraPrompt 和 suggestedWorkflow 的追加移到"能力协商"之后，
  //       避免 fallback 到 general 后原 Agent 的 extraPrompt 残留产生矛盾指令
  logger.info('FC模式：Agent 路由决策', {
    module: 'PromptService',
    agentRole: routing.agent.role,
    agentName: routing.agent.name,
    matchedBy: routing.matchedBy,
    score: routing.score,
    suggestedWorkflow: routing.suggestedWorkflow?.templateId,
  });

  // ==================== Agent 能力协商：用户意图工具不在白名单时 fallback 到 general ====================
  // 问题：用户说"生成一张图片"被路由到"知识库查询 Agent"，白名单里没有 generate_image →
  //       防线 1 退到 tool_choice='required'，模型被迫调不相干的知识库工具（浪费一轮），
  //       且因 alreadyUsedTools=true 导致防线 2/3 全部跳过，模型可能嘴炮"我来生成图片"但不被拦截。
  // 方案：提前用 detectToolIntent 识别用户意图工具，若该工具不在当前 Agent 白名单，
  //       自动切回 general Agent（不限制工具），保证用户能拿到结果。
  let intentDetection = detectToolIntent(promptText || '');
  // P1：有请求级决策时用 acts 覆盖关键词意图。
  // "解释刚刚生成的图片和图表" 不会再被当成"生成图片/图表"。
  // 注意：必须把"本轮明确允许的外部副作用工具"一起并入 matchedTools，
  // 否则发送/磁盘这类没有生成交付物的请求会丢掉原有提示与 tool_choice 强制，
  // 导致模型不再优先调用 send_notification / suggest_disk_cleanup。
  if (requestDecision) {
    const sideEffectTools = [...requestDecision.allowedSideEffectTools];
    const allIntentTools = Array.from(
      new Set([...requestDecision.deliverableTools, ...sideEffectTools]),
    );
    intentDetection = {
      shouldForce: allIntentTools.length > 0,
      // 单一意图才给 specificTool；单生成物仍是 lockedTool，单副作用则是该副作用工具
      specificTool:
        requestDecision.lockedTool ??
        (allIntentTools.length === 1 ? allIntentTools[0] : undefined),
      matchedTools: allIntentTools,
      reason: `act-router(${requestDecision.source}): ${requestDecision.reason}`,
    };
  }
  if (intentDetection.shouldForce) {
    const whitelist = routing.agent.toolWhitelist; // general 为 undefined = 不限制
    // 多意图时逐一检查：任一意图工具不在白名单，就要 fallback（否则该诉求会被静默丢掉）
    const unavailableTools = whitelist
      ? intentDetection.matchedTools.filter((tool) => !whitelist.includes(tool))
      : [];
    if (unavailableTools.length > 0) {
      const originalAgentRole = routing.agent.role;
      const originalAgentName = routing.agent.name;
      routing.agent = getAgent('general');
      logger.info(
        'FC模式：用户意图工具不在当前 Agent 白名单，fallback 到 general Agent',
        {
          module: 'PromptService',
          originalAgentRole,
          originalAgentName,
          fallbackAgentRole: routing.agent.role,
          unavailableTools,
          matchedTools: intentDetection.matchedTools,
          reason: intentDetection.reason,
        },
      );
      // 追加上下文提示，让模型知道用户原意，避免重复询问
      fcSystemPrompt += `\n\n注意：用户本轮涉及以下工具意图：${intentDetection.matchedTools.join('、')}，请直接帮用户完成这些操作。`;
    }
    if (intentDetection.matchedTools.includes('suggest_disk_cleanup')) {
      // general Agent 工具多，模型容易只给文字建议而不给入口；
      // 该工具只弹一张卡片、不扫描不删除，这里明确要求调用它
      fcSystemPrompt +=
        '\n\n注意：用户本轮想清理、扫描或检查磁盘。请调用 suggest_disk_cleanup 工具给出「磁盘分析」入口卡片，' +
        '并说明：开启自动打开时会直接弹窗并预选盘符，管理员权限下自动开始扫描，否则等待用户点击开始；' +
        '不要删除任何文件；不要声称已经扫描或已经清理。';
      // 多意图时补一条顺序约束：磁盘报告必须来自真实扫描，发送不能抢跑
      const otherIntents = intentDetection.matchedTools.filter(
        (tool) => tool !== 'suggest_disk_cleanup',
      );
      if (otherIntents.length > 0) {
        fcSystemPrompt +=
          `\n用户本轮还有其它诉求（${otherIntents.join('、')}）：请先给出磁盘入口卡片，` +
          '并说明扫描完成后系统会自动基于真实扫描结果生成报告并发送到用户指定渠道；' +
          '不要调用 send_notification 发送磁盘报告，不要编造扫描数据或报告内容，也不要声称已经发送。';
      }
    }
    // 单一副作用意图（如"发到邮箱"）不再硬锁（避免误发），但要明确告知模型优先调用，
    // 否则 tool_choice='required' 下模型可能随便挑一个工具，导致原诉求落空
    if (
      intentDetection.specificTool &&
      !SAFE_LOCKABLE_TOOLS.has(intentDetection.specificTool)
    ) {
      fcSystemPrompt += `\n\n注意：用户本轮明确要使用 ${intentDetection.specificTool} 工具，请优先调用它完成操作。`;
    }
  }

  // 能力协商结束后，统一追加最终 Agent 的 extraPrompt 和 suggestedWorkflow
  // （若 fallback 到 general，这里追加的是 general 的 extraPrompt，不会残留原 Agent 的矛盾指令）
  if (routing.agent.extraPrompt) {
    fcSystemPrompt += routing.agent.extraPrompt;
  }
  if (routing.suggestedWorkflow) {
    fcSystemPrompt += `\n\n用户输入匹配预置流水线 "${routing.suggestedWorkflow.templateId}"（${routing.suggestedWorkflow.reason}）。如果该流水线符合用户需求，请优先调用 execute_workflow 工具触发。`;
  }

  const currentDate = new Date();
  const dateStr = `${currentDate.getFullYear()}年${currentDate.getMonth() + 1}月${currentDate.getDate()}日`;
  const weekDay = ['日', '一', '二', '三', '四', '五', '六'][
    currentDate.getDay()
  ];
  fcSystemPrompt += `\n\n当前日期：${dateStr} 星期${weekDay}`;

  if (sessionSummary && sessionSummary.trim()) {
    fcSystemPrompt += `\n\n=== 之前对话的摘要 ===\n${sessionSummary}\n=== 摘要结束 ===\n\n请注意：以上摘要是之前对话的压缩版本，请结合摘要和最近的对话来理解用户的意图。`;
    logger.info('FC模式：已注入对话摘要', {
      module: 'PromptService',
      summaryLength: sessionSummary.length,
    });
  }

  // ==================== 结构化身份区块（记忆结构化方案·第一期） ====================
  // AppService 按 userId+kind 精确查表拼好的确定性事实。放在用户记忆区块之前：
  // ① 位置更靠前（模型注意力权重更高）；② 语义上独立于"历史对话提取的记忆"——
  // 这是已验证的账号级事实，模型回答"我的邮箱"和填收件人都以它为准。
  if (structuredIdentity && structuredIdentity.trim()) {
    fcSystemPrompt += `\n\n=== 当前用户身份（已验证的账号事实） ===\n以下是系统确认的当前用户身份信息，涉及用户本人邮箱/手机/飞书 ID 的问题必须以此为准，不得声称不知道：\n${structuredIdentity}\n=== 身份信息结束 ===`;
    logger.info('FC模式：已注入结构化身份区块', {
      module: 'PromptService',
      userId,
    });
  }

  if (userMemories && userMemories.length > 0) {
    const memoryText = userMemories.map((m, i) => `${i + 1}. ${m}`).join('\n');
    // 记忆区块必须带强约束：线上出现过模型忽略已注入记忆、改用 manage_session 搜索会话标题
    // 无果后回答"不记得邮箱"的问题，因此明确"以本区块为准、不得用工具缺失否定记忆"
    fcSystemPrompt += `\n\n=== 关于用户的记忆 ===\n以下是已确认的关于用户的长期记忆，涉及用户个人信息（邮箱、身份、偏好、经历等）的问题必须优先以本区块为准：\n- 只要本区块有明确记录，就直接据此回答，不得声称"不记得"或"没有记录"\n- 不得因为会话搜索（manage_session 仅匹配会话标题）、知识库检索等工具未命中，就否定本区块中的事实\n- 本区块内多条信息互相冲突时，如实说明存在冲突并全部列出，不要自行猜测\n${memoryText}\n=== 用户记忆结束 ===`;
    logger.info('FC模式：已注入用户记忆', {
      module: 'PromptService',
      memoryCount: userMemories.length,
    });
  }

  // 注入上一轮 FC 循环中已生成的多媒体资源 URL（图片/图表/思维导图）
  // 这样模型在后续轮次中可以直接引用，无需重新生成
  // 多级缓存（L1 内存 + L2 Redis）异步读取，单次开销 ~1-3ms（L1 命中 < 0.1ms）
  const sessionAssets = await getSessionAssets(sessionId);
  if (sessionAssets) {
    fcSystemPrompt += sessionAssets;
    logger.info('FC模式：已注入上一轮的多媒体资源 URL', {
      module: 'PromptService',
      sessionId,
    });
  }

  const messages: Array<
    SystemMessage | HumanMessage | AIMessage | ToolMessage
  > = [new SystemMessage(fcSystemPrompt)];

  let effectiveImages = images;
  if (effectiveImages && effectiveImages.length > 0 && !supportsVision) {
    logger.warn('当前模型不支持图片输入，已忽略图片', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
      imageCount: effectiveImages.length,
    });
    effectiveImages = undefined;
  }

  const { maxRounds: MAX_ROUNDS } = computeHistoryBudget({
    totalBudget: computeTotalBudgetForModel(true),
    knowledgeContextLength: 0, // FC 模式知识库通过工具调用，不走 RAG 注入
    imageCount: effectiveImages?.length || 0,
    history: history || [],
  });

  // 按轮次切片历史：1轮 = 连续的 user + assistant 消息对
  // 保留最近 MAX_ROUNDS 轮，更早的由 sessionSummary 替代
  const recentHistory = sliceHistoryByRounds(history || [], MAX_ROUNDS);

  if (recentHistory.length > 0) {
    logger.info('FC模式：添加历史消息', {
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
        messages.push(new HumanMessage({ content }));
      } else if (msg.role === 'assistant') {
        messages.push(new AIMessage(msg.content));
      }
    }
  }

  let userContent: any;
  // 文档上下文（指令-数据分离）：与话语分开持有，仅在消息拼装时合并进模型输入。
  // 判定类逻辑（上方 detectToolIntent / routeRequest / inspectPromptInjection /
  // 工具选择 query）均已基于纯话语 promptText 执行完毕，不受文档内容影响
  const utterance = documentContext
    ? `${promptText || ''}\n\n${documentContext}`
    : promptText || '';
  if (effectiveImages && effectiveImages.length > 0) {
    userContent = [];
    if (utterance) {
      userContent.push({ type: 'text', text: utterance });
    }
    for (const imgUrl of effectiveImages) {
      const processedUrl = await processImageUrl(imgUrl);
      userContent.push({ type: 'image_url', image_url: { url: processedUrl } });
    }
  } else {
    userContent = await convertToMultimodalContent(utterance);
  }
  messages.push(new HumanMessage({ content: userContent }));

  const llm = createRateLimitedLLM(
    buildModelConfig(getCurrentModelId(), { isFCMode: true }),
    'streaming',
  );
  const currentModelId = getCurrentModelId();
  const caps = getModelCapabilities(currentModelId);
  // 是否需要知识库检索由上游路由/行为识别决定，而不是全局写死核心工具：
  // - 行为识别明确要求"解释文档 / 检索数据" → 需要知识库；
  // - 路由命中信息检索专家且未明确只是"联网搜索"(search:web) → 需要知识库；
  // 天气、画图、纯网页搜索、闲聊等不会把 search_knowledge_base 塞进必选集合。
  const actList = requestDecision?.acts ?? [];
  const actNeedsKnowledge = actList.some(
    (act) =>
      (act.type === 'search' && act.target?.kind === 'data') ||
      (act.type === 'explain' && act.target?.kind === 'document'),
  );
  const actNeedsWebOnly =
    !actNeedsKnowledge &&
    actList.some((act) => act.type === 'search' && act.target?.kind === 'web');
  const needsKnowledgeRetrieval =
    actNeedsKnowledge || (routing.agent.role === 'search' && !actNeedsWebOnly);
  const toolSchemas = await getToolSchemasForModel(currentModelId, {
    contextLength: caps.contextLength,
    supportsFC: caps.supportsFC,
    query: promptText,
    requiredTools: needsKnowledgeRetrieval
      ? ['search_knowledge_base']
      : undefined,
  });
  // Agent 工具优先级：白名单工具排到最前（专家聚焦），但不再硬过滤——
  // 硬过滤会饿死复合任务的跨域工具（生产案例 2026-10-12 15:35：
  // 模型只见到 2 个工具，如实报告"工具未挂载"导致任务无法执行）
  const filteredToolSchemas = applyAgentToolPriority(
    toolSchemas,
    routing.agent,
  );
  if (!llm.bindTools) {
    throw new FCFallbackError('当前模型不支持 bindTools', '');
  }
  // ==================== 防嘴炮·防线 1：tool_choice 自适应 ====================
  // 当用户消息明确表达了"创造性多媒体生成"意图（如生成图片/图表/思维导图），
  // 强制 LLM 必须返回 tool_calls，禁止它只输出"我来生成..."的嘴炮文字。
  // 这是 OpenAI / Anthropic 官方推荐的最稳做法。
  // 注意：only 仅锁定我们能确定的工具，避免误锁查询型场景（搜索/天气/计算）。
  // 注意：DeepSeek Thinking mode 等模型不支持 tool_choice 参数（会报 400），
  //       必须用 caps.supportsToolChoice 守卫，否则整个 FC 调用会失败降级到 RAG。
  // 注意：intentDetection 已在上方"Agent 能力协商"中提前声明，此处直接复用，避免重复调用
  let toolChoiceParam: any = 'auto';
  if (
    intentDetection.shouldForce &&
    caps.supportsFC &&
    caps.supportsToolChoice &&
    filteredToolSchemas.length > 0
  ) {
    // 只有"单一意图 + 安全工具"才硬锁；副作用工具（发邮件/删文档等）永不锁死
    const specificTool = intentDetection.specificTool;
    const lockableTool =
      specificTool &&
      SAFE_LOCKABLE_TOOLS.has(specificTool) &&
      filteredToolSchemas.some((s) => s?.function?.name === specificTool)
        ? specificTool
        : undefined;
    if (lockableTool) {
      // 用户意图非常明确（如"生成一张图片"），且工具无副作用，锁定到具体工具
      toolChoiceParam = {
        type: 'function',
        function: { name: lockableTool },
      };
      logger.info('FC模式：检测到强烈工具意图，锁定 tool_choice 到安全工具', {
        module: 'PromptService',
        tool: lockableTool,
        reason: intentDetection.reason,
      });
    } else {
      // 多意图 / 工具有副作用 / 具体工具不可用：只强制"必须调工具"，由模型自选
      // 注意：'required' 在工具列表为空时会报错，所以前面已经判断 length>0
      toolChoiceParam = 'required';
      logger.info('FC模式：检测到工具意图，设置 tool_choice = required', {
        module: 'PromptService',
        reason: intentDetection.reason,
        matchedTools: intentDetection.matchedTools,
        specificTool,
        specificToolLockable: specificTool
          ? SAFE_LOCKABLE_TOOLS.has(specificTool)
          : false,
      });
    }
  } else if (intentDetection.shouldForce && !caps.supportsToolChoice) {
    // 模型不支持 tool_choice，但仍记录意图，由防线 2/3 兜底
    logger.info(
      'FC模式：检测到工具意图但当前模型不支持 tool_choice，跳过强制（依赖防线 2/3 兜底）',
      {
        module: 'PromptService',
        reason: intentDetection.reason,
        modelId: getCurrentModelId(),
      },
    );
  }

  // 图片/图表/思维导图属于工具型交付物，多意图时（如"图片 + 图表"）模型容易只做一项
  // 或只口头描述。这里显式列出本轮要产出的多媒体工具；对不支持 tool_choice 的模型
  // （如 DeepSeek Thinking）这就是防线 2，避免完全依赖防线 3 的嘴炮检测兜底。
  const toolOnlyDeliverables = intentDetection.matchedTools.filter((tool) =>
    TOOL_ONLY_DELIVERABLES.has(tool),
  );
  if (toolOnlyDeliverables.length > 0) {
    fcSystemPrompt +=
      `\n\n注意：用户本轮要求生成以下多媒体产物：${toolOnlyDeliverables.join('、')}。` +
      '请逐个调用对应工具真实生成，不要只输出"我来生成/已为你生成"之类的文字。';
  }

  // ==================== 知识库强制调用：防止 LLM 跳过知识库直接编造 ====================
  // 问题：LLM 经常把涉及用户文档的问题（如"武器室规范是什么"）判定为"通用知识"，
  //       不调 search_knowledge_base 就直接用训练数据回答 → 幻觉。
  // 方案：当 search_knowledge_base 可用且用户消息是实质问题时，强制首轮调用它。
  //       LLM 必须先查知识库，拿到结果后再回答——有结果就基于结果，没结果就说"未找到"。
  if (
    toolChoiceParam === 'auto' &&
    caps.supportsFC &&
    caps.supportsToolChoice &&
    filteredToolSchemas.length > 0
  ) {
    const hasKBTool = filteredToolSchemas.some(
      (s) => s?.function?.name === 'search_knowledge_base',
    );
    if (hasKBTool && isSubstantiveQuery(promptText || '')) {
      toolChoiceParam = {
        type: 'function',
        function: { name: 'search_knowledge_base' },
      };
      logger.info(
        'FC模式：强制首轮调用 search_knowledge_base（防止跳过知识库编造）',
        {
          module: 'PromptService',
          reason: '用户消息是实质性问题，且知识库工具可用',
        },
      );
    }
  }

  // ==================== 纯寒暄：确定性禁用工具调用 ====================
  // 问题：auto 模式下，模型首轮偶发"手痒"调用无参工具（如 list_knowledge_base），
  //       对"你好啊"这类纯客套回出工具语气的怪异回复，下一轮才恢复正常。
  // 根治：纯问候/感谢/确认/告别按定义不需要任何工具，直接 tool_choice='none'，
  //       不依赖模型遵守"闲聊不调工具"的提示词。
  //
  // 注意：supportsToolChoice=false 的模型（如 DeepSeek Thinking mode）不能用
  //       tool_choice='none' 硬禁，但仍然需要设置 greetingRound=true 来跳过防嘴炮
  //       检测——否则模型正常回复"你好，有什么可以帮你"会被误判为嘴炮，强制重试
  //       后模型被迫调用工具，越弄越糟。
  let greetingRound = false;
  if (
    toolChoiceParam === 'auto' &&
    caps.supportsFC &&
    isPureGreeting(promptText || '')
  ) {
    greetingRound = true;
    if (caps.supportsToolChoice) {
      toolChoiceParam = 'none';
      logger.info(
        'FC模式：检测到纯寒暄，禁用首轮工具调用（tool_choice=none）',
        {
          module: 'PromptService',
          preview: (promptText || '').slice(0, 30),
        },
      );
    } else {
      logger.info(
        'FC模式：检测到纯寒暄（模型不支持 tool_choice，跳过防嘴炮检测）',
        {
          module: 'PromptService',
          preview: (promptText || '').slice(0, 30),
        },
      );
    }
  }

  // FC 能力弱的模型对 tool_choice 参数支持不佳，不传该参数
  // bindTools 失败时静默降级到 RAG 模式
  // 注意：tool_choice='required' 或锁定具体工具，仅应在"首轮模型调用"生效，
  //   否则后续轮次模型也被强制反复调工具，会死循环。
  //   因此我们额外维护一个 'auto' 版本的 llmWithToolsAuto，从第二轮起切换。
  let llmWithTools; // 首轮用（可能带 required / 锁定工具）
  let llmWithToolsAuto; // 第二轮起用（始终 auto），避免死循环
  try {
    if (!caps.supportsFC) {
      llmWithTools = llm.bindTools(filteredToolSchemas);
      llmWithToolsAuto = llmWithTools;
    } else if (!caps.supportsToolChoice) {
      // 模型不支持 tool_choice，绑定时不传该参数
      // 纯寒暄时不绑定工具：模型无工具可调，杜绝"手痒"主动调工具
      if (greetingRound) {
        llmWithTools = llm;
      } else {
        llmWithTools = llm.bindTools(filteredToolSchemas);
      }
      llmWithToolsAuto = llmWithTools;
    } else {
      llmWithTools = llm.bindTools(filteredToolSchemas, {
        tool_choice: toolChoiceParam,
      });
      // 仅当首轮真的设置了非 auto 的 toolChoiceParam 时才需要单独的 auto 版本
      llmWithToolsAuto =
        toolChoiceParam === 'auto'
          ? llmWithTools
          : llm.bindTools(filteredToolSchemas, { tool_choice: 'auto' });
    }
  } catch (bindError: any) {
    logger.warn('FC模式：bindTools 失败，降级到RAG注入模式', {
      module: 'PromptService',
      error: bindError.message,
      modelId: getCurrentModelId(),
    });
    throw new FCFallbackError(`bindTools 失败: ${bindError.message}`, '');
  }

  const MAX_TOOL_ITERATIONS = 10;
  const MAX_NO_PROGRESS_ROUNDS = 2; // 连续无进展轮数上限
  let noProgressCount = 0; // 连续无进展计数器
  let stoppedByNoProgress = false; // 是否由无进展检测触发退出
  const toolCallsMade: Array<{ name: string; args: any }> = [];
  // 语义去重追踪器：检测同一工具用相似参数反复调用（如换措辞查知识库）
  const semanticDedupTracker = new SemanticDedupTracker();
  // 检索结果去重追踪器：检测连续两次检索返回高度重叠的文档（防"换关键词查同一批文档"）
  const searchResultDedupTracker = new SearchResultDedupTracker();
  let usedKnowledgeBase = false;
  let usedWebSearch = false;
  let usedWeather = false;
  let usedCalculate = false;
  let sessionAction: any = null;
  let fcKnowledgeBaseResult = ''; // 收集 FC 模式下已获取的知识库结果，降级时复用
  // benchmark 评测用（UsageData.retrievedDocumentIds/Contexts）：跨全部工具轮次聚合
  // search_knowledge_base 的结构化命中。fcKnowledgeBaseResult 只保留最后一轮文本，
  // 无法满足评测「采集本题全部命中文档」的需求，故此处独立累计（原生 function calling 路径）。
  const fcRetrievedDocIds = new Set<string>();
  const fcRetrievedContexts: string[] = [];
  const fcSeenContexts = new Set<string>();
  // 引用来源映射（FC 主路径可验证生成）：【文档 N】编号 → 文档元数据。
  // 由 buildContextWithSources 产出（按文档分组），与写进 ToolMessage 的正文
  // 参考资料共用同一套编号；流结束后 resolveCitations 据此把模型输出的
  // （【文档 X】）解析为引用列表推给前端
  const fcDocSources: DocSource[] = [];
  // chunk 键 → 已分配的【文档 N】编号，跨轮持有：同一 chunk 在第 2 轮再次命中时
  // 复用第 1 轮的编号，避免多轮检索各自从 1 编号导致模型看到的编号体系互相冲突。
  // 键是 chunk 级（chunk_id / 文档键#内容前缀）：同文档不同 chunk 各自编号，
  // 引用定位才能精确到模型实际依据的那一段（rag-service groupResultsByDoc 注释）
  const fcDocIndexByKey = new Map<string, number>();
  // 图片引用来源（FC 主路径 plan 4.5）：【图片 N】编号 → 图片元数据，
  // 编号跨轮全局唯一（fcImageIndexByKey 复用机制与文档编号镜像），
  // 流结束后与 fcDocSources 一起交给 resolveCitations 解析
  const fcImageSources: ImageCitationSource[] = [];
  const fcImageIndexByKey = new Map<string, number>();
  const collectedImages: Array<{ url: string; alt: string }> = []; // 收集工具生成的图片
  const collectedMindmaps: Array<{
    mermaidCode: string;
    title: string;
    imageUrl?: string;
  }> = []; // 收集工具生成的思维导图
  const collectedChartOptions: Array<{
    option: any;
    chartType?: string;
    imageUrl?: string;
  }> = []; // 收集工具生成的图表 ECharts option
  const collectedFileCards: FileCardPayload[] = []; // 收集 generate_document 生成的文件卡片
  // P1：请求级文档导出意图（每次请求独立创建，绝不放到模块作用域，避免并发请求互相污染）。
  // 模型调用 generate_document 只给 title + format 时登记在这里，流式结束后用本轮回复正文落盘。
  const docIntents: GenerateDocumentIntent[] = [];

  // 请求级磁盘入口卡片收集器（与 docIntents 同理，每次请求独立创建）。
  // suggest_disk_cleanup 在执行时把卡片登记到这里；流结束时随用量上报，
  // 由 Controller 在服务端落库——会话刷新重建消息时卡片不会丢失。
  const diskActions: DiskActionCardPayload[] = [];

  // 请求级工作流卡片 / 文档失败回执收集器（与 diskActions 同理，每次请求独立创建）。
  // execute_workflow 登记进度卡，延迟落盘失败登记失败回执；流结束时随用量上报，
  // 由 Controller 服务端落库——服务端是 assistant 消息唯一写入方，前端不再补写。
  const workflowCards: WorkflowProgressCard[] = [];
  const documentFailures: DocumentFailurePayload[] = [];

  // 两阶段交付：请求级交付计划收集器（与 docIntents 同理，每次请求独立创建）。
  // send_notification 在聊天链路中只登记 DeliveryPlan（不真实发送），本函数末尾
  // 统一交给 DeliveryExecutor 执行——发送前完成附件引用完整性校验 + 幂等去重。
  // 根治（2026-11-19 生产案例）：① 同轮 Promise.all 并发导致邮件先于图片生成发出
  // ② 模型自愈/DSML 再次调用外发导致重复邮件。
  const deliveryPlans: DeliveryPlan[] = [];
  // 交付幂等键作用域：优先用持久化回合作业 ID（同一用户请求的重试/重复提交
  // 共享同一个 ID），没有作业时降级为本次请求的 UUID。
  // 不能用 FC 循环的 iteration——它每轮请求都会从 0 重新开始，跨轮会撞键。
  const effectiveTurnId = turnScopeId || randomUUID();

  // 工具资产收集：把工具执行结果中的多模态产物推入对应收集数组（流式输出前/中统一发送）。
  // invoke 循环与流式期 DSML 解析执行两条路径共用，保证资产收集口径一致。
  const collectToolAssets = (toolName: string, result: any): void => {
    // 收集图片生成结果，流式输出时直接注入到前端
    if (
      toolName === 'generate_image' &&
      result?.type === 'image' &&
      result?.images
    ) {
      for (const img of result.images) {
        if (img.url) {
          collectedImages.push({ url: img.url, alt: '生成的图片' });
        }
      }
    }

    // 收集图表 echartsOption：稍后注入 ```echarts 代码块给前端渲染（交互式图表）
    if (toolName === 'generate_chart' && result?.echartsOption) {
      collectedChartOptions.push({
        option: result.echartsOption,
        chartType: result.chartType,
        imageUrl: result?.imageUrl,
      });
    }

    // 收集思维导图结果，流式输出时直接注入到前端
    if (
      toolName === 'create_mindmap' &&
      result?.type === 'mindmap' &&
      result?.mermaidCode
    ) {
      collectedMindmaps.push({
        mermaidCode: result.mermaidCode,
        title: result.title,
        imageUrl: result?.imageUrl,
      });
    }

    // 收集 generate_document 生成的文件卡片：稍后通过 SSE file_card 事件推送。
    // deferred=true 表示只登记了导出意图、还没落盘，此处不能推卡片（等最终正文落盘后再推）。
    if (
      toolName === 'generate_document' &&
      result?.success &&
      result?.type === 'document' &&
      !result?.deferred
    ) {
      collectedFileCards.push({
        key: result.key,
        filename: result.filename,
        format: result.format,
        sizeBytes: result.sizeBytes,
        downloadUrl: result.downloadUrl,
        previewUrl: result.previewUrl,
        expiresAt: result.expiresAt,
        favorited: false,
      });
    }
  };

  // ==================== 方案 B：协议残留的资产补执行回调 ====================
  // 主流抑制器只拦已知 DSML 方言；模型写出未知新变体时协议文本漏进回答、
  // 对应工具从未真正执行，审核命中残留后纯文字重写只能产出"图表已生成"的
  // 假文案。此回调从 answer 原文重新解析调用并补执行白名单资产工具，
  // 返回新产出的资产块文本（交由审核管道并入 preservedAssets 懒发送）。
  // 定义在函数作用域：主流式 / fallback / 强制回答三个审核调用点共用。
  const salvageAssetsFromResidue = async (
    leakText: string,
  ): Promise<string> => {
    const calls = parseDSMLToolCalls(leakText, getAvailableToolNames());
    // 白名单：只补执行产出可视化资产的工具——重写需要的是图表/图片/导图/
    // 文档的真实产物；检索类结果脱离模型综合毫无意义；send_notification
    // 有真实副作用（重复发邮件），绝不重放
    const ASSET_TOOLS = new Set([
      'generate_chart',
      'generate_image',
      'create_mindmap',
      'generate_document',
    ]);
    const eligible = calls.filter((c) => {
      // 白名单：只补执行产出可视化资产的工具——重写需要的是图表/图片/导图/
      // 文档的真实产物；检索类结果脱离模型综合毫无意义；send_notification
      // 有真实副作用（重复发邮件），绝不重放
      if (!ASSET_TOOLS.has(c.name) || !hasTool(c.name)) return false;
      // 精确去重：主流路径已执行过的同一调用不再重放——其资产已随主流发送
      // 且在 answer 文本内被 extractPreservedAssetBlocks 保全，重放必然双份。
      // 注意：semanticDedupTracker 只覆盖三个 search 工具（SEMANTIC_DEDUP_TOOLS
      // 白名单），对资产工具不生效，此处不做语义级调用去重；"同数据不同参数"
      // 的重复由 dedupeSalvagedAssetBlocks 在内容级兜底
      const callKey = `${c.name}:${JSON.stringify(c.args ?? {})}`;
      if (
        toolCallsMade.some(
          (m) => `${m.name}:${JSON.stringify(m.args ?? {})}` === callKey,
        )
      ) {
        logger.info('输出自检：补执行跳过主流已执行的调用', {
          module: 'PromptService',
          toolName: c.name,
        });
        return false;
      }
      return true;
    });
    if (eligible.length === 0) return '';
    logger.warn('输出自检：协议残留命中，补执行资产工具', {
      module: 'PromptService',
      tools: eligible.map((c) => c.name),
    });
    // 记录补执行前的收集数组长度：只把本次新增的资产纳入返回值/卡片推送，
    // 防止与主流已发送的资产重复
    const before = {
      images: collectedImages.length,
      charts: collectedChartOptions.length,
      mindmaps: collectedMindmaps.length,
      cards: collectedFileCards.length,
    };
    await Promise.all(
      eligible.map(async (call) => {
        sendToolStatus(res, call.name, 'executing');
        try {
          const result = await executeTool(call.name, call.args, {
            userId,
            sessionId,
            res,
            imageModel,
            originalQuery: promptText,
            docIntents,
            diskActions,
            workflowCards,
            autoOpenDisk,
          });
          collectToolAssets(call.name, result);
          toolCallsMade.push({ name: call.name, args: call.args });
          sendToolStatus(res, call.name, 'done');
          logger.info('输出自检：协议残留补执行成功', {
            module: 'PromptService',
            toolName: call.name,
          });
        } catch (toolError: any) {
          sendToolStatus(res, call.name, 'done', { error: true });
          logger.error('输出自检：协议残留补执行失败', {
            module: 'PromptService',
            toolName: call.name,
            error: toolError.message,
          });
        }
      }),
    );
    // 新增文件卡片走独立 SSE 事件（content_reset 不影响卡片，直接推不重复）
    for (const card of collectedFileCards.slice(before.cards)) {
      sendFileCard(res, card);
    }
    return renderCollectedAssetBlocks({
      images: collectedImages.slice(before.images),
      chartOptions: collectedChartOptions.slice(before.charts),
      mindmaps: collectedMindmaps.slice(before.mindmaps),
    });
  };

  // ==================== 交付契约：缺失资产工具的确定性补执行 ====================
  // 与文档契约同一原则：决策要求产出资产时，不能因为模型漏调工具就静默退化成文字。
  // - generate_image：参数可从用户话语直接推导（prompt = 原话），系统补执行；
  // - create_mindmap / generate_chart：分别需要 Mermaid 大纲与结构化数据，
  //   无法从话语确定性推导，伪造只会产出错误内容，因此明确标记失败（不静默）。
  // 复用 salvageAssetsFromResidue 同款执行/收集/推送管线，保证卡片行为一致。
  const completeMissingAssetDeliverables = async (
    decision?: RequestDecision,
  ): Promise<void> => {
    if (!decision || decision.needsClarification) return;
    const missing = decision.deliverableTools.filter(
      (tool) =>
        tool !== 'generate_document' &&
        !toolCallsMade.some((m) => m.name === tool),
    );
    if (missing.length === 0 || isCancelled?.()) return;

    for (const tool of missing) {
      if (tool !== 'generate_image' || !promptText?.trim()) {
        logger.warn('交付契约：资产工具缺失且无法确定性补执行，标记失败', {
          module: 'PromptService',
          tool,
        });
        sendToolStatus(res, tool, 'done', { error: true });
        continue;
      }
      sendToolStatus(res, 'generate_image', 'executing');
      try {
        const result = await executeTool(
          'generate_image',
          { prompt: promptText },
          {
            userId,
            sessionId,
            res,
            imageModel,
            originalQuery: promptText,
            docIntents,
            diskActions,
            workflowCards,
            autoOpenDisk,
          },
        );
        collectToolAssets('generate_image', result);
        toolCallsMade.push({
          name: 'generate_image',
          args: { prompt: promptText },
        });
        sendToolStatus(res, 'generate_image', 'done');
        logger.info('交付契约：补执行图片生成成功', {
          module: 'PromptService',
          promptLength: promptText.length,
        });
      } catch (toolError: any) {
        sendToolStatus(res, 'generate_image', 'done', { error: true });
        logger.error('交付契约：补执行图片生成失败', {
          module: 'PromptService',
          error: toolError?.message || String(toolError),
        });
      }
    }
  };

  // ==================== 交付契约：文档落盘（非主流式路径共用） ====================
  // 主流式路径在流式结束后有一套内联的"延迟落盘"管线（含资产/Session 登记）。
  // 但强制回答（工具轮数耗尽 / 连续无进展）与流式异常回退这两条路径同样会把
  // 最终正文交给用户，却没有这套管线——用户要的 PDF 只在"模型恰好一次就收手"
  // 时才会产出，恰好违背"请求决策即交付契约"。这里把两条路径的收口统一：
  //   ① 模型已登记延迟导出意图（docIntents）→ 用最终正文落盘；
  //   ② 未登记但请求决策要求 generate_document → 按决策补登记后落盘；
  //   ③ 失败一律写 documentFailures + 推失败回执，不静默丢交付物。
  const finalizeDocumentDelivery = async (
    answerText: string,
  ): Promise<void> => {
    if (!res) return;
    if (isCancelled?.()) {
      docIntents.length = 0;
      logger.info('交付契约：请求已取消，跳过文档落盘（非主流式路径）', {
        module: 'PromptService',
      });
      return;
    }
    const systemImageUrls = new Set(collectedImages.map((img) => img.url));

    if (docIntents.length > 0) {
      // 与主流式同一口径：标记区间优先，且标记区间也要过资产清洗
      const marked = extractDocumentBody(answerText);
      let docBody = buildDocumentBody(marked ?? answerText, systemImageUrls);
      if (!docBody && marked) {
        docBody = buildDocumentBody(answerText, systemImageUrls);
      }
      const pending = docIntents.splice(0, docIntents.length);
      if (!docBody) {
        for (const intent of pending) {
          const reason = '本轮回复正文为空，无法生成文档';
          sendDocumentFailed(res, {
            filename: intent.title,
            format: intent.format,
            reason,
          });
          documentFailures.push({
            filename: intent.title,
            format: intent.format,
            reason,
          });
        }
        return;
      }
      for (const intent of pending) {
        try {
          const docResult = await persistDocument({
            title: intent.title,
            content: docBody,
            format: intent.format,
            userId,
            sessionId,
            watermark: intent.watermark,
            withToc: intent.withToc,
          });
          if (
            docResult.success &&
            docResult.type === 'document' &&
            docResult.key &&
            docResult.filename &&
            docResult.downloadUrl &&
            docResult.previewUrl &&
            typeof docResult.sizeBytes === 'number' &&
            typeof docResult.expiresAt === 'number'
          ) {
            const card = {
              key: docResult.key,
              filename: docResult.filename,
              format: docResult.format ?? intent.format,
              sizeBytes: docResult.sizeBytes,
              downloadUrl: docResult.downloadUrl,
              previewUrl: docResult.previewUrl,
              expiresAt: docResult.expiresAt,
              favorited: false,
            };
            collectedFileCards.push(card);
            sendFileCard(res, card);
            logger.info('交付契约：非主流式路径文档生成成功', {
              module: 'PromptService',
              title: intent.title,
              format: intent.format,
              key: docResult.key,
            });
          } else {
            const reason = docResult.message || '文档生成失败';
            sendDocumentFailed(res, {
              filename: intent.title,
              format: intent.format,
              reason,
            });
            documentFailures.push({
              filename: intent.title,
              format: intent.format,
              reason,
            });
          }
        } catch (docError) {
          const reason =
            docError instanceof Error ? docError.message : String(docError);
          sendDocumentFailed(res, {
            filename: intent.title,
            format: intent.format,
            reason,
          });
          documentFailures.push({
            filename: intent.title,
            format: intent.format,
            reason,
          });
          logger.error('交付契约：非主流式路径文档落盘异常', {
            module: 'PromptService',
            title: intent.title,
            format: intent.format,
            error: reason,
          });
        }
      }
      return;
    }

    // 模型未登记导出意图：按请求决策补交付（主流式在流式前补登记，这里直接落盘）。
    // 已产出过文件卡片（工具调用或前面的延迟落盘）时不再补，避免重复产出；
    // 已调用过 generate_document（即使失败）也不重试，与主流式口径一致。
    if (collectedFileCards.length > 0) return;
    if (toolCallsMade.some((m) => m.name === 'generate_document')) return;

    const delivered = await deliverDocumentFromAnswer({
      decision: requestDecision,
      userText: promptText || '',
      answerText,
      res,
      userId,
      sessionId,
      isCancelled,
      systemImageUrls,
    });
    if (delivered.produced && delivered.card) {
      collectedFileCards.push(delivered.card);
    }
    if (!delivered.produced && delivered.failureReason) {
      documentFailures.push({
        filename: delivered.filename ?? '文档',
        format: delivered.format ?? 'docx',
        reason: delivered.failureReason,
      });
    }
  };

  // ==================== 交付收口：真实发送（主流式 / 强制回答共用） ====================
  // 两阶段交付的"阶段二"：消费本轮登记的 DeliveryPlan（邮件/飞书/Webhook）真实发送。
  // 位置约束：必须在文档落盘之后（计划可能引用本轮 fc://document/{key}）。
  // @param cancelled 连接是否已断（主流式还要叠加 DSML 轮次取消标记）；断开时宁可不发
  // @returns 需追加进回答正文的回执摘要文本
  const finalizeDeliveryPlans = async (cancelled: boolean): Promise<string> => {
    if (!res || deliveryPlans.length === 0) return '';
    if (cancelled) {
      logger.warn('交付收口：客户端已断开，丢弃交付计划（宁可不发）', {
        module: 'PromptService',
        count: deliveryPlans.length,
        dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
      });
      for (const p of deliveryPlans) {
        void clearPendingPlan(p.dedupeKey);
      }
      deliveryPlans.length = 0;
      return '';
    }

    // DeliveryWorkspace 实现：先查本轮收集数组（内存命中零 IO），未命中
    // 再走权威存储兜底（resolveFcAssetFromStores）。
    // 文档/图表引用直接透传原 fc:// 地址（发送层已有该协议的下载/渲染逻辑），
    // Workspace 只负责"存在性校验"。
    //
    // 跨轮引用兜底（2026-11-20 生产案例）：模型可以通过 FC 资产缓存复用
    // 上一轮生成的地址，只查本轮收集数组会把合法的跨轮引用误判为缺失而整封拒发。
    // 思维导图收集在 collectedMindmaps（不是 collectedChartOptions）。
    const workspace: DeliveryWorkspace = {
      resolveAsset: async (ref: string) => {
        if (ref.startsWith('fc://document/')) {
          const key = ref.slice('fc://document/'.length);
          if (collectedFileCards.some((c) => c.key === key)) {
            return { url: ref };
          }
        } else if (ref.startsWith('fc://chart/')) {
          if (collectedChartOptions.some((c) => c.imageUrl === ref)) {
            return { url: ref };
          }
        } else if (ref.startsWith('fc://mindmap/')) {
          if (collectedMindmaps.some((m) => m.imageUrl === ref)) {
            return { url: ref };
          }
        }
        // 本轮未命中 → 权威存储兜底（文档持久化 7 天 / MultiLevelCache
        // L1+L2 Redis；fc://image/ 与未知协议在兜底内恒 null 拒发）
        return resolveFcAssetFromStores(ref);
      },
    };

    // 同轮"生成文档 + 发邮件/飞书"：延迟落盘的文档直到此刻才有 key，
    // 模型登记计划时拿不到 fileUrl，由服务端在收口时自动补齐附件。
    const turnDocuments = collectedFileCards.map((c) => ({
      url: `fc://document/${c.key}`,
      filename: c.filename,
    }));

    const receipts = await executeDeliveryPlans(deliveryPlans, workspace, {
      turnDocuments,
    });
    // 已执行（成功/拒发均算）：删除 Redis 挂起记录，避免补偿扫描重复处理
    for (const p of deliveryPlans) {
      void clearPendingPlan(p.dedupeKey);
    }
    deliveryPlans.length = 0;

    // 回执以正文形式推给用户：模型只知道"已登记"，真实发送结果
    // 只在这里产生，必须显式告知（发送成功/拒发原因）
    let summaryText = '';
    for (const r of receipts) {
      // 交付状态走独立事件，不依赖回答正文：
      // 输出自检重写正文时，前端回执卡片仍然保留（P2）。
      sendDeliveryReceipt(res, r);
      // 回执副本落当前会话作业：重试/重放时据此判定"已经发过"，避免重复外发
      if (sessionId) {
        void appendSideEffectReceiptForSession(sessionId, r.dedupeKey);
      }
      const summary = r.success
        ? `📨 已完成交付（${r.channel}，送达 ${r.delivered} 个接收人${r.refIds?.length ? `，回执 ${r.refIds.join('/')}` : ''}）`
        : `⚠️ 交付未完成（${r.channel}）：${(r.errors || ['未知原因']).join('; ')}`;
      sendContent(res, `\n\n${summary}`);
      summaryText += `\n\n${summary}`;
    }

    logger.info('交付收口：本轮交付计划执行完毕', {
      module: 'PromptService',
      receipts: receipts.map((r) => ({
        dedupeKey: r.dedupeKey,
        success: r.success,
        idempotentHit: r.idempotentHit,
        delivered: r.delivered,
      })),
    });
    return summaryText;
  };

  // 启动心跳，在工具调用循环期间保持连接活跃
  const heartbeatTimer = startHeartbeat(res);
  // 预加载会话计划：如果服务重启过，从 Redis 恢复未完成的 Plan-Execute 计划到内存
  // 这样 FC 循环中的 getSessionPlan / findMatchingStep / storeStepOutput 才能正常工作
  // 用 try/catch 包裹：即使预加载失败也不影响正常对话流程
  if (sessionId) {
    try {
      const loaded = await preloadSessionPlan(sessionId);
      logger.info('Plan-Execute 预加载完成', {
        module: 'PromptService',
        sessionId,
        planLoaded: loaded,
      });
    } catch (e: any) {
      logger.error('Plan-Execute 预加载异常（不影响后续流程）', {
        module: 'PromptService',
        sessionId,
        err: (e?.message || String(e)).slice(0, 300),
        stack: (e?.stack || '').slice(0, 500),
      });
    }
  }

  logger.info('FC模式：开始工具调用循环', {
    module: 'PromptService',
    modelId: getCurrentModelId(),
  });

  // ==================== 取消路径成果保全 ====================
  // 生产案例 2026-11-19：手机端弹确认框后切到飞书审批，主流 /chat/prompt 断开
  // → cancelled=true + LLM 连接被 abort。用户在飞书点确认后工具实际执行成功
  // （邮件已发出），但下一轮循环检测到取消信号直接 return——AI 回复不落库、
  // 资产不进缓存，回到 App 只看到自己的提问（回复"凭空消失"）。
  // 修复：取消退出前 ① 资产照常入缓存；② 若本轮已实际执行过工具，无连接
  // headless 生成一段简短交代文本并经 onUsageComplete 走正常落库链路
  // （saveChatHistory + 飞书同步），保证所有端的历史记录里能看到执行结果。
  const persistCancelledOutcome = async (): Promise<void> => {
    // ① 资产保全：与正常路径同一口径（fire-and-forget 已在函数内部处理失败）
    try {
      await saveSessionAssets(
        sessionId,
        collectedImages,
        collectedChartOptions,
        collectedMindmaps,
        collectedFileCards,
      );
    } catch (e: any) {
      logger.warn('取消路径：saveSessionAssets 失败（已忽略）', {
        module: 'PromptService',
        err: e?.message || String(e),
      });
    }

    // 未执行过任何工具（用户一开始就按了停止）：没有可交代的内容，不编造回复
    if (toolCallsMade.length === 0) {
      return;
    }

    // 已登记但未发送的交付计划直接丢弃：连接已断，Executor 的回执无处推送，
    // 且取消路径保序原则是"宁可不发"（用户回来后会看到回复交代文本）。
    // 不在这里发送的原因：附件 Workspace 状态在取消路径上不可信，盲发可能缺附件
    if (deliveryPlans.length > 0) {
      logger.warn('取消路径：丢弃未发送的交付计划', {
        module: 'PromptService',
        count: deliveryPlans.length,
        dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
      });
      for (const p of deliveryPlans) {
        void clearPendingPlan(p.dedupeKey);
      }
      deliveryPlans.length = 0;
    }

    // ② headless 生成执行结果交代文本（不传已 abort 的 signal，用硬超时兜底）
    try {
      const cancelStart = Date.now();
      const cleaned = cleanMessagesForFinalSummary(messages);
      cleaned.push(
        new HumanMessage({
          content:
            '用户已离开当前会话界面（连接中断），但本轮工具调用已实际执行。请根据以上工具执行结果，用简短的中文向用户交代：哪些操作已成功完成（含关键结果，如邮件已发送、文件已生成）、哪些失败及原因。直接输出正文，不要调用任何工具，不要输出 ```echarts 或 ```mermaid 代码块。',
        }),
      );
      const result = await llm.invoke(cleaned, {
        signal: AbortSignal.timeout(90_000),
      });
      let text =
        typeof result.content === 'string'
          ? result.content
          : JSON.stringify(result.content);
      text = text.replace(/<think>[\s\S]*?<\/think>/gs, '');
      text = suppressRawToolCallBlocks(text).safeText.trim();
      if (!text) {
        logger.warn('取消路径：headless 交代文本为空，跳过落库', {
          module: 'PromptService',
        });
        return;
      }
      // 资产块拼在交代文本前：图表/图片随回复一起进入历史记录
      const assetBlocks = renderCollectedAssetBlocks({
        images: collectedImages,
        chartOptions: collectedChartOptions,
        mindmaps: collectedMindmaps,
      });
      const reply = (assetBlocks ? assetBlocks + '\n\n' : '') + text;

      if (onUsageComplete) {
        reportUsage({
          userId: userId || 'default',
          sessionId,
          modelId: currentModelId,
          inputTokens: estimateTokensFromMessages(messages),
          outputTokens: estimateTokens(reply),
          historyCount: recentHistory.length,
          usedKnowledgeBase,
          imageCount: images?.length || 0,
          responseTimeMs: Date.now() - cancelStart,
          userMessage: promptText || '',
          assistantMessage: reply,
          retrievedDocumentIds: [...fcRetrievedDocIds],
          retrievedContexts: fcRetrievedContexts,
          fileCards:
            collectedFileCards.length > 0 ? collectedFileCards : undefined,
        });
      }
      logger.info('取消路径：已 headless 生成执行结果交代并落库', {
        module: 'PromptService',
        sessionId,
        toolCalls: toolCallsMade.map((tc) => tc.name),
        replyLength: reply.length,
      });
    } catch (e: any) {
      // 交代生成失败不阻塞退出（连接已断，无处可推），仅记录
      logger.warn('取消路径：headless 交代生成失败（已忽略）', {
        module: 'PromptService',
        err: e?.message || String(e),
      });
    }
  };

  for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
    if (isCancelled && isCancelled()) {
      logger.info('FC模式：检测到取消信号', { module: 'PromptService' });
      stopHeartbeat(heartbeatTimer);
      if (res && !res.writableEnded) res.end();
      // 断开 ≠ 放弃：工具可能已在飞书等旁路确认后执行成功，成果必须落库
      //（生产案例 2026-11-19：飞书确认发邮件成功，但回复不落库"凭空消失"）
      await persistCancelledOutcome();
      return;
    }

    // 连续无进展检测：如果在第 0 轮之后连续 MAX_NO_PROGRESS_ROUNDS 轮无进展，强制退出
    if (iteration > 0 && noProgressCount >= MAX_NO_PROGRESS_ROUNDS) {
      logger.warn('FC模式：连续无进展，提前退出工具调用循环', {
        module: 'PromptService',
        iteration: iteration + 1,
        noProgressCount,
        toolCallsMade: toolCallsMade.map((tc) => tc.name),
      });
      stoppedByNoProgress = true;
      break;
    }

    let iterationHadProgress = false; // 本轮工具调用是否有任何进展

    logger.info('FC模式：调用模型', {
      module: 'PromptService',
      iteration: iteration + 1,
      messageCount: messages.length,
    });

    // 通知客户端：模型正在思考
    sendToolStatus(res, 'thinking', 'calling', { iteration: iteration + 1 });

    let response: any;
    try {
      // 首轮使用 llmWithTools（可能带 tool_choice=required/锁定工具）
      // 第二轮起切换到 llmWithToolsAuto，让模型自由决定是继续调工具还是给最终答案
      const activeLlm = iteration === 0 ? llmWithTools : llmWithToolsAuto;
      response = await activeLlm.invoke(messages, {
        signal: abortController?.signal,
      });
    } catch (invokeError: any) {
      if (
        invokeError.name === 'AbortError' ||
        invokeError.code === 'ABORT_ERR'
      ) {
        logger.info('FC模式：LLM调用被中断', { module: 'PromptService' });
        stopHeartbeat(heartbeatTimer);
        if (res && !res.writableEnded) res.end();
        // 计划清理：中断路径不走循环收口，丢弃已登记计划（宁可不发）+
        // 删除 Redis 挂起记录（防补偿扫描发送一个用户从未见过回执的邮件）
        if (deliveryPlans.length > 0) {
          logger.warn('LLM中断：丢弃未发送的交付计划（宁可不发）', {
            module: 'PromptService',
            count: deliveryPlans.length,
            dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
          });
          for (const p of deliveryPlans) {
            void clearPendingPlan(p.dedupeKey);
          }
          deliveryPlans.length = 0;
        }
        return;
      }

      // 终极安全网：如果 provider 不支持 tool_choice（如 DeepSeek Thinking mode 报 400），
      // 自动创建无 tool_choice 绑定重试一次，覆盖所有未知模型
      const isToolChoiceError = /tool_choice/i.test(
        invokeError.message || invokeError.toString(),
      );
      if (isToolChoiceError) {
        logger.warn(
          'FC模式：LLM 调用报 tool_choice 错误，自动重试无 tool_choice',
          {
            module: 'PromptService',
            error: invokeError.message,
            modelId: getCurrentModelId(),
          },
        );
        try {
          const llmNoToolChoice = llm.bindTools(filteredToolSchemas);
          response = await llmNoToolChoice.invoke(messages, {
            signal: abortController?.signal,
          });
          // 同时修正常驻绑定，避免后续迭代再次失败
          llmWithTools = llmNoToolChoice;
          llmWithToolsAuto = llmNoToolChoice;
          logger.info('FC模式：无 tool_choice 重试成功', {
            module: 'PromptService',
          });
        } catch (retryError: any) {
          logger.error('FC模式：无 tool_choice 重试也失败，降级到 RAG', {
            module: 'PromptService',
            error: retryError.message,
          });
          throw new FCFallbackError(retryError.message, fcKnowledgeBaseResult);
        }
      } else {
        logger.error('FC模式：LLM调用失败，降级到RAG注入模式', {
          module: 'PromptService',
          error: invokeError.message,
        });
        throw new FCFallbackError(invokeError.message, fcKnowledgeBaseResult);
      }
    }

    const aiMessage = response as AIMessage;

    // ==================== DSML 文本协议降级解析 ====================
    // 模型未走原生 FC 通道时，会把工具调用以 DSML 文本写在 content 里。
    // 直接解析文本构造 tool_calls 走正常执行路径，而不是重试赌模型改用原生 FC
    // （不支持原生 FC 的模型重试永远失败，10 轮全废后 DSML 泄漏给用户）
    if (!aiMessage.tool_calls || aiMessage.tool_calls.length === 0) {
      const rawText =
        typeof aiMessage.content === 'string' ? aiMessage.content : '';
      const dsmlCalls = parseDSMLToolCalls(rawText, getAvailableToolNames());
      if (dsmlCalls.length > 0) {
        aiMessage.tool_calls = dsmlCalls.map((c, i) => ({
          id: `dsml_${Date.now()}_${i}`,
          name: c.name,
          args: c.args,
        }));
        // content 中的 DSML 原文不再需要（已转成结构化调用），清空防止下轮模型模仿
        aiMessage.content = '';
        logger.info('FC模式：从 DSML 文本解析出工具调用，走正常执行路径', {
          module: 'PromptService',
          iteration: iteration + 1,
          parsedCalls: dsmlCalls.map((c) => ({
            name: c.name,
            args: JSON.stringify(c.args).substring(0, 100),
          })),
        });
      }
    }

    const hasToolCalls =
      aiMessage.tool_calls && aiMessage.tool_calls.length > 0;

    logger.info('FC模式：模型响应分析', {
      module: 'PromptService',
      iteration: iteration + 1,
      hasToolCalls,
      toolCallCount: aiMessage.tool_calls?.length || 0,
      contentType: typeof aiMessage.content,
      contentLength:
        typeof aiMessage.content === 'string' ? aiMessage.content.length : -1,
      responseKeys: Object.keys(response || {}),
    });

    if (hasToolCalls) {
      messages.push(aiMessage);

      // 工具调用去重：同一工具+相同参数只执行一次
      const seenCalls = new Set<string>();
      const deduplicatedCalls = aiMessage.tool_calls!.filter((toolCall) => {
        const key = `${toolCall.name}:${JSON.stringify(toolCall.args)}`;
        if (seenCalls.has(key)) {
          logger.info('FC模式：跳过重复的工具调用', {
            module: 'PromptService',
            toolName: toolCall.name,
            args: JSON.stringify(toolCall.args).substring(0, 200),
          });
          return false;
        }
        seenCalls.add(key);
        return true;
      });

      // 语义去重：同一工具用相似参数（如换措辞查知识库）的调用拦截
      // 在精确去重之后、熔断之前执行，提前拦截避免浪费 API 调用
      const semanticFilteredCalls = deduplicatedCalls.filter((toolCall) => {
        const dupResult = semanticDedupTracker.check(
          sessionId || '',
          toolCall.name,
          toolCall.args,
        );
        if (dupResult.isDuplicate) {
          logger.info('FC模式：语义去重拦截，返回提示让模型基于已有信息回答', {
            module: 'PromptService',
            toolName: toolCall.name,
            similarity: Number(dupResult.similarity.toFixed(3)),
          });
          messages.push(
            new ToolMessage({
              content: JSON.stringify({
                error: false,
                message: `你上一轮已查询过相似内容（相似度 ${(dupResult.similarity * 100).toFixed(0)}%），请勿用相似关键词重复查询。请直接基于已有信息回答用户问题。`,
              }),
              tool_call_id:
                toolCall.id ||
                `tc_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
              name: toolCall.name,
            }),
          );
          return false;
        }
        return true;
      });

      // 如果所有工具调用都被语义去重拦截，直接进入下一轮迭代
      if (semanticFilteredCalls.length === 0) {
        continue;
      }

      // 工具调用熔断：根据模型能力分级设定限制
      // 线上模型上下文大、指令遵循强，允许稍多调用；本地模型严格限制防循环
      const caps = getModelCapabilities(getCurrentModelId());
      const isSmallContext = caps.contextLength < 8192;
      const MAX_PER_TOOL = isSmallContext ? 2 : 5;
      const MAX_TOTAL_TOOL_CALLS = isSmallContext ? 8 : 15;
      const toolCallCounts: Record<string, number> = {};
      for (const tc of toolCallsMade) {
        toolCallCounts[tc.name] = (toolCallCounts[tc.name] || 0) + 1;
      }

      // 全局熔断：总调用次数超限，返回失败 ToolMessage 让模型转向最终回答
      if (toolCallsMade.length >= MAX_TOTAL_TOOL_CALLS) {
        logger.warn('FC模式：全局熔断触发，所有工具调用返回限制提示', {
          module: 'PromptService',
          totalCalls: toolCallsMade.length,
          maxTotal: MAX_TOTAL_TOOL_CALLS,
        });
        for (const toolCall of semanticFilteredCalls) {
          messages.push(
            new ToolMessage({
              content: JSON.stringify({
                error: true,
                message:
                  '工具调用总次数已达上限，请基于已有信息直接回答用户问题，不要再调用任何工具。',
              }),
              tool_call_id:
                toolCall.id ||
                `tc_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
              name: toolCall.name,
            }),
          );
        }
        continue; // 继续下一轮迭代，模型会看到失败结果后生成最终回答
      }

      // 单工具熔断：过滤掉超过调用次数限制的工具
      const circuitBrokenCalls = semanticFilteredCalls.filter((toolCall) => {
        const currentCount = toolCallCounts[toolCall.name] || 0;
        if (currentCount >= MAX_PER_TOOL) {
          logger.warn('FC模式：单工具熔断触发，返回限制提示', {
            module: 'PromptService',
            toolName: toolCall.name,
            currentCount,
            maxPerTool: MAX_PER_TOOL,
          });
          // 为被熔断的工具调用添加失败 ToolMessage
          messages.push(
            new ToolMessage({
              content: JSON.stringify({
                error: true,
                message: `工具 ${toolCall.name} 调用次数已达上限，请基于已有信息回答。`,
              }),
              tool_call_id:
                toolCall.id ||
                `tc_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
              name: toolCall.name,
            }),
          );
          return false;
        }
        return true;
      });

      // 如果所有工具调用都被熔断过滤，直接进入下一轮迭代
      if (circuitBrokenCalls.length === 0) {
        continue;
      }

      // 并行执行所有工具调用，减少总等待时间
      const toolCallPromises = circuitBrokenCalls.map(async (toolCall) => {
        const toolCallId =
          toolCall.id ||
          `tc_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        logger.info('FC模式：执行工具调用', {
          module: 'PromptService',
          iteration: iteration + 1,
          toolName: toolCall.name,
          toolCallId,
          args: JSON.stringify(toolCall.args).substring(0, 500),
        });

        if (!hasTool(toolCall.name)) {
          // 引导信息必须列出"本轮实际绑定给模型的工具"，而非全量注册表——
          // 两者在动态工具选择/Agent 优先级裁剪后可能不一致，报全量会误导模型
          // 继续尝试绑定期就不可见的工具（与 15:35"声称工具未挂载"同族问题）
          const availableTools =
            filteredToolSchemas
              .map((s: any) => s?.function?.name)
              .filter(Boolean)
              .join(', ') || getAvailableToolNames().join(', ');
          logger.warn('FC模式：LLM调用了不存在的工具，返回引导信息', {
            module: 'PromptService',
            requestedTool: toolCall.name,
            availableTools,
          });
          sendToolStatus(res, toolCall.name, 'done', { error: true });
          return {
            toolCall,
            toolCallId,
            success: false,
            content: JSON.stringify({
              error: true,
              message: `工具 "${toolCall.name}" 不存在。可用工具: ${availableTools}。请仅使用上述可用工具。`,
            }),
            result: null,
          };
        }

        // ==================== 副作用默认拒绝（P1 策略层） ====================
        // 外部副作用工具只有在本轮 act 明确要求时才允许执行。
        // 生产案例（2026-12-07）：用户说"把刚刚生成的图片和图表解释一下"，
        // 模型误调 send_notification 把资产发了出去。这里从执行层兜底拒绝。
        if (isSideEffectDenied(requestDecision, toolCall.name)) {
          logger.warn('FC模式：副作用工具未经用户明确授权，已拒绝执行', {
            module: 'PromptService',
            toolName: toolCall.name,
            allowedSideEffects: requestDecision
              ? [...requestDecision.allowedSideEffectTools]
              : [],
          });
          sendToolStatus(res, toolCall.name, 'done', { error: true });
          return {
            toolCall,
            toolCallId,
            success: false,
            content: JSON.stringify({
              error: true,
              message: `工具 "${toolCall.name}" 属于外部副作用操作，本轮用户没有明确要求执行，系统已拒绝。请不要重试；如确需执行，请先向用户确认。`,
            }),
            result: null,
          };
        }

        if (toolCall.name === 'search_knowledge_base') usedKnowledgeBase = true;
        if (toolCall.name === 'search_web') usedWebSearch = true;
        if (toolCall.name === 'get_weather') usedWeather = true;
        if (toolCall.name === 'calculate') usedCalculate = true;

        // 通知客户端：工具开始执行
        sendToolStatus(res, toolCall.name, 'executing');

        // 数据绑定解析：如果该工具调用对应计划中的某个步骤，且步骤声明了 inputMapping，
        // 则将参数中的 $stepN.output.xxx 表达式替换为实际值
        let effectiveArgs = toolCall.args;
        let matchedStepId: number | undefined;
        if (sessionId) {
          const plan = getSessionPlan(sessionId);
          if (plan) {
            const matchingStep = findMatchingStep(sessionId, toolCall.name);
            if (matchingStep) {
              matchedStepId = matchingStep.id;
              // 合并 inputMapping 到原始参数（inputMapping 优先级高于 LLM 输出）
              const argsWithMapping = matchingStep.inputMapping
                ? { ...toolCall.args, ...matchingStep.inputMapping }
                : toolCall.args;
              effectiveArgs = resolveDataBindings(argsWithMapping, plan);
              if (effectiveArgs !== toolCall.args) {
                logger.info('FC模式：数据绑定已应用', {
                  module: 'PromptService',
                  toolName: toolCall.name,
                  stepId: matchedStepId,
                  hasInputMapping: !!matchingStep.inputMapping,
                });
              }
            }
          }
        }

        try {
          const result = await executeTool(toolCall.name, effectiveArgs, {
            userId,
            sessionId,
            res,
            imageModel,
            originalQuery: promptText,
            docIntents,
            diskActions,
            workflowCards,
            autoOpenDisk,
            // 两阶段交付：send_notification 登记交付计划，循环收口统一发送
            deliveryPlans,
            turnId: effectiveTurnId,
            source: 'fc-loop',
          });
          const resultStr =
            typeof result === 'string' ? result : JSON.stringify(result);

          // 数据绑定：将工具结果存入匹配的计划步骤的 output 字段，供后续步骤引用
          if (matchedStepId !== undefined && sessionId) {
            storeStepOutput(sessionId, matchedStepId, result);
          }

          logger.info('FC模式：工具执行成功，构造 ToolMessage', {
            module: 'PromptService',
            toolName: toolCall.name,
            toolCallId,
            resultLength: resultStr.length,
            resultPreview: resultStr.substring(0, 300),
          });

          // 通知客户端：工具执行完成
          sendToolStatus(res, toolCall.name, 'done');

          return {
            toolCall,
            toolCallId,
            success: true,
            content: resultStr,
            result,
          };
        } catch (toolError: any) {
          logger.error('FC模式：工具执行失败，构造错误 ToolMessage', {
            module: 'PromptService',
            toolName: toolCall.name,
            toolCallId,
            error: toolError.message,
          });
          sendToolStatus(res, toolCall.name, 'done', { error: true });
          return {
            toolCall,
            toolCallId,
            success: false,
            content: JSON.stringify({
              error: true,
              message: `工具执行失败: ${toolError.message}`,
            }),
            result: null,
          };
        }
      });

      const toolResults = await Promise.all(toolCallPromises);

      // 按顺序处理结果，构造 ToolMessage 和收集元数据
      for (const {
        toolCall,
        toolCallId,
        success,
        content,
        result,
      } of toolResults) {
        // Layer 2 检索结果去重：若本次检索与历史高度重叠，生成的警告文本（追加到 ToolMessage）
        let overlapWarning: string | null = null;
        // 知识库检索结果的正文参考资料（带跨轮统一的【文档 N】编号），
        // 非空时覆盖 formatToolResult 的默认产出，见下方赋值处说明
        let kbContextOverride: string | null = null;
        // 只在工具实际执行成功时记录到 metadata
        if (success) {
          toolCallsMade.push({ name: toolCall.name, args: toolCall.args });
          // 记录到语义去重追踪器，供后续轮次比对
          semanticDedupTracker.record(
            sessionId || '',
            toolCall.name,
            toolCall.args,
          );
          iterationHadProgress = true; // 本轮有工具调用成功
        }

        if (success && result) {
          // 收集 manage_session 返回的前端操作指令
          if (
            toolCall.name === 'manage_session' &&
            result?.frontend_action &&
            !sessionAction
          ) {
            sessionAction = result.frontend_action;
            logger.info('FC模式：收集到前端会话操作指令', {
              module: 'PromptService',
              actionType: sessionAction.type,
              payload: JSON.stringify(sessionAction.payload),
            });
          }

          // 收集知识库结果，降级 RAG 时可复用
          // Layer 2 检索结果去重：检测连续两次检索是否返回高度重叠的文档
          if (toolCall.name === 'search_knowledge_base' && content) {
            fcKnowledgeBaseResult = content;

            // 检测当前检索结果是否与历史结果高度重叠（防"换关键词查同一批文档"）
            const kbResults: Array<{
              documentId?: string;
              content?: string;
              source?: string;
              metadata?: Record<string, any>;
            }> = Array.isArray(result?.results) ? result.results : [];
            const overlapResult = searchResultDedupTracker.check(
              sessionId || '',
              (toolCall.args?.query as string) || '',
              kbResults,
            );
            if (overlapResult.isHighOverlap) {
              overlapWarning = `【检索去重提示】你上一轮已检索到 ${overlapResult.overlapCount} 篇相同文档（重叠率 ${(overlapResult.overlapRate * 100).toFixed(0)}%），请勿用不同关键词重复检索同一批内容。请直接基于已有信息回答用户问题。`;
              logger.info(
                'FC模式：检索结果去重检测到高度重叠，追加警告到 ToolMessage',
                {
                  module: 'PromptService',
                  toolName: toolCall.name,
                  overlapRate: Number(overlapResult.overlapRate.toFixed(3)),
                  overlapCount: overlapResult.overlapCount,
                  currentCount: overlapResult.currentCount,
                },
              );
            }
            // 记录本次检索结果指纹，供后续轮次比对
            searchResultDedupTracker.record(
              sessionId || '',
              (toolCall.args?.query as string) || '',
              kbResults,
            );
            // benchmark 评测采集：跨轮聚合本题全部命中（文档 ID 去重、上下文按内容去重）
            for (const r of kbResults) {
              if (r.documentId) fcRetrievedDocIds.add(r.documentId);
              const ctx = typeof r.content === 'string' ? r.content.trim() : '';
              if (ctx && !fcSeenContexts.has(ctx)) {
                fcSeenContexts.add(ctx);
                fcRetrievedContexts.push(ctx);
              }
            }
            // ==================== 引用编号统一（FC 主路径可验证生成） ====================
            // 正文参考资料与末尾「引用编号对照表」必须共用同一套【文档 N】编号：
            // 此前正文块由 formatToolResult → buildContextFromResults 按文档分组、
            // 每轮从 1 重新编号，而对照表按片段内容去重、跨轮累计编号，两套体系
            // 在同一条 ToolMessage 里并存，模型标注的编号会指向另一篇文档（张冠李戴），
            // 或因编号不存在被 resolveCitations 剔除（前端表现为角标缺失）。
            // 修复口径：正文块也由 buildContextWithSources 产出，并通过
            // startDocIndex + knownDocIndex 把编号提升为跨轮全局唯一，
            // sources 直接作为对照表数据源 —— 两侧天然同源，不可能再错位。
            // 加 res 判定：headless 非流式路径（bench 评测）不覆盖，保证评测基线行为不漂移
            if (res && kbResults.length > 0) {
              const built = buildContextWithSources(
                kbResults.map((r) => ({
                  content: r.content || '',
                  metadata: r.metadata || {},
                })),
                {
                  startDocIndex: fcDocSources.length + 1,
                  knownDocIndex: fcDocIndexByKey,
                  startImageIndex: fcImageSources.length + 1,
                  knownImageIndex: fcImageIndexByKey,
                },
              );
              kbContextOverride = built.context;
              fcDocSources.push(...built.sources);
              fcImageSources.push(...built.imageSources);
            }
          }

          // 收集多模态资产（图片/图表/思维导图/文件卡片），流式输出时注入前端
          collectToolAssets(toolCall.name, result);
        }

        // 构造最终 content：如果有检索重叠警告，追加到结果末尾提示模型
        let finalContent = success
          ? (kbContextOverride ??
            formatToolResult(toolCall.name, content, getCurrentModelId()))
          : content;
        if (overlapWarning) {
          finalContent = `${finalContent}\n\n${overlapWarning}`;
        }
        // 引用编号对照 + 标注规则（FC 主路径可验证生成）：
        // 工具结果是多轮动态到达的，没有统一参考资料块，因此在每轮检索的 ToolMessage 末尾
        // 追加全量【文档 N】[EN] ↔ 片段对照（fcDocSources 按 chunk 编号、编号跨轮全局唯一，
        // 与正文参考资料块严格同源），模型生成最终回答时按对照表用 [EN] 标注来源，
        // 流结束后 resolveCitations 归一化为【文档 N】并解析。chunk 级编号让模型能精确标注
        // "依据的是文档中哪一段"，前端引用定位随之精确到块；逐条型条目额外标注
        // 「清单第 K 条」（entryNo），让模型能把用户问的"第 K 条"与条目对应起来。
        // 对照表片段截断为 120 字（完整内容已在工具结果原文里，此处仅供编号定位）。
        // 加 res 判定：headless 非流式路径（bench 评测）不注入，保证评测基线行为不因本功能漂移
        if (
          toolCall.name === 'search_knowledge_base' &&
          success &&
          fcDocSources.length > 0 &&
          res
        ) {
          const citationGuide = fcDocSources
            .map((s) => {
              const entryLabel =
                s.entryNo !== undefined ? `｜清单第 ${s.entryNo} 条` : '';
              return `【文档 ${s.index}】[E${s.index}]${entryLabel} ${s.title}：${s.snippet}`;
            })
            .join('\n');
          finalContent += `\n\n=== 引用编号对照（当前已检索到的全部片段） ===\n${citationGuide}\n=== 回答规则：最终回答中每个依据句/段落末尾用 [EN] 标注来源（如 [E3]，多个来源写 [E3][E5]；N 必须来自上述对照表，不得编造）。清单类问题应为每条被引用的条目分别标注 ===${CITATION_MAP_INSTRUCTION}`;
        }

        messages.push(
          new ToolMessage({
            content: finalContent,
            tool_call_id: toolCallId,
            name: toolCall.name,
          }),
        );
      }

      logger.info('FC模式：本轮工具调用完成，继续下一轮模型调用', {
        module: 'PromptService',
        iteration: iteration + 1,
        totalToolCallsSoFar: toolCallsMade.length,
        messagesLength: messages.length,
      });

      // 无进展计数器：本轮有成功 → 重置；本轮全失败 → 累加
      if (iterationHadProgress) {
        noProgressCount = 0;
      } else {
        noProgressCount++;
      }
    } else {
      // 检测模型输出疑似工具调用意图的文本（如"调用 search_web"）
      // 策略：只检测"明确说要调用工具但没调"的情况，不检测"描述已有结果"的情况
      const textContent =
        typeof aiMessage.content === 'string' ? aiMessage.content : '';
      const toolNamePattern = getAvailableToolNames().join('|');

      // 第一类：模型明确说要调用某个工具但没实际调用（始终检测）
      // 例如："调用 search_web 工具"、"使用 generate_image 来生成"
      const explicitIntent = toolNamePattern
        ? new RegExp(
            `(?:调用|使用|执行|运行)\\s*(?:工具)?\\s*(?:${toolNamePattern})`,
            'i',
          ).test(textContent)
        : false;

      // ==================== 防嘴炮·防线 2：宽松正则 + 复用意图检测 ====================
      // 第二类：模型表达了工具意图但没实际调用（仅在未执行过任何工具时检测）
      // 注意：如果已经执行过工具，LLM 回复中自然会包含"图片"等词汇，这是对结果的描述，不应误判
      const alreadyUsedTools = toolCallsMade.length > 0;
      // 反问保护：如果 AI 回复以问号结尾（"你想生成什么样的图片？"），说明它在向用户索取信息
      // 这种情况不算嘴炮，应放行让前端展示给用户
      const isAskingUser = /[?？]\s*$/.test(textContent.trim());
      // 复用 detectToolIntent（防线 1 同款逻辑），保证两处判断口径一致
      // P1：只有本轮确实期望工具产出时，才启用嘴炮检测。
      // "解释刚刚生成的图片"这类 explain 请求，模型回答里出现"图片/生成"
      // 是对已有内容的描述，不应被当成嘴炮而强制重试（生产案例 2026-12-07）。
      const expectsToolUse = requestDecision
        ? requestDecision.expectsToolUse
        : true;
      const aiTextIntent =
        expectsToolUse && !alreadyUsedTools && !isAskingUser
          ? detectToolIntent(textContent)
          : null;
      // 兜底正则：捕捉 detectToolIntent 漏掉的"自我宣言"模式
      // 这些是 LLM"嘴炮"的典型话术，覆盖 90% 中文 LLM 行为
      const selfDeclarationPattern =
        expectsToolUse &&
        !alreadyUsedTools &&
        !isAskingUser &&
        // 1. "我(来|会|将|马上|这就|这便|稍等)... 生成/画/创建/做"
        (/(?:我(?:来|会|将|马上|这就|这便|稍等|帮你|给你|为你|来给你|来帮你)).{0,30}(?:生成|画|绘制|创建|制作|做|输出|展示|展现|设计|准备)/i.test(
          textContent,
        ) ||
          // 2. "让我... 先/来 + 调用/试试/帮你/给你"
          /(?:让我|请允许我|稍等).{0,15}(?:先|来|帮你|给你|尝试|试试|调用)/i.test(
            textContent,
          ) ||
          // 3. "下面(是|为你|给你)..."、"接下来(我会)..."、"现在(开始)..."（嘴炮但还没动）
          /(?:下面|接下来|现在|马上).{0,10}(?:是|为|给|开始|就).{0,20}(?:生成|创建|制作|画|绘制|展示|输出|演示)/i.test(
            textContent,
          ) ||
          // 4. "需要/可以... 工具/调用 + 帮你..."
          /(?:需要|可以|能够).{0,10}(?:调用|使用).{0,10}(?:工具|功能|api|插件)/i.test(
            textContent,
          ) ||
          // 5. 英文兜底
          /\b(?:i(?:'ll| will| am going to| can| shall)|let me|i'm going to)\b.{0,30}(?:generate|create|make|draw|design|build|use.{0,5}tool|call.{0,5}function)/i.test(
            textContent,
          ));
      const implicitIntent =
        (aiTextIntent?.shouldForce ?? false) || selfDeclarationPattern;

      const suspectedIntent = explicitIntent || implicitIntent;

      if (
        !greetingRound &&
        suspectedIntent &&
        iteration < MAX_TOOL_ITERATIONS - 1
      ) {
        logger.info('FC模式：检测到疑似工具调用意图文本，添加提示重试', {
          module: 'PromptService',
          textPreview: textContent.substring(0, 200),
        });
        messages.push(aiMessage);
        messages.push(
          new HumanMessage({
            content:
              '请直接使用工具调用功能来执行上述操作，而不是用文字描述。如果你需要调用工具，请使用正确的工具调用格式。',
          }),
        );
        continue; // 继续下一轮迭代
      }

      // ==================== 防嘴炮·防线 3：三层架构（Layer1 正则预筛 -> Layer2 LLM产物判断 -> Layer3 通用Judge兜底） ====================
      // 如果前两道防线都没命中，但模型既没调用工具又输出了较长内容（>30 字符）
      // 且当前对话开头还没动过任何工具，可能是被前面正则漏掉的嘴炮形式。
      // isAskingUser 时跳过：反问句几乎不会是嘴炮，省一次 LLM 调用
      const shouldRunJudge =
        !alreadyUsedTools &&
        !isAskingUser &&
        textContent.length > 30 &&
        iteration < MAX_TOOL_ITERATIONS - 1;
      if (shouldRunJudge) {
        // 检查是否已被取消，避免在用户中断后还跑 judge
        if (isCancelled && isCancelled()) {
          logger.info('FC模式：防线3跳过（已取消）', {
            module: 'PromptService',
          });
        } else {
          const judgeResult = await detectMouthCannonLayer3(
            promptText || '',
            textContent,
            intentDetection,
            abortController,
          );
          if (judgeResult.isMouthCannon) {
            logger.warn('FC模式：LLM-as-Judge 判定为嘴炮，强制重试', {
              module: 'PromptService',
              judgeReason: judgeResult.reason,
              textPreview: textContent.substring(0, 200),
            });
            messages.push(aiMessage);
            messages.push(
              new HumanMessage({
                content: `用户的请求需要你实际调用工具来完成（${judgeResult.reason}）。请立即使用 function calling 调用对应的工具，不要再用文字描述要做什么。`,
              }),
            );
            continue; // 继续下一轮迭代
          }
        }
      }
      // 检测模型输出了原始工具调用格式（如 DeepSeek 的 DSML 标签）
      // 这说明模型的 function calling 失败了，需要重试
      const hasRawToolCallFormat = containsRawToolCallFormat(textContent);
      if (hasRawToolCallFormat && iteration < MAX_TOOL_ITERATIONS - 1) {
        logger.warn(
          'FC模式：检测到原始工具调用格式文本，function calling 可能失败，添加提示重试',
          {
            module: 'PromptService',
            textPreview: textContent.substring(0, 300),
          },
        );
        // 不推送原始格式文本，直接要求重试
        messages.push(
          new HumanMessage({
            content:
              '你上一次的回复包含了工具调用的原始格式文本，这不是正确的工具调用方式。请使用工具调用功能（function calling）来执行操作，或者直接用自然语言回答用户问题。不要输出任何工具调用格式的文本。',
          }),
        );
        continue; // 继续下一轮迭代
      }

      logger.info('FC模式：获得最终回答，切换流式输出', {
        module: 'PromptService',
        toolCallCount: toolCallsMade.length,
      });

      // 流式输出阶段不再需要心跳，停止定时器
      stopHeartbeat(heartbeatTimer);

      const fcStartTime = Date.now();

      if (res) {
        const ragMetadata = {
          usedKnowledgeBase,
          usedWebSearch,
          usedWeather,
          usedCalculate,
          contextCount: toolCallsMade.filter(
            (tc) => tc.name === 'search_knowledge_base',
          ).length,
          webSearchCount: toolCallsMade.filter((tc) => tc.name === 'search_web')
            .length,
          weatherCount: toolCallsMade.filter((tc) => tc.name === 'get_weather')
            .length,
          calculateCount: toolCallsMade.filter((tc) => tc.name === 'calculate')
            .length,
          toolCalls: toolCallsMade.map((tc) => tc.name),
        };
        // 声明提升到 try 之外：AbortError catch 需要读取已流出的部分文本落库
        //（断开 ≠ 丢成果：流式中途断开时部分回复也要进入历史记录）
        let fcFullResponse = '';
        // 流式异常回退时丢弃交付计划的交代文本（改进 2）：
        // fallback 路径的发送与落库基于 aiMessage.content 重构的 fallbackContent，
        // 不走 fcFullResponse，需要单独携带该说明；catch 作用域可见所以提升到 try 外
        let deliveryPlansFallbackNote = '';
        try {
          // 先发送 metadata 和 session_action 事件
          sendMetadata(res, ragMetadata);
          if (sessionAction) {
            sendSessionAction(res, sessionAction);
          }

          // 交付契约：补齐决策要求、但模型漏调的资产
          //（图片可从原话确定性补执行；图表/导图无法凭空造数据，明确标记失败，不静默）
          await completeMissingAssetDeliverables(requestDecision);

          // 在 LLM 回答之前，直接注入工具生成的图片和思维导图
          // 这样无论 LLM 如何回答，用户都能看到可视化内容
          // 资产发送游标：记录已发送位置，DSML 轮次循环中每轮只发送增量部分
          const assetCursor = { images: 0, mindmaps: 0, charts: 0, cards: 0 };
          // 把收集数组中的新增资产发送给客户端（图片/思维导图/图表注入正文，文件卡片走独立 SSE 事件），
          // 返回注入正文的文本（用于计入 fcFullResponse）
          const emitNewAssets = (): string => {
            let injected = '';
            if (assetCursor.images < collectedImages.length) {
              const imageContent = collectedImages
                .slice(assetCursor.images)
                .map((img, i) => {
                  const idx = assetCursor.images + i;
                  return `![${img.alt}${collectedImages.length > 1 ? ` ${idx + 1}` : ''}](${img.url})`;
                })
                .join('\n');
              sendContent(res, imageContent + '\n\n');
              process.stdout.write(imageContent + '\n\n');
              injected += imageContent + '\n\n';
              assetCursor.images = collectedImages.length;
            }
            if (assetCursor.mindmaps < collectedMindmaps.length) {
              for (const mm of collectedMindmaps.slice(assetCursor.mindmaps)) {
                const mermaidContent =
                  '```mermaid\n' + mm.mermaidCode + '\n```\n\n';
                sendContent(res, mermaidContent);
                process.stdout.write(mermaidContent);
                injected += mermaidContent;
              }
              assetCursor.mindmaps = collectedMindmaps.length;
            }
            if (assetCursor.charts < collectedChartOptions.length) {
              for (const ch of collectedChartOptions.slice(
                assetCursor.charts,
              )) {
                const optionJson = JSON.stringify(ch.option, null, 2);
                const chartContent = '```echarts\n' + optionJson + '\n```\n\n';
                sendContent(res, chartContent);
                process.stdout.write(chartContent);
                injected += chartContent;
              }
              assetCursor.charts = collectedChartOptions.length;
            }
            // 推送文件卡片：通过独立 SSE 事件，不污染正文
            if (assetCursor.cards < collectedFileCards.length) {
              for (const card of collectedFileCards.slice(assetCursor.cards)) {
                sendFileCard(res, card);
              }
              assetCursor.cards = collectedFileCards.length;
            }
            return injected;
          };

          // 首轮发送工具调用循环阶段已收集的全部资产
          fcFullResponse = emitNewAssets();

          // ==================== 流式输出 + DSML 抑制/解析执行轮次循环 ====================
          // 模型可能在最终流式阶段把 DSML 文本格式工具调用（如 generate_document）写在 content 里。
          // 轮次策略：字符级整块抑制（标签绝不透出给用户）→ 解析捕获块 → 真实执行工具 →
          // 发送新增资产（文件卡片/图表等）→ 把结果摘要追加到 messages 让模型续写。
          // 上限 MAX_DSML_STREAM_ROUNDS 轮，配合调用去重防止无限循环。
          const MAX_DSML_STREAM_ROUNDS = 3;
          // 精确去重：name:JSON(args)，防止同一调用在多轮间重复执行
          const dsmlSeenCalls = new Set<string>();
          let chunkCount = 0;
          let dsmlStreamCancelled = false;

          for (
            let streamRound = 1;
            streamRound <= MAX_DSML_STREAM_ROUNDS;
            streamRound++
          ) {
            const stream = await llm.stream(messages, {
              signal: abortController?.signal,
            });
            const suppressor = new StreamingDsmlSuppressor();
            let inThinkBlock = false;
            let imageMarkdownBuffer = ''; // 缓冲可能跨 chunk 的图片 Markdown，闭合后统一剥离
            // 仅当服务端注入过图片时，才剥离 LLM 重复输出的图片，避免误删 AI 主动引用的合法图片
            const hasInjectedImages = collectedImages.length > 0;

            // 安全文本输出：在抑制之上叠加图片 Markdown 剥离（剥离需跨 chunk 缓冲）
            const emitSafeText = (text: string): void => {
              if (!hasInjectedImages) {
                fcFullResponse += text;
                sendContent(res, text);
                process.stdout.write(text);
                return;
              }
              // 图片 Markdown 可能跨 chunk，遇到未闭合的 `![` 时先缓冲，等闭合再剥离。
              imageMarkdownBuffer += text;
              const lastOpen = imageMarkdownBuffer.lastIndexOf('![');
              const hasUnclosedImage =
                lastOpen !== -1 &&
                imageMarkdownBuffer.indexOf(')', lastOpen) === -1;
              if (hasUnclosedImage && imageMarkdownBuffer.length < 2000) return;
              const cleaned = stripMarkdownImages(imageMarkdownBuffer);
              imageMarkdownBuffer = '';
              if (cleaned) {
                fcFullResponse += cleaned;
                sendContent(res, cleaned);
                process.stdout.write(cleaned);
              }
            };

            for await (const chunk of stream) {
              if (isCancelled && isCancelled()) {
                logger.info('FC模式流式：检测到取消信号，停止生成', {
                  module: 'PromptService',
                });
                dsmlStreamCancelled = true;
                break;
              }
              chunkCount++;
              const filtered = filterThinkTags(
                chunk.content?.toString() || '',
                inThinkBlock,
              );
              inThinkBlock = filtered.inThinkBlock;
              if (!filtered.text) continue;
              // 抑制器返回可安全输出的文本；DSML 标签/块被整块吞入捕获区，绝不透出
              const safeText = suppressor.push(filtered.text);
              if (safeText) emitSafeText(safeText);
            }
            // 残留处理：抑制器内未吐出的安全文本 + 跨 chunk 图片缓冲残留
            const tailSafe = suppressor.flush();
            if (tailSafe && !dsmlStreamCancelled) emitSafeText(tailSafe);
            if (hasInjectedImages && imageMarkdownBuffer) {
              const cleaned = stripMarkdownImages(imageMarkdownBuffer);
              imageMarkdownBuffer = '';
              if (cleaned) {
                fcFullResponse += cleaned;
                sendContent(res, cleaned);
                process.stdout.write(cleaned);
              }
            }
            if (dsmlStreamCancelled) break;

            // ==================== DSML 捕获块：解析 → 去重 → 真实执行 → 续写 ====================
            const captured = suppressor.getCaptured();
            const dsmlCalls = captured
              ? parseDSMLToolCalls(captured, getAvailableToolNames())
              : [];
            const freshCalls = dsmlCalls.filter((call) => {
              const key = `${call.name}:${JSON.stringify(call.args ?? {})}`;
              if (dsmlSeenCalls.has(key)) return false;
              dsmlSeenCalls.add(key);
              return true;
            });
            if (freshCalls.length === 0) break;

            logger.warn(
              'FC模式流式：检测到 DSML 文本格式工具调用，整块抑制并真实执行',
              {
                module: 'PromptService',
                streamRound,
                tools: freshCalls.map((c) => c.name),
                capturedLength: captured.length,
              },
            );

            // 并行执行 DSML 解析出的工具调用（与 invoke 循环同一执行入口）
            const resultSummaries: string[] = [];
            await Promise.all(
              freshCalls.map(async (call) => {
                // 副作用默认拒绝同样覆盖 DSML 文本补执行路径，避免绕过主循环的策略检查
                if (isSideEffectDenied(requestDecision, call.name)) {
                  logger.warn(
                    'FC模式流式：副作用工具未经用户明确授权，已拒绝执行',
                    {
                      module: 'PromptService',
                      toolName: call.name,
                      allowedSideEffects: requestDecision
                        ? [...requestDecision.allowedSideEffectTools]
                        : [],
                    },
                  );
                  sendToolStatus(res, call.name, 'done', { error: true });
                  resultSummaries.push(
                    `- ${call.name}：系统拒绝（外部副作用未经用户明确授权）`,
                  );
                  return;
                }
                sendToolStatus(res, call.name, 'executing');
                try {
                  const result = await executeTool(call.name, call.args, {
                    userId,
                    sessionId,
                    res,
                    imageModel,
                    originalQuery: promptText,
                    docIntents,
                    diskActions,
                    workflowCards,
                    autoOpenDisk,
                    // 两阶段交付：流式阶段的 send_notification 同样只登记，
                    // 与 FC 循环共用同一收集器，由循环收口统一发送
                    deliveryPlans,
                    turnId: effectiveTurnId,
                    source: 'dsml-stream',
                  });
                  const resultStr =
                    typeof result === 'string'
                      ? result
                      : JSON.stringify(result);
                  collectToolAssets(call.name, result);
                  toolCallsMade.push({ name: call.name, args: call.args });
                  sendToolStatus(res, call.name, 'done');
                  logger.info('FC模式流式：DSML 工具执行成功', {
                    module: 'PromptService',
                    toolName: call.name,
                    resultLength: resultStr.length,
                  });
                  // 截断防续写 prompt 爆炸（文档类结果很长，摘要足够模型续写）
                  resultSummaries.push(
                    `- ${call.name}：${resultStr.slice(0, 500)}`,
                  );
                } catch (toolError: any) {
                  logger.error('FC模式流式：DSML 工具执行失败', {
                    module: 'PromptService',
                    toolName: call.name,
                    error: toolError.message,
                  });
                  sendToolStatus(res, call.name, 'done', { error: true });
                  resultSummaries.push(
                    `- ${call.name}：执行失败（${toolError.message}）`,
                  );
                }
              }),
            );

            // 把本轮新产生的资产发送给客户端（正文注入 + 文件卡片事件）
            fcFullResponse += emitNewAssets();

            // 结果摘要必须无条件入列（含最后一轮）：审核重写用的正是这份 messages，
            // 若最后一轮跳过入列，重写模型拿不到工具结果，只能产出"我来帮您完成"
            // 式空话（生产案例 2026-10-12 12:09，answerLength=57）
            messages.push(
              new AIMessage({
                content: '（工具调用已由系统解析并执行完成，结果见下方）',
              }),
            );
            messages.push(
              new HumanMessage({
                content:
                  '你上一条回复中的工具调用已由系统实际执行完成，结果如下：\n' +
                  resultSummaries.join('\n') +
                  '\n请基于上述结果继续完成对用户问题的回答。直接输出正文内容，不要再输出任何工具调用格式的文本。',
              }),
            );

            // 最后一轮只跳过续写流（省一次模型调用），结果摘要已在上方入列
            if (streamRound >= MAX_DSML_STREAM_ROUNDS) break;
          }

          // ==================== AI 输出自检（方案 C：草稿态显示） ====================
          // 必须在延迟文档落盘之前执行：重写可能整体替换 fcFullResponse，
          // 文档正文只有取重写后的最终文本才能与用户看到的回答一致——
          // 否则审核改写后 PDF 内容还是重写前的空话（生产案例 2026-10-12 12:09）。
          // 引用解析、用量记录（assistantMessage 即落库文本）同样基于最终文本。
          const reviewOutcome = await runOutputReviewPipeline({
            llm,
            messages,
            res,
            question: promptText || '',
            answer: fcFullResponse,
            contexts:
              fcRetrievedContexts.length > 0 ? fcRetrievedContexts : undefined,
            isCancelled,
            abortSignal: abortController?.signal,
            stripImages: collectedImages.length > 0,
            salvageAssets: salvageAssetsFromResidue,
          });
          fcFullResponse = reviewOutcome.finalText;

          // ==================== 交付契约：文档类交付不依赖模型是否调工具 ====================
          // 请求决策已判定本轮要产出文档（create:document）。generate_document 的延迟落盘
          // 设计里，"登记导出意图"原本只能由模型主动调用工具完成；但不支持 tool_choice 的
          // 模型可能一路搜索、画图，始终不登记，最终用户只拿到一段文字
          // （生产案例 2026-12-07：要 PDF 却只出图片）。
          // 文档的本质是"把已生成正文落成文件"：正文由模型回答提供，文件由系统保证产出。
          // 因此这里按请求决策补登记意图，复用下方延迟落盘 + 文件卡片 + 失败回执管线，
          // 不额外增加模型轮次，也不依赖模型是否记得调工具。
          if (
            docIntents.length === 0 &&
            (requestDecision?.deliverableTools.includes('generate_document') ??
              false) &&
            !toolCallsMade.some((m) => m.name === 'generate_document') &&
            !(requestDecision?.needsClarification ?? false) &&
            // 澄清追问通常很短；而 FAQ 类文档正文本身可能以问号结尾。
            // 因此只在"较短且以问号结尾"时才判定为追问，避免漏掉真实文档。
            !(
              /[?？]\s*$/.test(fcFullResponse.trim()) &&
              fcFullResponse.trim().length < 120
            ) &&
            fcFullResponse.trim().length >= 40
          ) {
            const format = detectRequestedDocumentFormat(promptText || '');
            const title = extractDocumentTitle(
              fcFullResponse,
              promptText || '',
            );
            docIntents.push({ title, format });
            logger.info('交付契约：模型未登记文档意图，系统按请求决策补登记', {
              module: 'PromptService',
              title,
              format,
              source: requestDecision?.source,
            });
          }

          // ==================== 延迟文档落盘（P1：正文与格式分离） ====================
          // 模型调用 generate_document 时只给了 title + format（没给 content），意图登记在
          // docIntents 里。此时 fcFullResponse 已是输出自检（含重写）后的最终文本，用它作为
          // 文档正文落盘，并推送文件卡片。这样大 payload 不再经过工具参数，既快又不会被
          // 中转站截断，且审核重写不会造成"回答与 PDF 内容不一致"。
          if (docIntents.length > 0) {
            // 取消守卫：客户端已断开时 fcFullResponse 只剩部分正文（甚至只有资产块），
            // 此时落盘会生成半截文档入库（生产案例 2026-11-19 取消路径成果保全审查发现）。
            // 文档意图保留在 docIntents 中被丢弃（splice 在 else 分支），绝不半截入库
            if (dsmlStreamCancelled || (isCancelled && isCancelled())) {
              logger.warn(
                '延迟文档：客户端已断开，放弃落盘（避免半截文档入库）',
                {
                  module: 'PromptService',
                  intentCount: docIntents.length,
                  titles: docIntents.map((i) => i.title),
                },
              );
              docIntents.length = 0;
            } else {
              // 文档正文来源（结构化解法）：模型用 <!--doc-body--> 包裹的区间才是正文，
              // 标记外的聊天说明、服务端注入的资产块天然被排除在外。
              // 模型未遵守标记时回退到旧启发式（整段回复 + 按 URL 剔除系统资产），
              // 保证兼容性；两条路径最后都过 buildDocumentBody 二次清洗。
              const explicitBody = extractDocumentBody(fcFullResponse);
              const systemImageUrls = new Set(
                collectedImages.map((img) => img.url),
              );
              let docBody = buildDocumentBody(
                explicitBody ?? fcFullResponse,
                systemImageUrls,
              );
              // 标记区间清洗后为空（如模型把资产块全放进了标记内）时回退全文，
              // 避免明明有正文却误报"正文为空"而推送失败卡片
              if (!docBody && explicitBody) {
                docBody = buildDocumentBody(fcFullResponse, systemImageUrls);
              }
              // 失败回执统一出口：延迟落盘的所有失败路径（正文为空/生成失败/异常）
              // 都经此推送 document_failed SSE 事件——模型已回复完毕，这是告知
              // 用户的唯一通道（否则用户只看到"说好的文件"凭空消失）
              const notifyDocFailure = (
                intent: { title: string; format: string },
                reason: string,
              ): void => {
                sendDocumentFailed(res, {
                  filename: intent.title,
                  format: intent.format,
                  reason,
                });
                // 同一条失败回执登记到请求级收集器：服务端落库 assistant 消息时
                // 一并写入 chat_history.documentFailures，刷新会话后可回看
                documentFailures.push({
                  filename: intent.title,
                  format: intent.format,
                  reason,
                });
              };
              if (!docBody) {
                logger.warn('延迟文档：本轮回复正文为空，放弃落盘', {
                  module: 'PromptService',
                  intentCount: docIntents.length,
                  titles: docIntents.map((i) => i.title),
                });
                for (const intent of docIntents) {
                  notifyDocFailure(intent, '本轮回复正文为空，无法生成文档');
                }
                docIntents.length = 0;
              } else {
                const pendingIntents = docIntents.splice(0, docIntents.length);
                for (const intent of pendingIntents) {
                  try {
                    const docResult = await persistDocument({
                      title: intent.title,
                      content: docBody,
                      format: intent.format,
                      userId,
                      sessionId,
                      watermark: intent.watermark,
                      withToc: intent.withToc,
                    });
                    if (docResult.success && docResult.type === 'document') {
                      collectToolAssets('generate_document', docResult);
                      // 立即推送：文件卡片走独立 SSE 事件，不污染正文
                      fcFullResponse += emitNewAssets();
                      logger.info('延迟文档生成成功', {
                        module: 'PromptService',
                        title: intent.title,
                        format: intent.format,
                        contentLength: docBody.length,
                        sizeBytes: docResult.sizeBytes,
                        key: docResult.key,
                      });
                    } else {
                      logger.warn('延迟文档生成失败', {
                        module: 'PromptService',
                        title: intent.title,
                        format: intent.format,
                        message: docResult.message,
                      });
                      notifyDocFailure(intent, docResult.message);
                    }
                  } catch (docError) {
                    // 单个文档失败不影响其它文档与整体响应
                    const reason =
                      docError instanceof Error
                        ? docError.message
                        : String(docError);
                    logger.error('延迟文档生成异常', {
                      module: 'PromptService',
                      title: intent.title,
                      format: intent.format,
                      error: reason,
                    });
                    notifyDocFailure(intent, reason);
                  }
                }
              }
            }
          }

          // ==================== 两阶段交付：循环收口统一发送 ====================
          // 位置约束：必须在延迟文档落盘之后（交付计划可能引用本轮生成的
          // fc://document/{key} 附件，先落盘才有产物可解析）；
          // 必须在 DSML 轮次循环结束之后（流式阶段也可能登记计划）。
          fcFullResponse += await finalizeDeliveryPlans(
            Boolean(dsmlStreamCancelled || (isCancelled && isCancelled())),
          );

          // 保存本轮生成的资产 URL 到跨轮次缓存，下一轮对话可直接引用
          // （放在轮次循环之后，覆盖 DSML 解析执行新产生的资产）
          // 用 fire-and-forget：缓存写入失败不应阻塞 LLM 流式响应（业务核心路径）
          // L1 内存写是同步完成的，仅 L2 Redis 写为异步；最坏情况 Redis 失败也只丢 L2，L1 已生效
          saveSessionAssets(
            sessionId,
            collectedImages,
            collectedChartOptions,
            collectedMindmaps,
            collectedFileCards,
          ).catch((e) =>
            logger.warn('saveSessionAssets 失败（已忽略）', {
              module: 'PromptService',
              err: e?.message || String(e),
            }),
          );

          logger.info('FC模式流式响应完成', {
            module: 'PromptService',
            chunkCount,
            fcFullResponseLength: fcFullResponse.length,
            estimatedOutputTokens: estimateTokens(fcFullResponse),
          });

          // ==================== 引用解析（可验证生成，FC 主路径） ====================
          // 与 RAG 注入路径同构：从完整回答提取（【文档 X】）→ 映射 fcDocSources → 一次性推送。
          // 必须在 res.end() 之前：res.writableEnded 后 sendCitations 会静默丢弃
          let fcCitations: Array<{
            ref: number;
            documentId: string;
            title: string;
            snippet: string;
          }> = [];
          // plan 3.7 计费/落库分参：fcCleanText（剥协议块）落库历史消息；
          // 计费（outputTokens）仍用 fcFullResponse 原始累积（协议块是模型
          // 真实消耗，与供应商账单对齐）。fcDocSources 为空时无 resolve 调用，
          // 落库走前端 sanitizeMessageContent 兜底（协议块在渲染时剥除）
          let fcCleanText = fcFullResponse;
          if (fcDocSources.length > 0 || fcImageSources.length > 0) {
            const resolvedCitations = resolveCitations(
              fcFullResponse,
              fcDocSources,
              fcImageSources,
            );
            fcCleanText = resolvedCitations.cleanText;
            if (resolvedCitations.invalidRefs.length > 0) {
              logger.warn(
                'FC模式：模型输出了参考资料中不存在的文档编号，已剔除',
                {
                  module: 'PromptService',
                  invalidRefs: resolvedCitations.invalidRefs,
                },
              );
            }
            if (resolvedCitations.citations.length > 0) {
              fcCitations = resolvedCitations.citations;
              sendCitations(res, fcCitations);
            }
          }
          res.end();

          // 记录 token 用量
          if (onUsageComplete) {
            reportUsage({
              userId: userId || 'default',
              sessionId,
              modelId: getCurrentModelId(),
              inputTokens: estimateTokensFromMessages(messages),
              outputTokens: estimateTokens(fcFullResponse),
              historyCount: recentHistory.length,
              usedKnowledgeBase,
              imageCount: images?.length || 0,
              responseTimeMs: Date.now() - fcStartTime,
              userMessage: promptText || '',
              // 落库用 cleanText（协议块不进历史消息）；outputTokens 仍按原始累积计费
              assistantMessage: fcCleanText,
              retrievedDocumentIds: [...fcRetrievedDocIds],
              retrievedContexts: fcRetrievedContexts,
              citations: fcCitations,
              diskActions: diskActions.length > 0 ? diskActions : undefined,
              // 工作流卡片 / 文档失败回执随服务端落库（前端不再补写 assistant 消息）
              workflowCards:
                workflowCards.length > 0 ? workflowCards : undefined,
              documentFailures:
                documentFailures.length > 0 ? documentFailures : undefined,
              // 本轮生成的文件卡片随消息归属落库，刷新历史后精确贴回本条消息
              fileCards:
                collectedFileCards.length > 0 ? collectedFileCards : undefined,
            });
          }
        } catch (streamError: any) {
          if (
            streamError.name === 'AbortError' ||
            streamError.code === 'ABORT_ERR'
          ) {
            logger.info('FC模式流式：LLM推理已被中断', {
              module: 'PromptService',
            });
            if (!res.writableEnded) res.end();
            // 已登记未发送的交付计划直接丢弃：中断路径不走循环收口，
            // 计划若不显式清理会静默消失（模型已告知用户"已登记"，邮件却永不到达）。
            // 按宁可不发原则丢弃——附件 Workspace 状态在中断路径上不可信
            if (deliveryPlans.length > 0) {
              logger.warn('流式中断：丢弃未发送的交付计划（宁可不发）', {
                module: 'PromptService',
                count: deliveryPlans.length,
                dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
              });
              // 交付失败交代：中断路径已流出的部分回复会经下方落库进历史记录，
              // 追加一句说明让用户回来后知道"邮件没发出去，可要求重发"，
              // 而不是被模型的"已登记"误导（改进 2，2026-11-19 评审）
              for (const p of deliveryPlans) {
                void clearPendingPlan(p.dedupeKey);
              }
              const dropNote = `\n\n⚠️ 你要求的${deliveryPlans.map((p) => p.channel).join('/')}交付因会话中断未发送。如仍需要，请回到会话后告诉我重新发送。`;
              fcFullResponse += dropNote;
              if (!res.writableEnded) sendContent(res, dropNote);
              deliveryPlans.length = 0;
            }
            // 断开时已流出的部分文本不丢弃：落库 + 资产入缓存，保证历史记录
            // 完整（与取消路径成果保全同族：断开 ≠ 丢成果）
            try {
              await saveSessionAssets(
                sessionId,
                collectedImages,
                collectedChartOptions,
                collectedMindmaps,
                collectedFileCards,
              );
            } catch {
              /* 缓存失败不影响退出 */
            }
            if (fcFullResponse.trim() && onUsageComplete) {
              reportUsage({
                userId: userId || 'default',
                sessionId,
                modelId: currentModelId,
                inputTokens: estimateTokensFromMessages(messages),
                outputTokens: estimateTokens(fcFullResponse),
                historyCount: recentHistory.length,
                usedKnowledgeBase,
                imageCount: images?.length || 0,
                responseTimeMs: Date.now() - fcStartTime,
                userMessage: promptText || '',
                assistantMessage: fcFullResponse,
                retrievedDocumentIds: [...fcRetrievedDocIds],
                retrievedContexts: fcRetrievedContexts,
                fileCards:
                  collectedFileCards.length > 0
                    ? collectedFileCards
                    : undefined,
              });
              logger.info('FC模式流式：中断后已落库已流出的部分回复', {
                module: 'PromptService',
                sessionId,
                length: fcFullResponse.length,
              });
            }
          } else {
            logger.error('FC模式流式输出失败，回退一次性输出', {
              module: 'PromptService',
              error: streamError.message,
            });
            // fallback 路径不走循环收口：计划同样丢弃（宁可不发原则，理由同中断路径）。
            // 不在 fallback 中执行发送的原因：fallback 本身是异常恢复流程，
            // 再叠加数秒的附件下载+SMTP 发送会放大失败面，且回执无法可靠送达
            if (deliveryPlans.length > 0) {
              logger.warn('流式回退：丢弃未发送的交付计划（宁可不发）', {
                module: 'PromptService',
                count: deliveryPlans.length,
                dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
              });
              // dropNote 同时进 fcFullResponse 与 fallbackContent：
              // 前者保证中断时部分落库可见，后者保证 fallback 发送与落库路径可见
              //（复查 2026-11-19 发现：只写 fcFullResponse 的话 fallback 用户看不到）
              const droppedChannels = deliveryPlans
                .map((p) => p.channel)
                .join('/');
              for (const p of deliveryPlans) {
                void clearPendingPlan(p.dedupeKey);
              }
              const dropNote = `\n\n⚠️ 你要求的${droppedChannels}交付因响应异常未发送。如仍需要，请告诉我重新发送。`;
              fcFullResponse += dropNote;
              if (!res.writableEnded) sendContent(res, dropNote);
              deliveryPlansFallbackNote = dropNote;
              deliveryPlans.length = 0;
            }
            let fallbackContent =
              typeof aiMessage.content === 'string'
                ? aiMessage.content
                : JSON.stringify(aiMessage.content);
            if (deliveryPlansFallbackNote) {
              fallbackContent += deliveryPlansFallbackNote;
            }
            fallbackContent = fallbackContent.replace(
              /<think[\s\S]*?<\/think>/gs,
              '',
            );
            // 整块抑制原始工具调用格式（含标签间的参数正文，如文档全文），而非仅删标签
            fallbackContent =
              suppressRawToolCallBlocks(fallbackContent).safeText;
            // 图片唯一来源是服务端注入，回退路径同样剥离 LLM 输出的图片 Markdown
            if (collectedImages.length > 0) {
              fallbackContent = stripMarkdownImages(fallbackContent);
            }
            if (!res.writableEnded) {
              // fallback 时也需要发送 metadata，否则客户端收不到
              sendMetadata(res, ragMetadata);
              if (sessionAction) {
                sendSessionAction(res, sessionAction);
              }
              sendContent(res, fallbackContent);
              process.stdout.write(fallbackContent);
              // AI 输出自检：fallback 一次性输出同样审核，不通过时重写热替换
              // （sendContentReset 会清掉上方已发的原文，再流式推送修正文本）。
              // 注意：流式阶段 emitNewAssets 已把资产发给前端，但 fallback 文本
              // 来自循环内最后一次 aiMessage、不含资产块——content_reset 后必须
              // 把收集数组重建的资产块经 extraPreservedAssets 原样重发
              const fallbackReview = await runOutputReviewPipeline({
                llm,
                messages,
                res,
                question: promptText || '',
                answer: fallbackContent,
                contexts:
                  fcRetrievedContexts.length > 0
                    ? fcRetrievedContexts
                    : undefined,
                isCancelled,
                abortSignal: abortController?.signal,
                stripImages: collectedImages.length > 0,
                extraPreservedAssets:
                  renderCollectedAssetBlocks({
                    images: collectedImages,
                    chartOptions: collectedChartOptions,
                    mindmaps: collectedMindmaps,
                  }) || undefined,
                salvageAssets: salvageAssetsFromResidue,
              });
              fallbackContent = fallbackReview.finalText;
              // 交付契约：流式异常回退同样不能丢交付物（用户要的是文件，不是一段文字）
              await finalizeDocumentDelivery(fallbackContent);
              // fallback 一次性输出路径同样推送引用（与主流式路径口径一致）
              if (fcDocSources.length > 0 || fcImageSources.length > 0) {
                const resolvedCitations = resolveCitations(
                  fallbackContent,
                  fcDocSources,
                  fcImageSources,
                );
                if (resolvedCitations.citations.length > 0) {
                  sendCitations(res, resolvedCitations.citations);
                }
              }
              res.end();
            }
          }
        }
      } else {
        if (typeof aiMessage.content === 'string') {
          aiMessage.content = aiMessage.content.replace(
            /<think>[\s\S]*?<\/think>/gs,
            '',
          );
          // DSML 原始工具调用块（标签 + 参数正文）整块抑制，不作为最终回答返回给调用方
          aiMessage.content = suppressRawToolCallBlocks(
            aiMessage.content,
          ).safeText;
        }
        // 非流式（headless）路径此前不上报用量；补齐回调以镜像流式分支字段，
        // 供 benchmark runner 在 FC 模式下采集 answer 与检索命中（线上恒走流式分支，行为不受影响）
        if (onUsageComplete) {
          const fcAssistantContent =
            typeof aiMessage.content === 'string' ? aiMessage.content : '';
          reportUsage({
            userId: userId || 'default',
            sessionId,
            modelId: getCurrentModelId(),
            inputTokens: estimateTokensFromMessages(messages),
            outputTokens: estimateTokens(fcAssistantContent),
            historyCount: recentHistory.length,
            usedKnowledgeBase,
            imageCount: images?.length || 0,
            responseTimeMs: Date.now() - fcStartTime,
            userMessage: promptText || '',
            assistantMessage: fcAssistantContent,
            retrievedDocumentIds: [...fcRetrievedDocIds],
            retrievedContexts: fcRetrievedContexts,
            diskActions: diskActions.length > 0 ? diskActions : undefined,
            // 工作流卡片 / 文档失败回执随服务端落库（前端不再补写 assistant 消息）
            workflowCards: workflowCards.length > 0 ? workflowCards : undefined,
            documentFailures:
              documentFailures.length > 0 ? documentFailures : undefined,
            fileCards:
              collectedFileCards.length > 0 ? collectedFileCards : undefined,
          });
        }
        return aiMessage;
      }
      return;
    }
  }

  if (stoppedByNoProgress) {
    logger.warn('FC模式：无进展检测退出，强制生成最终回答', {
      module: 'PromptService',
      iterations: toolCallsMade.length,
      toolCalls: toolCallsMade.map((tc) => tc.name),
    });
  } else {
    logger.warn('FC模式：达到最大工具调用次数，强制生成最终回答', {
      module: 'PromptService',
      maxIterations: MAX_TOOL_ITERATIONS,
    });
  }

  // 停止心跳
  stopHeartbeat(heartbeatTimer);

  const maxIterStartTime = Date.now();

  // 达到最大迭代次数时，不再绑定工具，强制让模型基于已有信息生成最终回答
  // 清理消息中的工具调用上下文，防止本地模型继续尝试工具调用格式
  // 注意：保留最后一轮 ToolMessage，让模型能基于最近的工具输出收尾；
  //       移除早期轮次工具记录 + 所有带 tool_calls 的 AIMessage（防模仿工具格式）
  //       历史 bug：旧代码移除了所有 ToolMessage，导致模型完全看不到工具结果只能编造
  const cleanedMessages = cleanMessagesForFinalSummary(messages);

  cleanedMessages.push(
    new HumanMessage({
      content:
        '请根据以上信息，直接用自然语言给出最终回答。注意：不要输出任何工具调用格式，不要提及工具名称，只需直接回答问题。',
    }),
  );

  const ragMetadata = {
    usedKnowledgeBase,
    usedWebSearch,
    usedWeather,
    usedCalculate,
    contextCount: toolCallsMade.filter(
      (tc) => tc.name === 'search_knowledge_base',
    ).length,
    webSearchCount: toolCallsMade.filter((tc) => tc.name === 'search_web')
      .length,
    weatherCount: toolCallsMade.filter((tc) => tc.name === 'get_weather')
      .length,
    calculateCount: toolCallsMade.filter((tc) => tc.name === 'calculate')
      .length,
    toolCalls: toolCallsMade.map((tc) => tc.name),
  };
  if (res) {
    try {
      // 先发送 metadata 和 session_action 事件
      sendMetadata(res, ragMetadata);
      if (sessionAction) {
        sendSessionAction(res, sessionAction);
      }

      // 交付契约：强制回答路径同样补齐决策要求、但模型漏调的资产
      // （图片可从原话确定性补执行；图表/导图无法凭空造数据，明确标记失败）
      await completeMissingAssetDeliverables(requestDecision);

      // 资产注入：max 迭代/无进展路径此前不发工具阶段收集的资产，用户只会看到
      // 文字总结、已生成的图表/思维导图/图片全部静默丢失（与重写丢资产同一家族）。
      // 与主路径同款"资产在文字前"一次性发出；文本计入 fullResponse，
      // 审核重写时 extractPreservedAssetBlocks 据此原样保全
      const forcedAssetText = renderCollectedAssetBlocks({
        images: collectedImages,
        chartOptions: collectedChartOptions,
        mindmaps: collectedMindmaps,
      });
      if (forcedAssetText) {
        sendContent(res, forcedAssetText);
        process.stdout.write(forcedAssetText);
      }
      // 文件卡片走独立 SSE 事件（不进正文），与主路径 emitNewAssets 口径一致
      for (const card of collectedFileCards) {
        sendFileCard(res, card);
      }

      const stream = await llm.stream(cleanedMessages, {
        signal: abortController?.signal,
      });
      let chunkCount = 0;
      let fullResponse = forcedAssetText;
      let inThinkBlock = false;
      // 字符级整块抑制器：替代旧的启发式缓冲（标签被 chunk 切散时启发式必然泄漏）。
      // 强制回答是工具预算耗尽后的最终总结阶段，此处只抑制不解析执行。
      const suppressor = new StreamingDsmlSuppressor();
      for await (const chunk of stream) {
        if (isCancelled && isCancelled()) {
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
          'FC模式：强制回答阶段检测到 DSML 文本工具调用，已整块抑制（不再执行工具）',
          {
            module: 'PromptService',
            capturedLength: suppressor.getCaptured().length,
          },
        );
      }
      logger.info('FC模式：达到最大迭代后强制生成回答完成', {
        module: 'PromptService',
        chunkCount,
        fullResponseLength: fullResponse.length,
      });

      // ==================== AI 输出自检（方案 C：草稿态显示） ====================
      // 强制回答是面向用户的最终输出，同样审核；重写替换后引用解析/落库基于最终文本
      const forcedReview = await runOutputReviewPipeline({
        llm,
        messages: cleanedMessages,
        res,
        question: promptText || '',
        answer: fullResponse,
        contexts:
          fcRetrievedContexts.length > 0 ? fcRetrievedContexts : undefined,
        isCancelled,
        abortSignal: abortController?.signal,
        salvageAssets: salvageAssetsFromResidue,
      });
      fullResponse = forcedReview.finalText;

      // 交付契约：工具预算耗尽同样必须兑现文档交付（不能只输出一段文字）
      await finalizeDocumentDelivery(fullResponse);
      // 交付收口：强制回答路径同样执行本轮登记的计划（邮件/飞书/Webhook），
      // 不能因为工具轮数耗尽就静默丢弃——"登记即承诺"。
      fullResponse += await finalizeDeliveryPlans(Boolean(isCancelled?.()));
      // 资产入会话缓存：本路径此前只发送不保存，刷新会话后图片/文件卡片会消失
      saveSessionAssets(
        sessionId,
        collectedImages,
        collectedChartOptions,
        collectedMindmaps,
        collectedFileCards,
      ).catch((e) =>
        logger.warn('强制回答路径：saveSessionAssets 失败（已忽略）', {
          module: 'PromptService',
          err: e?.message || String(e),
        }),
      );

      // 强制回答路径同样推送引用（口径与主流式路径一致）
      let forcedCitations: Array<{
        ref: number;
        documentId: string;
        title: string;
        snippet: string;
      }> = [];
      if (fcDocSources.length > 0 || fcImageSources.length > 0) {
        const resolvedCitations = resolveCitations(
          fullResponse,
          fcDocSources,
          fcImageSources,
        );
        if (resolvedCitations.citations.length > 0) {
          forcedCitations = resolvedCitations.citations;
          sendCitations(res, forcedCitations);
        }
      }
      res.end();

      // 记录 token 用量
      if (onUsageComplete) {
        reportUsage({
          userId: userId || 'default',
          sessionId,
          modelId: getCurrentModelId(),
          inputTokens: estimateTokensFromMessages(messages),
          outputTokens: estimateTokens(fullResponse),
          historyCount: recentHistory.length,
          usedKnowledgeBase,
          imageCount: images?.length || 0,
          responseTimeMs: Date.now() - maxIterStartTime,
          userMessage: promptText || '',
          assistantMessage: fullResponse,
          retrievedDocumentIds: [...fcRetrievedDocIds],
          retrievedContexts: fcRetrievedContexts,
          citations: forcedCitations,
          diskActions: diskActions.length > 0 ? diskActions : undefined,
          // 工作流卡片 / 文档失败回执随服务端落库（前端不再补写 assistant 消息）
          workflowCards: workflowCards.length > 0 ? workflowCards : undefined,
          documentFailures:
            documentFailures.length > 0 ? documentFailures : undefined,
          fileCards:
            collectedFileCards.length > 0 ? collectedFileCards : undefined,
        });
      }
    } catch (streamError: any) {
      if (
        streamError.name === 'AbortError' ||
        streamError.code === 'ABORT_ERR'
      ) {
        if (!res.writableEnded) res.end();
      } else {
        logger.error('FC模式：达到最大迭代后流式输出失败', {
          module: 'PromptService',
          error: streamError.message,
        });
        if (!res.writableEnded) {
          // fallback 时也需要发送 metadata
          sendMetadata(res, ragMetadata);
          if (sessionAction) {
            sendSessionAction(res, sessionAction);
          }
          sendContent(
            res,
            '抱歉，工具调用次数已达上限，请简化您的问题后重试。',
          );
          res.end();
        }
      }
    }
  } else {
    try {
      const finalResponse = await llm.invoke(messages, {
        signal: abortController?.signal,
      });
      if (typeof finalResponse.content === 'string') {
        // 原 正则 /<tool_call>[\s\S]*?<\/think>/gs 是笔误（开头 tool_call 结尾 think，永不匹配），
        // 修正为过滤 think 块 + DSML 原始工具调用格式
        finalResponse.content = finalResponse.content.replace(
          /<think>[\s\S]*?<\/think>/gs,
          '',
        );
        // DSML 原始工具调用块（标签 + 参数正文）整块抑制
        finalResponse.content = suppressRawToolCallBlocks(
          finalResponse.content,
        ).safeText;
      }
      // 非流式（headless）路径补齐用量回调，镜像上方流式分支字段（benchmark runner 采集用）
      if (onUsageComplete) {
        const fcAssistantContent =
          typeof finalResponse.content === 'string'
            ? finalResponse.content
            : '';
        reportUsage({
          userId: userId || 'default',
          sessionId,
          modelId: getCurrentModelId(),
          inputTokens: estimateTokensFromMessages(cleanedMessages),
          outputTokens: estimateTokens(fcAssistantContent),
          historyCount: recentHistory.length,
          usedKnowledgeBase,
          imageCount: images?.length || 0,
          responseTimeMs: Date.now() - maxIterStartTime,
          userMessage: promptText || '',
          assistantMessage: fcAssistantContent,
          retrievedDocumentIds: [...fcRetrievedDocIds],
          retrievedContexts: fcRetrievedContexts,
          fileCards:
            collectedFileCards.length > 0 ? collectedFileCards : undefined,
        });
      }
      return finalResponse;
    } catch (invokeError: any) {
      return new AIMessage(
        '抱歉，工具调用次数已达上限，请简化您的问题后重试。',
      );
    }
  }
}
