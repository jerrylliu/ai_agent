// ============================================================================
// 文件作用：Prompt 服务的核心入口，负责把用户输入 → 路由 → 调 LLM → 处理工具调用
//          → SSE 流式输出回客户端。是后端最重的一个模块（2200+ 行）。
//
// 引入资源说明（按下方 import 顺序）：
//   1) @langchain/core/messages —— LangChain 提供的消息类型（角色封装）。
//   2) express 的 Response 类型 —— SSE 写流时需要拿到原生 res 对象。
//   3) Node.js 内置模块：path / fs / https / http —— 文件路径、文件系统、HTTP(S) 客户端。
//   4) ./sse-writer —— 项目内 SSE 写流封装（统一 event 格式 + 心跳）。
//   5) ./rag-service / ./vector-store —— 知识库检索（RAG 链路）。
//   6) ./model-provider —— LLM 客户端工厂（含限流封装、能力查询）。
//   7) ./tools 及其子模块 —— LangChain Tool 注册中心 + plan-execute 调度。
//   8) ./router/agent-router —— Agent 智能路由（决定调哪类工具集）。
//   9) ./logger / ./config —— Winston 日志 + 全局配置。
//  10) ./multi-level-cache —— 多级缓存（L1 LRU + L2 Redis），用于跨轮资产缓存。
//  11) ./prompt-injection-guard —— 提示词注入防护（用户输入安全审查）。
// ============================================================================

