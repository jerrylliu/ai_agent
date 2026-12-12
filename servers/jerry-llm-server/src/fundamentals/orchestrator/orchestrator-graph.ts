/**
 * fundamentals/orchestrator/orchestrator-graph.ts
 *
 * 【执行层】多轮多 Agent 编排图（P2，核心亮点）。
 *
 * 图拓扑：
 *   START → planner（判断是否多步 + 拆解首轮任务）
 *         → executor（按计划顺序执行 specialist）
 *         → reflection（读 Blackboard 判断证据是否充分）
 *         → [条件边]
 *             ├─ 不充分且未超轮次 → executor（带着补跑计划进入下一轮）
 *             └─ 充分 / 轮次用尽 → synthesizer（统一汇总输出）→ END
 *
 * 【与现有链路的关系】
 *   - planner 判定为单步任务时，runner 直接返回 null，回落 Supervisor / FC 主链路，
 *     简单对话不承担编排开销
 *   - specialist 由能力表 ORCHESTRATOR_AGENTS 定义，执行方式分两类：
 *       research：复用深度研究图（由调用方注入 headless invoker，
 *                 中间不回显正文，只把报告写入共享工作区）
 *       其余（general / analysis / creative / document）：纯 LLM 人格步骤，
 *                 读共享工作区，按各自 persona 产出可汇总片段，成本低
 *   - 轮次上限（config.orchestratorMaxRounds）是硬约束：reflection 每轮都可能"想再来一次"，
 *     不设上限会让一次提问无限烧钱
 *
 * 【状态与产物分离】
 *   - 图状态只保留控制信息（问题 / 当前计划 / 轮次 / 最终答案）
 *   - 中间产物（findings / artifacts）全部写 Blackboard（Redis，30 分钟 TTL），
 *     避免 LangGraph 每步序列化膨胀的 state，也让 reflection 能按类型检索
 */

import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages';
import { z } from 'zod';
import { logger } from '../logger.js';
import { config } from '../config.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import {
  appendBlackboardEntry,
  getBlackboardEntries,
  renderBlackboardForPrompt,
} from '../blackboard.js';
import { OrchestratorError } from './errors.js';

// ==================== 上限与超时 ====================

/**
 * 单次 LLM 调用超时（planner/reflection/synthesizer/general）。
 * 企业通用阈值：普通结构化调用 60~120s，这里取上限 120s，兼顾本地小模型慢启动。
 */
const LLM_INVOKE_TIMEOUT_MS = 120 * 1000;

// ==================== 可编排 Agent 能力表 ====================

/** 可编排 specialist 的 id 列表（zod enum 与能力表的单一来源） */
const ORCHESTRATOR_AGENT_IDS = [
  'general',
  'research',
  'analysis',
  'creative',
  'document',
] as const;

export type OrchestratorAgentId = (typeof ORCHESTRATOR_AGENT_IDS)[number];

/**
 * specialist 能力表（单一来源）。
 *
 * - label：SSE / 可视化展示用的中文名
 * - timeoutMs：该 Agent 单步执行的硬超时（研究类长任务 180s，纯 LLM 步骤 120s）
 * - artifactKind：写入共享工作区的产物类型（research 产出外部证据 → artifact）
 * - persona：纯 LLM 步骤的系统提示（专属人格 + 输出契约）；research 走专属图，
 *   不使用 persona（为 null 表示由专用执行器接管）
 *
 * 新增 Agent 只改这一处：枚举、超时、展示名、人格提示同源，执行分支无需改动
 * （除 research 这类需要接外部能力的特例）。
 */
export interface OrchestratorAgentCapability {
  label: string;
  timeoutMs: number;
  artifactKind: 'finding' | 'artifact';
  persona: string | null;
}

export const ORCHESTRATOR_AGENTS: Record<
  OrchestratorAgentId,
  OrchestratorAgentCapability
