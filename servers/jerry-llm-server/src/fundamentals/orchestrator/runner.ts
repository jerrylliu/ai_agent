/**
 * fundamentals/orchestrator/runner.ts
 *
 * 【编排入口】多轮多 Agent 编排的生命周期管理（P2）。
 *
 * 执行顺序：
 *   1. planOrchestration 先做一次规划：步骤 < 2 → 返回 null，回落原链路
 *   2. 值得编排 → 带计划进图（executor → reflection → ... → synthesizer）
 *   3. 最终答案一次性写入 SSE（中间 Agent 不向前端回显正文，避免多路内容交错）
 *   4. 上报用量（agentId=orchestrator）+ 关闭连接 + 清理 Blackboard
 *
 * 【失败边界】
 *   - 任何节点异常 → OrchestratorError 抛给 prompt.ts，由上层重置内容并回落 FC，
 *     用户不会因编排故障拿不到回答
 *   - Blackboard 清理在 finally，Redis 不可用时由 TTL 兜底
 */

import { AIMessage } from '@langchain/core/messages';
import { logger } from '../logger.js';
import { config } from '../config.js';
import {
  sendAgentStatus,
  sendAgentNode,
  sendOrchestrationPlan,
  sendContent,
  startHeartbeat,
  stopHeartbeat,
  type AgentNodeEvent,
} from '../sse-writer.js';
import type { UsageData } from '../usage-data.js';
import { getCurrentModelId } from '../model-provider.js';
import { clearBlackboard } from '../blackboard.js';
import { OrchestratorError } from './errors.js';
import {
  saveOrchestrationSnapshot,
  type OrchestrationRunStatus,
} from './plan-store.js';
import {
  buildOrchestratorGraph,
  planOrchestration,
  ORCHESTRATOR_AGENT_LABELS,
  type OrchestratorDeps,
  type OrchestratorStep,
} from './orchestrator-graph.js';

export interface RunOrchestratorParams {
  question: string;
  history?: Array<{ role: string; content: string }>;
  res?: import('express').Response;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
  /** research specialist 的 headless 执行器（prompt.ts 注入，复用研究图） */
  invokeResearch?: (instruction: string) => Promise<string>;
}

/**
 * 执行多轮编排。
 *
 * @returns AIMessage=已完成编排（正文已写入 SSE）；
 *          null=开关关闭 / 判定为单步任务 / 无有效产出，调用方继续原有链路
 * @throws OrchestratorError 编排失败（调用方重置内容后回落 FC）
 */
