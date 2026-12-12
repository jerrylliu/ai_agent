/**
 * fundamentals/research-agent/run-context.ts
 *
 * 【运行时上下文】一次研究执行的请求级数据（方案第⑤项）。
 *
 * 为什么不把 res/usage/emit 这类"请求级"数据放进图 State：
 *   State 会被 checkpointer 持久化到 SQLite，Response 对象、回调函数
 *   序列化不进去（也不该进去）。请求级数据走进程内 Map + runId 关联，
 *   节点经 config.configurable.runId 取回——这是 LangGraph 官方推荐的
 *   "运行时上下文注入"模式（supervisor 单测也是同思路）。
 */

import type { Response } from 'express';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { UsageData } from '../usage-data.js';
import type { ResearchCitation, ResearchEvidence } from './state.js';
import { ResearchAgentError } from './errors.js';
import {
  sendAgentNode,
  sendContent,
  sendResearchEvidence,
} from '../sse-writer.js';

/** 单次研究执行的请求级上下文 */
export interface ResearchRunContext {
  /** 进程内关联 id（config.configurable.runId，节点取回本上下文） */
  runId: string;
  /** checkpointer 线程 id（interrupt/resume 的持久化关联键，同时是前端确认回传键） */
  threadId: string;
  /** 用户原始研究问题（UsageData.userMessage 落库口径） */
  question: string;
  userId: string;
  sessionId?: string;
  /** SSE 响应（undefined = 非流式调用，如 bench runner / 飞书 fakeRes） */
  res?: Response;
  /** 客户端取消检测（Controller 传入） */
  isCancelled?: () => boolean;
  /** 用量上抛（落库 + 评测聚合，契约同 FC/RAG 两条路径） */
  onUsageComplete?: (usage: UsageData) => void;
  /** 最近几轮对话（planner/writer 的上下文参考，已裁剪为轻量形态） */
  recentHistory: Array<{ role: string; content: string }>;
  /** 心跳定时器（挂起等待确认期间保活 SSE，防代理断连） */
  heartbeatTimer: NodeJS.Timeout | null;
  /** 跨节点聚合的 token 用量 */
  usage: { inputTokens: number; outputTokens: number };
  /** 客户端是否已断开/取消（节点间检查，取消即终止不回落 FC） */
  cancelled: boolean;
  /** 执行开始时间（responseTimeMs 统计） */
  startedAt: number;
}

// ==================== 进程内注册表 ====================

const runContexts = new Map<string, ResearchRunContext>();

export function registerRunContext(ctx: ResearchRunContext): void {
  runContexts.set(ctx.runId, ctx);
}

export function removeRunContext(runId: string): void {
  runContexts.delete(runId);
}

/**
 * 节点内取回请求级上下文。
 * 取不到说明调用链被破坏（runId 没传/上下文已清理），必须显式失败——
 * 静默返回 undefined 会把错误推迟到 res 写入时才爆，难定位。
 */
export function getRunContext(config: RunnableConfig): ResearchRunContext {
  const runId = config.configurable?.runId;
  if (typeof runId !== 'string') {
    throw new ResearchAgentError(
      '研究图节点缺少 runId（config.configurable.runId 未传）',
    );
  }
  const ctx = runContexts.get(runId);
  if (!ctx) {
    throw new ResearchAgentError(
      `研究运行上下文不存在或已清理（runId=${runId}）`,
    );
  }
  return ctx;
}

// ==================== 上下文工具方法（节点内经 ctx 调用） ====================

/** 聚合一次 LLM 调用的 token 用量（usage_metadata 来自 AIMessage/chunk） */
export function accumulateUsage(
  ctx: ResearchRunContext,
  usageMetadata: unknown,
): void {
  const um = usageMetadata as
    | { input_tokens?: number; output_tokens?: number }
    | undefined;
  if (!um) return;
  ctx.usage.inputTokens += um.input_tokens ?? 0;
  ctx.usage.outputTokens += um.output_tokens ?? 0;
}

/** 节点级进度 SSE（phase start/end，前端展示"正在拆解计划…"类进度） */
export function emitNode(
  ctx: ResearchRunContext,
  phase: 'start' | 'end',
  node: string,
  label: string,
  detail?: string,
): void {
  sendAgentNode(ctx.res, { phase, node, label, detail });
}

/** 证据增量 SSE（searcher/merger 产出时实时推送） */
export function emitEvidence(
  ctx: ResearchRunContext,
  evidence: Pick<
    ResearchEvidence,
    'source' | 'title' | 'snippet' | 'documentId' | 'url'
  >,
): void {
  sendResearchEvidence(ctx.res, {
    source: evidence.source,
    title: evidence.title,
    // SSE 帧防膨胀：单条证据片段最多 120 字符（完整内容在最终 citations 里）
    snippet: evidence.snippet.slice(0, 120),
    documentId: evidence.documentId,
    url: evidence.url,
  });
}

/** 正文增量 SSE（writer 流式输出转发到原始 SSE 连接） */
export function emitContent(ctx: ResearchRunContext, text: string): void {
  sendContent(ctx.res, text);
}