> = {
  general: {
    label: '通用助手',
    timeoutMs: LLM_INVOKE_TIMEOUT_MS,
    artifactKind: 'finding',
    persona:
      '你是多智能体协作中的通用分析 Agent。只完成分配给你的子任务，不要直接回答整个用户问题。\n' +
      '输出要求：结论先行，给出可被汇总节点直接引用的要点（不超过 600 字）。',
  },
  research: {
    label: '深度研究专家',
    timeoutMs: 180 * 1000,
    artifactKind: 'artifact',
    persona: null,
  },
  analysis: {
    label: '数据分析专家',
    timeoutMs: LLM_INVOKE_TIMEOUT_MS,
    artifactKind: 'finding',
    persona:
      '你是多智能体协作中的数据分析 Agent。只完成分配给你的子任务，不要直接回答整个用户问题。\n' +
      '输出要求：先给出数据层面的结论，再列出支撑它的关键数字/对比/趋势；' +
      '没有数据时明确说明缺什么数据，禁止编造数值（不超过 600 字）。',
  },
  creative: {
    label: '创意创作专家',
    timeoutMs: LLM_INVOKE_TIMEOUT_MS,
    artifactKind: 'finding',
    persona:
      '你是多智能体协作中的创意创作 Agent。只完成分配给你的子任务，不要直接回答整个用户问题。\n' +
      '输出要求：直接产出可用的创意内容（文案/标题/结构/方案），风格明确、可用性优先；' +
      '必要时给出 2~3 个备选方向（不超过 600 字）。',
  },
  document: {
    label: '文档撰写专家',
    timeoutMs: LLM_INVOKE_TIMEOUT_MS,
    artifactKind: 'artifact',
    persona:
      '你是多智能体协作中的文档撰写 Agent。只完成分配给你的子任务，不要直接回答整个用户问题。\n' +
      '输出要求：按 Markdown 输出成稿片段（标题层级清晰、段落完整），可直接被汇总节点拼接成长文档；' +
      '只依赖共享工作区与用户问题中的事实，缺失信息用占位标注而不是编造（不超过 600 字）。',
  },
};

/** 供 runner / 前端事件复用的 Agent 中文标签映射（由能力表派生） */
export const ORCHESTRATOR_AGENT_LABELS: Record<string, string> =
  Object.fromEntries(
    Object.entries(ORCHESTRATOR_AGENTS).map(([id, agent]) => [id, agent.label]),
  );

/**
 * 计划覆盖 judge 的省钱策略。
 *
 * 企业通用做法：先用确定性信号过滤，只在"确实可能漏交付物"时调用 LLM 裁判。
 * 以下两种情况跳过 judge：
 *   1. 计划步数严格多于交付物类型数（已过覆盖，judge 大概率仍判通过）；
 *   2. 问题短于阈值（默认 20 字，由 config.orchestratorJudgeMinQuestionChars 控制），
 *      多交付物诉求本身就很弱。
 * 其余多交付物问题仍执行 judge，避免复杂需求被漏判。
 */
/** 首轮计划最多子任务数（超出截断；4 步足以覆盖"检索 + 分析 + 创作 + 成稿"组合） */
export const MAX_PLAN_STEPS = 4;
/** 每轮 reflection 最多补跑子任务数 */
export const MAX_NEXT_STEPS = 2;

/**
 * 全局步数预算：首轮计划 + 各轮 reflection 补跑合计不超过该值。
 *
 * 只限步数不限轮次：首轮最多 4 步 + 一轮补跑 2 步即用满预算。
 * 避免 3 轮反思把简单任务拖成 8 步、串行十几次 LLM 调用（慢且收益低）。
 */
export const MAX_TOTAL_STEPS = MAX_PLAN_STEPS + MAX_NEXT_STEPS;

/** 当前还可补跑的步骤数（全局预算约束，纯函数便于单测） */
export function remainingStepBudget(
  executedSteps: number,
  maxTotalSteps: number = MAX_TOTAL_STEPS,
): number {
  // 非法值按"已用满预算"处理：宁可少补跑，也不因脏状态放开步数
  const executed = Number.isFinite(executedSteps)
    ? Math.max(0, executedSteps)
    : maxTotalSteps;
  return Math.max(0, maxTotalSteps - executed);
}
/** reflection 读取的 Blackboard 条目上限 */
const REFLECTION_READ_LIMIT = 40;

// ==================== Zod Schema ====================

const StepSchema = z.object({
  agentId: z
    .enum(ORCHESTRATOR_AGENT_IDS)
    .describe(
      '执行该子任务的 Agent：general=通用分析，research=需要检索外部证据的深度研究，' +
        'analysis=数据/指标分析，creative=文案与创意产出，document=成稿文档撰写',
    ),
  instruction: z
    .string()
    .min(1)
    .max(300)
    .describe('交给该 Agent 的具体子任务，必须可直接执行、不依赖隐含上下文'),
});

const PlanSchema = z.object({
  reasoning: z
    .string()
    .max(400)
    .default('')
    .describe('为什么需要这些步骤（简短）'),
  steps: z
    .array(StepSchema)
    .min(1)
    .max(MAX_PLAN_STEPS)
    .describe('首轮执行计划'),
});

const ReflectionSchema = z.object({
  sufficient: z
    .boolean()
    .describe('当前共享工作区中的材料是否足以完整回答问题'),
  summary: z.string().max(600).default('').describe('对当前进展的一句话总结'),
  gaps: z
    .array(z.string().max(200))
    .max(3)
    .default([])
    .describe('仍缺失的信息点'),
  nextSteps: z
    .array(StepSchema)
    .max(MAX_NEXT_STEPS)
    .default([])
    .describe('需要补跑的子任务（sufficient=true 时为空）'),
});

