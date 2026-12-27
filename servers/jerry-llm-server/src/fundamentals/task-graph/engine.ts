import type { Response } from 'express';
import { AIMessage } from '@langchain/core/messages';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  appendBlackboardEntry,
  clearBlackboard,
  getBlackboardEntries,
  renderBlackboardForPrompt,
} from '../blackboard.js';
import {
  sendAgentNode,
  sendContent,
  sendDocumentFailed,
  sendFileCard,
  sendOrchestrationPlan,
  sendTaskPlan,
  startHeartbeat,
  stopHeartbeat,
} from '../sse-writer.js';
import type { FileCardPayload } from '../sse-writer.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import { executeSearchWeb } from '../tools/search-web.js';
import { executeSearchKnowledgeBase } from '../tools/search-knowledge-base.js';
import { executeGenerateDocument } from '../tools/generate-document.js';
import {
  buildDocumentBody,
  detectRequestedDocumentFormat,
  extractDocumentTitle,
} from '../doc-body.js';
import { saveSessionAssets } from '../session-assets.js';
import { saveOrchestrationSnapshot } from '../orchestrator/plan-store.js';
import type {
  AgentNodeEvent,
  DocumentFailurePayload,
  OrchestrationPlanEvent,
} from '../sse-writer.js';
import type { UsageData } from '../usage-data.js';
import { topoOrder, validateTaskPlan } from './schema.js';
import type { TaskNode, TaskNodeResult, TaskPlan } from './schema.js';

/**
 * 任务图执行引擎
 *
 * 负责按依赖分层执行 TaskPlan 的节点，并统一负责：
 *   - 进度事件（agent_node，stepId = nodeId，前端复用现有 DAG 组件）
 *   - 共享工作区（Blackboard，节点产物供下游节点与汇总节点读取）
 *   - 单节点超时、失败隔离、用量归集、快照落盘
 *
 * 失败处理原则（防止"没有依据也照常出稿"）：
 *   - 节点失败（ok=false）时，依赖它的下游节点一律跳过，不带病执行；
 *     与它无依赖关系的节点照常执行。
 *   - 汇总节点例外：它读整个共享工作区，上游部分失败时仍会执行，
 *     并在回答里明确说明哪一步失败。
 *   - 共享工作区没有任何产物时整单失败，抛 TaskGraphError，由调用方回落 FC。
 * 单节点计划不会进入这里（编译期即判为 single，交回原链路）。
 */

export class TaskGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskGraphError';
  }
}

export interface RunTaskGraphParams {
  question: string;
  history: Array<{ role: string; content: string }>;
  plan: TaskPlan;
  res?: Response;
  userId?: string;
  sessionId?: string;
  onUsageComplete?: (usage: UsageData) => void;
}

interface NodeContext {
  runId: string;
  question: string;
  history: Array<{ role: string; content: string }>;
  userId: string;
  sessionId?: string;
  res?: Response;
  results: Map<string, TaskNodeResult>;
  usage: { inputTokens: number; outputTokens: number };
  kbDocumentIds: Set<string>;
  /** nodeId → 展示名，用于在提示词里描述失败的步骤 */
  titles: Map<string, string>;
  /** 文档生成失败回执：随用量一起落库，刷新会话后仍可回看 */
  documentFailures: DocumentFailurePayload[];
  /** 本轮生成的文件卡片：随用量落库并归属到本条 assistant 消息 */
  fileCards: FileCardPayload[];
}

type NodeHandler = (
  node: TaskNode,
  ctx: NodeContext,
  signal: AbortSignal,
) => Promise<TaskNodeResult>;

interface LlmResponse {
  content: string | unknown;
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
}

function createLLM(temperature: number) {
  return createRateLimitedLLM({
    ...buildModelConfig(getCurrentModelId()),
    temperature,
  });
}

