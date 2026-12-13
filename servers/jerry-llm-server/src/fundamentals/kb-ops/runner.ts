/**
 * fundamentals/kb-ops/runner.ts
 *
 * 【编排入口】知识库运维 Agent 的生命周期管理（方案第⑧项）。
 *
 * 与 doc-qa/runner.ts 同契约：`await runKbOpsAgent(...)` 一次拿到底，
 * SSE 生命周期（心跳/res.end）在本函数内闭环；返回 AIMessage 与非流式 FC 契约一致。
 *
 * 触发方（两处共用本图）：
 *   1. 聊天入口：prompt.ts Supervisor 分支（用户"巡检一下知识库"）——autoFix 默认 true
 *   2. CLI 巡检：scripts/kb-ops-batch.ts —— --fix 才 autoFix=true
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
import { buildKbOpsFramePlan } from '../task-graph/frames.js';
import type { UsageData } from '../usage-data.js';
import { buildKbOpsGraphCompiled, kbOpsRunContexts } from './graph.js';
import { KbOpsError } from './errors.js';

export interface RunKbOpsAgentParams {
  /** 是否执行白名单自动修复（聊天入口默认 true；CLI 默认 false 只报告） */
  autoFix?: boolean;
  /** 触发来源描述（进报告与日志） */
  trigger?: string;
  res?: import('express').Response;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
}

/**
 * 执行一次知识库六维巡检（collector → assessor → fixer → reporter）。
 *
 * @throws KbOpsError 执行失败（prompt.ts 捕获后回落 FC 主链路；CLI 调用方自行 catch）
 */
export async function runKbOpsAgent(params: RunKbOpsAgentParams): Promise<AIMessage> {
  const runId = `kb_ops_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const autoFix = params.autoFix ?? true; // 聊天入口默认修复（"运维一下"的语义就是让 Agent 修）
  const ctx = {
    runId,
    userId: params.userId ?? 'default',
    res: params.res,
    onUsageComplete: params.onUsageComplete,
    usage: { inputTokens: 0, outputTokens: 0 },
    startedAt: Date.now(),
  };

  kbOpsRunContexts.set(runId, ctx);
  const heartbeatTimer = params.res ? startHeartbeat(params.res) : null;
  // 统一任务图（Phase 0）：推送巡检流水线骨架，agent_node 按 nodeId 回填进度
  sendTaskPlan(params.res, buildKbOpsFramePlan(runId));
  const graph = buildKbOpsGraphCompiled();
  const config: RunnableConfig = { configurable: { runId } };

  try {
    logger.info('知识库巡检开始', {
      module: 'KbOps',
      runId,
      autoFix,
      trigger: params.trigger?.slice(0, 200),
    });

    const finalState = (await graph.invoke(
      {
        trigger: params.trigger ?? '',
        autoFix,
      },
      config,
    )) as { reportMarkdown?: string; findings?: unknown[] };

    const report = finalState.reportMarkdown ?? '';

    // 用量上抛（reporter 单次 LLM 调用的 token；采集/判定/修复零成本）
    try {
      if (ctx.onUsageComplete) {
        ctx.onUsageComplete({
          userId: ctx.userId,
          sessionId: params.sessionId,
          modelId: getCurrentModelId(),
          agentId: 'kb-ops',
          agentName: '知识库运维专家',
          inputTokens: ctx.usage.inputTokens,
          outputTokens: ctx.usage.outputTokens,
          historyCount: 0,
          usedKnowledgeBase: false,
          imageCount: 0,
          responseTimeMs: Date.now() - ctx.startedAt,
          userMessage: `kb-ops 巡检${autoFix ? '（自动修复）' : '（只报告）'}`,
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

    logger.info('知识库巡检完成', {
      module: 'KbOps',
      runId,
      findingCount: finalState.findings?.length ?? 0,
      autoFix,
      responseTimeMs: Date.now() - ctx.startedAt,
      reportLength: report.length,
    });
    return new AIMessage(report || '巡检完成，但未产出报告内容。');
  } catch (err) {
    sendAgentStatus(params.res, {
      phase: 'fallback',
      agentId: 'kb-ops',
      agentName: '知识库运维专家',
      reason: 'kb_ops_failed',
    });
    if (err instanceof KbOpsError) throw err;
    throw new KbOpsError(
      `巡检执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    kbOpsRunContexts.delete(runId);
    stopHeartbeat(heartbeatTimer);
  }
}
