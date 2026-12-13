/**
 * fundamentals/eval-ops/runner.ts
 *
 * 【编排入口】评测运维 Agent 的生命周期管理（方案第⑥项）。
 *
 * 与 research-agent/runner.ts 的差别：
 *   - 无 interrupt / 无挂起确认（用户发起评测 = 授权，费用由 ≤20 题上限兜底）
 *   - 无 checkpointer（线性流水线，失败重来即可）
 *   - 最长耗时在 runner 子进程（≤15 分钟硬超时），SSE 心跳保活贯穿全程
 *
 * 【与调用方的契约】prompt.ts 用 `await runEvalOpsAgent(...)` 一次拿到底，
 * 与 FC / 研究两条路径完全同构；SSE 生命周期（心跳/res.end）在本函数内闭环。
 */

import { AIMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { logger } from '../logger.js';
import { getCurrentModelId } from '../model-provider.js';
import {
  sendContent,
  sendTaskPlan,
  startHeartbeat,
  stopHeartbeat,
} from '../sse-writer.js';
import { buildEvalOpsFramePlan } from '../task-graph/frames.js';
import type { UsageData } from '../usage-data.js';
import { buildEvalOpsGraph, evalOpsRunContexts, type CompiledEvalOpsGraph } from './graph.js';
import { EvalOpsError } from './errors.js';

export interface RunEvalOpsAgentParams {
  userRequest: string;
  res?: import('express').Response;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
  /** 客户端断连检测（审查 P1-#3 修正：与 research 分支同款，断连后不白烧评测费用） */
  isCancelled?: () => boolean;
}

/**
 * 执行一轮回归评测（change_detector → case_selector → runner → analyzer → reporter）。
 * 返回 AIMessage（与非流式 FC 契约一致）；流式场景报告已实时写 res。
 *
 * @throws EvalOpsError 执行失败（prompt.ts 捕获后回落 FC 主链路）
 */
export async function runEvalOpsAgent(
  params: RunEvalOpsAgentParams,
): Promise<AIMessage> {
  const runId = `eval_ops_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ctx = {
    runId,
    userId: params.userId ?? 'default',
    res: params.res,
    onUsageComplete: params.onUsageComplete,
    usage: { inputTokens: 0, outputTokens: 0 },
    startedAt: Date.now(),
    // 审查 P1-#3：断连检测（res close 事件 + 调用方 isCancelled 双通道）
    cancelled: false,
  };

  evalOpsRunContexts.set(runId, ctx);
  const heartbeatTimer = params.res ? startHeartbeat(params.res) : null;
  // 统一任务图（Phase 0）：推送评测流水线骨架，agent_node 按 nodeId 回填进度
  sendTaskPlan(params.res, buildEvalOpsFramePlan(runId));
  // 客户端断连监听：置取消标记，graph 节点在检查点轮询（bench 子进程轮询处）中止
  const closeListener = params.res
    ? () => {
        ctx.cancelled = true;
        logger.info('评测运维检测到客户端断连，标记取消', { module: 'EvalOps', runId });
      }
    : null;
  if (params.res && closeListener) {
    params.res.once('close', closeListener);
  }
  const graph: CompiledEvalOpsGraph = buildEvalOpsGraph();
  const config: RunnableConfig = { configurable: { runId } };

  try {
    logger.info('评测运维开始', {
      module: 'EvalOps',
      runId,
      userRequest: params.userRequest.slice(0, 200),
    });

    const finalState = (await graph.invoke(
      { userRequest: params.userRequest },
      config,
    )) as { reportMarkdown?: string };

    const report = finalState.reportMarkdown ?? '';

    // 用量上抛（LLM 节点 token；bench 子进程用量在其自身日志/上游账单）
    try {
      if (ctx.onUsageComplete) {
        ctx.onUsageComplete({
          userId: ctx.userId,
          sessionId: params.sessionId,
          modelId: getCurrentModelId(),
          agentId: 'eval-ops',
          agentName: '评测运维专家',
          inputTokens: ctx.usage.inputTokens,
          outputTokens: ctx.usage.outputTokens,
          historyCount: 0,
          usedKnowledgeBase: false,
          imageCount: 0,
          responseTimeMs: Date.now() - ctx.startedAt,
          userMessage: params.userRequest,
          assistantMessage: report,
          retrievedDocumentIds: [],
          retrievedContexts: [],
          citations: [],
        });
      }
    } finally {
      if (params.res && !params.res.writableEnded) {
        params.res.end();
      }
    }

    logger.info('评测运维完成', {
      module: 'EvalOps',
      runId,
      inputTokens: ctx.usage.inputTokens,
      outputTokens: ctx.usage.outputTokens,
      responseTimeMs: Date.now() - ctx.startedAt,
      reportLength: report.length,
    });
    return new AIMessage(report || '评测完成，但未产出报告内容。');
  } catch (err) {
    evalOpsRunContexts.delete(runId);
    stopHeartbeat(heartbeatTimer);
    if (params.res && closeListener) params.res.off('close', closeListener);
    if (err instanceof EvalOpsError) throw err;
    throw new EvalOpsError(
      `评测执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    evalOpsRunContexts.delete(runId);
    stopHeartbeat(heartbeatTimer);
    if (params.res && closeListener) params.res.off('close', closeListener);
  }
}