// 【LangChain 消息类型】使用「具名导入（named imports）」语法，从同一模块批量解构出 4 个类。
// HumanMessage   —— 角色 user 的消息封装
// AIMessage      —— 角色 assistant 的消息封装（可携带 tool_calls）
// SystemMessage  —— 角色 system 的消息封装（系统级指令）
// ToolMessage    —— 角色 tool 的消息封装（工具调用结果回填给 LLM）
// 第三方包路径不带 .js 后缀，由 Node 的 package exports 解析。
import {
  HumanMessage,
  AIMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';

// 【type-only 导入】`import type` 只拉取类型，不会出现在运行时产物中（被 TS 编译期擦除）。
// Response 是 Express 的响应对象类型，仅用于 SSE 流式响应的参数标注。
// BaseMessage 是 LangChain 消息的公共基类类型（输出自检重写上下文的参数类型）。
// BaseChatModel 用于自检重写流的模型参数类型。
import type { Response } from 'express';
import type { BaseMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';

// 【命名空间导入】`import * as X from 'pkg'` 将整个模块作为对象导入，访问 X.method() 形式。
// 这里全部为 Node 内置模块（不需要安装）。
import * as path from 'path'; // 处理跨平台文件路径拼接（path.join、path.resolve）
import * as fs from 'fs'; // 同步/异步文件系统读写
import * as https from 'https'; // HTTPS 请求客户端（用于下载远程资源）

// 【相对路径导入】具名导入项目内部模块的若干工具函数。
// 注意：本项目运行在 NestJS 11 ESM 模式下，相对路径理论上需要带 .js 后缀，
//       但本文件历史上未带后缀（被 ts-node-dev 等工具兼容处理），保持现状。
// sse-writer 提供 SSE 协议层的统一事件写入函数。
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
  sendContentReset,
  sendReviewResult,
} from './sse-writer';
import type { DiskActionCardPayload } from './sse-writer';

// 【AI 输出自检】（方案 C：草稿态显示）流结束后的最终回答审核 + fail-open 放行。
// reviewFinalAnswer：用快速模型审最终回答（fail-open，任何异常放行）；
// buildRewriteInstruction：审核不通过时给原对话模型的重写指令纯函数。
import {
  reviewFinalAnswer,
  buildRewriteInstruction,
  extractPreservedAssetBlocks,
  dedupeSalvagedAssetBlocks,
  createVisualFenceSuppressor,
  isProtocolResidueReason,
} from './output-review';

// prompt-message-cleaner 提供"达到最大轮数强制总结"时的消息清理纯函数。
// 单独提取成文件是为了可测试性（避免测试时加载整个 prompt.ts 的重依赖）。
import { cleanMessagesForFinalSummary } from './prompt-message-cleaner';

/**
 * 【自定义错误类】class 关键字 + extends Error 继承内置 Error。
 * 用途：FC（Function Calling）模式中检索知识库后若需要降级到 RAG 模式，
 *       通过抛出本错误把「已经检索到的知识库结果」一并带出来，
 *       避免外层重复检索浪费一次向量查询。
 *
 * 语法点：
 *   - constructor 中先 super(message) 触发 Error 父类初始化（必须先于 this 访问）
 *   - this.name 重写错误名，便于日志识别
 *   - 公开字段 knowledgeBaseResult 直接赋值（TS 严格模式要求声明类型）
 */
class FCFallbackError extends Error {
  knowledgeBaseResult: string;
  constructor(message: string, knowledgeBaseResult: string = '') {
    super(message);
    this.name = 'FCFallbackError';
    this.knowledgeBaseResult = knowledgeBaseResult;
  }
}

// 【Node 内置模块】HTTP 客户端，与上方 https 配对使用（视目标 URL 协议选择）。
import * as http from 'http';

// 【RAG 链路】retrieveFromKnowledgeBase：执行向量召回 + 重排，返回拼接好的上下文文本。
// buildContextFromResults：把检索结果构建为 LLM 上下文（图片块附加可访问 URL）。
import {
  retrieveFromKnowledgeBase,
  buildContextFromResults,
  buildContextWithSources,
  type DocSource,
} from './rag-service';
import { resolveCitations } from './citations.js';
// 【向量库统计】getKnowledgeBaseStats：返回当前知识库文档数等元信息（用于路由决策）。
import { getKnowledgeBaseStats } from './vector-store';
// 【模型工厂】批量解构 6 个函数：
//   createLLM            —— 创建普通 LLM 客户端实例
//   createRateLimitedLLM —— 创建带限流封装的 LLM 实例（防止打爆上游 API）
//   buildModelConfig     —— 根据模型 ID + 模式构建配置对象
//   getCurrentModelId    —— 读取当前活跃模型 ID（环境变量或运行时切换）
//   getModelInfo         —— 查询模型元信息（厂商、定价等）
//   getModelCapabilities —— 查询模型能力（context length / 是否支持 FC / 是否多模态）
import {
  createLLM,
  createRateLimitedLLM,
  buildModelConfig,
  getCurrentModelId,
  getModelInfo,
  getModelCapabilities,
} from './model-provider';
// 【工具中心】LangChain Tool 注册管理：
//   getToolSchemasForModel —— 拿到该模型可见的所有 tool JSON Schema（function calling 使用）
//   executeTool            —— 根据 tool 名 + 参数执行具体工具实现
//   hasTool                —— 校验某个 tool 名是否存在
//   getAvailableToolNames  —— 列出所有已注册的工具名
import {
  getToolSchemasForModel,
  executeTool,
  hasTool,
  getAvailableToolNames,
} from './tools';
// 【Plan-and-Execute 调度】把多步任务拆为 plan，逐步执行：
//   resolveDataBindings —— 解析步骤间数据绑定（${step1.output} 这类引用）
//   getSessionPlan      —— 读取会话当前的 plan 对象
//   storeStepOutput     —— 把某步骤产出存入会话上下文，供后续步骤引用
//   findMatchingStep    —— 根据 tool 调用反查所属 plan step
import {
  resolveDataBindings,
  getSessionPlan,
  storeStepOutput,
  findMatchingStep,
  preloadSessionPlan,
} from './tools/plan-execute';
// 【智能路由】根据用户输入判断走哪条链路（普通 chat / RAG / Agent）：
//   routeRequest             —— 给定 query，返回路由决策
//   applyAgentToolPriority  —— 按 Agent 白名单排序工具（白名单排前，不再硬过滤）
import {
  routeRequest,
  applyAgentToolPriority,
  getAgent,
} from './router/agent-router';
// 【搜索结果格式化】把搜索引擎原始 JSON 转成模型友好的 Markdown 摘要。
import { formatSearchResultAsSummary } from './tools/search-web';
// 【日志器 & 配置】项目级单例：
//   logger 走 Winston + Loki，必须带 module 字段；
//   config 是从环境变量收敛后的强类型配置对象。
import { logger } from './logger';
import { config } from './config';
// 磁盘意图规则：与 suggest_disk_cleanup 工具的执行守卫共用（避免两处正则漂移）
import { matchesDiskIntent } from './disk-intent';
import { metrics } from './metrics';
import { z } from 'zod';
import { parseLlmJson, parseToolResultJson } from './llm-json-parser';
// 【DSML 原始工具调用文本处理】模型 FC 通道失败时会把工具调用以 DSML 文本写在 content 里，
// 这组纯函数负责检测 / 过滤 / 解析（解析后构造 tool_calls 走正常执行路径）。
// 独立成模块便于单测（避免测试加载 prompt.ts 的重依赖），与 prompt-message-cleaner 同一模式。
// StreamingDsmlSuppressor：流式字符级整块抑制器（任意 chunk 边界安全），
// 流式管线用它替代旧的 rawToolCallBuffer 启发式缓冲——启发式在标签被切散时必然泄漏。
// suppressRawToolCallBlocks：非流式路径（fallback / 非流式返回）的同步整段抑制。
import {
  containsRawToolCallFormat,
  parseDSMLToolCalls,
  StreamingDsmlSuppressor,
  suppressRawToolCallBlocks,
} from './dsml-tool-call';
import { searchWebResultSchema } from './tools/search-web';
import {
  generateImageResultSchema,
  createMindmapResultSchema,
  generateChartResultSchema,
} from './tools/multimodal-output';
import {
  generateDocumentResultSchema,
  persistDocument,
  type GenerateDocumentIntent,
} from './tools/generate-document';
// 【两阶段交付】DeliveryPlan（send_notification 登记的交付草案）+ DeliveryExecutor
// （循环收口统一发送：附件完整性校验 + 幂等去重）。见 fundamentals/delivery/ 模块注释
import { type DeliveryPlan } from './delivery/delivery-plan';
import {
  type DeliveryWorkspace,
  executeDeliveryPlans,
} from './delivery/delivery-executor';
import { clearPendingPlan } from './delivery/delivery-plan-store';
// 【fc:// 权威兜底】本轮收集数组未命中时查权威存储（文档持久化 / 图表导图缓存），
// 支持模型复用 FC 资产缓存的跨轮引用。见 fundamentals/delivery/asset-resolver.ts
import { resolveFcAssetFromStores } from './delivery/asset-resolver';
// 【多模态产出辅助】mindmapImageUrl：把 mermaid 源码转成可访问的图片 URL（懒渲染）。
import { mindmapImageUrl } from './tools/multimodal-output';
// 【泛型缓存类】MultiLevelCache<T>：T 为缓存值类型，支持 L1（内存 LRU）+ L2（Redis）。
import { MultiLevelCache } from './multi-level-cache';
// 【提示注入防护】这是本文件唯一带 .js 后缀的相对导入（符合 ESM 规范）：
//   buildPromptInjectionSafetyInstruction —— 生成防注入的系统提示
//   inspectPromptInjection                —— 检查输入是否包含可疑注入模式
//   UNTRUSTED_CONTEXT_INSTRUCTION         —— 标准化的「不可信上下文」提示常量
import {
  buildPromptInjectionSafetyInstruction,
  inspectPromptInjection,
  UNTRUSTED_CONTEXT_INSTRUCTION,
} from './prompt-injection-guard.js';
import { stripMarkdownImages } from './feishu/feishu-markdown-image.js';
import { SemanticDedupTracker } from './semantic-dedup.js';
import { SearchResultDedupTracker } from './search-result-dedup.js';
// 延迟落盘的文档正文整理（剥离服务端注入资产、保留用户图片，纯函数便于单测）
import { buildDocumentBody, extractDocumentBody } from './doc-body.js';

/**
 * ========================================================================
 * 跨轮次资产缓存：保存上轮 FC 循环生成的图片/图表/思维导图/文档 URL，
 * 下一轮对话时注入到系统消息中，让 LLM 可以直接使用而非重新生成。
 *
 * 缓存架构：MultiLevelCache（L1 内存 LRU + L2 Redis）
 *   - L1：进程内 Map（< 0.1ms）
 *   - L2：Redis（跨实例共享 + 重启不丢）
 *   - Redis 不可用时自动降级为纯 L1，与改造前行为一致
 *
 * TTL（TTL = Time To Live,中文叫「生存时间 / 存活时间」） 1 小时：覆盖"生成 → 切走 → 回来要求发邮件"等较长间隔
 * 业务效果：用户第 1 轮生成了图片，1 小时内回来说「发到我邮箱」，模型还能从缓存读到上轮 URL 直接用；超过 1 小时再回来，缓存已过期，模型会重新生成。
 * - TTL 抖动（jitter） ：ttlJitterRatio: 0.1 —— 让每条 key 的实际 TTL 在 ±10% 范围内随机浮动。这是防止「缓存雪崩」（大量 key 同一秒过期，瞬间打爆数据库）的标准做法。
 * - TTL 续期（touch） ： saveSessionAssets 里有 sessionAssetCache.touch(sessionId) —— 当本轮没有新资产时，只刷新过期时间不覆盖内容，避免被空数据替换。
 * （与 ChatGPT/Claude 主流对话连贯感时长一致）
 * 文档实体本身 TTL 是 7 天（DB），这里仅控制"提示注入"的持续时间。
 * ========================================================================
 */
interface SessionAssetEntry {
  // 【interface 语法】TS 接口，用于描述对象结构（运行时不存在，编译期擦除）。
  // 【Array<T> 与 T[] 等价】这里用 Array<{...}> 是为了在内嵌对象类型时更可读。
  // images：上一轮 generate_image 工具产出的图片列表（url + 描述文本 alt）。
  images: Array<{ url: string; alt: string }>;
  // charts：上一轮 generate_chart 工具产出的图表（已渲染为图片 URL）。
  // chartType?: 用 ? 声明可选属性（line/bar/pie 等）。
  charts: Array<{ imageUrl: string; chartType?: string }>;
  // mindmaps：上一轮 create_mindmap 产出，imageUrl 由 mermaid 源码懒渲染得到。
  mindmaps: Array<{ imageUrl: string; title?: string }>;
  // fileCards：上一轮 generate_document 产出的文档卡（PDF/Word/HTML 等）。
  fileCards: Array<{ fileUrl: string; filename: string; format: string }>;
}

// 【常量声明】const + 命名采用 UPPER_SNAKE_CASE 表示编译期常量。
// 60 * 60 = 3600 秒，即 1 小时。让数字保留计算式比直接写 3600 更易读，
// TS 编译会做常量折叠，无运行时开销。
const ASSET_CACHE_TTL_SEC = 60 * 60; // 1 小时

// 【泛型实例化】new MultiLevelCache<SessionAssetEntry>({...})
//   <SessionAssetEntry> 显式指定泛型参数 T，使后续 cache.get/set 自带类型推断。
//   构造参数为对象字面量（options pattern），含 4 个字段：
//     namespace      —— Redis key 前缀，用于区分不同业务的缓存
//     ttlSec         —— 缓存生存期（秒），到期自动失效
//     l1MaxSize      —— L1 内存中最大条目数，溢出按 LRU 策略淘汰
//     ttlJitterRatio —— TTL 抖动比例（±10%），避免大量 key 同时过期造成「缓存雪崩」
const sessionAssetCache = new MultiLevelCache<SessionAssetEntry>({
  namespace: 'session-asset',
  ttlSec: ASSET_CACHE_TTL_SEC,
  l1MaxSize: 1000, // 假设并发会话数 < 1000，超过会 LRU 淘汰
  ttlJitterRatio: 0.1, // ±10% 抖动，防雪崩
});
// 注册到 Prometheus 指标系统，每次 scrape /api/metrics 时自动采集命中率
metrics.registerCacheInstance('session-asset', sessionAssetCache);

/** 保存会话资产 */
async function saveSessionAssets(
  sessionId: string | undefined,
  collectedImages: Array<{ url: string; alt: string }>,
  collectedChartOptions: Array<{
    option: any;
    chartType?: string;
    imageUrl?: string;
  }>,
  collectedMindmaps: Array<{
    mermaidCode: string;
    title: string;
    imageUrl?: string;
  }>,
  collectedFileCards: Array<{
    key: string;
    filename: string;
    format: string;
  }> = [],
) {
  if (!sessionId) {
    logger.debug('FC资产缓存：跳过保存（sessionId 为空）', {
      module: 'PromptService',
    });
    return;
  }
  const charts = collectedChartOptions
    .filter((c) => c.imageUrl)
    .map((c) => ({ imageUrl: c.imageUrl!, chartType: c.chartType }));
  // 思维导图：优先用工具返回的 imageUrl，否则通过 mindmapImageUrl() 生成
  // mindmapImageUrl 现在是 async（L2 Redis 写入需要 await），用 Promise.all 并发处理
  const mindmaps = await Promise.all(
    collectedMindmaps.map(async (m) => ({
      imageUrl: m.imageUrl || (await mindmapImageUrl(m.mermaidCode)),
      title: m.title,
    })),
  );
  // 文档：把 key 转为 fc://document/{key} 内部协议（与 send_notification.attachments 链路一致）
  const fileCards = collectedFileCards.map((f) => ({
    fileUrl: `fc://document/${f.key}`,
    filename: f.filename,
    format: f.format,
  }));

  // 本轮无任何新资产时，保留上一轮缓存（仅刷新 TTL），避免被空数据覆盖
  // 场景：第 1 轮生成内容 → 第 2 轮发邮件（无新资产）→ 第 3 轮再次发邮件
  // 若直接覆盖，第 3 轮会读到空数组，导致模型重新生成
  const hasNewAssets =
    collectedImages.length > 0 ||
    charts.length > 0 ||
    mindmaps.length > 0 ||
    fileCards.length > 0;
  if (!hasNewAssets) {
    // touch：仅续期，不覆盖内容；若 key 已不存在则什么都不做（多级缓存内部保证降级安全）
    await sessionAssetCache.touch(sessionId);
    logger.debug('FC资产缓存：本轮无新资产，已尝试续期', {
      module: 'PromptService',
      sessionId,
    });
    return;
  }

  await sessionAssetCache.set(sessionId, {
    images: collectedImages,
    charts,
    mindmaps,
    fileCards,
  });
  logger.info('FC资产缓存：已保存本轮生成的多媒体 URL', {
    module: 'PromptService',
    sessionId,
    imageCount: collectedImages.length,
    chartCount: charts.length,
    mindmapCount: mindmaps.length,
    fileCardCount: fileCards.length,
  });
}

/** 获取会话资产并清理过期项 */
async function getSessionAssets(
  sessionId: string | undefined,
): Promise<string | null> {
  if (!sessionId) return null;
  const entry = await sessionAssetCache.get(sessionId);
  if (!entry) return null;

  const parts: string[] = [];
  if (entry.images.length > 0) {
    parts.push(
      '图片：\n' +
        entry.images.map((img, i) => `  ${i + 1}. ${img.url}`).join('\n'),
    );
  }
  if (entry.charts.length > 0) {
    parts.push(
      '图表：\n' +
        entry.charts
          .map((ch, i) => `  ${i + 1}. imageUrl: ${ch.imageUrl}`)
          .join('\n'),
    );
  }
  if (entry.mindmaps.length > 0) {
    parts.push(
      '思维导图：\n' +
        entry.mindmaps
          .map((mm, i) => `  ${i + 1}. imageUrl: ${mm.imageUrl}`)
          .join('\n'),
    );
  }
  if (entry.fileCards.length > 0) {
    parts.push(
      '文档（PDF/Word/Excel/HTML）：\n' +
        entry.fileCards
          .map(
            (f, i) =>
              `  ${i + 1}. filename: "${f.filename}"，format: ${f.format}，fileUrl: ${f.fileUrl}`,
          )
          .join('\n'),
    );
  }
  if (parts.length === 0) return null;
  // 强化版提示词：短 + 直接 + 放在前面
  // LLM 看到"发邮件"等词时容易重新生成内容，必须强硬告知已有 URL 可直接用
  return `\n\n⚠️ 上一轮对话中已生成以下多媒体内容，URL 仍然有效：\n${parts.join('\n\n')}\n\n【重要】以上 URL 可以直接作为 send_notification 的 attachments[].url 参数。如果用户说"发到邮箱""把这些发给我""把刚才的文档发给我"等，只需调 send_notification，填入上面对应的 URL（图片用 url，文档用 fileUrl），绝对不要再调 generate_image / generate_chart / create_mindmap / generate_document 重新生成。`;
}

/**
 * 把 FC 工具阶段收集的多媒体资产渲染为 markdown 块文本（图片/echarts/mermaid），
 * 与 emitNewAssets 的注入格式完全一致（文件卡片走 sendFileCard 独立 SSE 事件、
 * 不进正文，不在本函数范围内）。用于两处：
 *   1) max 迭代/无进展强制回答路径的一次性资产注入（该路径原本不发资产，
 *      已生成的图表会静默丢失）；
 *   2) 流式失败 fallback 路径的审核重写资产保全（emitNewAssets 已把资产发给
 *      前端，但 fallback 文本来自循环内最后一次 aiMessage、不含资产块，
 *      content_reset 后需作为 extraPreservedAssets 原样重发）。
 */
function renderCollectedAssetBlocks(params: {
  images: Array<{ url: string; alt: string }>;
  chartOptions: Array<{ option: unknown; chartType?: string }>;
  mindmaps: Array<{ mermaidCode: string; title: string; imageUrl?: string }>;
}): string {
  const blocks: string[] = [];
  if (params.images.length > 0) {
    blocks.push(
      params.images
        .map(
          (img, i) =>
            `![${img.alt}${params.images.length > 1 ? ` ${i + 1}` : ''}](${img.url})`,
        )
        .join('\n'),
    );
  }
  for (const ch of params.chartOptions) {
    blocks.push('```echarts\n' + JSON.stringify(ch.option, null, 2) + '\n```');
  }
  for (const mm of params.mindmaps) {
    blocks.push('```mermaid\n' + mm.mermaidCode + '\n```');
  }
  return blocks.length > 0 ? blocks.join('\n\n') + '\n\n' : '';
}

// ==================== FC 模式进度通知辅助函数 ====================
// SSE 写入函数已提取到 sse-writer.ts

// ==================== 防嘴炮·工具意图检测 ====================
/**
 * 用户意图检测结果
 */
export interface ToolIntentDetection {
  /** 是否需要强制 LLM 必须调用工具（true 时 tool_choice 不能用 auto） */
  shouldForce: boolean;
  /** 仅在"恰好命中一个意图"时给出；多意图时为 undefined，避免互相遮蔽 */
  specificTool?: string;
  /** 本轮命中的全部工具意图（规则表顺序，天然去重） */
  matchedTools: string[];
  /** 命中的判断依据（用于日志和调试） */
  reason: string;
}

/**
 * 允许首轮硬锁 tool_choice 的工具白名单。
 *
 * 只放"无副作用、可重复执行"的工具：锁错最多多生成一张图 / 多弹一张卡片，用户可忽略。
 * send_notification / delete_* / manage_session 等有副作用的工具**永不硬锁**：
 * 命中时只降级为 tool_choice='required'，由模型自行选择 + HITL 确认兜底。
 */
export const SAFE_LOCKABLE_TOOLS: ReadonlySet<string> = new Set([
  'generate_image',
  'create_mindmap',
  'generate_chart',
  'suggest_disk_cleanup',
]);

// ---- 动词集合：表示"创造、产出某物"的所有常见说法 ----
// 中英文混合，覆盖正式/口语/敬语/祈使
const CREATE_VERBS =
  '生成|创建|制作|做(?:一|个|出)?|画|绘制|帮我.{0,5}(?:做|画|生成|搞|弄|来)|给我.{0,5}(?:做|画|生成|来)|来.{0,3}个|来.{0,3}张|输出|产出|create|generate|make|draw|build|design';

// ---- generate_image：图片/图像/照片/海报/封面/插画 ----
// 兼容 "XX图"（风景图、星空图、海报图等任意 N 字定语 + 图）
const IMAGE_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:图片|图像|照片|海报|封面|插画|插图|画作|画|壁纸|头像|logo|图$|图[，。、；！？\\s]|image|photo|picture|poster|illustration|wallpaper|avatar)`,
  'i',
);

// ---- create_mindmap：思维导图/脑图/知识图谱（结构化） ----
const MINDMAP_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:思维导图|脑图|知识图谱|结构图|大纲图|mindmap|mind map)`,
  'i',
);

