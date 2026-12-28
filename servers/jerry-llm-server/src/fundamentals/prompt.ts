/**
 * ============================================================================
 * fundamentals/prompt.ts —— 编排层（原 5300 行文件已按三层架构拆分）
 *
 * 文件作用：把用户输入转换为最终回复（流式或一次性）。这是整个 prompt 模块
 * 对 Service 层暴露的唯一入口（Controller / 飞书入口 / bench 评测 runner 都经此调用）。
 *
 * 【三层架构（2026-12-04 拆分）】
 *   编排层（本文件）—— 只管"走哪条路径"：FC 模式 vs RAG 注入模式的选择与降级。
 *   执行层 —— fc-loop.ts（FC 工具调用主循环）、rag-mode.ts（RAG 注入路径）、
 *            output-review-pipeline.ts（输出自检管线）。
 *   支撑层 —— fc-intent.ts（意图检测）、mouth-cannon-guard.ts（嘴炮防线 3）、
 *            session-assets.ts（跨轮资产缓存）、token-budget.ts（token 预算）、
 *            stream-text-utils.ts（think 标签过滤）、multimodal-input.ts（多模态输入）、
 *            system-prompts.ts（System Prompt 构建）、usage-data.ts（用量契约）。
 *
 * 【两条主路径】
 *   1) FC 模式：当前模型支持 Function Calling 时（modelInfo.supportsFunctionCalling===true），
 *      调 promptWithFunctionCalling，让模型自主决定何时调工具。
 *   2) RAG 注入模式：模型不支持 FC，或 FC 路径抛出 FCFallbackError 时降级至本路径。
 *
 * 【降级复用】
 *   FC 模式失败时，如果它已经在内部检索过知识库（fcError.knowledgeBaseResult），
 *   会复用结果跳过 RAG 模式的重复检索，避免一次额外的向量查询开销。
 *
 * 【参数/返回】流式时直接写 res；非流式时返回 AIMessage。
 * ============================================================================
 */

import type { Response } from 'express';
import type { UsageData } from './usage-data.js';
import { AIMessage } from '@langchain/core/messages';
import { logger } from './logger.js';
import { config } from './config.js';
import { getModelInfo, getCurrentModelId } from './model-provider.js';
import { promptWithFunctionCalling, FCFallbackError } from './fc-loop.js';
import { runRagInjectionMode } from './rag-mode.js';
import { runSupervisorRouting } from './supervisor/supervisor-graph.js';
import {
  sendAgentStatus,
  sendContent,
  sendContentReset,
} from './sse-writer.js';
import {
  runResearchAgent,
  ResearchAgentError,
} from './research-agent/index.js';
import { runOrchestrator } from './orchestrator/index.js';
import { compileTaskPlan } from './task-graph/compiler.js';
import { runTaskGraph } from './task-graph/engine.js';
import { runEvalOpsAgent } from './eval-ops/index.js';
import { runDocQaAgent } from './doc-qa/index.js';
import { runKbOpsAgent } from './kb-ops/index.js';
import {
  tryAcquireAgentLock,
  releaseAgentLock,
  buildAgentLockKey,
} from './agent-mutex.js';
import {
  renderDocumentContext,
  type ChatDocumentBlock,
} from './document-context.js';
import {
  prepareTurn,
  isTurnCancelRequested,
  markJobAwaitingClarification,
  markJobAwaitingConfirm,
  settleTurnJob,
} from './turn/turn-action-service.js';
import {
  isResearchTopicSufficient,
  type TurnActionKind,
} from './turn/turn-contract.js';
import {
  classifyActs,
  classifyActsWithRules,
} from './acts/act-router.js';
import { decideRequest, type RequestDecision } from './acts/decide.js';

