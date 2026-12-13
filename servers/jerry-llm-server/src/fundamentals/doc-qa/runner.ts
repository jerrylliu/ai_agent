/**
 * fundamentals/doc-qa/runner.ts
 *
 * 【编排入口】文档质检 Agent 的生命周期管理（方案第⑦项）。
 *
 * 与 eval-ops/runner.ts 同契约：`await runDocQaAgent(...)` 一次拿到底，
 * SSE 生命周期（心跳/res.end）在本函数内闭环；返回 AIMessage 与非流式 FC 契约一致。
 *
 * 触发方（三处共用本图）：
 *   1. 聊天入口：prompt.ts Supervisor 分支（用户"质检一下这篇文档"）
 *   2. 发布 hook：document-scan.service 发布成功后 fire-and-forget
 *   3. CLI 批量：scripts/doc-qa-batch.ts
 */

import { AIMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { logger } from '../logger.js';
import { getCurrentModelId } from '../model-provider.js';
import {
  sendAgentStatus,
  sendTaskPlan,
  startHeartbeat,
  stopHeartbeat,
} from '../sse-writer.js';
import { buildDocQaFramePlan } from '../task-graph/frames.js';
import type { UsageData } from '../usage-data.js';
import { buildDocQaGraph, docQaRunContexts, type CompiledDocQaGraph } from './graph.js';
import { DocQaError } from './errors.js';

export interface RunDocQaAgentParams {
  documentId: number;
  /** 触发来源描述（进报告与日志，如 "publish_hook" / 用户请求原文截断） */
  trigger?: string;
  res?: import('express').Response;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
}

/**
 * 执行一篇文档的质量质检（collector → 三 checker 并行 → scorer → advisor → 报告）。
 *
 * @throws DocQaError 执行失败（prompt.ts 捕获后回落 FC 主链路；hook/CLI 调用方自行 catch 记日志）
 */
export async function runDocQaAgent(
  params: RunDocQaAgentParams,
): Promise<AIMessage> {
  const runId = `doc_qa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const ctx = {
    runId,
    userId: params.userId ?? 'default',
    res: params.res,
    onUsageComplete: params.onUsageComplete,
    usage: { inputTokens: 0, outputTokens: 0 },
    startedAt: Date.now(),
  };

  docQaRunContexts.set(runId, ctx);
  const heartbeatTimer = params.res ? startHeartbeat(params.res) : null;
  // 统一任务图（Phase 0）：推送质检流水线骨架，agent_node 按 nodeId 回填进度
  sendTaskPlan(params.res, buildDocQaFramePlan(runId));
  const graph: CompiledDocQaGraph = buildDocQaGraph();
  const config: RunnableConfig = { configurable: { runId } };

  try {
    logger.info('文档质检开始', {
      module: 'DocQa',
      runId,
      documentId: params.documentId,
      trigger: params.trigger?.slice(0, 200),
    });

    const finalState = (await graph.invoke(
      {
        documentId: params.documentId,
        trigger: params.trigger ?? '',
      },
      config,
    )) as { reportMarkdown?: string; score?: { score: number; verdict: string } };

    const report = finalState.reportMarkdown ?? '';

    // 用量上抛（advisor 单次 LLM 调用的 token；规则检查零成本）
    try {
      if (ctx.onUsageComplete) {
        ctx.onUsageComplete({
          userId: ctx.userId,
          sessionId: params.sessionId,
          modelId: getCurrentModelId(),
          agentId: 'doc-qa',
          agentName: '入库质检专家',
          inputTokens: ctx.usage.inputTokens,
          outputTokens: ctx.usage.outputTokens,
          historyCount: 0,
          usedKnowledgeBase: false,
          imageCount: 0,
          responseTimeMs: Date.now() - ctx.startedAt,
          userMessage: `doc-qa #${params.documentId}`,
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

    logger.info('文档质检完成', {
      module: 'DocQa',
      runId,
      documentId: params.documentId,
      score: finalState.score?.score,
      verdict: finalState.score?.verdict,
      responseTimeMs: Date.now() - ctx.startedAt,
      reportLength: report.length,
    });
    return new AIMessage(report || '质检完成，但未产出报告内容。');
  } catch (err) {
    // 失败时向前端发降级事件（fire-and-forget hook 场景无 res，安全跳过）
    sendAgentStatus(params.res, {
      phase: 'fallback',
      agentId: 'doc-qa',
      agentName: '入库质检专家',
      reason: 'doc_qa_failed',
    });
    if (err instanceof DocQaError) throw err;
    throw new DocQaError(
      `质检执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    docQaRunContexts.delete(runId);
    stopHeartbeat(heartbeatTimer);
  }
}