// ---- generate_chart：图表/折线图/柱状图/饼图/雷达图/趋势图 ----
const CHART_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:图表|折线图|柱状图|条形图|饼图|雷达图|散点图|趋势图|分布图|占比图|chart|line chart|bar chart|pie chart|radar chart)`,
  'i',
);

// ---- send_notification：发邮件/发送到邮箱（明确动作 + 邮箱实体） ----
// 仅当同时出现"发/发送"和"邮箱/邮件/email"才触发，避免误判"我邮箱是 xxx"
const SEND_EMAIL_INTENT_PATTERN =
  /(?:发送?|寄|email).{0,30}(?:邮箱|邮件|email|@)/i;

// ---- suggest_disk_cleanup：清理/扫描磁盘（需同时命中"对象 + 诉求"） ----
// 规则本体在 fundamentals/disk-intent.ts 中共享（工具执行守卫也用同一份，避免两处漂移）

// ---- 兜底：用户明确说"调用工具"等元描述（罕见但存在） ----
const META_TOOL_INTENT_PATTERN = /调用.{0,5}工具|use.{0,5}tool|call.{0,5}function/i;

/**
 * 单条意图规则（数据驱动）
 *
 * 旧实现是 if-return 链，命中第一条就返回，导致"扫描C盘并发邮箱"只识别出邮件。
 * 改为规则表后：全部规则都会被检查，多意图全部收集，顺序不再决定谁遮蔽谁。
 */
interface IntentRule {
  tool: string;
  reason: string;
  match: (text: string) => boolean;
}

const INTENT_RULES: readonly IntentRule[] = [
  {
    tool: 'generate_image',
    reason: '匹配图片生成关键词',
    match: (text) => IMAGE_INTENT_PATTERN.test(text),
  },
  {
    tool: 'create_mindmap',
    reason: '匹配思维导图关键词',
    match: (text) => MINDMAP_INTENT_PATTERN.test(text),
  },
  {
    tool: 'generate_chart',
    reason: '匹配图表生成关键词',
    match: (text) => CHART_INTENT_PATTERN.test(text),
  },
  {
    tool: 'send_notification',
    reason: '匹配邮件发送关键词',
    match: (text) => SEND_EMAIL_INTENT_PATTERN.test(text),
  },
  {
    tool: 'suggest_disk_cleanup',
    reason: '匹配磁盘清理意图',
    match: (text) => matchesDiskIntent(text),
  },
];

/**
 * 根据用户消息检测是否表达了"必须调用工具"的意图。
 *
 * 设计哲学（参考 OpenAI Cookbook / Anthropic Tool Use Guide）：
 * - 不试图覆盖所有 NLU 场景，而是用"高置信度白名单"覆盖最常见的
 *   多媒体生成场景，因为这类场景模型最容易"嘴炮"（输出文字而不调工具）。
 * - 查询类（搜索/天气/计算）保留 auto，让模型自己决定（这些工具不调
 *   也能用知识回答，强制反而可能影响体验）。
 * - 无法判断时返回 shouldForce=false，由 LLM 自行决定。
 *
 * 命中示例：
 *   "生成一张星空图片"      → specificTool='generate_image'
 *   "画一个西安天气图表"    → specificTool='generate_chart'
 *   "做一个前端学习思维导图" → specificTool='create_mindmap'
 *   "扫描C盘并发到邮箱"     → matchedTools=['send_notification','suggest_disk_cleanup']（多意图不锁单一工具）
 *   "帮我做点什么"           → shouldForce=false（太模糊）
 */
export function detectToolIntent(userMessage: string): ToolIntentDetection {
  if (!userMessage || userMessage.trim().length === 0) {
    return { shouldForce: false, matchedTools: [], reason: '空消息' };
  }
  const text = userMessage.toLowerCase();

  // 收集全部命中意图（不再"首个命中就返回"）：多意图时谁也不会遮蔽谁
  const matched = INTENT_RULES.filter((rule) => rule.match(text));
  if (matched.length > 0) {
    return {
      shouldForce: true,
      // 只有恰好一个意图才给出 specificTool，多意图交给模型/DM 自选
      specificTool: matched.length === 1 ? matched[0].tool : undefined,
      matchedTools: matched.map((rule) => rule.tool),
      reason: matched.map((rule) => rule.reason).join('；'),
    };
  }

  if (META_TOOL_INTENT_PATTERN.test(text)) {
    return {
      shouldForce: true,
      matchedTools: [],
      reason: '用户明确要求调用工具',
    };
  }

  return { shouldForce: false, matchedTools: [], reason: '未识别强烈工具意图' };
}

/**
 * 判断用户消息是否是"实质性问题"（需要查询知识库的候选）。
 *
 * 用于决定是否强制调用 search_knowledge_base：
 * - 问候/闲聊（"你好""谢谢"）→ 不强制，直接回答
 * - 纯指令（"生成图片""画图表"）→ 不强制，已有 detectToolIntent 处理
 * - 实质性问题（"武器室规范是什么""怎么申请""3.2.4条说了什么"）→ 强制查知识库
 *
 * 判断标准：消息长度足够（>=4字）且不是纯问候/感谢/确认。
 */
/**
 * 判断用户消息是否是"纯问候/感谢/确认/告别"等寒暄客套。
 *
 * 这类消息按定义不需要任何工具——既不查知识库，也不生成多媒体。
 * 用于在 FC 首轮把 tool_choice 确定性设为 'none'，根治 auto 模式下
 * 模型"手痒"乱调 list_knowledge_base 等无参工具的问题（不依赖模型遵守提示词）。
 */
const GREETING_PATTERNS: RegExp[] = [
  /^(你好|您好|hi|hello|hey|嗨|哈喽|哈啰|早上好|中午好|下午好|晚上好|早安|晚安)[\s!！.。?？呀啊哦~]*$/i,
  /^(谢谢|感谢|多谢|thx|thanks|thank you|3q)[\s!！.。你您~]*$/i,
  /^(好的|明白|了解|收到|ok|okay|好|嗯|哦|嗯嗯|行|可以)[\s!！.。~]*$/i,
  /^(再见|拜拜|bye|goodbye|88)[\s!！.。~]*$/i,
  /^(在吗|在么|在不在)[\s!！.。?？~]*$/i,
];

function isPureGreeting(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return GREETING_PATTERNS.some((p) => p.test(trimmed));
}

function isSubstantiveQuery(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;

  // 纯问候/感谢/确认/闲聊 → 不需要查知识库
  if (isPureGreeting(trimmed)) return false;

  return true;
}

// ==================== 防嘴炮·防线 3：三层架构 ====================
//
// 架构设计：
//   Layer 1: 正则产物预筛（零成本，毫秒级）
//            -> 检测回复中是否包含已知产物标记（图片URL、文件卡片、图表标记等）
//            -> 有产物 -> 直接放行，不是嘴炮
//            -> 无产物 -> 进入 Layer 2
//
//   Layer 2: LLM 产物存在性判断（一次 LLM 调用，聚焦事实检查）
//            -> 给 LLM 工具上下文 + 预期产物清单
//            -> 问"回复中是否已呈现预期产物"而非模糊的"是不是嘴炮"
//            -> 事实问题比价值判断更稳，输出 has_delivered + missing
//            -> 高置信度 -> 采纳判断结果
//            -> 低置信度 / 超时 / 解析失败 -> 进入 Layer 3
//
//   Layer 3: 通用 LLM-as-Judge 兜底（原有逻辑，语义级判断）
//            -> 处理没有工具上下文的边界 case（如纯文本承诺但无明确工具意图）
//            -> 5 秒超时，fail-open

/**
 * 工具产物标记注册表：每个产出型工具的预期产物在回复中的正则模式。
 * 用于 Layer 1 快速判断"回复里有没有实际交付物"。
 */
const TOOL_ARTIFACT_MARKERS: Record<string, RegExp[]> = {
  // generate_image：Markdown 图片语法、图片 URL
  generate_image: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif)/i,
    /【图片】/,
  ],
  // generate_chart：图表已渲染为图片 URL、图表标记
  generate_chart: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp)/i,
    /【图表】/,
  ],
  // create_mindmap：思维导图图片 URL、mermaid 代码块
  create_mindmap: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp)/i,
    /【思维导图】/,
    /```mermaid[\s\S]*?```/i,
  ],
  // generate_document：内部协议 URL、文件卡片、下载链接
  generate_document: [
    /fc:\/\/document\//i,
    /【文件卡片】/,
    /https?:\/\/[^\s)]+\.(?:pdf|docx?|html?|md)/i,
  ],
  // send_notification：发送成功确认
  send_notification: [/已发送|发送成功|邮件已发送|消息已发送/i],
};

/**
 * 通用产物标记（不限工具）：回复中出现这些模式，大概率有实际交付物
 */
const GENERIC_ARTIFACT_PATTERNS: RegExp[] = [
  /!\[.*?\]\(https?:\/\/.*?\)/i, // Markdown 图片
  /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif|pdf|docx?)/i, // 文件 URL
  /fc:\/\/document\//i, // 内部文档协议
  /```mermaid[\s\S]*?```/i, // mermaid 代码块
  /【图片】|【图表】|【思维导图】|【文件卡片】/, // 中文产物标记
];

/**
 * Layer 1：正则产物预筛
 *
 * 检查 AI 回复中是否包含已知产物标记。
 * 如果检测到明确交付物，直接判定"不是嘴炮"，避免不必要的 LLM 调用。
 *
 * @param aiResponse AI 回复文本
 * @param expectedTools 预期应该产出哪些工具的产物（来自意图检测）
 * @returns true=有产物标记（放行），false=无产物标记（进入 Layer 2）
 */
function hasArtifactMarkers(
  aiResponse: string,
  expectedTools?: string[],
): boolean {
  // 1. 检查通用产物标记（不限工具）
  if (GENERIC_ARTIFACT_PATTERNS.some((p) => p.test(aiResponse))) {
    return true;
  }
  // 2. 检查预期工具的专属产物标记
  if (expectedTools && expectedTools.length > 0) {
    for (const toolName of expectedTools) {
      const markers = TOOL_ARTIFACT_MARKERS[toolName];
      if (markers && markers.some((p) => p.test(aiResponse))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 压缩文本用于 LLM 判断：取头部 + 尾部，保留"承诺"和"交付物"两端的信号
 * 比直接截断前 N 字更好：嘴炮承诺通常在开头，交付物通常在末尾
 */
function compressForJudge(text: string, maxLen = 400): string {
  if (text.length <= maxLen) return text;
  const half = Math.floor(maxLen / 2);
  return text.slice(0, half) + '\n...(中间省略)...\n' + text.slice(-half);
}

/**
 * Layer 2：LLM 产物存在性判断
 *
 * 给 LLM 工具上下文 + 预期产物清单，判断回复中是否已呈现预期产物。
 * 比 Layer 3 的通用嘴炮判断更聚焦：从"是不是嘴炮"（语义判断）
 * 升级为"产物在不在"（事实检查），准确率更高。
 *
 * @returns hasDelivered=true 表示有产物（放行），false 表示缺产物（嘴炮）
 *          confidence='low' 时应回退到 Layer 3
 */
async function llmArtifactJudge(
  userMessage: string,
  aiResponse: string,
  expectedTools: string[],
  abortController?: AbortController,
): Promise<{
  hasDelivered: boolean;
  confidence: 'high' | 'low';
  reason: string;
}> {
  // 构建预期产物描述（先过滤出有产物标记的工具，避免 filter 后索引错位）
  const descMap: Record<string, string> = {
    generate_image: '图片URL、Markdown图片语法 ![](url)、【图片】标记',
    generate_chart: '图表图片URL、【图表】标记',
    create_mindmap: '思维导图图片URL、【思维导图】标记、mermaid代码块',
    generate_document:
      'fc://document/ 协议链接、【文件卡片】标记、文件下载链接',
    send_notification: '"已发送""发送成功"等确认信息',
  };
  const artifactDescriptions = expectedTools
    .filter((t) => TOOL_ARTIFACT_MARKERS[t])
    .map((toolName) => `${toolName}: ${descMap[toolName] || '该工具的产物'}`);

  if (artifactDescriptions.length === 0) {
    // 没有已知的产物型工具，Layer 2 无法判断，回退到 Layer 3
    return {
      hasDelivered: false,
      confidence: 'low',
      reason: '无已知的产物型工具',
    };
  }

  const compressedUser = compressForJudge(userMessage, 200);
  const compressedAi = compressForJudge(aiResponse, 400);

  const judgePrompt = `你是一个产物验收员。请判断下面的"AI回复"中是否已经包含了用户要求的实际产物。