export async function runOrchestrator(
  params: RunOrchestratorParams,
): Promise<AIMessage | null> {
  if (!config.multiAgentOrchestratorEnabled) return null;
  if (!params.question.trim()) return null;

  const runId = `orch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  const usage = { inputTokens: 0, outputTokens: 0 };
  /** 本次运行已发生的节点事件：结束/失败时随快照落库，刷新后还原真实进度 */
  const nodeEvents: AgentNodeEvent[] = [];
  /** 运行时状态，finally 落快照时使用（异常路径默认 failed） */
  let runStatus: OrchestrationRunStatus = 'failed';

  const deps: OrchestratorDeps = {
    runId,
    maxRounds: config.orchestratorMaxRounds,
    invokeResearch: params.invokeResearch,
    emitStatus: (event) => sendAgentStatus(params.res, event),
    emitNode: (event) => {
      nodeEvents.push(event);
      sendAgentNode(params.res, event);
    },
    accumulateUsage: (u) => {
      usage.inputTokens += u?.input_tokens ?? 0;
      usage.outputTokens += u?.output_tokens ?? 0;
    },
  };

  // ---- 1. 预规划：单步任务直接回落，不启动图 ----
  let steps: OrchestratorStep[];
  try {
    steps = await planOrchestration(
      deps,
      params.question,
      params.history ?? [],
    );
  } catch (err) {
    // 规划失败不阻断主链路：记录后回落 FC（用户仍能得到回答）
    logger.warn('多轮编排规划失败，回落主链路', {
      module: 'Orchestrator',
      runId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }

  // 空计划 = 计划覆盖校验未通过、已显式降级，与"单步任务"区分开便于排查
  if (steps.length === 0) {
    logger.info('多轮编排计划校验未通过，回落主链路', {
      module: 'Orchestrator',
      runId,
      stepCount: 0,
    });
    return null;
  }

  if (steps.length === 1) {
    logger.info('多轮编排判定为单步任务，回落主链路', {
      module: 'Orchestrator',
      runId,
      stepCount: 1,
    });
    return null;
  }

  deps.emitStatus?.({
    phase: 'dispatch',
    agentId: 'orchestrator',
    agentName: '多轮编排器',
    instruction: `已拆解为 ${steps.length} 步：${steps
      .map((s) => s.agentId)
      .join(' → ')}`,
  });

  // 计划已确定（≥2 步）：进入图之前先下发编排骨架，前端据此渲染整条流水线。
  // res 缺失（headless 研究调用）时函数内部 no-op，无需额外判断。
  const planEvent = {
    runId,
    kind: 'orchestrator' as const,
    maxRounds: config.orchestratorMaxRounds,
    steps: steps.map((s, i) => ({
      stepId: `s${i + 1}`,
      agentId: s.agentId,
      agentName: ORCHESTRATOR_AGENT_LABELS[s.agentId] ?? s.agentId,
      instruction: s.instruction.slice(0, 200),
    })),
  };
  sendOrchestrationPlan(params.res, planEvent);

  // 编排可能跨多轮 + 多次 LLM 调用：心跳防止前置代理掐断空闲连接
  const heartbeat = params.res ? startHeartbeat(params.res) : null;

  try {
    logger.info('多轮编排开始', {
      module: 'Orchestrator',
      runId,
      stepCount: steps.length,
      maxRounds: config.orchestratorMaxRounds,
      question: params.question.slice(0, 200),
    });

    const graph = buildOrchestratorGraph(deps);
    const result = (await graph.invoke({
      question: params.question,
      history: params.history ?? [],
      plan: steps,
      round: 1,
    })) as { finalAnswer?: string };

    const finalAnswer = result.finalAnswer ?? '';
    if (!finalAnswer.trim()) {
      throw new OrchestratorError('编排未产出最终答案');
    }

    if (params.res && !params.res.writableEnded) {
      sendContent(params.res, finalAnswer);
    }

    params.onUsageComplete?.({
      userId: params.userId ?? 'default',
      sessionId: params.sessionId,
      modelId: getCurrentModelId(),
      agentId: 'orchestrator',
      agentName: '多轮编排器',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      historyCount: params.history?.length ?? 0,
      usedKnowledgeBase: false,
      imageCount: 0,
      responseTimeMs: Date.now() - startedAt,
      userMessage: params.question,
      assistantMessage: finalAnswer,
      retrievedDocumentIds: [],
      retrievedContexts: [],
    });

    if (params.res && !params.res.writableEnded) {
      params.res.end();
    }

    logger.info('多轮编排完成', {
      module: 'Orchestrator',
      runId,
      durationMs: Date.now() - startedAt,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      answerChars: finalAnswer.length,
    });

    runStatus = 'done';
    return new AIMessage(finalAnswer);
  } catch (err) {
    const error =
      err instanceof OrchestratorError
        ? err
        : new OrchestratorError(
            `多轮编排失败: ${err instanceof Error ? err.message : String(err)}`,
          );
    logger.error('多轮编排失败', {
      module: 'Orchestrator',
      runId,
      error: error.message,
      stack: error.stack,
    });
    throw error;
  } finally {
    stopHeartbeat(heartbeat);
    // 快照落库：无论成功 / 失败都保存已发生的节点事件与最终状态，
    // 刷新页面后前端据此还原真实 DAG（而不是把未执行节点误标为完成）。
    // fire-and-forget：快照存储失败不能影响主链路。
    void saveOrchestrationSnapshot(params.sessionId, {
      plan: planEvent,
      events: nodeEvents,
      status: runStatus,
      updatedAt: Date.now(),
    }).catch((err) => {
      logger.warn('编排快照持久化失败', {
        module: 'Orchestrator',
        runId,
        sessionId: params.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    void clearBlackboard(runId);
  }
}
