/**
 * fundamentals/research-agent/runner.ts
 *
 * 【编排入口】深度研究 Agent 的生命周期管理（方案第⑤项）。
 *
 * 【生命周期】
 *   1. runResearchAgent：建 ctx → 首次 invoke（planner → confirm 处 interrupt 暂停）
 *   2. 暂停时：research_plan SSE 推给前端 + 挂起等待确认（Promise，10 分钟超时自动拒绝，
 *      客户端断连立即按取消处理）
 *   3. POST /chat/research/resume → resolveResearchConfirmation → Promise resolve
 *   4. 二次 invoke（Command resume 从断点续跑）→ finalize（citations/用量/res.end/清理）
 *
 * 【与调用方的契约】
 *   prompt.ts 用 `await runResearchAgent(...)` 一次拿到底——挂起等待发生在本函数内部，
 *   对上层与 FC 模式的 `await promptWithFunctionCalling(...)` 完全同构：
 *   SSE 生命周期（含心跳/res.end）、onUsageComplete 落库时序都不变。
 *
 * 【已知边界（如实记录）】
 *   checkpointer 持久化了图进度，但挂起句柄（SSE res/确认 Promise）是进程内的：
 *   服务重启后原始连接已断，用户确认会拿到"研究已失效"。完整跨重启恢复需要
 *   挂起记录持久化 + 会话级重放，属后续演进（见多agent.md §6.8）。
 */

import { AIMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';
import { logger } from '../logger.js';
import { getCurrentModelId } from '../model-provider.js';
import {
  sendCitations,
  sendResearchPlan,
  sendTaskPlan,
  startHeartbeat,
  stopHeartbeat,
} from '../sse-writer.js';
import { buildResearchFramePlan } from '../task-graph/frames.js';
import { sanitizeCitations } from '../citations.js';
import type { UsageData } from '../usage-data.js';
import {
  buildResearchGraph,
  toCitations,
  type CompiledResearchGraph,
} from './graph.js';
import { getResearchCheckpointer } from './checkpointer.js';
import {
  registerRunContext,
  removeRunContext,
  emitContent,
  type ResearchRunContext,
} from './run-context.js';
import { ResearchAgentError } from './errors.js';
import {
  getPendingConfirmationMeta,
  getReplicaId,
  publishConfirmation,
  registerPendingConfirmation,
  setConfirmationHandler,
  startConfirmationSubscriber,
  stopConfirmationSubscriber,
  unregisterPendingConfirmation,
} from './pending-registry.js';
import type { NumberedEvidence, ResearchPlanStep } from './state.js';

/** 计划确认等待窗口（与 HITL 工具确认的 10 分钟同一口径：移动端切 App 是高频场景） */
const CONFIRMATION_TIMEOUT_MS = 10 * 60 * 1000;

/** 图执行步数上限（planner/confirm/检索波×3/merger×3/fact_checker×3/writer ≈ 12，取 2 倍冗余） */
const RECURSION_LIMIT = 60;

// ==================== 挂起中的确认请求 ====================

interface PendingConfirmation {
  ctx: ResearchRunContext;
  /** 用户确认结果（true=按计划执行 / false=取消） */
  resolve: (confirmed: boolean) => void;
  /** 超时自动拒绝定时器 */
  timeoutTimer: NodeJS.Timeout;
  /** 客户端断连监听（断连即取消，不再等待） */
  closeListener: () => void;
}

const pendingConfirmations = new Map<string, PendingConfirmation>();

// ==================== 入口 ====================

export interface RunResearchAgentParams {
  question: string;
  history?: Array<{ role: string; content: string }>;
  res?: import('express').Response;
  isCancelled?: () => boolean;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
  /** 单测注入 MemorySaver 用；生产不传（走 SQLite/Postgres 单例） */
  checkpointer?: BaseCheckpointSaver;
  /**
   * headless 模式（多轮编排内部调用）：跳过计划确认挂起，直接按计划执行。
   * 为什么必须显式开关：编排调用没有前端 SSE，interrupt 后无人能确认，
   * 不跳过会白等 10 分钟直到确认超时。
   */
  autoConfirmPlan?: boolean;
  /**
   * 计划已推送、进入"等待用户确认"时回调（prompt.ts 用于把会话作业置为
   * awaiting_confirm）。确认超时后作业状态仍可被"重试/取消"正确解析。
   */
  onAwaitingConfirm?: (checkpointRef?: string) => Promise<void>;
}

/**
 * 执行一次完整研究（含挂起等待用户确认）。
 * 返回 AIMessage（与非流式 FC 契约一致）；流式场景正文已实时写 res。
 *
 * @throws ResearchAgentError 执行失败（prompt.ts 捕获后回落 FC 主链路）；
 *         cancelled=true 的变体不回落（用户主动取消，SSE 已断）。
 */
export async function runResearchAgent(
  params: RunResearchAgentParams,
): Promise<AIMessage> {
  const runId = `research_run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const threadId = `research_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const ctx: ResearchRunContext = {
    runId,
    threadId,
    question: params.question,
    userId: params.userId ?? 'default',
    sessionId: params.sessionId,
    res: params.res,
    isCancelled: params.isCancelled,
    onUsageComplete: params.onUsageComplete,
    recentHistory: params.history ?? [],
    heartbeatTimer: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    cancelled: false,
    startedAt: Date.now(),
  };

  registerRunContext(ctx);
  // 挂起等待最长 10 分钟：不开心跳会被前置代理（Nginx 等）掐断空闲连接
  ctx.heartbeatTimer = params.res ? startHeartbeat(params.res) : null;

  // 统一任务图（Phase 0）：把研究流水线的静态骨架推给前端，
  // 后续 agent_node 事件按 nodeId（searcher/merger/fact_checker/writer）回填进度。
  sendTaskPlan(params.res, buildResearchFramePlan(runId));

  const graph: CompiledResearchGraph = buildResearchGraph({
    checkpointer: params.checkpointer,
  });
  // 只有生产 SQLite checkpointer 需要 finalize 后删线程（单测传 MemorySaver
  // 无 deleteThread 且不应误触生产落盘目录）
  const usesProdCheckpointer = !params.checkpointer;
  const config: RunnableConfig = {
    configurable: { thread_id: threadId, runId },
    recursionLimit: RECURSION_LIMIT,
  };

  try {
    logger.info('深度研究开始', {
      module: 'ResearchAgent',
      threadId,
      question: params.question.slice(0, 200),
    });

    // ---- 第一次 invoke：跑到 confirm 节点即 interrupt 暂停 ----
    const firstResult = (await graph.invoke(
      { question: params.question },
      config,
    )) as {
      __interrupt__?: Array<{
        value?: { question?: string; steps?: ResearchPlanStep[] };
      }>;
    };

    const interruptValue = firstResult.__interrupt__?.[0]?.value;
    if (!interruptValue) {
      // 没有中断 = 图直接跑完（理论上不会发生：confirm 必停）。防御：按最终结果收尾
      logger.warn('研究图未在 confirm 处暂停（异常路径），按取消收尾', {
        module: 'ResearchAgent',
        threadId,
      });
      finalizeRun(
        ctx,
        { reportMarkdown: '', cancelled: true },
        usesProdCheckpointer,
      );
      return new AIMessage('');
    }

    // ---- 挂起：推计划给前端，等用户确认 ----
    const plan: ResearchPlanStep[] = interruptValue.steps ?? [];

    if (!params.autoConfirmPlan) {
      // P1-3：先写跨副本元数据再推计划，保证用户看到确认卡片时，
      // 任意副本收到的确认请求都能查到 owner（避免瞬时竞态被判"已失效"）
      await registerPendingConfirmation({
        threadId,
        runId,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        question: params.question.slice(0, 200),
        stepCount: plan.length,
        ownerId: getReplicaId(),
        createdAt: Date.now(),
      });
      sendResearchPlan(ctx.res, {
        threadId,
        question: interruptValue.question ?? params.question,
        steps: plan,
      });
      // 状态真源：计划已推送并挂起等待确认，把会话作业同步置为 awaiting_confirm
      // （失败不阻断研究流程：作业只是旁路状态）
      try {
        await params.onAwaitingConfirm?.(threadId);
      } catch (err) {
        logger.warn('标记研究作业 awaiting_confirm 失败（不影响研究）', {
          module: 'ResearchAgent',
          threadId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      logger.info('研究计划已推送，等待用户确认', {
        module: 'ResearchAgent',
        threadId,
        stepCount: plan.length,
      });
    } else {
      logger.info('研究计划 headless 自动确认（多轮编排内部调用）', {
        module: 'ResearchAgent',
        threadId,
        stepCount: plan.length,
      });
    }

    const confirmed = params.autoConfirmPlan
      ? true
      : await waitForConfirmation(params, ctx);

    // ---- 用户已答复：停止心跳，恢复图执行（断点续跑） ----
    stopHeartbeat(ctx.heartbeatTimer);
    ctx.heartbeatTimer = null;

    const finalResult = (await graph.invoke(
      new Command({ resume: { confirmed } }),
      config,
    )) as {
      reportMarkdown?: string;
      mergedEvidence?: NumberedEvidence[];
      cancelled?: boolean;
    };

    const report = finalResult.reportMarkdown ?? '';
    const evidence = finalResult.mergedEvidence ?? [];
    finalizeRun(
      ctx,
      {
        reportMarkdown: report,
        cancelled:
          finalResult.cancelled === true || (!confirmed && report === ''),
        mergedEvidence: evidence,
      },
      usesProdCheckpointer,
    );
    return new AIMessage(report || '研究已取消。');
  } catch (err) {
    // 统一清理：挂起记录/心跳/上下文注册表，防泄漏
    cleanupPending(threadId, ctx);
    stopHeartbeat(ctx.heartbeatTimer);
    removeRunContext(runId);
    if (err instanceof ResearchAgentError) throw err;
    throw new ResearchAgentError(
      `研究执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 回传计划确认结果（POST /chat/research/resume 调用）。
 * 只 resolve 挂起的 Promise 即返回——续跑在原请求的异步上下文里继续，
 * 研究输出走原始 SSE 连接（与 HITL 工具确认同模式）。
 *
 * 多副本（P1-3）：请求落到非 owner 副本时，读 Redis 元数据拿到 owner，
 * 通过 Pub/Sub 广播确认意图，由 owner 副本 resolve 本地 Promise。
 *
 * @returns true=已受理（本地 resolve 或成功转发给 owner）；
 *          false=挂起不存在 / owner 已下线（超时已清理 / 线程不存在 / 重启丢失）
 * @throws ResearchAgentError 用户归属校验失败（防止跨用户操作他人的研究线程）
 */
export async function resolveResearchConfirmation(
  threadId: string,
  userId: string,
  confirmed: boolean,
): Promise<boolean> {
  const pending = pendingConfirmations.get(threadId);
  if (pending) {
    if (pending.ctx.userId !== userId) {
      throw new ResearchAgentError('无权操作该研究线程（用户归属不匹配）');
    }
    clearTimeout(pending.timeoutTimer);
    pendingConfirmations.delete(threadId);
    pending.resolve(confirmed);
    void unregisterPendingConfirmation(threadId);
    return true;
  }

  // 本地无挂起：查跨副本元数据，区分"其它副本持有"与"确认已失效"
  const meta = await getPendingConfirmationMeta(threadId);
  if (!meta) return false;
  if (meta.userId !== userId) {
    throw new ResearchAgentError('无权操作该研究线程（用户归属不匹配）');
  }
  if (meta.ownerId === getReplicaId()) {
    // 元数据指向本副本，但进程内挂起已丢（重启 / 已清理）→ 原始 SSE 已断，无法续跑
    void unregisterPendingConfirmation(threadId);
    return false;
  }
  return publishConfirmation(threadId, userId, confirmed);
}

/**
 * 启动跨副本确认总线（main.ts 启动阶段调用一次，幂等）。
 * 订阅到远端确认消息后，在 owner 副本本地 resolve 挂起 Promise。
 */
export function initResearchConfirmationBus(): void {
  setConfirmationHandler((message) => {
    const pending = pendingConfirmations.get(message.threadId);
    if (!pending) {
      // owner 也不再有挂起（并发确认 / 刚超时）→ 清理元数据即可
      void unregisterPendingConfirmation(message.threadId);
      return;
    }
    if (pending.ctx.userId !== message.userId) {
      logger.warn('收到跨副本确认但用户归属不匹配，已忽略', {
        module: 'ResearchAgent',
        threadId: message.threadId,
      });
      return;
    }
    clearTimeout(pending.timeoutTimer);
    pendingConfirmations.delete(message.threadId);
    pending.resolve(message.confirmed);
    void unregisterPendingConfirmation(message.threadId);
    logger.info('跨副本确认已路由到 owner，恢复图执行', {
      module: 'ResearchAgent',
      threadId: message.threadId,
      confirmed: message.confirmed,
      from: message.from,
    });
  });
  startConfirmationSubscriber();
}

/** 关闭跨副本确认订阅（优雅停机调用） */
export async function stopResearchConfirmationBus(): Promise<void> {
  await stopConfirmationSubscriber();
}

// ==================== 内部实现 ====================

/** 挂起等待用户确认（Promise 形态；超时/断连自动按取消处理） */
function waitForConfirmation(
  params: RunResearchAgentParams,
  ctx: ResearchRunContext,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timeoutTimer = setTimeout(() => {
      logger.warn('研究计划确认超时，自动按取消处理', {
        module: 'ResearchAgent',
        threadId: ctx.threadId,
      });
      pendingConfirmations.delete(ctx.threadId);
      void unregisterPendingConfirmation(ctx.threadId);
      resolve(false);
    }, CONFIRMATION_TIMEOUT_MS);

    const pending: PendingConfirmation = {
      ctx,
      resolve: (confirmed) => {
        clearTimeout(timeoutTimer);
        resolve(confirmed);
      },
      timeoutTimer,
      closeListener: () => {
        // 客户端断连：原 SSE 已不可写，继续等确认没有意义，按取消收尾
        ctx.cancelled = true;
        pendingConfirmations.delete(ctx.threadId);
        void unregisterPendingConfirmation(ctx.threadId);
        clearTimeout(timeoutTimer);
        resolve(false);
      },
    };

    pendingConfirmations.set(ctx.threadId, pending);
    params.res?.once('close', pending.closeListener);
  });
}

/** 清理指定线程的挂起记录（不 resolve——调用方已自行处理 Promise 结局） */
function cleanupPending(threadId: string, ctx: ResearchRunContext): void {
  const pending = pendingConfirmations.get(threadId);
  if (pending) {
    clearTimeout(pending.timeoutTimer);
    pendingConfirmations.delete(threadId);
  }
  // P1-3：异常路径同样清理跨副本元数据，避免其它副本继续转发到已死的线程
  void unregisterPendingConfirmation(threadId);
  void ctx;
}

/** 研究收尾：取消文案/citations SSE/用量落库/连接关闭/资源清理 */
function finalizeRun(
  ctx: ResearchRunContext,
  result: {
    reportMarkdown: string;
    cancelled: boolean;
    mergedEvidence?: NumberedEvidence[];
  },
  usesProdCheckpointer = true,
): void {
  try {
    const evidence = result.mergedEvidence ?? [];
    const citations = toCitations(evidence);

    if (result.cancelled || !result.reportMarkdown.trim()) {
      const note = '研究已取消。如需继续，请重新发起研究请求。';
      emitContent(ctx, note);
      finalizeUsageAndClose(ctx, note, []);
      return;
    }

    // citations 在 res.end() 之前发送（writableEnded 后 sendCitations 会静默丢弃，
    // 与 fc-loop L2364 的约束同源）。
    // 先经 sanitizeCitations 逐条校验+截断：研究证据里 web 来源没有文档 id，
    // 单条空 documentId 或证据超过 20 条都会让出口整批校验失败、引用全丢
    const sseCitations = sanitizeCitations(citations, 'ResearchAgent');
    if (sseCitations.length > 0) {
      sendCitations(ctx.res, sseCitations);
    }
    finalizeUsageAndClose(ctx, result.reportMarkdown, citations);
  } finally {
    cleanupPending(ctx.threadId, ctx);
    stopHeartbeat(ctx.heartbeatTimer);
    removeRunContext(ctx.runId);
    // 删除 checkpointer 线程：研究已完结，防 SQLite 无限增长（失败不影响收尾）
    if (usesProdCheckpointer) {
      deleteThreadBestEffort(ctx.threadId);
    }
  }
}

/** 用量上抛 + SSE 关闭（取消路径与正常路径共用） */
function finalizeUsageAndClose(
  ctx: ResearchRunContext,
  assistantMessage: string,
  citations: ReturnType<typeof toCitations>,
): void {
  try {
    if (ctx.onUsageComplete) {
      // 知识库证据对齐提取：retrievedDocumentIds 与 retrievedContexts 一一对应、
      // 按 (docId, snippet) 独立去重（UsageData 契约，评测聚合口径依赖）
      const docIds: string[] = [];
      const contexts: string[] = [];
      const seen = new Set<string>();
      for (const c of citations) {
        if (c.source !== 'kb' || !c.documentId) continue;
        const key = `${c.documentId}:${c.snippet}`;
        if (seen.has(key)) continue;
        seen.add(key);
        docIds.push(c.documentId);
        contexts.push(c.snippet);
      }

      const usage: UsageData = {
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        modelId: getCurrentModelId(),
        agentId: 'research',
        agentName: '深度研究专家',
        inputTokens: ctx.usage.inputTokens,
        outputTokens: ctx.usage.outputTokens,
        historyCount: ctx.recentHistory.length,
        usedKnowledgeBase: citations.some((c) => c.source === 'kb'),
        imageCount: 0,
        responseTimeMs: Date.now() - ctx.startedAt,
        userMessage: ctx.question,
        assistantMessage,
        retrievedDocumentIds: docIds,
        retrievedContexts: contexts,
        citations: citations.map((c) => ({
          ref: c.ref,
          documentId: c.documentId,
          title: c.title,
          snippet: c.snippet,
        })),
      };
      ctx.onUsageComplete(usage);
    }
  } finally {
    if (ctx.res && !ctx.res.writableEnded) {
      ctx.res.end();
    }
  }

  logger.info('深度研究完成', {
    module: 'ResearchAgent',
    threadId: ctx.threadId,
    inputTokens: ctx.usage.inputTokens,
    outputTokens: ctx.usage.outputTokens,
    responseTimeMs: Date.now() - ctx.startedAt,
    citationCount: citations.length,
  });
}

/** 删除 checkpointer 线程（best-effort，SqliteSaver/PostgresSaver 均实现，类型上做防御收敛） */
function deleteThreadBestEffort(threadId: string): void {
  try {
    const saver = getResearchCheckpointer() as unknown as {
      deleteThread?: (threadId: string) => Promise<void>;
    };
    void saver.deleteThread?.(threadId).catch(() => {
      /* 清理失败不影响主流程 */
    });
  } catch {
    /* 清理失败不影响主流程 */
  }
}