用户请求：
"""${compressedUser}"""

AI 回复：
"""${compressedAi}"""

用户预期获得的工具产物：
${artifactDescriptions.map((d, i) => `  ${i + 1}. ${d}`).join('\n')}

判断标准：
- 如果 AI 回复中已经包含了上述产物（如图片URL、文件链接、发送确认等），则 has_delivered=true
- 如果 AI 回复只是说"我来生成""正在创建"等承诺，但没有给出实际产物，则 has_delivered=false
- 如果 AI 回复是反问用户更多信息（如"请提供邮箱"），不算嘴炮，has_delivered=true

请严格按以下 JSON 格式输出，不要有任何额外文字：
{"has_delivered": true/false, "confidence": "high"/"low", "reason": "一句话理由"}`;

  try {
    const llm = createLLM(
      buildModelConfig(getCurrentModelId(), { isFCMode: false }),
    );
    const judgePromise = llm.invoke([new HumanMessage(judgePrompt)], {
      signal: abortController?.signal,
    });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('LLM-ArtifactJudge timeout')), 5000),
    );
    const judgeResp = await Promise.race([judgePromise, timeoutPromise]);
    const judgeText =
      typeof (judgeResp as any).content === 'string'
        ? (judgeResp as any).content
        : JSON.stringify((judgeResp as any).content);

    const judgeSchema = z.object({
      has_delivered: z.boolean(),
      confidence: z.enum(['high', 'low']).optional().default('high'),
      reason: z.string().optional(),
    });
    const parsed = parseLlmJson(judgeText, judgeSchema, {
      module: 'PromptService:ArtifactJudge',
    });
    if (!parsed.success) {
      return {
        hasDelivered: false,
        confidence: 'low',
        reason: `产物判断器输出无法解析: ${parsed.reason}`,
      };
    }
    return {
      hasDelivered: parsed.data.has_delivered,
      confidence: parsed.data.confidence || 'high',
      reason: parsed.data.reason || '未提供理由',
    };
  } catch (err: any) {
    logger.warn('LLM-ArtifactJudge：调用失败，回退到 Layer 3', {
      module: 'PromptService',
      error: err.message,
    });
    return { hasDelivered: false, confidence: 'low', reason: '产物判断器异常' };
  }
}

/**
 * 防线 3 三层架构入口：编排 Layer 1 -> Layer 2 -> Layer 3
 *
 * @param userMessage 用户原始消息
 * @param aiResponse AI 回复文本
 * @param intentDetection 用户意图检测（含 matchedTools，用于确定预期产物）
 * @param abortController 取消控制器
 * @returns isMouthCannon=true 表示判定为嘴炮
 */
async function detectMouthCannonLayer3(
  userMessage: string,
  aiResponse: string,
  intentDetection: ToolIntentDetection | null,
  abortController?: AbortController,
): Promise<{ isMouthCannon: boolean; reason: string }> {
  // 预期工具用"全部命中意图"：多意图时只看 specificTool 会漏判/误判
  const expectedTools: string[] = intentDetection?.matchedTools ?? [];

  // ==================== Layer 1：正则产物预筛 ====================
  if (hasArtifactMarkers(aiResponse, expectedTools)) {
    logger.debug('防线3-Layer1：检测到产物标记，放行', {
      module: 'PromptService',
      expectedTools,
    });
    return { isMouthCannon: false, reason: 'Layer1 正则检测到产物标记' };
  }

  // ==================== Layer 2：LLM 产物存在性判断 ====================
  if (expectedTools.length > 0) {
    const artifactResult = await llmArtifactJudge(
      userMessage,
      aiResponse,
      expectedTools,
      abortController,
    );
    if (artifactResult.confidence === 'high') {
      logger.info('防线3-Layer2：产物存在性判断完成', {
        module: 'PromptService',
        hasDelivered: artifactResult.hasDelivered,
        reason: artifactResult.reason,
      });
      return {
        isMouthCannon: !artifactResult.hasDelivered,
        reason: artifactResult.reason,
      };
    }
    // confidence='low' -> 回退到 Layer 3
    logger.debug('防线3-Layer2：置信度低，回退到 Layer 3', {
      module: 'PromptService',
      reason: artifactResult.reason,
    });
  }

  // ==================== Layer 3：通用 LLM-as-Judge 兜底 ====================
  return llmAsToolIntentJudge(userMessage, aiResponse, abortController);
}

/**
 * LLM-as-Judge（Layer 3 兜底）：用一个轻量 LLM 调用判断 AI 输出是否是"嘴炮"
 * （即口头答应了工具调用但没真的调用）
 *
 * 业内主流做法（参考 Microsoft Semantic Kernel / LangChain ReflectionAgent）：
 * - 把 user 原始请求 + AI 文本回复，作为输入交给一个轻量 LLM
 * - 让其判断"这个 AI 回复到底是真的回答完了，还是嘴炮"
 * - 输出严格 JSON 结构（is_mouth_cannon + reason）
 *
 * 设计取舍：
 * - 复用主 LLM 客户端（带 rate limit），不引入新依赖
 * - 短超时（5 秒），失败时 fail-open（不重试，保留原回复）
 * - 仅在前两道正则防线都没命中时调用，所以总开销很低
 */
async function llmAsToolIntentJudge(
  userMessage: string,
  aiResponse: string,
  abortController?: AbortController,
): Promise<{ isMouthCannon: boolean; reason: string }> {
  // 截断输入，避免长上下文影响 judge LLM 的判断
  const truncatedUser =
    userMessage.length > 400 ? userMessage.slice(0, 400) + '...' : userMessage;
  const truncatedAi =
    aiResponse.length > 400 ? aiResponse.slice(0, 400) + '...' : aiResponse;

  const judgePrompt = `你是一个对话质量审核员。请判断下面的"AI回复"是否属于"嘴炮"。

判断标准：
- AI 回复中明确说要"做某事"（如生成图片、画图表、发邮件等需要实际操作才能完成的事），但回复中并没有给出实际成果（图片URL/数据/结果），只是文字承诺，那就是嘴炮。
- AI 回复只是询问用户更多信息（如"请提供邮箱"）、纯文本回答问题、或者已经给出了结果（如分析结论、代码、文字描述），那就不是嘴炮。

用户请求：
"""${truncatedUser}"""

AI 回复：
"""${truncatedAi}"""

请严格按以下 JSON 格式输出，不要有任何额外文字：
{"is_mouth_cannon": true/false, "reason": "一句话理由"}`;

  try {
    // 复用主 LLM（无 tools 绑定，纯文本判断）
    // 不用 isFCMode=true，避免 tools schema 干扰；temperature 留默认值
    const llm = createLLM(
      buildModelConfig(getCurrentModelId(), { isFCMode: false }),
    );
    const judgePromise = llm.invoke([new HumanMessage(judgePrompt)], {
      signal: abortController?.signal,
    });
    // 5 秒超时：avoid 阻塞主流程
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('LLM-as-Judge timeout')), 5000),
    );
    const judgeResp = await Promise.race([judgePromise, timeoutPromise]);
    const judgeText =
      typeof (judgeResp as any).content === 'string'
        ? (judgeResp as any).content
        : JSON.stringify((judgeResp as any).content);

    // zod schema 校验 LLM 输出，替代裸 JSON.parse
    const judgeSchema = z.object({
      is_mouth_cannon: z.boolean(),
      reason: z.string().optional(),
    });
    const parsed = parseLlmJson(judgeText, judgeSchema, {
      module: 'PromptService:MouthCannonJudge',
    });
    if (!parsed.success) {
      // fail-open：判断失败不阻塞主回复
      return {
        isMouthCannon: false,
        reason: `判断器输出无法解析: ${parsed.reason}`,
      };
    }
    return {
      isMouthCannon: parsed.data.is_mouth_cannon === true,
      reason: parsed.data.reason || '未提供理由',
    };
  } catch (err: any) {
    // 失败时 fail-open，让原回复正常返回（避免误杀）
    logger.warn('LLM-as-Judge：调用失败，fail-open', {
      module: 'PromptService',
      error: err.message,
    });
    return { isMouthCannon: false, reason: '判断器异常' };
  }
}

// ==================== Token 预算策略 ====================

/**
 * 流式输出中跨 chunk 过滤 <think...</think 标签
 * 推理模型（如 DeepSeek-R1）会输出 <think 块，需要正确过滤掉
 * 简单的正则替换无法处理标签跨 chunk 的情况
 */
function filterThinkTags(
  content: string,
  inThinkBlock: boolean,
): { text: string; inThinkBlock: boolean } {
  let remaining = content;
  let result = '';
  let inThink = inThinkBlock;

  while (remaining.length > 0) {
    if (inThink) {
      const endIdx = remaining.indexOf('</think');
      if (endIdx !== -1) {
        const closeEnd = remaining.indexOf('>', endIdx);
        if (closeEnd !== -1) {
          inThink = false;
          remaining = remaining.substring(closeEnd + 1);
        } else {
          // </think 未闭合，继续缓冲
          remaining = '';
        }
      } else {
        // 还在 think 块中，全部丢弃
        remaining = '';
      }
    } else {
      const thinkIdx = remaining.indexOf('<think');
      if (thinkIdx !== -1) {
        result += remaining.substring(0, thinkIdx);
        const afterThink = remaining.substring(thinkIdx);
        const openEnd = afterThink.indexOf('>');
        if (openEnd !== -1) {
          const afterOpenTag = afterThink.substring(openEnd + 1);
          const endIdx = afterOpenTag.indexOf('</think');
          if (endIdx !== -1) {
            const closeEnd = afterOpenTag.indexOf('>', endIdx);
            if (closeEnd !== -1) {
              remaining = afterOpenTag.substring(closeEnd + 1);
            } else {
              inThink = true;
              remaining = '';
            }
          } else {
            inThink = true;
            remaining = '';
          }
        } else {
          inThink = true;
          remaining = '';
        }
      } else {
        result += remaining;
        remaining = '';
      }
    }
  }

  return { text: result, inThinkBlock: inThinkBlock };
}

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
async function runOutputReviewPipeline(params: {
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

  // 第一次审核：审核对象是抑制后的最终文本
  const review = await reviewFinalAnswer({ question, answer, contexts });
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
  const rewriteMessages: BaseMessage[] = [
    ...messages,
    new AIMessage(answer),
    new HumanMessage(buildRewriteInstruction(review.reason)),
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
      return { finalText: revised.trim() ? composedRevised() : answer };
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

    // 二次审核：不通过也照发内容（绝不空白），仅把结果如实告知前端
    // （审核对象与首次审核同口径：含保全资产块的完整修正文本）
    const second = await reviewFinalAnswer({
      question,
      answer: composedRevised(),
      contexts,
    });
    sendReviewResult(res, { status: 'revised', reviewPassed: second.pass });
    return { finalText: composedRevised() };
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
    return { finalText: revised.trim() ? composedRevised() : answer };
  }
}

/**
 * 估算字符串占用的 token 数（粗略，用于历史裁剪和预算计算）。
 * 经验值：中文每 1.5 字 ≈ 1 token；英文/数字/符号每 4 字符 ≈ 1 token。
 * 真实计费请用厂商提供的 tokenizer，本函数仅用于上下文窗口预算（误差可接受）。
 */
function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars / 1.5 + otherChars / 4);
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
 * 根据模型上下文窗口大小计算历史消息的 token 总预算
 * FC 模式下需要扣除工具 Schema 占用的 token
 */
function computeTotalBudgetForModel(isFCMode: boolean): number {
  const modelId = getCurrentModelId();
  const caps = getModelCapabilities(modelId);
  const modelConfig = buildModelConfig(modelId, { isFCMode });
  const modelCtx = modelConfig.numCtx ?? caps.contextLength;
  const isSmallContext = caps.contextLength < 8192;
  // 预留 System Prompt + 工具 Schema + 输出空间
  const systemPromptTokens = isSmallContext ? 800 : 1500;
  const toolSchemaTokens = isFCMode ? (isSmallContext ? 600 : 1500) : 0;
  const outputReserve = isSmallContext ? 800 : 2000;
  const budget =
    modelCtx - systemPromptTokens - toolSchemaTokens - outputReserve;
  return Math.max(budget, 500); // 至少保留 500
}

interface HistoryBudget {
  maxRounds: number; // 允许传入的历史轮数（1轮 = user + assistant）
  budgetUsed: number; // 已被知识库/图片占用的预算
  budgetRemaining: number; // 剩余可用于历史的预算
}

/**
 * 基于模型上下文计算可传入的历史轮数
 * 策略：保留最近 N 轮对话，更早的由摘要替代
 * 小上下文模型（<8192）：N=3 轮
 * 大上下文模型（≥8192）：N=5 轮
 */
function computeHistoryBudget(params: {
  totalBudget: number;
  knowledgeContextLength: number;
  imageCount: number;
  history: Array<{ role: string; content: string }>;
}): HistoryBudget {
  const { totalBudget, knowledgeContextLength, imageCount } = params;

  let budgetUsed = 0;

  // 知识库结果占用预算
  if (knowledgeContextLength > 0) {
    budgetUsed += estimateTokens(knowledgeContextLength.toString());
  }

  // 图片占用预算（每张约 1000 tokens）
  budgetUsed += imageCount * 1000;

  const budgetRemaining = Math.max(0, totalBudget - budgetUsed);

  // 基于模型上下文决定保留轮数
  const modelId = getCurrentModelId();
  const caps = getModelCapabilities(modelId);
  const maxRounds = caps.contextLength < 8192 ? 3 : 5;

  return { maxRounds, budgetUsed, budgetRemaining };
}

/**
 * 按轮次切片历史消息
 * 1轮 = 1个 user 消息 + 紧随其后的 assistant 消息
 * 保留最近 maxRounds 轮，更早的由摘要替代
 */
function sliceHistoryByRounds(
  history: Array<{ role: string; content: string; images?: string[] }>,
  maxRounds: number,
): Array<{ role: string; content: string; images?: string[] }> {
  if (!history || history.length === 0 || maxRounds <= 0) return [];

  // 从后往前数轮次
  let roundsFound = 0;
  let sliceStart = history.length;

  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user') {
      roundsFound++;
      if (roundsFound > maxRounds) break;
      sliceStart = i;
    }
  }

  return history.slice(sliceStart);
}

// ==================== Token 用量记录 ====================

export interface UsageData {
  userId: string;
  sessionId?: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  historyCount: number;
  usedKnowledgeBase: boolean;
  imageCount: number;
  responseTimeMs: number;
  userMessage: string;
  assistantMessage?: string;
  /**
   * 本题检索命中的知识库文档 ID 集合（已去重，benchmark 评测用）
   * FC 模式 = 跨全部工具轮次聚合的 search_knowledge_base 命中；
   * RAG 注入模式 = retrievalResults 中带 documentId 的条目
   */
  retrievedDocumentIds?: string[];
  /** 本题检索命中并参与生成的知识库上下文文本（benchmark 评测用，与上面一一对应但独立去重） */
  retrievedContexts?: string[];
  /**
   * 本轮回答的引用列表（可验证生成）。
   * 随 onUsageComplete 上抛 → Controller 服务端自动落库时一并写入 chat_history.citations。
   * 为什么必须在落库链路上：落库行若无引用，生成结束后 chat_history 广播触发的
   * 前端全量重拉会用无引用的行覆盖内存里刚挂上的引用（角标首渲消失，手动刷新才出现）。
   */
  citations?: Array<{
    ref: number;
    documentId: string;
    title: string;
    snippet: string;
  }>;
  /**
   * 本轮回答需要落库的磁盘分析入口卡片。
   * 由 suggest_disk_cleanup 在请求级收集器登记，随 onUsageComplete 上抛 →
   * Controller 服务端落库时一并写入 chat_history.diskActions。
   * 为什么必须在落库链路上：落库行若无卡片，自动落库广播触发的会话刷新
   * 会用无卡片的数据库行覆盖前端内存，表现为卡片闪一下消失。
   */
  diskActions?: DiskActionCardPayload[];
}

/**
 * 把 LangChain Message 数组的 input 估算为 token 数。
 * 用于流式结束后回调 onUsageComplete 上报"输入 token 数"。
 * - 字符串内容直接走 estimateTokens
 * - 多模态数组内容（多模态消息）：text 部分按字符估，每张图片固定计 1000 tokens
 *   （这是 OpenAI / Anthropic 公开的 tile-based 图片计费下限的近似值）
 */
function estimateTokensFromMessages(messages: Array<any>): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === 'string') {
          total += estimateTokens(part);
        } else if (part.text) {
          total += estimateTokens(part.text);
        } else if (part.type === 'image_url') {
          total += 1000; // 图片约 1000 tokens
        }
      }
    }
  }
  return total;
}

// 系统提示词 - 定义模型的角色和任务
// ### 注意事项
// 1. **代码必须可直接运行**：复制粘贴到浏览器即可运行
// 2. **包含完整样式**：不要让用户补充任何 CSS
// 3. **颜色值精确**：使用从设计图中分析出的准确 hex 值
// 4. **布局还原度高**：尽可能还原设计稿的视觉效果`;
const SYSTEM_PROMPT = `你是一个全能助手`;