// ==================== 长任务子图注册表（方案第⑤~⑧项） ====================
//
// 四个"长任务专家"分支结构同构：角色命中 → 同会话单飞锁 → 执行专属图 →
// 失败清屏并回落 FC 主链路。用注册表替代线性 if-else：
//   - 表项顺序即优先级，命中即执行，不再依赖代码书写顺序
//   - 新增长任务 Agent 只需追加一条表项，不会漏掉"加锁 / 清屏 / 回落状态上报"
//     （这类样板复制遗漏是分支式写法最常见的回归）
//   - 失败后返回 null 交回主链路继续 FC，用户不会因专家故障拿不到回答
interface LongTaskSubgraphContext {
  promptText?: string;
  history?: Array<{ role: string; content: string; images?: string[] }>;
  res?: Response;
  isCancelled?: () => boolean;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
  /** 从用户消息中提取的文档 ID（doc-qa 专用；提取不到时不进该子图） */
  docIdMatch: RegExpMatchArray | null;
  /** 长任务进入"等待用户确认"时同步回合作业状态（研究计划确认等），参数为检查点引用 */
  onAwaitingConfirm?: (checkpointRef?: string) => Promise<void>;
}

interface LongTaskSubgraph {
  /** 专家角色 id（与 Supervisor 注册表的 card.id 一致） */
  role: string;
  /** 展示名（日志与回落状态上报使用） */
  label: string;
  /** 同会话单飞被占用时的提示文案 */
  busyMsg: string;
  /** 回落 FC 时上报给前端的失败原因 */
  fallbackReason: string;
  /** 除 role + matchedBy 之外的附加准入条件 */
  extraEligible?: (ctx: LongTaskSubgraphContext) => boolean;
  /** 判定"用户主动取消"：是则直接结束、不回落 FC（SSE 已断，FC 也写不出内容） */
  isCancelledError?: (err: unknown) => boolean;
  run: (ctx: LongTaskSubgraphContext) => Promise<AIMessage>;
}

const LONG_TASK_SUBGRAPHS: LongTaskSubgraph[] = [
  {
    role: 'research',
    label: '深度研究专家',
    busyMsg:
      '深度研究专家正在本会话执行另一项任务，请等待其完成后再发起新的研究。',
    fallbackReason: 'research_agent_failed',
    isCancelledError: (err) =>
      err instanceof ResearchAgentError && err.cancelled,
    run: (ctx) =>
      runResearchAgent({
        question: ctx.promptText ?? '',
        history: (ctx.history ?? []).slice(-6).map((m) => ({
          role: m.role,
          content: m.content,
        })),
        res: ctx.res,
        isCancelled: ctx.isCancelled,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        onUsageComplete: ctx.onUsageComplete,
        onAwaitingConfirm: ctx.onAwaitingConfirm,
      }),
  },
  {
    role: 'eval-ops',
    label: '评测运维专家',
    busyMsg: '评测运维专家正在本会话执行另一轮评测，请等待其完成后再发起。',
    fallbackReason: 'eval_ops_failed',
    run: (ctx) =>
      runEvalOpsAgent({
        userRequest: ctx.promptText ?? '',
        res: ctx.res,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        onUsageComplete: ctx.onUsageComplete,
        isCancelled: ctx.isCancelled,
      }),
  },
  {
    role: 'doc-qa',
    label: '入库质检专家',
    busyMsg: '入库质检专家正在本会话执行另一次质检，请等待其完成后再发起。',
    fallbackReason: 'doc_qa_failed',
    // 提取不到文档 ID（如用户只给了标题）时不进质检图，
    // 由下方 FC 模式用 document_ops 工具先查标题再回答（对话式路径）
    extraEligible: (ctx) => ctx.docIdMatch !== null,
    run: (ctx) =>
      runDocQaAgent({
        documentId: Number(ctx.docIdMatch![1]),
        trigger: ctx.promptText?.slice(0, 200) ?? 'chat',
        res: ctx.res,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        onUsageComplete: ctx.onUsageComplete,
      }),
  },
  {
    role: 'kb-ops',
    label: '知识库运维专家',
    busyMsg: '知识库运维专家正在本会话执行另一轮巡检，请等待其完成后再发起。',
    fallbackReason: 'kb_ops_failed',
    run: (ctx) =>
      runKbOpsAgent({
        // 聊天入口 autoFix 默认 true："运维一下"的语义就是让 Agent 修白名单项
        autoFix: true,
        trigger: ctx.promptText?.slice(0, 200) ?? 'chat',
        res: ctx.res,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        onUsageComplete: ctx.onUsageComplete,
      }),
  },
];