/** 调一次 LLM 并归集用量，统一把 content 收敛成字符串 */
async function invokeLLM(
  ctx: NodeContext,
  messages: Array<{ role: string; content: string }>,
  signal?: AbortSignal,
): Promise<string> {
  const response = (await createLLM(0.3).invoke(
    messages,
    signal ? { signal } : undefined,
  )) as LlmResponse;
  const usage = response.usage_metadata;
  ctx.usage.inputTokens += usage?.input_tokens ?? 0;
  ctx.usage.outputTokens += usage?.output_tokens ?? 0;
  return typeof response.content === 'string'
    ? response.content
    : JSON.stringify(response.content);
}

/**
 * 统一的节点超时包装
 *
 * 超时会真正取消在途调用（LLM 与联网检索都接受 AbortSignal），
 * 而不是只丢弃结果让请求继续占用配额。知识库检索内部已有自己的超时。
 */
async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  nodeId: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TaskGraphError(`节点 ${nodeId} 超时（${timeoutMs}ms）`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 从节点指令中提取真正的检索词（编译期指令格式固定，取冒号后的部分） */
function extractQuery(node: TaskNode): string {
  const parts = node.instruction.split('：');
  return (
    parts.length > 1 ? parts.slice(1).join('：') : node.instruction
  ).slice(0, 120);
}

/** 单个知识库片段的截断长度：控制下游提示词体积 */
const KB_SNIPPET_CHARS = 1500;

/**
 * 检索节点：知识库 + 联网并行
 *
 * 先查知识库是因为本产品的主数据是用户上传的文档——"查《XX指南》"里的
 * 引号内容多半是知识库里的文档标题，只做联网搜索会答非所问。
 * 联网结果作为补充（时效性内容、知识库未覆盖的主题）。
 */
async function runRetrieveNode(
  node: TaskNode,
  ctx: NodeContext,
  signal: AbortSignal,
): Promise<TaskNodeResult> {
  const query = extractQuery(node);
  const [kb, web] = await Promise.all([
    executeSearchKnowledgeBase(
      { query, top_k: 5 },
      { sessionId: ctx.sessionId },
    ).catch((err: unknown) => {
      logger.warn('任务图：知识库检索异常', {
        module: 'TaskGraphEngine',
        nodeId: node.nodeId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }),
    executeSearchWeb({ query, max_results: 5 }, { signal }),
  ]);

  const sections: string[] = [];
  const kbResults = kb?.results ?? [];
  if (kbResults.length > 0) {
    sections.push(
      '【知识库】\n' +
        kbResults
          .map((item, index) => {
            ctx.kbDocumentIds.add(item.documentId);
            return `${index + 1}. ${item.source}\n${item.content.slice(0, KB_SNIPPET_CHARS)}`;
          })
          .join('\n\n'),
    );
  }
  const webResults = web.results ?? [];
  if (webResults.length > 0) {
    sections.push(
      '【联网】\n' +
        webResults
          .map(
            (item, index) =>
              `${index + 1}. ${item.title}（${item.url ?? '无链接'}）\n${item.snippet ?? ''}`,
          )
          .join('\n\n'),
    );
  }

  if (sections.length === 0) {
    const detail = [
      kb === null
        ? '知识库检索异常'
        : kbResults.length === 0
          ? '知识库无命中'
          : '',
      web.error
        ? `联网检索失败：${web.error}`
        : webResults.length === 0
          ? '联网无结果'
          : '',
    ]
      .filter(Boolean)
      .join('；');
    return { ok: false, detail: detail || '未检索到结果' };
  }

  const text = sections.join('\n\n');
  await appendBlackboardEntry(ctx.runId, {
    agentId: node.capability,
    kind: 'evidence',
    title: node.title,
    content: text,
    metadata: { nodeId: node.nodeId, query },
  });
  return {
    ok: true,
    text,
    detail: `知识库 ${kbResults.length} 条、联网 ${webResults.length} 条`,
  };
}

/** 已失败的上游说明：写进下游提示词，让模型知道哪些材料缺失 */
function failedNotes(ctx: NodeContext): string {
  const notes = Array.from(ctx.results.entries())
    .filter(([, result]) => !result.ok)
    .map(
      ([nodeId, result]) =>
        `「${ctx.titles.get(nodeId) ?? nodeId}」失败：${result.detail ?? '未知原因'}`,
    );
  return notes.length > 0 ? notes.join('\n') : '';
}

async function runReasonNode(
  node: TaskNode,
  ctx: NodeContext,
  signal: AbortSignal,
): Promise<TaskNodeResult> {
  const entries = await getBlackboardEntries(ctx.runId, { limit: 12 });
  const board = renderBlackboardForPrompt(entries, 8000);
  const history = ctx.history
    .slice(-6)
    .map((message) => `${message.role}: ${message.content}`)
    .join('\n');
  const notes = failedNotes(ctx);
  const text = await invokeLLM(
    ctx,
    [
      {
        role: 'system',
        content:
          '你是任务执行专家。基于共享工作区中的材料完成当前子任务，只输出该子任务的产物正文（Markdown），不要复述任务指令。材料里没有依据的内容不要编造，确实缺失的部分明确标注"资料未覆盖"。',
      },
      {
        role: 'user',
        content: [
          `总任务：${ctx.question}`,
          history ? `历史对话：\n${history}` : '',
          board ? `共享工作区：\n${board}` : '共享工作区：（空）',
          notes ? `未成功的步骤（对应材料缺失）：\n${notes}` : '',
          `当前子任务：${node.instruction}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
    signal,
  );
  await appendBlackboardEntry(ctx.runId, {
    agentId: node.capability,
    kind: 'finding',
    title: node.title,
    content: text,
    metadata: { nodeId: node.nodeId },
  });
  return { ok: true, text, detail: `${text.length} 字` };
}

async function runDocumentNode(
  node: TaskNode,
  ctx: NodeContext,
): Promise<TaskNodeResult> {
  // 正文来源：直接上游节点（分析节点）的产物；工具节点只有在上游成功时才会执行
  const content = node.dependsOn
    .map((dep) => ctx.results.get(dep)?.text)
    .filter((text): text is string => Boolean(text && text.trim()))
    .join('\n\n');
  // 格式：优先用编译器按用户原话识别的结果，缺失时再按原话兜底识别，绝不写死 docx
  const format = node.format ?? detectRequestedDocumentFormat(ctx.question);
  // 正文清洗：与 FC 交付路径同口径（剥离对话寒暄/系统资产块/正文标记行）
  const body = content ? buildDocumentBody(content, new Set()) : '';
  // 标题：优先取正文的一/二级标题（与 FC 交付路径同口径），避免把
  // "生成一个…pdf文档" 这类指令原话当成文件名
  const title = extractDocumentTitle(body || content || '', ctx.question);
  const failDocument = (reason: string): TaskNodeResult => {
    const filename = `${title}.${format}`;
    sendDocumentFailed(ctx.res, { filename, format, reason });
    ctx.documentFailures.push({ filename, format, reason });
    return { ok: false, detail: reason };
  };
  if (!body) {
    return failDocument('上游没有可写入文档的正文');
  }
  const result = await executeGenerateDocument(
    { title, content: body, format },
    { userId: ctx.userId, sessionId: ctx.sessionId, res: ctx.res },
  );
  if (!result.success || result.deferred) {
    return failDocument(result.message ?? '文档生成失败');
  }
  const fileCard: FileCardPayload = {
    key: result.key ?? '',
    filename: result.filename ?? 'document',
    format: result.format ?? format,
    sizeBytes: result.sizeBytes ?? 0,
    downloadUrl: result.downloadUrl ?? '',
    previewUrl: result.previewUrl ?? '',
    expiresAt: result.expiresAt ?? Date.now(),
    favorited: false,
  };
  ctx.fileCards.push(fileCard);
  if (ctx.res && !ctx.res.writableEnded) {
    sendFileCard(ctx.res, fileCard);
  }
  // 与 FC 路径一致：登记到会话资产缓存 + 资产注册表（含 registerArtifacts），
  // 否则下一轮"把刚才的文档发我邮箱"在上下文里找不到这份文件
  if (result.key) {
    void saveSessionAssets(
      ctx.sessionId,
      [],
      [],
      [],
      [
        {
          key: result.key,
          filename: result.filename ?? `${title}.${format}`,
          format: result.format ?? format,
        },
      ],
    ).catch((err: unknown) => {
      logger.warn('任务图：保存会话文档资产失败（已忽略）', {
        module: 'TaskGraphEngine',
        runId: ctx.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  const detail = `已生成文件：${result.filename}`;
  await appendBlackboardEntry(ctx.runId, {
    agentId: node.capability,
    kind: 'artifact',
    title: node.title,
    content: detail,
    metadata: { nodeId: node.nodeId, key: result.key, format: result.format },
  });
  // 不返回 text：文件回执不是回答，不能成为最终回复的内容
  return { ok: true, detail };
}

async function runSynthesizeNode(
  node: TaskNode,
  ctx: NodeContext,
  signal: AbortSignal,
): Promise<TaskNodeResult> {
  const entries = await getBlackboardEntries(ctx.runId, { limit: 20 });
  if (entries.length === 0) {
    return { ok: false, detail: '没有任何可汇总的产物' };
  }
  const board = renderBlackboardForPrompt(entries, 12000);
  const notes = failedNotes(ctx);
  const text = await invokeLLM(
    ctx,
    [
      {
        role: 'system',
        content:
          '你是任务汇总专家。把共享工作区里的各步骤产物整合成给用户的最终回答（Markdown），保留分析结论的完整性，不要只写一句概括；共享工作区里记录了已生成的文件时，在回答中说明文件已生成。如果有未成功的步骤，在回答末尾如实说明，不要假装该步骤已完成。',
      },
      {
        role: 'user',
        content: [
          `用户任务：${ctx.question}`,
          `共享工作区：\n${board}`,
          notes ? `未成功的步骤：\n${notes}` : '',
          `汇总要求：${node.instruction}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    ],
    signal,
  );
  return { ok: true, text, detail: `${text.length} 字` };
}

/** capability → 执行器（新增能力只需在此注册） */
const HANDLERS: Record<string, NodeHandler> = {
  'retrieve.mixed': runRetrieveNode,
  'llm.reason': runReasonNode,
  'tool.generate_document': runDocumentNode,
  'llm.synthesize': runSynthesizeNode,
};

/** 把 TaskPlan 转成旧编排事件，兼容尚未升级的前端（旧结构最多 4 步） */
function toLegacyPlan(plan: TaskPlan): OrchestrationPlanEvent {
  const steps = plan.nodes
    .filter((node) => node.kind !== 'synthesize')
    .slice(0, 4)
    .map((node) => ({
      stepId: node.nodeId,
      agentId: node.capability,
      agentName: node.title,
      instruction: node.instruction,
    }));
  return {
    runId: plan.runId,
    kind: 'task_graph',
    maxRounds: plan.budget.maxRounds,
    steps,
  };
}

/** 同一时刻可执行的节点：自身未完成，且依赖已全部结束（成功或已跳过） */
function nextLayer(plan: TaskPlan, finished: Set<string>): TaskNode[] {
  return plan.nodes.filter(
    (node) =>
      !finished.has(node.nodeId) &&
      node.dependsOn.every((dep) => finished.has(dep)),
  );
}

export async function runTaskGraph(
  params: RunTaskGraphParams,
): Promise<AIMessage | null> {
  const { plan, res, onUsageComplete } = params;
  if (!config.taskGraphEnabled) return null;
  if (plan.mode !== 'multi') return null;

  const invalid = validateTaskPlan(plan);
  if (invalid) {
    throw new TaskGraphError(`任务计划非法：${invalid}`);
  }

  const runId = plan.runId;
  const startedAt = Date.now();
  const userId = params.userId ?? 'default';
  const heartbeat = res ? startHeartbeat(res) : undefined;
  const events: AgentNodeEvent[] = [];
  let runStatus: 'running' | 'done' | 'failed' = 'running';

  const emit = (event: AgentNodeEvent): void => {
    events.push(event);
    if (res && !res.writableEnded) sendAgentNode(res, event);
  };

  // 已经发过结束事件的节点：整单中断时据此补齐剩余节点，前端不留"永远进行中"
  const ended = new Set<string>();
  const eventBase = (node: TaskNode) => ({
    node: node.nodeId,
    stepId: node.nodeId,
    label: node.title,
    runId,
    round: 1,
    agentId: node.capability,
    kind:
      node.kind === 'synthesize' ? ('synthesizer' as const) : ('step' as const),
  });
  const emitEnd = (node: TaskNode, ok: boolean, detail?: string): void => {
    // 幂等：整单中断时会给未结束节点补发失败事件，若该节点随后自己又结束
    // （同层并行节点仍在跑），不能覆盖已经发出的终态，否则前端状态会来回跳
    if (ended.has(node.nodeId)) return;
    ended.add(node.nodeId);
    emit({ phase: 'end', ...eventBase(node), ok, detail });
  };

  try {
    if (res && !res.writableEnded) {
      // 先发旧结构再发统一计划：前端以后到的计划为准，统一计划步骤不受 4 步上限约束
      sendOrchestrationPlan(res, toLegacyPlan(plan));
      sendTaskPlan(res, plan);
    }

    const ctx: NodeContext = {
      runId,
      question: params.question,
      history: params.history ?? [],
      userId,
      sessionId: params.sessionId,
      res,
      results: new Map(),
      usage: { inputTokens: 0, outputTokens: 0 },
      kbDocumentIds: new Set(),
      titles: new Map(plan.nodes.map((node) => [node.nodeId, node.title])),
      documentFailures: [],
      fileCards: [],
    };
    const deadline = startedAt + plan.budget.deadlineMs;

    const runNode = async (node: TaskNode): Promise<void> => {
      const base = eventBase(node);

      // 上游失败 → 跳过（汇总节点读整个工作区，允许带缺口执行）
      const failedDeps = node.dependsOn.filter(
        (dep) => ctx.results.get(dep)?.ok === false,
      );
      if (failedDeps.length > 0 && node.kind !== 'synthesize') {
        const detail = `上游步骤未成功，已跳过：${failedDeps
          .map((dep) => ctx.titles.get(dep) ?? dep)
          .join('、')}`;
        ctx.results.set(node.nodeId, { ok: false, detail });
        emitEnd(node, false, detail);
        logger.warn('任务图：节点因上游失败被跳过', {
          module: 'TaskGraphEngine',
          runId,
          nodeId: node.nodeId,
          failedDeps,
        });
        return;
      }

      const handler = HANDLERS[node.capability];
      // 未注册的能力属于编程错误：必须抛出，不能当成普通节点失败继续跑
      if (!handler) {
        throw new TaskGraphError(
          `未注册的能力：${node.capability}（节点 ${node.nodeId}）`,
        );
      }

      emit({ phase: 'start', ...base });
      try {
        const result = await withTimeout(
          (signal) => handler(node, ctx, signal),
          node.timeoutMs ?? 120_000,
          node.nodeId,
        );
        ctx.results.set(node.nodeId, result);
        emitEnd(node, result.ok, result.detail);
        logger.info('任务图：节点完成', {
          module: 'TaskGraphEngine',
          runId,
          nodeId: node.nodeId,
          kind: node.kind,
          ok: result.ok,
          detail: result.detail,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (err) {
        // 单节点异常只影响它自己和它的下游，无依赖关系的节点照常执行
        const detail = err instanceof Error ? err.message : String(err);
        ctx.results.set(node.nodeId, { ok: false, detail });
        emitEnd(node, false, detail);
        logger.warn('任务图：节点失败', {
          module: 'TaskGraphEngine',
          runId,
          nodeId: node.nodeId,
          error: detail,
        });
      }
    };

    // 分层执行：同一层的节点（例如多个检索）并行，层与层之间按依赖串行
    const finished = new Set<string>();
    let layer = nextLayer(plan, finished);
    while (layer.length > 0) {
      if (Date.now() > deadline) {
        for (const node of plan.nodes) {
          // 未开始的节点统一标记为超时，前端不会留下永远 running 的节点
          if (finished.has(node.nodeId)) continue;
          const detail = '任务超时，未执行';
          ctx.results.set(node.nodeId, { ok: false, detail });
          emitEnd(node, false, detail);
        }
        throw new TaskGraphError('任务超时，已中止后续节点');
      }
      await Promise.all(layer.map(runNode));
      layer.forEach((node) => finished.add(node.nodeId));
      layer = nextLayer(plan, finished);
    }

    // 最终回答：优先汇总节点的完整回答；汇总失败时退回分析节点的产物。
    // 只认分析节点：检索节点的原文素材、工具节点的文件回执都不能当回答。
    const analysisText = topoOrder(plan)
      .filter((node) => node.kind === 'reason')
      .map((node) => ctx.results.get(node.nodeId)?.text)
      .find((text): text is string => Boolean(text && text.trim()));
    const finalText =
      plan.nodes
        .filter((node) => node.kind === 'synthesize')
        .map((node) => ctx.results.get(node.nodeId)?.text)
        .find((text): text is string => Boolean(text && text.trim())) ??
      analysisText;
    if (!finalText) {
      throw new TaskGraphError('任务图未产出任何结果');
    }

    if (res && !res.writableEnded) sendContent(res, finalText);

    onUsageComplete?.({
      userId,
      sessionId: params.sessionId,
      modelId: getCurrentModelId(),
      agentId: 'task-graph',
      agentName: '任务图引擎',
      inputTokens: ctx.usage.inputTokens,
      outputTokens: ctx.usage.outputTokens,
      historyCount: params.history?.length ?? 0,
      usedKnowledgeBase: ctx.kbDocumentIds.size > 0,
      imageCount: 0,
      responseTimeMs: Date.now() - startedAt,
      userMessage: params.question,
      assistantMessage: finalText,
      retrievedDocumentIds: Array.from(ctx.kbDocumentIds),
      retrievedContexts: [],
      documentFailures:
        ctx.documentFailures.length > 0 ? ctx.documentFailures : undefined,
      fileCards: ctx.fileCards.length > 0 ? ctx.fileCards : undefined,
    });

    if (res && !res.writableEnded) res.end();
    runStatus = 'done';

    logger.info('任务图执行完成', {
      module: 'TaskGraphEngine',
      runId,
      nodeCount: plan.nodes.length,
      failedNodes: Array.from(ctx.results.entries())
        .filter(([, result]) => !result.ok)
        .map(([nodeId]) => nodeId),
      durationMs: Date.now() - startedAt,
      answerChars: finalText.length,
      inputTokens: ctx.usage.inputTokens,
      outputTokens: ctx.usage.outputTokens,
    });

    return new AIMessage(finalText);
  } catch (err) {
    runStatus = 'failed';
    const error =
      err instanceof TaskGraphError
        ? err
        : new TaskGraphError(
            `任务图执行失败: ${err instanceof Error ? err.message : String(err)}`,
          );
    // 整单中断（异常 / 超时 / 无产物）：给还没结束的节点补一条失败结束事件。
    // 否则调用方回落 FC 后，前端会把这些节点一直画成"进行中"或"已完成"。
    for (const node of plan.nodes) {
      if (ended.has(node.nodeId)) continue;
      emitEnd(node, false, `任务已中断：${error.message}`);
    }
    logger.error('任务图执行失败', {
      module: 'TaskGraphEngine',
      runId,
      error: error.message,
      stack: error.stack,
    });
    throw error;
  } finally {
    if (heartbeat) stopHeartbeat(heartbeat);
    try {
      await saveOrchestrationSnapshot(params.sessionId, {
        plan: toLegacyPlan(plan),
        // 完整计划一并落盘：旧结构最多 4 步，长计划刷新后会缺步骤
        taskPlan: plan,
        events,
        status: runStatus,
        updatedAt: Date.now(),
      });
    } catch (err) {
      logger.warn('任务图：快照落盘失败', {
        module: 'TaskGraphEngine',
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await clearBlackboard(runId);
  }
}