/**
 * 根据当前注册的工具动态构建 FC 模式 System Prompt。
 *
 * 【为什么动态构建】
 *   不同部署环境注册的工具集不同（如本地小模型可能只开 search/calculate，
 *   云端大模型才开 generate_image / send_notification）。如果硬编码完整规则，
 *   小模型会被无关工具描述污染上下文，浪费有限的 context 长度。
 *
 * 【构建步骤】
 *   1) 读取 getAvailableToolNames()——从工具注册中心拿到当前已启用的工具名。
 *   2) 在 toolDescriptions 字典里找到每个工具的中文描述，拼成 toolList 列表。
 *   3) 拼通用规则（始终包含的 6 条："不调用工具的场景 / 重复调用 / 引用结果" 等）。
 *   4) 按工具按需追加专属规则（只有该工具被注册时才追加）。
 *   5) 最后追加兜底声明："不存在的工具不要编造、上下文截断时不要假设"等。
 *
 * 【返回】拼好的多行字符串，作为 SystemMessage 的 content。
 * 【调用方】promptWithFunctionCalling 在每次请求开头都会调用一次（因工具集可能热更新）。
 */
function buildFCSystemPrompt(): string {
  const availableTools = getAvailableToolNames();

  // 工具描述映射
  const toolDescriptions: Record<string, string> = {
    search_knowledge_base: '搜索知识库中与查询相关的文档内容',
    search_web: '联网搜索实时信息',
    get_weather:
      '查询指定城市的天气信息（实时天气、7天预报、24小时逐小时预报）',
    calculate: '执行精确的数学计算（支持大数运算、科学计算、三角函数、对数等）',
    manage_session:
      '管理用户的会话（对话），包括创建、删除、重命名、置顶/取消置顶、切换、查询列表等',
    create_plan: '为复杂多步骤任务创建执行计划',
    update_plan_step: '更新计划中某个步骤的状态（完成/失败/跳过）',
    get_plan: '查看当前执行计划的进度',
    crawl_webpage: '深度抓取指定网页的完整内容（当搜索摘要不够详细时使用）',
    create_document: '在知识库中创建新文档',
    update_document: '更新知识库中已有文档的内容',
    summarize_document: '对指定文档生成摘要',
    compare_documents: '对比两个文档的差异',
    generate_chart:
      '根据数据生成图表（折线图、柱状图、饼图等），返回 imageUrl 可嵌入邮件',
    generate_image: '根据文字描述生成图片（文生图）',
    create_mindmap: '生成思维导图，返回 imageUrl 可嵌入邮件',
    generate_document:
      '把回复正文导出为 PDF / Word(docx) / HTML / Markdown(md) 文件；调用时只需 title + format，正文写在回复正文里由系统自动取用，生成后返回 fileUrl 可作邮件附件',
    // ---------------- 外部 API 集成工具（方案 A） ----------------
    send_notification:
      '发送通知到飞书消息、邮件、Webhook（钉钉/企业微信群机器人），用于把任务结果主动推送给用户或团队',
    query_database:
      '查询外部业务数据库（仅支持 SELECT 语句），自动经过 SQL 安全网关校验，可用于统计订单/用户/销售等业务数据',
    mcp_proxy:
      '通过 MCP（Model Context Protocol）调用外部生态工具（如 GitHub、文件系统、Slack、Notion 等），用于扩展能力',
  };

  // 工具列表
  const toolList = availableTools
    .filter((name) => toolDescriptions[name])
    .map((name) => `- ${name}：${toolDescriptions[name]}`)
    .join('\n');

  // 通用规则（始终包含）
  let prompt = `你是一个全能助手，你可以使用工具来帮助回答用户问题。

当前可用工具：
${toolList}

工具使用规则：
1. 当你能够直接回答问题（如通用知识、闲聊、简单的加减乘除等）时，不需要调用任何工具
2. 调用工具时，构造精确的查询语句，以提高搜索结果的相关性
3. 基于工具返回的结果回答用户问题，在回答中标注信息来源
4. 如果工具返回的结果与用户问题无关：
   - 对于通用知识问题（如"什么是光合作用"），可以说明后基于自身知识回答
   - 对于涉及用户文档/知识库的问题（如用户提到"文档""规范""规定"等），必须明确告知"知识库中未找到相关内容"，严禁基于自身知识编造文档中不存在的内容
5. 同一个工具可以多次调用，但每次调用的参数必须对应不同的信息需求；禁止用相同或近似的参数重复调用同一工具
6. 收到工具返回结果后，优先基于结果生成最终回答；只有当结果明显不足以回答（缺少关键实体/时间/数值等）时，才允许换用不同关键词补充检索 1~2 次，禁止为此反复调用其他无关工具
7. 如果知识库搜索已返回相关结果，不要用相似的关键词重复查询。每次查询必须基于不同的信息需求
8. 如果搜索结果不足以回答，尝试更换搜索策略（如缩短关键词、换用实体名称），而非简单添加修饰词
9. 连续两次搜索结果相似时，直接基于已有信息回答，不要第三次查询
10. 生成最终回答前自检：核对问题要求的每个要素（实体/数值/时间/条件）在已获取的资料中是否都有依据；依据齐全才作答，个别要素缺失时明确说明"资料中未提及该要素"，禁止用推测补齐缺失要素`;

  // 按工具追加专属规则
  if (availableTools.includes('search_knowledge_base')) {
    prompt += `\n\n知识库搜索规则：
- 当用户的问题可能涉及已上传的文档、知识库中的信息时，优先调用 search_knowledge_base
- 如果 search_knowledge_base 返回空结果或结果与问题无关，必须如实告知用户"知识库中未找到相关内容"
- 严禁在知识库没有相关内容时，凭自身知识编造文档中的具体条款、规范、数据等内容
- 可以建议用户：检查文档是否已发布到知识库，或换一种关键词重新提问
- 回答必须 100% 扎根于检索到的资料内容，不得用自身知识补充资料中不存在的条款、规范、数据
- 资料中包含多条相关条目时，必须穷尽并逐条完整列出，不得省略、概括或只挑其中一条
- 涉及名称、时间、数量、指标、步骤等细节时，按资料原文表述回答，不要改写为模糊描述
- 若资料只覆盖问题的一部分，先列出已有信息，再明确说明"资料中未涉及：[具体缺失点]"
- 工具结果中的【图片 N】块包含图片描述和可访问的图片 URL（格式：![图片 N](http://...)）。
  当回复涉及图片内容时，请直接使用该 URL 以 ![描述](URL) 格式在回答中展示图片，让用户能直接看到原图。
  不要使用 ![](images/xxx.jpg) 这种相对路径格式，必须使用工具结果中提供的完整 URL`;
  }

  if (availableTools.includes('search_web')) {
    prompt += `\n\n联网搜索规则：
- 当用户的问题涉及最新新闻、实时数据、当前事件时，调用 search_web
- 如果不确定知识库中是否有相关信息，可以同时调用 search_knowledge_base 和 search_web
- 默认使用 search_std，需要深度搜索时使用 search_pro
- 用户问"今天"的新闻：设置 recency_filter 为 oneDay；"最近"：oneWeek；"本月"：oneMonth`;
  }

  if (availableTools.includes('get_weather')) {
    prompt += `\n\n天气查询规则：
- 当用户询问天气、温度、湿度等问题时，必须使用 get_weather，不要用 search_web
- 当前/现在天气：type=now（默认）；未来几天：type=daily；逐小时：type=hourly
- city 参数支持中文城市名（如"北京"）或城市ID`;
  }

  if (availableTools.includes('calculate')) {
    prompt += `\n\n计算规则：
- 当用户需要进行复杂的数学运算时，调用 calculate 确保结果精确`;
  }

  if (availableTools.includes('manage_session')) {
    prompt += `\n\n会话管理规则：
- 新建对话：action=create，可选提供 title
- 删除对话：action=delete，需要 session_id
- 重命名：action=rename，需要 session_id 和 title
- 置顶/取消置顶：action=pin/unpin，需要 session_id
- 切换对话：action=switch，需要 session_id
- 查看会话：action=list；搜索：action=search，提供 keyword
- 添加标签：action=add_tag，需要 session_id 和 tag
- 移除标签：action=remove_tag，需要 session_id 和 tag
- 设置分类：action=set_category，需要 session_id 和 category
- 查看所有标签：action=list_tags`;
  }

  if (availableTools.includes('create_plan')) {
    prompt += `\n\n规划规则：
- 对于需要3个以上步骤的复杂任务，先调用 create_plan 创建执行计划
- 每完成一个步骤，调用 update_plan_step 更新状态，并在 output 字段中传递结构化数据供后续步骤引用
- 用户询问进度时，调用 get_plan 查看
- 简单问题不需要创建计划，直接回答即可

数据绑定（步骤间数据传递）：
- 当后续步骤需要使用前序步骤的输出时，在 create_plan 的 step 中声明 inputMapping
- inputMapping 格式：{ "参数名": "$stepN.output" } 或 { "参数名": "$stepN.output.字段路径" }
- 例：第2步需要使用第1步搜索结果的 results 字段：inputMapping={ "data": "$step1.output.results" }
- 系统会在执行第2步前自动解析 $stepN.output 表达式，把实际值填入参数
- 你不需要在第2步的工具调用参数里手动复制第1步的结果，只需在 create_plan 时声明 inputMapping`;
  }

  if (availableTools.includes('crawl_webpage')) {
    prompt += `\n\n网页抓取规则：
- 当 search_web 返回的摘要信息不够详细，需要获取网页全文时，调用 crawl_webpage
- 需要提供完整的网页 URL
- 如果网页是动态渲染的（如 SPA），可设置 enable_js_rendering=true（较慢，仅在必要时使用）`;
  }

  if (availableTools.includes('create_document')) {
    prompt += `\n\n文档操作规则：
- 创建文档：create_document，需要提供 title 和 content
- 更新文档：update_document，需要提供 documentId 和新 content
- 生成摘要：summarize_document，需要提供 documentId
- 对比文档：compare_documents，需要提供两个文档的 documentId1 和 documentId2
- 文档内容支持 Markdown 格式`;
  }

  if (availableTools.includes('generate_chart')) {
    // ⚠️ 契约词汇（生产案例 2026-10-13）：series 数据字段必须是 ECharts 原生的
    // `data`。此规则曾教 `values`，与工具 description 的 `data` 冲突，模型混用
    // 两套词汇导致 ECharts 静默忽略数据画出空图。改词汇时两处必须同步
    prompt += `\n\n图表生成规则：
- 当用户要求生成图表、数据可视化时，必须调用 generate_chart 工具，不要仅用文字描述
- 支持图表类型：line（折线图）、bar（柱状图）、pie（饼图）、scatter（散点图）、radar（雷达图）、heatmap（热力图）、funnel（漏斗图）
- 可以直接提供 echartsOption（完整 ECharts 配置），也可以提供 chartType + data 让工具自动构建
- series 数据字段必须用 ECharts 原生的 data：line/bar 为 { labels: string[], series: Array<{name, data: number[]}> }；pie 为 { items: Array<{name, value}> }。禁止用 values 字段名传数据，ECharts 不认识会画出空图
- echartsOption 路径同理：series 数组每一项必须含 type 和 data，如 { series: [{ type: "line", name: "气温", data: [25, 22] }] }
- 工具返回 imageUrl 字段（图表的静态 PNG 图片 URL），如果用户要求发图表邮件，把 imageUrl 传给 send_notification 的 attachments 字段即可`;
  }

  if (availableTools.includes('generate_image')) {
    prompt += `\n\n文生图规则：
- 当用户要求生成图片、画图、绘图时，必须调用 generate_image 工具，不要仅用文字描述
- 模型选择：wan2.7-image-pro（高质量，细节丰富，适合精细图片）和 wan2.7-image（快速生成，适合简单图片）
- 用户未指定模型时默认使用 wan2.7-image-pro；用户要求快速生成时使用 wan2.7-image
- 回答时请根据工具返回结果中标注的实际模型名称来描述，不要自行推测使用的模型
- prompt 描述越详细，生成效果越好，建议包含主体、风格、颜色、构图等要素
- 支持尺寸：512*512、768*768、1024*1024、1024*1536、1536*1024
- 图片只需展示一次，使用 ![描述](URL) 格式，不要重复输出同一张图片`;
  }

  if (availableTools.includes('create_mindmap')) {
    prompt += `\n\n思维导图规则：
- 当用户要求生成思维导图时，必须调用 create_mindmap 工具，不要仅用文字描述
- 需要提供 title（中心主题）和 content（Mermaid mindmap 语法的内容）
- content 格式示例：root((中心主题))\\n  分支1\\n    子分支1-1\\n  分支2\\n    子分支2-1
- 适用于整理知识结构、梳理逻辑关系、总结归纳等场景
- 工具返回 imageUrl 字段（Mermaid Ink 渲染的静态 PNG 图片），如果用户要求发思维导图邮件，把 imageUrl 传给 send_notification 的 attachments 字段即可`;
  }

  if (availableTools.includes('generate_document')) {
    prompt += `\n\n文档生成规则（PDF / Word / Excel / HTML / Markdown）：
- 当用户要求"生成 PDF/Word/docx/HTML/Markdown/md 文档/Excel 表格/xlsx"、"导出为文件"、"做一份报告/手册"等场景时，调用 generate_document
- 调用时只传 title（文档标题）和 format（'pdf' / 'docx' / 'html' / 'md' / 'xlsx' 五选一），**不要把正文塞进 content 参数**
- 文档正文必须用显式标记包裹：正文第一行单独写 <!--doc-body-->，最后一行单独写 <!--/doc-body-->。只有两个标记之间的内容会写进文件；标记之外的内容是给用户看的聊天说明，不会进入文件（所以"文件已生成"这类话要写在标记外）
- 标记内使用标准 Markdown（# 标题、- 列表、**加粗**、表格、> 引用）；插图用**独立一行**的 ![图片说明](https://...) 语法，系统会下载图片并嵌入文件
- 标记内不要放 \`\`\`echarts / \`\`\`mermaid 代码块（这类交互图表只用于聊天展示，不会进入文件）
- 用户未指定格式时，默认选 pdf（最通用、可直接打印）；要求"可编辑"时选 docx；只在网页查看选 html；用户明确要"Markdown / md / 源文件"时选 md
- 【Excel 专用】用户要求生成 Excel/xlsx/表格文件时 format 选 'xlsx'，此时标记内的正文**不能**写普通叙述性 Markdown，必须按 sheet 结构化文本编写：每个工作表以 \`Sheet: 工作表名\` 标题行开头，随后每行一条 CSV 数据（第一行是表头，单元格用逗号分隔，含逗号的单元格用双引号包裹），多个工作表之间用空行分隔。示例：\n  Sheet: 销售明细\n  月份,产品,销售额\n  1月,产品A,12000\n  1月,产品B,8500
- 【Excel 关联汇总】当多个工作表存在引用关系（如汇总表按产品引用明细表的销售额），**不要**把汇总值直接写成死数：汇总表的引用列留空（逗号间什么都不写），并在该工作表数据区之前单独写指令行 \`LookupFill: 本表引用列名|本表键列名|来源工作表名|来源键列名|来源值列名\`，如 \`LookupFill: 销售额|产品|明细表|产品|销售额\`——系统会自动写成 INDEX/MATCH 公式，用户改明细数字时汇总会联动更新
- 【Excel 行内公式】同一工作表内的合计/占比/同比等计算，值直接以 = 开头写真实 Excel 公式（如合计行销售额写 \`合计,=SUM(B2:B4),=SUM(C2:C4)\`，占比列写 \`产品A,,=B2/$B$5\`），引用按最终 Excel 地址（默认首行是表头第 1 行，数据从第 2 行起；若写了 HeaderRow/TotalRow 指令行，指令不占数据行号需自行换算）。写成公式后用户改任何数字，合计与占比都会自动重算。**注意：公式里含逗号时（如 SUMIF 条件、多参数函数），整个单元格必须用双引号包裹**，否则逗号会被当成 CSV 分隔符把公式切断——正确写法：\`"=SUMIF(明细表!$B$2:$B$4,$A2,明细表!$C$2:$C$4)"\`。公式只使用基础函数（SUM/AVERAGE/MIN/MAX/ROUND/IF/INDEX/MATCH/COUNT 等），**禁止** WEBSERVICE/HYPERLINK/INDIRECT 等外部引用类函数，引用必须落在本表实际数据范围内（引用越界或危险函数会被系统拒绝写公式）
- 只有在"要生成的文档内容与回复正文不一致"时，才通过 content 参数显式传入正文；此时工具会立即生成文件并返回 fileUrl
- 工具返回 fileUrl 字段（内部协议 fc://document/xxx），如果用户要求邮件发送，把 fileUrl 直接填入 send_notification.attachments[].url 即可。示例：先 generate_document({title:"周报",format:"pdf"}) 并把周报正文写在回复里，工具返回文件卡片后再 send_notification({channel:"email", title:"本周周报", content:"详见附件", recipients:["x@x.com"], attachments:[{filename:"周报.pdf", url: fileUrl}]})
- 不要把整段 Markdown 内容塞进 send_notification.content 当邮件正文——文档必须作为附件发送`;
  }

  if (availableTools.includes('execute_workflow')) {
    prompt += `\n\n工作流（流水线）规则：
- 当用户的需求涉及多个工具组合（如"搜索并画图"、"搜索并整理为文档"）且匹配某个预置流水线时，优先调用 execute_workflow，比手动调用多个工具更稳定
- templateId 必须从工具描述中列出的可用流水线 ID 中选择
- userInput 传入用户的原始问题或主题
- 如果没有匹配的预置流水线，请改用 create_plan 创建自定义计划，并通过 inputMapping 实现步骤间数据传递`;
  }

  // ---------------- 外部 API 集成工具（方案 A） ----------------
  if (availableTools.includes('send_notification')) {
    prompt += `\n\n通知发送规则（两阶段交付架构）：
- 当用户要求"通知/提醒/告诉/发邮件/发消息/推送/告知"等场景时，调用 send_notification
- 【重要·新语义】调用 send_notification 只是"登记交付计划"，真实发送发生在本轮回复结束后由系统统一执行（附件完整性校验+幂等去重后发送）。因此：登记成功后**不要**对用户说"邮件已发送"，应说"交付已安排/正在发送"；真实的发送结果会由系统以回执形式直接展示给用户
- 如果用户的请求中缺少必要参数（收件人、主题等），请一次性列出所有缺失信息让用户补充，不要逐条追问
- channel 必须从 'feishu'（飞书）、'email'（邮件）、'webhook'（钉钉/企业微信群机器人）三选一
- title 是通知标题（邮件主题/卡片标题），content 是通知正文（支持 Markdown）
- recipients 是接收人列表：feishu 通道传 open_id 或邮箱地址；email 通道传邮箱地址；webhook 通道无需此字段
- webhookUrl 仅 channel=webhook 时必填，必须是 https 开头的外网地址
- 【重要】同一次回复最多登记 3 个交付计划。给多个接收人发相同内容时，把所有接收人放进同一次调用的 recipients 数组；只有"不同内容发给不同人"才需要多次调用
- 也可作为工作流末尾步骤，把搜索/分析结果主动推送出去
- 如果用户要求发图表/思维导图邮件：先调用 generate_chart 或 create_mindmap，拿到返回的 imageUrl 字段，再将 imageUrl 填入 send_notification.attachments。示例：先 generate_chart(...) 得到 { imageUrl: "<chart-url>" }，再 send_notification({ channel:"email", content:"分析结果", attachments:[{filename:"chart.png", url: imageUrl}] })。绝对不要把 ECharts 配置代码或 Mermaid 文本当正文发出去——图表必须作为附件图片嵌入邮件
- 如果用户要求发图片邮件：先调用 generate_image 生成图片，拿到返回的 images[].url 后，再调用 send_notification，把图片 URL 填入 attachments 字段。示例：send_notification({channel:"email", title:"星空图片", content:"这是自动生成的星空图片", recipients:["用户邮箱"], attachments:[{filename:"star-sky.png", url:"<generate_image返回的url>", cid:"img1"}]})
- 【重要·附件引用】attachments[].url 必须是工具在本轮真实返回的地址。引用不存在或已过期的附件会导致整封邮件被拒发（宁可不发也不发残缺邮件），请只引用真实 URL
- attachments 支持所有常见文件格式：图片(png/jpg/gif/webp)自动内嵌正文，PDF/Word/Excel/Markdown/txt/zip 等作为附件附在邮件中。系统自动根据文件扩展名识别 MIME 类型`;
  }

  if (availableTools.includes('query_database')) {
    prompt += `\n\n数据库查询规则：
- 当用户询问业务数据（订单、销售额、用户数、统计、报表等需要查表的问题）时，调用 query_database
- sql 参数必须是 SELECT 语句（INSERT/UPDATE/DELETE 等会被安全网关拒绝）
- 自动经过 AST 校验：表名白名单 + 强制 LIMIT，无需手动添加 LIMIT
- purpose 参数描述本次查询的业务目的，会展示在用户确认弹窗中
- 查询结果可后续传给 generate_chart 进行可视化（建议主动询问用户是否需要画图）`;
  }

  if (availableTools.includes('mcp_proxy')) {
    prompt += `\n\nMCP 工具调用规则：
- 当需要使用 MCP（Model Context Protocol）生态工具（如 GitHub、文件系统、Slack、Notion 等）时，调用 mcp_proxy
- 必须从工具描述中列出的"已接入工具"里选择具体的 server 和 tool
- arguments 是传给具体 MCP 工具的参数对象，结构由该工具的 inputSchema 决定
- 此调用属于高风险操作，会弹出用户确认弹窗，请在调用前清楚地向用户说明你将要做什么`;
  }

  // 兜底声明：工具不可用时的处理 + 上下文策略
  prompt += `\n\n重要规则：
- 如果你需要的工具不在上述可用列表中，请直接告知用户该功能当前不可用，并建议切换到云端模型获取完整功能
- 不要编造工具调用，不要猜测工具的参数格式
- 如果之前的对话内容被截断或存在摘要，请基于当前可见的信息回答，不要假设或编造已丢失的内容
- 如果工具返回的结果标注为"部分结果"，请基于已有信息直接回答，不要重复调用该工具`;

  return prompt;
}
/**
 * 从 URL 下载图片并转换为 base64 格式
 * @param imageUrl 图片的 URL 地址
 * @returns base64 格式的数据 URL（如：data:image/png;base64,xxxxx）
 */