/**
 * 执行命中的长任务子图。
 * @returns AIMessage 表示本次请求已由该专家处理完毕；
 *          null 表示专家执行失败并按约定回落 FC 主链路（调用方继续往下走）。
 */
async function runLongTaskSubgraph(
  subgraph: LongTaskSubgraph,
  ctx: LongTaskSubgraphContext,
): Promise<AIMessage | null> {
  // 同会话同 Agent 单飞：双开会造成双倍费用，且两条报告会交错写同一会话
  const lockKey = buildAgentLockKey(subgraph.role, ctx.userId, ctx.sessionId);
  if (!(await tryAcquireAgentLock(lockKey))) {
    sendContent(ctx.res, subgraph.busyMsg);
    return new AIMessage(subgraph.busyMsg);
  }
  try {
    return await subgraph.run(ctx);
  } catch (err) {
    if (subgraph.isCancelledError?.(err)) {
      logger.info(`${subgraph.label}被用户取消，不回落 FC 主链路`, {
        module: 'PromptService',
        sessionId: ctx.sessionId,
      });
      return new AIMessage('');
    }
    logger.warn(`${subgraph.label}执行失败，回落 FC 主链路`, {
      module: 'PromptService',
      error: err instanceof Error ? err.message : String(err),
    });
    // Agent 可能已写了半截报告——先清屏再回落，避免残篇与 FC 回答拼接
    sendContentReset(ctx.res);
    sendAgentStatus(ctx.res, {
      phase: 'fallback',
      agentId: subgraph.role,
      agentName: subgraph.label,
      reason: subgraph.fallbackReason,
    });
    return null;
  } finally {
    // 成功 / 失败 / 回落 FC 三条路径都必须释放，否则该会话永久锁死
    await releaseAgentLock(lockKey);
  }
}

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
  /**
   * 聊天直传文档块（指令-数据分离）：渲染后仅追加到模型用户消息，
   * 所有判定类逻辑（意图/路由/注入检测/工具选择）只看 promptText 话语
   */
  documentBlocks?: ChatDocumentBlock[],
  /**
   * 客户端显式声明的回合动作（UI 按钮：重试/重新生成/继续/取消）。
   * 旧客户端不传 → 由服务端按文本 + 会话作业状态解析，行为兼容。
   */
  clientAction?: { kind: TurnActionKind; targetJobId?: string },
  /**
   * 短回执落库回调（澄清追问 / 取消回执 / 无重试目标提示）。
   * 这些回复不经过 FC/RAG 完成路径，不会触发 onUsageComplete，
   * 若不单独回调，刷新会话后助手侧提示会消失（用户会看到"自己问了一句没人答"）。
   */
  onShortCircuitReply?: (reply: string) => void,
  /**
   * 结构化身份区块（记忆结构化方案·第一期）：AppService 按 kind 精确查表拼好的
   * "邮箱/手机/飞书 ID" 确定性事实，注入 System Prompt 供模型直接引用，
   * 不经过三级瀑布的概率链路。null = 用户没有结构化身份记忆。
   */
  structuredIdentity?: string | null,
) => {
  // 文档块渲染为模型上下文文本（旧客户端不传该字段 → 空串，行为不变）
  const documentContext = renderDocumentContext(documentBlocks);
  if (documentContext) {
    logger.info('聊天直传文档上下文已分离装载', {
      module: 'PromptService',
      blockCount: documentBlocks?.length ?? 0,
      contextChars: documentContext.length,
    });
  }
  const modelInfo = getModelInfo();

  // ==================== 回合动作解析（TurnAction，先于一切路由） ====================
  // 在 Supervisor / 行为识别 / 研究管线之前，把"重试 / 继续 / 取消 / 确认 /
  // 修改 / 澄清应答"这类指代型指令解析成显式动作：
  //   - 重试/继续/修改 → 拿上一轮作业快照重放，不再把指令词当研究主题；
  //   - 取消 → 终止活跃作业并直接回一句话；
  //   - 纯指代且无可引用任务 → 先澄清，绝不启动长任务。
  // 解析后的自包含文本（resolvedPromptText）是下游唯一输入；
  // 原始 promptText 仅用于日志中的"用户原话长度"对比与作业快照。
  const preparedTurn = await prepareTurn({
    userId,
    sessionId,
    text: promptText ?? '',
    images,
    imageModel,
    documentBlockCount: documentBlocks?.length ?? 0,
    clientAction,
  });
  const resolvedPromptText = preparedTurn.effectiveText;
  const effectiveImages = preparedTurn.effectiveImages;
  // 服务端"取消"动作与客户端断开共用同一个取消判定
  const effectiveIsCancelled = (): boolean =>
    Boolean(isCancelled?.()) || isTurnCancelRequested(sessionId);

  // 本轮执行结束时结算作业状态（条件更新，不覆盖并发写入的终态）。
  // 只认服务端显式"取消"动作：HTTP 流的 close 事件在正常结束后也会触发，
  // 用它判定取消会把每一轮都标成 cancelled。客户端断开时作业保持 running，
  // 后续"重试"仍可重放快照，过期后由 TTL 清理。
  const settleCurrentTurnJob = async (): Promise<void> => {
    if (!preparedTurn.job) return;
    await settleTurnJob(preparedTurn.job, isTurnCancelRequested(sessionId));
  };

  if (preparedTurn.shortCircuitMessage) {
    logger.info('回合动作：本轮不执行，直接回执', {
      module: 'PromptService',
      action: preparedTurn.action.kind,
      sessionId,
      jobId: preparedTurn.job?.id,
    });
    const reply = preparedTurn.shortCircuitMessage;
    // 短回执也要落库：否则刷新会话后用户只看到自己的提问、看不到系统回复
    onShortCircuitReply?.(reply);
    if (!res) return new AIMessage(reply);
    sendContent(res, reply);
    if (!res.writableEnded) res.end();
    return new AIMessage(reply);
  }

  if (
    preparedTurn.action.kind !== 'new_task' &&
    preparedTurn.action.source !== 'legacy'
  ) {
    logger.info('回合动作：已改写本轮输入', {
      module: 'PromptService',
      action: preparedTurn.action.kind,
      source: preparedTurn.action.source,
      jobId: preparedTurn.job?.id,
      blockSideEffects: preparedTurn.blockSideEffects,
      originalChars: (promptText ?? '').length,
      resolvedChars: resolvedPromptText.length,
    });
  }

  // ==================== LangGraph Supervisor 编排（方案第④项） ====================
  // SUPERVISOR_ENABLED=true 时先经 Supervisor 图做 LLM 结构化决策（选专家 Agent），
  // 决策结果作为 routingOverride 注入 FC 执行层；决策失败/未启用返回 null，
  // 此时走关键词路由（routeRequest）——与 SUPERVISOR_ENABLED=false 时行为逐字节一致。
  // 注意：Supervisor 决策仅在 FC 模式生效（RAG 注入模式无工具循环，无路由概念）。
  let supervisorRouting: Awaited<ReturnType<typeof runSupervisorRouting>> =
    null;
  if (modelInfo.supportsFunctionCalling && config.supervisorEnabled) {
    try {
      supervisorRouting = await runSupervisorRouting({
        userMessage: resolvedPromptText,
        recentHistory: (history ?? []).slice(-4).map((m) => ({
          role: m.role,
          content: m.content,
        })),
      });
      if (supervisorRouting && res) {
        // 编排可见性：把分派决策推给前端（agent_status 事件，前端不认识则忽略）
        sendAgentStatus(res, {
          phase: supervisorRouting.fallbackReason?.startsWith(
            'supervisor_direct',
          )
            ? 'fallback'
            : 'dispatch',
          agentId: supervisorRouting.agent.role,
          agentName: supervisorRouting.agent.name,
          instruction: supervisorRouting.instruction,
          reason: supervisorRouting.fallbackReason,
        });
      }
    } catch (err) {
      // 编排层兜底：Supervisor 异常绝不阻断主流程
      logger.warn('Supervisor 编排异常，回落关键词路由', {
        module: 'PromptService',
        error: err instanceof Error ? err.message : String(err),
      });
      supervisorRouting = null;
    }
  }

  /* ==================== 长任务子图分发（注册表驱动） ====================
   * 位置：显式专家分支在编排之前——研究/评测/质检/知识库运维优先走各自专属链路，
   * 编排只接管"本应由 general 处理"的复杂问题，避免抢占专家入口。
   * 命中即执行；执行失败返回 null 时继续走下方 FC 主链路。
   *
   * 注意：专家的 question 用 utterance（话语+文档上下文）而非纯话语——
   * 专家子图是"内容消费者"，需要看到文档全文才能回答；而准入判定
   * （Supervisor 路由）已用纯话语完成，不在这里重复。
   */
  const longTaskCtx: LongTaskSubgraphContext = {
    promptText: documentContext
      ? `${resolvedPromptText}\n\n${documentContext}`
      : resolvedPromptText,
    history,
    res,
    isCancelled: effectiveIsCancelled,
    userId,
    sessionId,
    onUsageComplete,
    // 文档 ID 提取基于本轮"实际话语"（重试/修改时是快照内容，而不是"重试"两个字）：
    // resolvedPromptText 不含文档正文，因此文档里的 "#123" 不会被误提取
    docIdMatch: resolvedPromptText.match(/(?:#|文档\s*|doc\s*)(\d{1,7})\b/i),
    // 研究计划确认：作业状态从 running 切到 awaiting_confirm，并把研究线程 id
    // 记为 checkpointRef（后续"继续/取消"能定位到具体挂起的研究图）
    onAwaitingConfirm: (checkpointRef?: string) =>
      markJobAwaitingConfirm(preparedTurn.job, checkpointRef),
  };
  const supervisor = supervisorRouting;
  if (
    modelInfo.supportsFunctionCalling &&
    supervisor?.matchedBy === 'llm_supervisor'
  ) {
    const subgraph = LONG_TASK_SUBGRAPHS.find(
      (item) =>
        item.role === supervisor.agent.role &&
        (!item.extraEligible || item.extraEligible(longTaskCtx)),
    );
    if (subgraph) {
      // 长任务准入闸门：研究主题必须自包含且足够具体。
      // 纯指令词/指代词（"继续""重试""帮我研究一下"）不得启动最昂贵的深度研究管线。
      if (
        subgraph.role === 'research' &&
        !isResearchTopicSufficient(resolvedPromptText)
      ) {
        const question =
          '你想让我调研什么主题？请给出具体对象或问题（例如「chromaDB 与 milvus 在 AI 场景下的优劣」）。';
        await markJobAwaitingClarification(
          preparedTurn.job,
          'topic',
          question,
        );
        logger.info('长任务准入：研究主题不充分，转为澄清', {
          module: 'PromptService',
          sessionId,
          text: resolvedPromptText.slice(0, 40),
        });
        // 澄清追问同样要落库（属于本轮助手回复）
        onShortCircuitReply?.(question);
        if (!res) return new AIMessage(question);
        sendContent(res, question);
        if (!res.writableEnded) res.end();
        return new AIMessage(question);
      }
      const handled = await runLongTaskSubgraph(subgraph, longTaskCtx);
      // null = 专家执行失败并已清屏，继续往下走 FC 主链路
      if (handled) {
        await settleCurrentTurnJob();
        return handled;
      }
    }
  }

  // ==================== 请求级行为识别与统一决策（P1） ====================
  // 用结构化 act 替代"正则关键词"判断用户要做什么：
  //   - "解释刚刚生成的图片" → explain(previous_turn)，不产生 create/send
  //   - "生成图片 + 图表" → 两个 create，禁止进入编排
  //   - "发到邮箱" → send，且只允许 send_notification
  // 所有下游（编排准入 / FC tool_choice / 副作用拦截）消费同一份决策。
  // FC 模型走 LLM 行为分类（主判据）；非 FC 模型不调 LLM（避免无谓延迟），
  // 但 RAG 路径同样需要"是否要产出文档"的决策来兜住交付物，因此用纯规则分类。
  const requestDecision: RequestDecision = modelInfo.supportsFunctionCalling
    ? decideRequest(
        await classifyActs(resolvedPromptText, {
          hasImages: effectiveImages.length > 0,
        }),
      )
    : decideRequest(classifyActsWithRules(resolvedPromptText));
  logger.info('行为识别：请求决策', {
    module: 'PromptService',
    source: requestDecision.source,
    acts: requestDecision.acts.map(
      (a) => `${a.type}:${a.target?.kind ?? '-'}`,
    ),
    deliverableTools: requestDecision.deliverableTools,
    allowedSideEffects: [...requestDecision.allowedSideEffectTools],
    orchestrationEligible: requestDecision.orchestrationEligible,
    needsClarification: requestDecision.needsClarification,
  });

  // 重放/派生任务（retry/regenerate/continue/modify）默认禁止自动重放外部副作用：
  // 计算可以重跑，邮件/飞书/工作流不能因为一次"重试"再触发一遍。
  // 用户确实要重发时，需要作为新任务明确说"重新发送"。
  if (
    preparedTurn.blockSideEffects &&
    requestDecision.allowedSideEffectTools.size > 0
  ) {
    logger.info('回合动作：重放任务禁止自动外发副作用', {
      module: 'PromptService',
      sessionId,
      action: preparedTurn.action.kind,
      blockedTools: [...requestDecision.allowedSideEffectTools],
    });
    requestDecision.allowedSideEffectTools.clear();
  }

  // ==================== 统一任务图（Task Graph） ====================
  // 位置：所有显式专家分支之后、FC 主链路之前。
  //   1) 显式专家（研究/评测/文档问答/知识库运维）仍走各自子图，不抢入口
  //   2) 其余请求先编译成计划：多节点 → 任务图引擎；单节点 → 快路径交回 FC
  //   3) 旧多轮编排仅在 TASK_GRAPH_ENABLED=false 时启用（回滚开关）
  {
    const routingRole = supervisorRouting?.agent.role;
    const isSubgraphRole =
      routingRole === 'research' ||
      routingRole === 'eval-ops' ||
      routingRole === 'doc-qa' ||
      routingRole === 'kb-ops';

    if (
      config.taskGraphEnabled &&
      !isSubgraphRole &&
      modelInfo.supportsFunctionCalling &&
      resolvedPromptText.length > 0 &&
      effectiveImages.length === 0 // 任务图 v1 只处理纯文本
    ) {
      const questionForPlan = documentContext
        ? `${resolvedPromptText}\n\n${documentContext}`
        : resolvedPromptText;
      // 编译只看用户话语：附件正文里的引号词不能被当成检索目标；
      // 完整材料（含附件）只交给执行引擎作为输入
      const plan = compileTaskPlan({
        question: resolvedPromptText,
        routingRole,
        deliverableTools: Array.isArray(requestDecision.deliverableTools)
          ? [...requestDecision.deliverableTools]
          : [],
        hasSearchAct: requestDecision.acts.some((act) => act.type === 'search'),
        hasSideEffect: requestDecision.allowedSideEffectTools.size > 0,
      });

      if (plan.mode === 'multi') {
        const taskGraphLockKey = buildAgentLockKey(
          'task_graph',
          userId,
          sessionId,
        );
        if (await tryAcquireAgentLock(taskGraphLockKey)) {
          try {
            const result = await runTaskGraph({
              question: questionForPlan,
              history: (history ?? []).slice(-6).map((message) => ({
                role: message.role,
                content: message.content,
              })),
              plan,
              res,
              userId,
              sessionId,
              // 任务图整体上报用量：内部节点 headless 执行，不重复落库
              onUsageComplete,
            });
            if (result) {
              await settleCurrentTurnJob();
              return result;
            }
          } catch (err) {
            logger.warn('任务图执行失败，回落 FC 主链路', {
              module: 'PromptService',
              sessionId,
              runId: plan.runId,
              error: err instanceof Error ? err.message : String(err),
            });
            // 前端据此把流程图定性为失败：已推送的计划不会凭空消失，
            // 不标记就会和随后的 FC 回答一起显示成"全部完成"
            sendAgentStatus(res, {
              phase: 'fallback',
              agentId: 'task-graph',
              agentName: '任务流程',
              reason: 'task_graph_failed',
            });
            sendContentReset(res);
          } finally {
            await releaseAgentLock(taskGraphLockKey);
          }
        } else {
          logger.info('任务图：本会话已有任务在执行，回落 FC', {
            module: 'PromptService',
            sessionId,
            runId: plan.runId,
          });
        }
      } else {
        logger.info('任务图：单节点快路径，交回 FC', {
          module: 'PromptService',
          sessionId,
          routingRole,
          source: plan.source,
        });
      }
    }
  }

  // ==================== 旧多轮编排（回滚开关） ====================
  // TASK_GRAPH_ENABLED=false 时启用，保留原有准入与行为，便于线上回滚。
  if (!config.taskGraphEnabled) {
    const routingRole = supervisorRouting?.agent.role;
    const orchestrationEligible = !routingRole || routingRole === 'general';
    // 工具型交付物（图片/图表/导图/文档）与外部副作用（发邮件/磁盘操作）
    // 都无法由编排节点完成（编排无工具绑定），直接走 FC 单 Agent 工具循环，
    // 避免在编排里空跑多轮 LLM 却产不出结果。
    const toolOnlyDeliverable = !requestDecision.orchestrationEligible;
    if (
      config.multiAgentOrchestratorEnabled &&
      modelInfo.supportsFunctionCalling
    ) {
      if (!orchestrationEligible) {
        logger.info('多轮编排：Supervisor 已分派专家，跳过编排', {
          module: 'PromptService',
          routingRole,
        });
      } else if (toolOnlyDeliverable) {
        logger.info('多轮编排：请求为工具型交付物或外部副作用，跳过编排走 FC 工具循环', {
          module: 'PromptService',
          reason: requestDecision.reason,
        });
      }
    }
    if (
      config.multiAgentOrchestratorEnabled &&
      modelInfo.supportsFunctionCalling &&
      orchestrationEligible &&
      !toolOnlyDeliverable &&
      resolvedPromptText.length > 0 &&
      effectiveImages.length === 0 // v1 编排只处理纯文本（specialist 均为文本模型）
    ) {
      // 同会话单飞：编排本身是多轮长任务，重复触发会双倍烧 token 且产物写同一会话
      const orchestratorLockKey = buildAgentLockKey(
        'orchestrator',
        userId,
        sessionId,
      );
      if (await tryAcquireAgentLock(orchestratorLockKey)) {
        try {
          const orchestrated = await runOrchestrator({
            // 编排器 question 用话语+文档上下文：planner 规划需要看到完整任务材料，
            // 但编排"准入判定"（orchestrationEligible / 步数判定基于规划结果）不受影响
            question: documentContext
              ? `${resolvedPromptText}\n\n${documentContext}`
              : resolvedPromptText,
            history: (history ?? []).slice(-6).map((m) => ({
              role: m.role,
              content: m.content,
            })),
            res,
            userId,
            sessionId,
            // 编排层自身必须上报用量：app.service 的 onUsageComplete 包装器
            // 同时负责「agent 成本台账 + 助手回复落库 + 在线评估」。
            // 只传给编排器，不传给内部 specialist（headless 调用会重复落库）。
            onUsageComplete,
            // 不把 onUsageComplete 传给内部 specialist：
            // 该回调会触发助手回复落库/在线评估，多次调用会造成重复落库；
            // 编排整体用量由 runOrchestrator 以 agentId=orchestrator 统一上报
            invokeResearch: async (instruction) => {
              const message = await runResearchAgent({
                question: instruction,
                history: (history ?? []).slice(-6).map((m) => ({
                  role: m.role,
                  content: m.content,
                })),
                res: undefined, // headless：中间过程不回显，只把报告写共享工作区
                userId,
                sessionId,
                autoConfirmPlan: true, // 无前端确认卡片，按计划直接执行
              });
              return typeof message.content === 'string' ? message.content : '';
            },
          });
          if (orchestrated) {
            await settleCurrentTurnJob();
            return orchestrated;
          }
        } catch (err) {
          // 编排失败不阻断用户：清掉已推送的阶段事件内容，回落 FC 主链路
          logger.warn('多轮编排失败，回落 FC 主链路', {
            module: 'PromptService',
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
          sendContentReset(res);
        } finally {
          await releaseAgentLock(orchestratorLockKey);
        }
      } else {
        logger.info('多轮编排：本会话已有编排在执行，回落 FC', {
          module: 'PromptService',
          sessionId,
        });
      }
    }
  }

  if (modelInfo.supportsFunctionCalling) {
    logger.info('当前模型支持Function Calling，使用FC模式', {
      module: 'PromptService',
      modelId: getCurrentModelId(),
    });
    try {
      const fcResult = await promptWithFunctionCalling(
        resolvedPromptText,
        effectiveImages,
        history,
        res,
        sessionSummary,
        userMemories,
        effectiveIsCancelled,
        abortController,
        userId,
        sessionId,
        onUsageComplete,
        imageModel,
        autoOpenDisk,
        supervisorRouting ?? undefined,
        documentContext,
        requestDecision,
        preparedTurn.job?.id,
        structuredIdentity,
      );
      await settleCurrentTurnJob();
      return fcResult;
    } catch (err) {
      logger.warn('FC模式失败，降级到RAG注入模式', {
        module: 'PromptService',
        error: err instanceof Error ? err.message : String(err),
      });
      // 检查 FC 降级时是否已获取知识库结果。降级时采用"复用 + 补检索"策略：
      // 1. 复用 FC 已拿到的知识库结果，避免失败现场的有用信息丢失；
      // 2. 同时用用户原始问题再检索一次，弥补 FC 工具 query 过窄或只保留
      //    最后一次结果导致的上下文不全。
      const fcFallbackKBResult =
        err instanceof FCFallbackError && err.knowledgeBaseResult
          ? err.knowledgeBaseResult
          : '';
      const ragResult = await runRagInjectionMode({
        promptText: resolvedPromptText,
        images: effectiveImages,
        history,
        res,
        sessionSummary,
        userMemories,
        isCancelled: effectiveIsCancelled,
        abortController,
        userId,
        sessionId,
        onUsageComplete,
        fcFallbackKBResult,
        documentContext,
        requestDecision,
        structuredIdentity,
      });
      await settleCurrentTurnJob();
      return ragResult;
    }
  }

  logger.info('当前模型不支持Function Calling，使用RAG注入模式', {
    module: 'PromptService',
    modelId: getCurrentModelId(),
  });
  const ragResult = await runRagInjectionMode({
    promptText: resolvedPromptText,
    images: effectiveImages,
    history,
    res,
    sessionSummary,
    userMemories,
    isCancelled: effectiveIsCancelled,
    abortController,
    userId,
    sessionId,
    onUsageComplete,
    fcFallbackKBResult: '',
    documentContext,
    requestDecision,
    structuredIdentity,
  });
  await settleCurrentTurnJob();
  return ragResult;
};