/**
 * 计划覆盖校验结果（LLM-as-judge）。
 * 关键词规则只能判断"问题里出现了几类交付物"，无法判断"计划是否真的覆盖了它们"，
 * 这里用一次轻量结构化调用做语义校验，避免把补全与否完全交给易漂移的关键词判定。
 */
const PlanCoverageSchema = z.object({
  covered: z.boolean().describe('计划是否覆盖问题中明确要求的全部交付物'),
  missing: z
    .array(z.string())
    .max(5)
    .describe('真正缺失的交付物（covered=true 时为空数组）'),
  reason: z.string().describe('简短判断依据'),
});

export type OrchestratorStep = z.infer<typeof StepSchema>;
export type OrchestratorPlan = z.infer<typeof PlanSchema>;
export type OrchestratorReflection = z.infer<typeof ReflectionSchema>;
export type PlanCoverage = z.infer<typeof PlanCoverageSchema>;

// ==================== 图状态 ====================

const OrchestratorState = Annotation.Root({
  question: Annotation<string>,
  history: Annotation<Array<{ role: string; content: string }>>,
  /** 本轮待执行的步骤 */
  plan: Annotation<OrchestratorStep[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  /** 当前轮次（从 1 开始） */
  round: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 1,
  }),
  /** 已执行步骤累计数（跨轮），用于全局步数预算 */
  executedSteps: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  lastReflection: Annotation<OrchestratorReflection | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  finalAnswer: Annotation<string>({
    reducer: (_prev, next) => next,
    default: () => '',
  }),
});

export type OrchestratorStateType = typeof OrchestratorState.State;

// ==================== 依赖注入 ====================

export interface OrchestratorDeps {
  /** 本次编排的 runId（Blackboard 命名空间） */
  runId: string;
  /** 最大轮次（含首轮） */
  maxRounds: number;
  /**
   * research specialist 的 headless 执行器（由 prompt.ts 注入，复用研究图）。
   * 未注入时 planner 的 research 步骤降级为提示性文案，不阻断整体编排。
   */
  invokeResearch?: (instruction: string) => Promise<string>;
  /** 阶段可见性回调（Runner 负责转成 SSE agent_status） */
  emitStatus?: (event: {
    phase: 'dispatch' | 'start' | 'fallback';
    agentId: string;
    agentName: string;
    instruction?: string;
    reason?: string;
  }) => void;
  /** 节点级进度回调（Runner 负责转成 SSE agent_node） */
  emitNode?: (event: import('../sse-writer.js').AgentNodeEvent) => void;
  /** LLM 用量累加回调 */
  accumulateUsage?: (usage?: {
    input_tokens?: number;
    output_tokens?: number;
  }) => void;
}

// ==================== 工具 ====================