async function downloadImageAsBase64(imageUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // 判断使用 http 还是 https 模块
    const protocol = imageUrl.startsWith('https') ? https : http;

    const request = protocol.get(imageUrl, (response) => {
      // 检查响应状态码
      if (response.statusCode !== 200) {
        reject(new Error(`无法下载图片，状态码: ${response.statusCode}`));
        return;
      }

      // 获取内容类型
      const contentType = response.headers['content-type'] || 'image/jpeg';

      // 收集图片数据
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      response.on('end', () => {
        // 合并所有数据块
        const buffer = Buffer.concat(chunks);
        // 转换为 base64 字符串
        const base64 = buffer.toString('base64');
        // 构建数据 URL：data:image/jpeg;base64,xxxxx
        const dataUrl = `data:${contentType};base64,${base64}`;
        resolve(dataUrl);
      });

      response.on('error', (error) => {
        reject(new Error(`下载图片失败: ${error.message}`));
      });
    });

    request.on('error', (error) => {
      reject(new Error(`请求图片失败: ${error.message}`));
    });

    // 设置超时
    request.setTimeout(10000, () => {
      request.destroy();
      reject(new Error('下载图片超时'));
    });
  });
}

/**
 * 处理图片 URL，转换为适合多模态模型的数据格式
 * 本地图片会下载并转为 base64，远程图片保持原 URL
 * @param imageUrl 图片的 URL 地址
 * @returns 处理后的图片 URL（base64 或原始 URL）
 */
