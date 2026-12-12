/**
 * fundamentals/supervisor/supervisor-graph.ts
 *
 * 【编排层】LangGraph Supervisor 图（方案第④项骨架）。
 *
 * 【演进叙事】"从手写路由到图编排"：
 *   ① router/agent-router.ts —— 关键词规则路由（历史形态，保留为降级路径）
 *   ② 本文件 —— LLM 结构化决策 + LangGraph 图编排（当前形态）
 *   ③ 第⑤项深度研究 Agent —— planner → Send 并行 → fact-checker 子图（目标形态）
 *
 * 【单跳决策契约（刻意做薄）】
 *   Supervisor 只决策一次"给谁干"，不做多轮调度循环——多轮编排是第⑤项
 *   深度研究 Agent 的核心场景（planner/Send/fact-checker），现在做等于没有
 *   真实需求空转设计。图结构（START → supervisor → specialist → END）已预留
 *   handoff 边位，第⑤项往里加节点即可，不需要重写接线。
 *
 * 【决策失败安全网（三层）】
 *   ① LLM 结构化输出解析失败 / 超时 → 回落 generalist（fail-open）
 *   ② 决策出的 Agent id 未注册 → 回落 generalist（验收标准②：空 Agent 回落）
 *   ③ 决策 'direct'（简单寒暄/无工具需求）→ 回落 generalist
 *   所有三层都产出合法 RoutingResult（matchedBy='llm_supervisor'|'supervisor_fallback'），
 *   FC 执行层无感知——编排层崩了也不能阻断回答。
 *
 * 【与执行层的接缝】
 *   本图不执行任务，只产出 RoutingResult（与 agent-router.routeRequest 同形状），
 *   由 prompt.ts 注入 fc-loop 的 routingOverride 参数。specialist 的实际执行
 *   完全复用 FC 循环（工具白名单 + extraPrompt 生效于既有链路）。
 */

import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { logger } from '../logger.js';
import { config } from '../config.js';
import {
  createRateLimitedLLM,
  buildModelConfig,
  getCurrentModelId,
} from '../model-provider.js';
import {
  getAgentCard,
  listAgentCards,
  toAgentConfig,
} from './agent-registry.js';
import type { AgentCard } from './agent-registry.js';
import type { AgentConfig } from '../router/agent-router.js';

/**
 * Supervisor 三层安全网的兜底卡（generalist 节点共用）。
 * 单一来源：避免"未注册回落"分支各自内联字面量导致能力描述漂移。
 */
const GENERAL_FALLBACK_CARD: AgentCard = {
  id: 'general',
  name: '通用助手',
  description: '兜底',
};

// ==================== 状态定义 ====================

/** Supervisor 图状态（单跳：decision 与 routing 各只写一次） */
const SupervisorState = Annotation.Root({
  /** 用户原始消息（决策依据） */
  userMessage: Annotation<string>,
  /** 最近几轮历史（裁剪后的轻量形态，供上下文参考） */
  recentHistory: Annotation<
    Array<{ role: string; content: string }>
  >,
  /** Supervisor LLM 的原始决策（失败为 null） */
  decision: Annotation<{
    next: string;
    instruction: string;
  } | null>,
  /** 最终路由结果（供 fc-loop 消费；direct/失败时为 fallback 形态） */
  routing: Annotation<{
    agent: AgentConfig;
    matchedBy: 'llm_supervisor' | 'supervisor_fallback';
    instruction?: string;
    fallbackReason?: string;
  } | null>,
});

type SupervisorStateType = typeof SupervisorState.State;

// ==================== 决策 Schema（zod 同源，结构化输出） ====================

/**
 * Supervisor 决策 schema。next 的枚举在图构建时按注册表动态生成——
 * 注册表为空时枚举只剩 'direct'，LLM 无从选错（验收标准①的另一层保障）。
 */
function buildDecisionSchema(): z.ZodType<{ next: string; instruction: string }> {
  const agentIds = listAgentCards().map((c) => c.id);
  const nextEnum = [...agentIds, 'direct'] as unknown as [
    string,
    ...string[],
  ];
  return z.object({
    next: z
      .enum(nextEnum)
      .describe(
        '选择下一个执行的 Agent id。简单寒暄/问候/无工具需求的日常对话选 direct；' +
          '其余按各 Agent 的擅长领域描述选择最匹配的一个',
      ),
    instruction: z
      .string()
      .max(200)
      .describe('给该 Agent 的任务说明（一句话，说明用户要它做什么）'),
  });
}

// ==================== 节点实现 ====================

/** 是否启用 LLM 决策（配置开关 + LLM 可用性都过才算） */
function isDecisionEnabled(): boolean {
  return config.supervisorEnabled === true;
}

/** 决策超时（毫秒）：Supervisor 是每条聊天消息的必经之路，挂死 = 全链路不可用（审查 P1-#2 修正） */
const SUPERVISOR_DECISION_TIMEOUT_MS = 60 * 1000;

/** withTimeout：与 eval-ops/doc-qa 同款超时保护（DeepSeek 挂起会永久阻塞） */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Supervisor 决策超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * supervisor 节点：LLM 结构化决策。
 * 任何失败（模型异常/解析失败/超时）都返回 decision=null，不抛出——
 * 编排层绝不能成为新的单点故障。
 */