async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = LLM_INVOKE_TIMEOUT_MS,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new OrchestratorError(
                `${label}超时（${Math.round(timeoutMs / 1000)}s）`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function createLLM(temperature: number) {
  return createRateLimitedLLM({
    ...buildModelConfig(getCurrentModelId()),
    temperature,
  });
}

/** 历史对话压缩为 prompt 片段（只保留最近 6 条，单条 120 字） */
function formatHistory(
  history: Array<{ role: string; content: string }>,
): string {
  if (history.length === 0) return '';
  return history
    .slice(-6)
    .map(
      (m) =>
        `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 120)}`,
    )
    .join('\n');
}

/**
 * 编排可视化 + agent_status 共用的 Agent 中文标签。
 * 由 ORCHESTRATOR_AGENTS 能力表派生，未知 id 回退原值。
 */
// ==================== 图构建 ====================

export function buildOrchestratorGraph(deps: OrchestratorDeps) {
  // ---------------- planner ----------------
  const plannerNode = async (
    state: OrchestratorStateType,
  ): Promise<Partial<OrchestratorStateType>> => {
    // runner 先做一次规划并判断是否值得编排；只有值得时才带着 plan 进图，
    // 此处直接跳过，避免同一问题重复规划（重复烧 token）
    if (state.plan.length > 0) return {};
    const steps = await planOrchestration(deps, state.question, state.history);
    return { plan: steps };
  };

  // ---------------- executor ----------------
  const executorNode = async (
    state: OrchestratorStateType,
  ): Promise<Partial<OrchestratorStateType>> => {
    const round = state.round;
    // Agent 级熔断：单步失败（超时/模型异常）不拖垮整轮，
    // 记录失败证据后继续执行其余步骤；只有整轮全部失败才升级为编排失败。
    let succeeded = 0;
    const failures: string[] = [];

    for (let idx = 0; idx < state.plan.length; idx++) {
      const step = state.plan[idx];
      // stepId 是计划内的稳定标识（s1/s2…），轮次由独立 round 字段承载：
      // 同一步骤在多轮重复执行时 stepId 不变，前端按 (stepId, round) 还原节点，
      // 避免把轮次语义编码进 id 后，不同层各自解析后缀（契约漂移）。
      const stepId = `s${idx + 1}`;
      const label = ORCHESTRATOR_AGENT_LABELS[step.agentId] ?? step.agentId;
      deps.emitStatus?.({
        phase: 'start',
        agentId: step.agentId,
        agentName: label,
        instruction: step.instruction,
      });
      // 步骤开始：前端按 stepId 点亮对应节点
      deps.emitNode?.({
        phase: 'start',
        kind: 'step',
        runId: deps.runId,
        stepId,
        round,
        agentId: step.agentId,
        node: stepId,
        label,
        detail: step.instruction.slice(0, 120),
      });

      try {
        const output =
          step.agentId === 'research'
            ? await runResearchStep(deps, step, state.question, round)
            : await runPersonaStep(
                deps,
                step,
                state.question,
                state.history,
                round,
              );

        await appendBlackboardEntry(deps.runId, {
          agentId: step.agentId,
          kind: ORCHESTRATOR_AGENTS[step.agentId].artifactKind,
          title: step.instruction.slice(0, 100),
          content: output,
          round,
          metadata: { instruction: step.instruction },
        });

        succeeded += 1;
        // 步骤完成：产物已落 Blackboard，前端可标记该节点完成
        deps.emitNode?.({
          phase: 'end',
          kind: 'step',
          runId: deps.runId,
          stepId,
          round,
          agentId: step.agentId,
          node: stepId,
          label,
          detail: '完成',
          ok: true,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(message);
        logger.warn('多轮编排：步骤执行失败，已熔断该步并继续其余步骤', {
          module: 'Orchestrator',
          runId: deps.runId,
          round,
          stepId,
          agentId: step.agentId,
          error: message,
        });
        // 失败也写入共享工作区：让 reflection 知道该证据缺失，而不是误以为没执行过
        await appendBlackboardEntry(deps.runId, {
          agentId: step.agentId,
          kind: 'finding',
          title: `失败：${step.instruction.slice(0, 80)}`,
          content: `该步骤执行失败，未产出可用证据。原因：${message}`,
          round,
          metadata: { instruction: step.instruction, failed: true },
        });
        deps.emitNode?.({
          phase: 'end',
          kind: 'step',
          runId: deps.runId,
          stepId,
          round,
          agentId: step.agentId,
          node: stepId,
          label,
          detail: `失败：${message.slice(0, 100)}`,
          ok: false,
        });
      }
    }

    if (succeeded === 0 && state.plan.length > 0) {
      throw new OrchestratorError(
        `本轮 ${state.plan.length} 个步骤全部失败：${failures[0] ?? '未知错误'}`,
      );
    }
    // 累计已执行步数（含失败步：它们同样消耗了一次 LLM 调用），供全局预算扣减
    return { executedSteps: state.plan.length };
  };

  // ---------------- reflection ----------------
  const reflectionNode = async (
    state: OrchestratorStateType,
  ): Promise<Partial<OrchestratorStateType>> => {
    // 反思节点开始：前端展示"反思评估"进行中
    deps.emitNode?.({
      phase: 'start',
      kind: 'reflection',
      runId: deps.runId,
      stepId: 'reflection',
      round: state.round,
      node: 'reflection',
      label: '反思评估',
    });
    const entries = await getBlackboardEntries(deps.runId, {
      limit: REFLECTION_READ_LIMIT,
    });
    const digest = renderBlackboardForPrompt(entries, 8000);

    try {
      const llm = createLLM(0);
      const structured = llm.withStructuredOutput(ReflectionSchema, {
        includeRaw: true,
      });
      const { raw, parsed } = (await withTimeout(
        structured.invoke([
          new SystemMessage(
            [
              '你是多智能体编排的质检员。根据共享工作区材料判断是否已足以完整回答用户问题。',
              '判断标准：',
              '1. 问题中的每个要求都有材料支撑才算 sufficient=true',
              '2. 若缺口明确且还能通过 1~2 个补充子任务解决，给出 nextSteps（再用 research 检索或 general 归纳）',
              '3. 不要为了"更全面"而无限追加；已能形成完整答案时直接判定 sufficient=true',
            ].join('\n'),
          ),
          new HumanMessage(
            `用户问题：${state.question}\n\n共享工作区：\n${digest || '（暂无材料）'}`,
          ),
        ]),
        '编排质检',
      )) as unknown as { raw: AIMessage; parsed: OrchestratorReflection };

      deps.accumulateUsage?.(raw?.usage_metadata);
      // 全局预算：已执行步数接近上限时不再接受补跑，防止多轮反思把任务拖长
      const remainingBudget = remainingStepBudget(state.executedSteps);
      const nextSteps = clampSteps(parsed.nextSteps ?? []).slice(
        0,
        Math.min(MAX_NEXT_STEPS, remainingBudget),
      );
      const shouldContinue = shouldContinueRound({
        sufficient: parsed.sufficient,
        nextStepCount: nextSteps.length,
        round: state.round,
        maxRounds: deps.maxRounds,
      });

      logger.info('多轮编排质检结果', {
        module: 'Orchestrator',
        runId: deps.runId,
        round: state.round,
        sufficient: parsed.sufficient,
        nextStepCount: nextSteps.length,
        remainingBudget,
        maxRounds: deps.maxRounds,
        shouldContinue,
      });

      // 反思结束：附带一句话总结，前端展示评估结论
      deps.emitNode?.({
        phase: 'end',
        kind: 'reflection',
        runId: deps.runId,
        stepId: 'reflection',
        round: state.round,
        node: 'reflection',
        label: '反思评估',
        detail: parsed.summary?.slice(0, 120),
      });

      if (!shouldContinue) {
        return { lastReflection: parsed, plan: [], round: state.round };
      }
      return {
        lastReflection: parsed,
        plan: nextSteps,
        round: state.round + 1,
      };
    } catch (err) {
      if (err instanceof OrchestratorError) throw err;
      throw new OrchestratorError(
        `编排质检失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** reflection 后的路由：还有补跑计划则回到 executor，否则进入汇总 */
  const routeAfterReflection = (
    state: OrchestratorStateType,
  ): 'executor' | 'synthesizer' => {
    return state.plan.length > 0 && state.round <= deps.maxRounds
      ? 'executor'
      : 'synthesizer';
  };

  // ---------------- synthesizer ----------------
  const synthesizerNode = async (
    state: OrchestratorStateType,
  ): Promise<Partial<OrchestratorStateType>> => {
    // 汇总节点开始：前端展示"汇总答案"进行中
    deps.emitNode?.({
      phase: 'start',
      kind: 'synthesizer',
      runId: deps.runId,
      stepId: 'synthesizer',
      node: 'synthesizer',
      label: '汇总答案',
    });
    const entries = await getBlackboardEntries(deps.runId);
    const digest = renderBlackboardForPrompt(entries, 10000);

    try {
      const llm = createLLM(0.3);
      const response = (await withTimeout(
        llm.invoke([
          new SystemMessage(
            [
              '你是多智能体协作的最终汇总者。基于共享工作区材料输出给用户的完整答案。',
              '要求：',
              '1. 直接回答用户问题，结构清晰，可使用 Markdown 标题/列表',
              '2. 不要暴露内部编排过程、Agent 名称、轮次等实现细节',
              '3. 材料不足的部分明确说明不确定，不要编造',
              '4. 不重复罗列材料原文，做归纳与整合',
            ].join('\n'),
          ),
          new HumanMessage(
            `用户问题：${state.question}\n\n共享工作区材料：\n${digest || '（暂无材料）'}`,
          ),
        ]),
        '编排汇总',
      )) as AIMessage;

      deps.accumulateUsage?.(response?.usage_metadata);
      const text = typeof response.content === 'string' ? response.content : '';
      if (!text.trim()) {
        throw new OrchestratorError('汇总节点输出为空');
      }
      // 汇总结束：前端标记流水线完成
      deps.emitNode?.({
        phase: 'end',
        kind: 'synthesizer',
        runId: deps.runId,
        stepId: 'synthesizer',
        node: 'synthesizer',
        label: '汇总答案',
        detail: '完成',
      });
      return { finalAnswer: text };
    } catch (err) {
      if (err instanceof OrchestratorError) throw err;
      throw new OrchestratorError(
        `编排汇总失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const graph = new StateGraph(OrchestratorState)
    .addNode('planner', plannerNode)
    .addNode('executor', executorNode)
    .addNode('reflection', reflectionNode)
    .addNode('synthesizer', synthesizerNode)
    .addEdge(START, 'planner')
    .addEdge('planner', 'executor')
    .addEdge('executor', 'reflection')
    .addConditionalEdges('reflection', routeAfterReflection, {
      executor: 'executor',
      synthesizer: 'synthesizer',
    })
    .addEdge('synthesizer', END);

  return graph.compile();
}

// ==================== 规划（runner 预判是否值得编排） ====================

/** 交付物类型：用于在 LLM 误判为单步时做代码级兜底 */
export type DeliverableType =
  | 'compare'
  | 'recommendation'
  | 'plan'
  | 'retrieval'
  | 'summary'
  | 'code';

const DELIVERABLE_RULES: Array<{
  type: DeliverableType;
  label: string;
  pattern: RegExp;
}> = [
  {
    type: 'compare',
    label: '对比分析',
    pattern: /对比|比较|差异|区别|优缺点|相比/,
  },
  {
    type: 'recommendation',
    label: '结论建议',
    pattern: /建议|选型|推荐|结论|决策/,
  },
  {
    type: 'plan',
    label: '落地步骤',
    pattern: /步骤|方案|落地|实施|清单|路线图|分阶段/,
  },
  {
    type: 'retrieval',
    label: '检索取证',
    pattern: /检索|查一下|查询|搜一下|搜索|搜一搜|最新|上网查/,
  },
  {
    type: 'summary',
    label: '归纳总结',
    pattern: /总结|归纳|整理|汇总|提炼/,
  },
  {
    type: 'code',
    label: '代码实现',
    pattern:
      /(?:代码|实现|函数|接口|脚本).*(?:说明|解释|测试|示例)|(?:说明|解释|测试|示例).*(?:代码|实现|函数|接口|脚本)/,
  },
];

/**
 * 识别问题中包含的交付物类型（纯函数，便于单测）。
 *
 * 为什么需要代码级判断：planner 是 LLM，对"对比 + 建议 + 落地步骤"这类
 * 多交付物问题会偶发压缩成 1 步（实测同题两次分别为 2 步和 1 步）。
 * 单靠提示词无法稳定保证，这里用确定性规则兜底：检测到 ≥2 类交付物时，
 * 若 LLM 仍给单步计划，则强制重规划一次。
 */
export function detectDeliverableTypes(question: string): DeliverableType[] {
  const text = question ?? '';
  return DELIVERABLE_RULES.filter((rule) => rule.pattern.test(text)).map(
    (rule) => rule.type,
  );
}

/** 多交付物问题至少应拆成 2 步（不依赖 LLM 判断） */
export function requiresMultiStep(question: string): boolean {
  return detectDeliverableTypes(question).length >= 2;
}

/**
 * 计划覆盖校验（LLM-as-judge）。
 *
 * 为什么需要：detectDeliverableTypes 只能做"是否值得校验"的廉价门，
 * 但把"多步计划是否真的覆盖了多类交付物"交给 LLM 语义判断更稳。
 * 校验失败不吞错，统一抛 OrchestratorError，由 planOrchestration 的 catch 处理。
 */
export async function validatePlanCoverage(
  deps: OrchestratorDeps,
  question: string,
  steps: OrchestratorStep[],
): Promise<PlanCoverage> {
  const planText = steps
    .map((step, index) => `${index + 1}. [${step.agentId}] ${step.instruction}`)
    .join('\n');

  try {
    const llm = createLLM(0);
    const structured = llm.withStructuredOutput(PlanCoverageSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([
        new SystemMessage(
          [
            '你是多智能体编排的计划覆盖校验员。',
            '判断下面这份计划（每步的 agentId + instruction）是否覆盖了用户问题中「明确要求」的交付物，',
            '例如：对比差异、给选型建议、给落地步骤、查最新资料、总结归纳等。',
            '判断规则：',
            '1. 只列真正缺失的交付物；措辞不同但语义上已被覆盖的，不要判为缺失。',
            '2. 计划已覆盖全部明确交付物时，置 covered=true 且 missing 为空数组。',
            '3. missing 最多列 5 条，只写交付物名称；reason 用一句话说明判断依据。',
          ].join('\n'),
        ),
        new HumanMessage(
          `用户问题：${question}\n\n当前计划：\n${planText || '（空计划）'}`,
        ),
      ]),
      '计划覆盖校验',
    )) as unknown as { raw: AIMessage; parsed: PlanCoverage };

    deps.accumulateUsage?.(raw?.usage_metadata);
    return parsed;
  } catch (err) {
    if (err instanceof OrchestratorError) throw err;
    throw new OrchestratorError(
      `计划覆盖校验失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * 生成编排计划。runner 先调用本函数：
 * - 步骤数 < 2 → 不值得编排，直接回落现有链路（省掉 executor/reflection/synthesizer）
 * - 步骤数 ≥ 2 → 带着计划进图执行
 */
export async function planOrchestration(
  deps: OrchestratorDeps,
  question: string,
  history: Array<{ role: string; content: string }>,
): Promise<OrchestratorStep[]> {
  const historyText = formatHistory(history);
  const system = [
    '你是多智能体编排规划师。判断用户问题是否需要多个互补子任务协作完成。',
    '可用 Agent：',
    '- general：通用分析、写作、代码解释，基于模型自身知识与上下文直接产出',
    '- research：需要外部资料或知识库证据的深度检索（会自行规划检索并给出带引用的报告）',
    '- analysis：数据/指标分析（趋势、对比、归因、量化结论），不编造数值',
    '- creative：文案与创意产出（标题、宣传语、方案构思、多种风格备选）',
    '- document：成稿文档撰写（Markdown 结构完整、可直接拼接成长文）',
    '判定规则（按顺序执行）：',
    '1. 仅当问题只有单一交付物时才给 1 个 general 步骤。单步情形包括：问候闲聊、单个事实或定义、单次翻译/改写/润色、简单计算、对一段代码的单一解释。',
    '2. 统计问题中出现的交付物类型，出现 2 类及以上就必须拆成 2~4 步，每步只负责一类交付物：',
    '   - 对比/优缺点分析；多维度评估（如成本、延迟、可维护性）',
    '   - 结论/选型建议/决策',
    '   - 落地步骤/实施方案/检查清单',
    '   - 需要外部资料或文档证据的检索',
    '   - 代码实现 + 说明/测试',
    '2.1 图片/图表/思维导图这类只能由工具产出的交付物，不计入"需要拆步的分析交付物"；',
    '    若交付物只有这类工具产物（可多个），仍判为单步 general，由单 Agent 工具循环一次完成。',
    '3. 需要事实依据、最新信息、文档细节时使用 research；纯推理/写作使用 general；',
    '   明确要数据结论用 analysis，要创意文案用 creative，要可直接交付的成稿用 document。',
    '4. 步骤之间必须互补、不重复；每个 instruction 必须自包含，写明要产出什么，不依赖"上面的内容"这类指代。',
    '示例：',
    '- "什么是 RAG？" → 1 步 general（只有单一交付物：定义解释）',
    '- "对比单 Agent 与多 Agent 编排在成本、延迟、可维护性上的差异，并结合项目给出选型建议和分阶段落地步骤" → 3 步（对比分析 / 选型建议 / 落地步骤）',
    '- "查一下最新 LangGraph 版本，并总结它相比旧版的变化" → 2 步：research 检索 + general 总结',
    '- "调研竞品数据并出一份产品发布稿" → 2 步：research 取数 + document 成稿',
  ].join('\n');

  const humanText =
    (historyText ? `最近对话：\n${historyText}\n\n` : '') + question;

  /** 调用一次 planner；extraConstraint 用于冲突时的强制重规划 */
  const invokePlanner = async (extraConstraint?: string) => {
    const llm = createLLM(0);
    const structured = llm.withStructuredOutput(PlanSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([
        new SystemMessage(
          extraConstraint ? `${system}\n${extraConstraint}` : system,
        ),
        new HumanMessage(humanText),
      ]),
      '编排计划生成',
    )) as unknown as { raw: AIMessage; parsed: OrchestratorPlan };
    deps.accumulateUsage?.(raw?.usage_metadata);
    return clampSteps(parsed.steps);
  };

  try {
    let steps = await invokePlanner();

    // 代码级兜底：LLM 把多交付物问题压成单步时，强制重规划一次。
    // 这一步是整个修复的根：不把"是否拆分"完全交给 LLM 的随机判断。
    const deliverableTypes = detectDeliverableTypes(question);
    if (steps.length < 2 && deliverableTypes.length >= 2) {
      const labels = deliverableTypes
        .map(
          (type) =>
            DELIVERABLE_RULES.find((rule) => rule.type === type)?.label ?? type,
        )
        .join('、');
      logger.info('多轮编排：单步计划与多交付物冲突，触发约束重规划', {
        module: 'Orchestrator',
        runId: deps.runId,
        deliverableTypes,
      });
      steps = await invokePlanner(
        `补充约束（必须遵守）：本题包含「${labels}」共 ${deliverableTypes.length} 类交付物，` +
          `必须拆成 ${Math.min(deliverableTypes.length, MAX_PLAN_STEPS)} 步，每步只负责一类，禁止合并为 1 步。`,
      );
      if (steps.length < 2) {
        logger.warn('多轮编排：约束重规划后仍为单步，按单步回落', {
          module: 'Orchestrator',
          runId: deps.runId,
          deliverableTypes,
        });
      }
    }

    // LLM-as-judge：关键词门只决定"是否值得校验"，语义是否真正覆盖交给 judge。
    // 仅多交付物问题才跑；且计划步数已覆盖交付物类型、问题较短时跳过 judge，
    // 用确定性信号替代一次额外 LLM 调用（企业通用的成本阈值策略）。
    const shouldJudgeCoverage =
      deliverableTypes.length >= 2 &&
      !(
        steps.length > deliverableTypes.length ||
        question.length < config.orchestratorJudgeMinQuestionChars
      );
    if (shouldJudgeCoverage) {
      const coverage = await validatePlanCoverage(deps, question, steps);
      if (!coverage.covered && coverage.missing.length > 0) {
        // 让 planner 带明确缺口重规划；后续再校验一次，仍不通过则整单降级回落主链路。
        steps = await invokePlanner(
          `补充约束（必须遵守）：当前计划遗漏了「${coverage.missing.join('、')}」，` +
            `请补全为 2~${MAX_PLAN_STEPS} 步，每步只负责一个交付物。`,
        );
        const coverage2 = await validatePlanCoverage(deps, question, steps);
        if (!coverage2.covered && coverage2.missing.length > 0) {
          logger.warn('多轮编排：计划覆盖校验未通过，降级回落主链路', {
            module: 'Orchestrator',
            runId: deps.runId,
            missing: coverage2.missing,
          });
          return [];
        }
        logger.info('多轮编排：计划覆盖校验未通过，已补全重规划', {
          module: 'Orchestrator',
          runId: deps.runId,
          missing: coverage.missing,
        });
      }
    }

    if (steps.length === 0) {
      throw new OrchestratorError('planner 未产出任何步骤');
    }
    logger.info('多轮编排计划', {
      module: 'Orchestrator',
      runId: deps.runId,
      stepCount: steps.length,
      agents: steps.map((s) => s.agentId),
    });
    return steps;
  } catch (err) {
    if (err instanceof OrchestratorError) throw err;
    throw new OrchestratorError(
      `编排计划生成失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ==================== specialist 执行 ====================

/**
 * 纯 LLM specialist 执行器：general / analysis / creative / document。
 *
 * 人格提示、超时、展示名全部取自 ORCHESTRATOR_AGENTS 能力表，
 * 新增同类 Agent 不需要改这个函数（只需加一条表项）。
 */
async function runPersonaStep(
  deps: OrchestratorDeps,
  step: OrchestratorStep,
  question: string,
  history: Array<{ role: string; content: string }>,
  round: number,
): Promise<string> {
  const capability = ORCHESTRATOR_AGENTS[step.agentId];
  const systemPrompt =
    capability.persona ?? ORCHESTRATOR_AGENTS.general.persona ?? '';

  const entries = await getBlackboardEntries(deps.runId, {
    limit: REFLECTION_READ_LIMIT,
  });
  const digest = renderBlackboardForPrompt(entries, 6000);
  const historyText = formatHistory(history);

  const llm = createLLM(0.3);
  const response = (await withTimeout(
    llm.invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(
        [
          `用户问题：${question}`,
          historyText ? `最近对话：\n${historyText}` : '',
          `你的子任务：${step.instruction}`,
          digest ? `共享工作区（其他 Agent 的进展）：\n${digest}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      ),
    ]),
    `第 ${round} 轮${capability.label}`,
    capability.timeoutMs,
  )) as AIMessage;

  deps.accumulateUsage?.(response?.usage_metadata);
  return typeof response.content === 'string' ? response.content : '';
}

/** research：复用深度研究图（headless）。未注入时降级为明确的不可用说明 */
async function runResearchStep(
  deps: OrchestratorDeps,
  step: OrchestratorStep,
  question: string,
  round: number,
): Promise<string> {
  if (!deps.invokeResearch) {
    logger.warn('多轮编排：research specialist 未注入，降级为文案提示', {
      module: 'Orchestrator',
      runId: deps.runId,
      round,
    });
    return `（research Agent 当前不可用，未获得外部证据。子任务：${step.instruction}）`;
  }
  const report = await withTimeout(
    deps.invokeResearch(
      `整体问题：${question}\n本次需要你完成的子任务：${step.instruction}`,
    ),
    `第 ${round} 轮深度研究`,
    ORCHESTRATOR_AGENTS.research.timeoutMs,
  );
  return report;
}

// ==================== 纯函数（供单测） ====================

/** 截断步骤数量并去除空指令（planner/reflection 都可能贪多） */
export function clampSteps(steps: OrchestratorStep[]): OrchestratorStep[] {
  const cleaned = (steps ?? []).filter(
    (s) => s && s.instruction.trim().length > 0,
  );
  return cleaned.slice(0, MAX_PLAN_STEPS);
}

/** reflection 是否应进入下一轮（供单测固化循环终止条件） */
export function shouldContinueRound(params: {
  sufficient: boolean;
  nextStepCount: number;
  round: number;
  maxRounds: number;
}): boolean {
  const { sufficient, nextStepCount, round, maxRounds } = params;
  return !sufficient && nextStepCount > 0 && round < maxRounds;
}