async function processImageUrl(imageUrl: string): Promise<string> {
  if (
    imageUrl.startsWith(`${config.serverBaseUrl}/files/`) ||
    imageUrl.startsWith(
      config.serverBaseUrl.replace('http://', 'https://') + '/files/',
    )
  ) {
    logger.info('检测到本地图片，开始下载', {
      module: 'PromptService',
      imageUrl,
    });
    try {
      const base64DataUrl = await downloadImageAsBase64(imageUrl);
      logger.info('本地图片转换成功', { module: 'PromptService' });
      return base64DataUrl;
    } catch (error) {
      logger.error('本地图片下载失败，使用原始 URL', {
        module: 'PromptService',
        error: String(error),
      });
      return imageUrl;
    }
  }
  return imageUrl;
}

/**
 * 将 Markdown 格式的消息转换为 LangChain 多模态消息格式
 * 支持的图片格式：
 * - Markdown 图片：![alt](url)
 * - 普通链接：[text](url)
 *
 * @param text 用户输入的文本（可能包含 Markdown 图片语法）
 * @returns LangChain 消息内容格式（数组，包含文本和图片）
 */
async function convertToMultimodalContent(
  text: string,
): Promise<Array<{ type: string; text?: string; image_url?: string }>> {
  logger.debug('开始转换多模态内容', {
    module: 'PromptService',
    textLength: text.length,
  });

  // 正则表达式匹配 Markdown 图片语法：![alt](url)
  const markdownImageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;

  // 如果没有匹配到图片，返回纯文本格式
  if (!markdownImageRegex.test(text)) {
    logger.debug('未检测到 Markdown 图片语法，返回纯文本', {
      module: 'PromptService',
    });
    return [{ type: 'text', text }];
  }

  // 重置正则表达式的 lastIndex
  markdownImageRegex.lastIndex = 0;

  logger.info('检测到 Markdown 图片语法', { module: 'PromptService' });

  // 用于存储转换后的内容块
  const contentBlocks: Array<{
    type: string;
    text?: string;
    image_url?: string;
  }> = [];

  // 用于追踪已处理的文本位置
  let lastIndex = 0;
  let match;

  // 遍历所有匹配的图片
  while ((match = markdownImageRegex.exec(text)) !== null) {
    // 获取匹配前的文本
    const beforeText = text.substring(lastIndex, match.index);

    // 如果有文本内容，添加为文本块
    if (beforeText.trim()) {
      contentBlocks.push({ type: 'text', text: beforeText });
    }

    // 获取图片 URL
    const imageUrl = match[2];
    logger.debug('检测到图片 URL', { module: 'PromptService', imageUrl });

    // 检查是否是本地服务器的图片
    if (
      imageUrl.startsWith(`${config.serverBaseUrl}/files/`) ||
      imageUrl.startsWith(
        config.serverBaseUrl.replace('http://', 'https://') + '/files/',
      )
    ) {
      try {
        // 下载图片并转换为 base64 格式
        logger.info('开始下载图片并转换为 base64', { module: 'PromptService' });
        const base64DataUrl = await downloadImageAsBase64(imageUrl);
        logger.info('图片下载并转换成功', {
          module: 'PromptService',
          base64Length: base64DataUrl.length,
        });
        contentBlocks.push({
          type: 'image_url',
          image_url: base64DataUrl, // 使用 base64 数据 URL
        });
      } catch (error) {
        // 如果下载失败，记录错误但仍然添加原始 URL
        logger.error('下载图片失败', {
          module: 'PromptService',
          error: String(error),
        });
        contentBlocks.push({
          type: 'image_url',
          image_url: imageUrl, // 降级使用原始 URL
        });
      }
    } else {
      // 对于外部 URL，直接使用原始 URL
      logger.debug('使用外部图片 URL', { module: 'PromptService' });
      contentBlocks.push({
        type: 'image_url',
        image_url: imageUrl,
      });
    }

    // 更新位置
    lastIndex = match.index + match[0].length;
  }

  // 处理最后剩余的文本
  const remainingText = text.substring(lastIndex);
  if (remainingText.trim()) {
    contentBlocks.push({ type: 'text', text: remainingText });
  }

  logger.debug('多模态内容转换完成', {
    module: 'PromptService',
    blockCount: contentBlocks.length,
  });

  return contentBlocks;
}

/**
 * 处理用户消息，生成适合多模态模型的输入格式
 * @param promptText 用户输入的文本
 * @returns HumanMessage 对象，支持文本和图片混合内容
 */