async function supervisorNode(
  state: typeof SupervisorState.State,
): Promise<Partial<SupervisorStateType>> {
  if (!isDecisionEnabled()) {
    return { decision: null };
  }

  try {
    const cards = listAgentCards();
    const roster = cards
      .map((c) => `- ${c.id}（${c.name}）：${c.description}`)
      .join('\n');

    const historyText = state.recentHistory
      .slice(-4)
      .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 120)}`)
      .join('\n');

    const systemInstruction =
      '你是任务调度员。根据用户消息和对话上下文，从下面的花名册中选择最适合处理该消息的 Agent。\n' +
      '花名册：\n' +
      roster +
      '\n\n规则：\n' +
      '- 纯寒暄/问候/不需要任何工具的日常对话 → next 填 direct\n' +
      '- 只选一个最匹配的 Agent，不要贪多\n' +
      '- instruction 用一句话概括用户要做什么（给执行的 Agent 看）';

    // 决策用低温配置（temperature 0）走当前激活模型，经限流池防并发打爆
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(buildDecisionSchema());
    const decision = (await withTimeout(
      structured.invoke([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          (historyText ? `${historyText}\n\n` : '') + state.userMessage,
        ),
      ]),
      SUPERVISOR_DECISION_TIMEOUT_MS,
    )) as unknown as {
      next: string;
      instruction: string;
    };

    logger.info('Supervisor 决策完成', {
      module: 'SupervisorGraph',
      next: decision.next,
      instruction: decision.instruction,
    });
    return { decision };
  } catch (err: any) {
    logger.warn('Supervisor 决策失败，将回落 generalist', {
      module: 'SupervisorGraph',
      error: err.message,
    });
    return { decision: null };
  }
}

/**
 * specialist 节点：把决策转换为 RoutingResult。
 * 三层安全网：决策失败 / 未注册 id / direct → 全部回落 generalist。
 */
function specialistNode(
  state: typeof SupervisorState.State,
): Partial<SupervisorStateType> {
  const decision = state.decision;
  if (!decision) {
    return {
      routing: {
        agent: toAgentConfig(getAgentCard('general') ?? GENERAL_FALLBACK_CARD),
        matchedBy: 'supervisor_fallback',
        fallbackReason: 'supervisor_decision_failed',
      },
    };
  }

  if (decision.next === 'direct') {
    return {
      routing: {
        agent: toAgentConfig(getAgentCard('general') ?? GENERAL_FALLBACK_CARD),
        matchedBy: 'supervisor_fallback',
        instruction: decision.instruction,
        fallbackReason: 'supervisor_direct',
      },
    };
  }

  const card = getAgentCard(decision.next);
  if (!card) {
    logger.warn('Supervisor 决策的 Agent 未注册，回落 generalist', {
      module: 'SupervisorGraph',
      next: decision.next,
    });
    return {
      routing: {
        agent: toAgentConfig(getAgentCard('general') ?? GENERAL_FALLBACK_CARD),
        matchedBy: 'supervisor_fallback',
        instruction: decision.instruction,
        fallbackReason: `agent_not_registered:${decision.next}`,
      },
    };
  }

  return {
    routing: {
      agent: toAgentConfig(card),
      matchedBy: 'llm_supervisor',
      instruction: decision.instruction,
    },
  };
}

// ==================== 图构建 ====================

/** 编译结果类型从函数推断，避免手写 CompiledStateGraph 泛型（递归类型不兼容） */
function compileGraph() {
  return new StateGraph(SupervisorState)
    .addNode('supervisor', supervisorNode)
    .addNode('specialist', specialistNode)
    .addEdge(START, 'supervisor')
    .addEdge('supervisor', 'specialist')
    .addEdge('specialist', END)
    .compile();
}

type CompiledSupervisorGraph = ReturnType<typeof compileGraph>;

let compiledGraph: CompiledSupervisorGraph | null = null;

/**
 * 构建（并缓存）Supervisor 图。
 * 图结构：START → supervisor（LLM 决策） → specialist（决策转换 + 回落） → END
 * 第⑤项扩展点：specialist 的条件边按 handoffTo 加多跳节点。
 */
export function buildSupervisorGraph(): CompiledSupervisorGraph {
  if (!compiledGraph) {
    compiledGraph = compileGraph();
  }
  return compiledGraph;
}

/**
 * 供 prompt.ts 调用的编排入口：跑图拿 RoutingResult。
 *
 * 返回 null = Supervisor 未启用或决策不可用，调用方回落关键词路由
 * （routeRequest）——保证 SUPERVISOR_ENABLED=false 时行为与现状逐字节一致。
 */
export async function runSupervisorRouting(params: {
  userMessage: string;
  recentHistory?: Array<{ role: string; content: string }>;
}): Promise<{
  agent: AgentConfig;
  matchedBy: 'llm_supervisor' | 'supervisor_fallback';
  instruction?: string;
  fallbackReason?: string;
} | null> {
  if (!isDecisionEnabled()) return null;

  const graph = buildSupervisorGraph();
  const result = await graph.invoke({
    userMessage: params.userMessage,
    recentHistory: params.recentHistory ?? [],
  });
  return result.routing;
}