async function createUserMessage(promptText: string): Promise<HumanMessage> {
  const content = await convertToMultimodalContent(promptText);

  return new HumanMessage({
    content: content,
  });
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
async function promptWithFunctionCalling(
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
  // 根据用户输入选择最合适的 Agent，决定 system prompt 增量和工具白名单
  // 路由失败时回落到 general Agent，不阻断主流程
  const routing = routeRequest(promptText);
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
  const intentDetection = detectToolIntent(promptText || '');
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
        '\n\n注意：用户本轮想清理、扫描或检查磁盘。请调用 suggest_disk_cleanup 工具给出「磁盘分析」入口卡片，'
        + '并说明：开启自动打开时会直接弹窗并预选盘符，管理员权限下自动开始扫描，否则等待用户点击开始；'
        + '不要删除任何文件；不要声称已经扫描或已经清理。';
      // 多意图时补一条顺序约束：磁盘报告必须来自真实扫描，发送不能抢跑
      const otherIntents = intentDetection.matchedTools.filter(
        (tool) => tool !== 'suggest_disk_cleanup',
      );
      if (otherIntents.length > 0) {
        fcSystemPrompt += `\n用户本轮还有其它诉求（${otherIntents.join('、')}）：请先给出磁盘入口卡片，`
          + '并说明扫描完成后系统会自动基于真实扫描结果生成报告并发送到用户指定渠道；'
          + '不要调用 send_notification 发送磁盘报告，不要编造扫描数据或报告内容，也不要声称已经发送。';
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

  if (userMemories && userMemories.length > 0) {
    const memoryText = userMemories.map((m, i) => `${i + 1}. ${m}`).join('\n');
    fcSystemPrompt += `\n\n=== 关于用户的记忆 ===\n以下是从历史对话中了解到的关于用户的信息，请在回答时参考：\n${memoryText}\n=== 用户记忆结束 ===`;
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
  if (effectiveImages && effectiveImages.length > 0) {
    userContent = [];
    if (promptText) {
      userContent.push({ type: 'text', text: promptText });
    }
    for (const imgUrl of effectiveImages) {
      const processedUrl = await processImageUrl(imgUrl);
      userContent.push({ type: 'image_url', image_url: { url: processedUrl } });
    }
  } else {
    userContent = await convertToMultimodalContent(promptText || '');
  }
  messages.push(new HumanMessage({ content: userContent }));

  const llm = createRateLimitedLLM(
    buildModelConfig(getCurrentModelId(), { isFCMode: true }),
    'streaming',
  );
  const currentModelId = getCurrentModelId();
  const caps = getModelCapabilities(currentModelId);
  const toolSchemas = await getToolSchemasForModel(currentModelId, {
    contextLength: caps.contextLength,
    supportsFC: caps.supportsFC,
    query: promptText,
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
  // 文档键 → 已分配的【文档 N】编号，跨轮持有：同一文档在第 2 轮再次命中时
  // 复用第 1 轮的编号，避免多轮检索各自从 1 编号导致模型看到的编号体系互相冲突
  const fcDocIndexByKey = new Map<string, number>();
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
  const collectedFileCards: Array<{
    key: string;
    filename: string;
    format: string;
    sizeBytes: number;
    downloadUrl: string;
    previewUrl: string;
    expiresAt: number;
    favorited: boolean;
  }> = []; // 收集 generate_document 生成的文件卡片
  // P1：请求级文档导出意图（每次请求独立创建，绝不放到模块作用域，避免并发请求互相污染）。
  // 模型调用 generate_document 只给 title + format 时登记在这里，流式结束后用本轮回复正文落盘。
  const docIntents: GenerateDocumentIntent[] = [];

  // 请求级磁盘入口卡片收集器（与 docIntents 同理，每次请求独立创建）。
  // suggest_disk_cleanup 在执行时把卡片登记到这里；流结束时随用量上报，
  // 由 Controller 在服务端落库——会话刷新重建消息时卡片不会丢失。
  const diskActions: DiskActionCardPayload[] = [];

  // 两阶段交付：请求级交付计划收集器（与 docIntents 同理，每次请求独立创建）。
  // send_notification 在聊天链路中只登记 DeliveryPlan（不真实发送），本函数末尾
  // 统一交给 DeliveryExecutor 执行——发送前完成附件引用完整性校验 + 幂等去重。
  // 根治（2026-11-19 生产案例）：① 同轮 Promise.all 并发导致邮件先于图片生成发出
  // ② 模型自愈/DSML 再次调用外发导致重复邮件。
  const deliveryPlans: DeliveryPlan[] = [];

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
        onUsageComplete({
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
            autoOpenDisk,
            // 两阶段交付：send_notification 登记交付计划，循环收口统一发送
            deliveryPlans,
            iteration,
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
                },
              );
              kbContextOverride = built.context;
              fcDocSources.push(...built.sources);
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
        // 追加全量【文档 N】↔ 片段对照（fcDocSources 按文档分组、编号跨轮全局唯一，
        // 与正文参考资料块严格同源），模型生成最终回答时按对照表标注（【文档 X】），
        // 流结束后 resolveCitations 据此解析。
        // 对照表片段截断为 120 字（完整内容已在工具结果原文里，此处仅供编号定位）。
        // 加 res 判定：headless 非流式路径（bench 评测）不注入，保证评测基线行为不因本功能漂移
        if (
          toolCall.name === 'search_knowledge_base' &&
          success &&
          fcDocSources.length > 0 &&
          res
        ) {
          const citationGuide = fcDocSources
            .map((s) => `【文档 ${s.index}】${s.title}：${s.snippet}`)
            .join('\n');
          finalContent += `\n\n=== 引用编号对照（当前已检索到的全部片段） ===\n${citationGuide}\n=== 回答规则：最终回答中每个依据句/段落末尾用（【文档 X】）标注来源，涉及多个来源写（【文档 1】【文档 3】）。编号必须来自上述对照表，不得编造 ===`;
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
      const aiTextIntent =
        !alreadyUsedTools && !isAskingUser
          ? detectToolIntent(textContent)
          : null;
      // 兜底正则：捕捉 detectToolIntent 漏掉的"自我宣言"模式
      // 这些是 LLM"嘴炮"的典型话术，覆盖 90% 中文 LLM 行为
      const selfDeclarationPattern =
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
                    autoOpenDisk,
                    // 两阶段交付：流式阶段的 send_notification 同样只登记，
                    // 与 FC 循环共用同一收集器，由循环收口统一发送
                    deliveryPlans,
                    iteration: streamRound,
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
          if (deliveryPlans.length > 0) {
            if (dsmlStreamCancelled || (isCancelled && isCancelled())) {
              // 取消守卫：与延迟文档同一口径——连接已断宁可不发
              logger.warn('交付收口：客户端已断开，丢弃交付计划（宁可不发）', {
                module: 'PromptService',
                count: deliveryPlans.length,
                dedupeKeys: deliveryPlans.map((p) => p.dedupeKey),
              });
              for (const p of deliveryPlans) {
                void clearPendingPlan(p.dedupeKey);
              }
              deliveryPlans.length = 0;
            } else {
              // DeliveryWorkspace 实现：先查本轮收集数组（内存命中零 IO），未命中
              // 再走权威存储兜底（resolveFcAssetFromStores）。
              // 文档/图表引用直接透传原 fc:// 地址（发送层已有该协议的下载/渲染逻辑），
              // Workspace 只负责"存在性校验"。
              //
              // 跨轮引用兜底（2026-11-20 生产案例）：dedupeKey 显示 send_notification
              // 在 iteration 0 就带着 4 个 fc:// 附件登记——模型通过 FC 资产缓存复用了
              // 上一轮生成的地址（该机制的存在意义就是跨轮引用）。只查本轮收集数组会把
              // 合法的跨轮引用误判为缺失而整封拒发。
              // 修复点 2：思维导图收集在 collectedMindmaps，旧实现误查 collectedChartOptions
              // 导致**本轮**生成的思维导图引用也必然拒发。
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

              const receipts = await executeDeliveryPlans(
                deliveryPlans,
                workspace,
              );
              // 已执行（成功/拒发均算）：删除 Redis 挂起记录，避免补偿扫描重复处理
              for (const p of deliveryPlans) {
                void clearPendingPlan(p.dedupeKey);
              }
              deliveryPlans.length = 0;

              // 回执以正文形式推给用户：模型只知道"已登记"，真实发送结果
              // 只在这里产生，必须显式告知（发送成功/拒发原因）
              for (const r of receipts) {
                const summary = r.success
                  ? `📨 已完成交付（${r.channel}，送达 ${r.delivered} 个接收人${r.refIds?.length ? `，回执 ${r.refIds.join('/')}` : ''}）`
                  : `⚠️ 交付未完成（${r.channel}）：${(r.errors || ['未知原因']).join('; ')}`;
                sendContent(res, `\n\n${summary}`);
                fcFullResponse += `\n\n${summary}`;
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
            }
          }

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
          if (fcDocSources.length > 0) {
            const resolvedCitations = resolveCitations(
              fcFullResponse,
              fcDocSources,
            );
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
            onUsageComplete({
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
              assistantMessage: fcFullResponse,
              retrievedDocumentIds: [...fcRetrievedDocIds],
              retrievedContexts: fcRetrievedContexts,
              citations: fcCitations,
              diskActions: diskActions.length > 0 ? diskActions : undefined,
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
              onUsageComplete({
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
              // fallback 一次性输出路径同样推送引用（与主流式路径口径一致）
              if (fcDocSources.length > 0) {
                const resolvedCitations = resolveCitations(
                  fallbackContent,
                  fcDocSources,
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
          onUsageComplete({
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

      // 强制回答路径同样推送引用（口径与主流式路径一致）
      let forcedCitations: Array<{
        ref: number;
        documentId: string;
        title: string;
        snippet: string;
      }> = [];
      if (fcDocSources.length > 0) {
        const resolvedCitations = resolveCitations(fullResponse, fcDocSources);
        if (resolvedCitations.citations.length > 0) {
          forcedCitations = resolvedCitations.citations;
          sendCitations(res, forcedCitations);
        }
      }
      res.end();

      // 记录 token 用量
      if (onUsageComplete) {
        onUsageComplete({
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
        onUsageComplete({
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

/**
 * ============================================================================
 * 【对外导出主入口】把用户消息转换为最终回复（流式或一次性）。
 *
 * 这是整个 prompt 模块对 Service 层暴露的唯一入口（除少量辅助导出外）。
 * Controller 收到 /chat 请求后，会经 Service 层组装 history / summary / memories
 * 等上下文，然后调用本函数。
 *
 * 【两条主路径】
 *   1) FC 模式：当前模型支持 Function Calling 时（modelInfo.supportsFunctionCalling===true），
 *      调 promptWithFunctionCalling，让模型自主决定何时调工具。
 *   2) RAG 注入模式：模型不支持 FC，或 FC 路径抛出 FCFallbackError 时降级至本路径。
 *      策略是先用向量库检索拼上下文（RAG），再让模型基于上下文回答。
 *
 * 【降级复用】
 *   FC 模式失败时，如果它已经在内部检索过知识库（fcError.knowledgeBaseResult），
 *   会复用结果跳过 RAG 模式的重复检索，避免一次额外的向量查询开销。
 *
 * 【参数】与 promptWithFunctionCalling 完全一致，参考其 JSDoc。
 * 【返回】与 promptWithFunctionCalling 一致：流式时直接写 res；非流式时返回 AIMessage。
 * ============================================================================
 */
export const promptTemplate = async (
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
) => {
  const modelInfo = getModelInfo();
  let fcError: any = null;

  if (modelInfo.supportsFunctionCalling) {
    logger.info('当前模型支持Function Calling，使用FC模式', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
    });
    try {
      return await promptWithFunctionCalling(
        promptText,
        images,
        history,
        res,
        sessionSummary,
        userMemories,
        isCancelled,
        abortController,
        userId,
        sessionId,
        onUsageComplete,
        imageModel,
        autoOpenDisk,
      );
    } catch (err: any) {
      fcError = err;
      logger.warn('FC模式失败，降级到RAG注入模式', {
        module: 'PromptService',
        error: err.message,
      });
    }
  } else {
    logger.info('当前模型不支持Function Calling，使用RAG注入模式', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
    });
  }

  // 检查 FC 降级时是否已获取知识库结果。降级时采用“复用 + 补检索”策略：
  // 1. 复用 FC 已拿到的知识库结果，避免失败现场的有用信息丢失；
  // 2. 同时用用户原始问题再检索一次，弥补 FC 工具 query 过窄或只保留最后一次结果导致的上下文不全。
  const fcFallbackKBResult =
    fcError instanceof FCFallbackError && fcError.knowledgeBaseResult
      ? fcError.knowledgeBaseResult
      : '';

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
  const seenContextContents = new Set<string>();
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
    const normalizedContent = result.content.trim();
    if (!normalizedContent || seenContextContents.has(normalizedContent)) {
      return false;
    }
    seenContextContents.add(normalizedContent);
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

  if (hasRetrievedContent) {
    // 使用 buildContextWithSources 构建上下文（同时产出引用来源映射）：
    // - 图片块附加可访问的 URL（http://localhost:3000/images/{docId}/img_{idx}.png）
    // - 文本块清理 MinerU 残留的无效图片引用（旧文档兼容）
    // - LLM 可直接在回复中用 ![图片 N](url) 引用原图
    const { context: docList, sources } =
      buildContextWithSources(retrievalResults);
    docSources = sources;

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
1. 优先使用参考资料中的信息回答，每个依据句/段落的末尾用（【文档 X】）标注来源；涉及多个来源时写（【文档 1】【文档 3】）。标注的编号必须来自参考资料中真实存在的【文档 N】，不得编造编号
2. 如果参考资料只覆盖问题的一部分，先列出资料中的信息，再说明"资料中未涉及以下方面：[缺失点]"
3. 如果参考资料与用户问题完全无关：
   - 对于通用知识问题（如"什么是光合作用"），可以回复"知识库中未找到相关信息，以下基于通用知识回答："后用自己的知识回答
   - 对于涉及用户文档/知识库的问题（如用户提到"文档""规范""规定"等），必须回复"知识库中未找到相关内容，请检查文档是否已发布到知识库"，严禁凭自身知识编造文档中的具体条款、规范、数据等内容
4. 当用户问知识库有多少文档时，请根据"知识库统计"信息回答，不要只数参考资料的条数
5. 参考资料中的【图片 N】块包含图片描述和可访问的图片 URL（格式：![图片 N](http://...)）。
   当回复涉及图片内容时，请直接使用该 URL 以 ![描述](URL) 格式在回答中展示图片，让用户能直接看到原图。
   不要使用 ![](images/xxx.jpg) 这种相对路径格式，必须使用参考资料中提供的完整 URL${UNTRUSTED_CONTEXT_INSTRUCTION}`;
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
  if (userMemories && userMemories.length > 0) {
    const memoryText = userMemories.map((m, i) => `${i + 1}. ${m}`).join('\n');
    systemPrompt += `\n\n=== 关于用户的记忆 ===\n以下是从历史对话中了解到的关于用户的信息，请在回答时参考：\n${memoryText}\n=== 用户记忆结束 ===`;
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

  let userContent: any;
  if (images && images.length > 0) {
    userContent = [];
    if (promptText) {
      userContent.push({ type: 'text', text: promptText });
    }
    for (const imgUrl of images) {
      const processedUrl = await processImageUrl(imgUrl);
      userContent.push({ type: 'image_url', image_url: { url: processedUrl } });
    }
  } else {
    userContent = await convertToMultimodalContent(promptText || '');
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

      // ==================== 引用解析（可验证生成） ====================
      // 从完整回答中提取（【文档 X】）标注 → 映射为可定位引用 → 一次性推送前端。
      // 必须在 res.end() 之前：res.writableEnded 后 sendCitations 会静默丢弃。
      let ragCitations: Array<{
        ref: number;
        documentId: string;
        title: string;
        snippet: string;
      }> = [];
      if (hasRetrievedContent && docSources.length > 0) {
        const resolved = resolveCitations(fullResponse, docSources);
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
};
