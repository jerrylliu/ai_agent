/**
 * fundamentals/research-agent/graph.ts
 *
 * 【执行层】深度研究 Agent 的 LangGraph 图（方案第⑤项，多agent.md §2）。
 *
 * 图拓扑（chart_maker 已裁撤，图表需求走 analysis 专家）：
 *   START → planner（LLM 拆解计划）
 *         → confirm（interrupt 暂停，等待用户确认计划——human-in-the-loop）
 *         → [条件边]
 *             ├─ cancelled → cancelled → END（用户拒绝）
 *             └─ Send 并行 fan-out → searcher（kb/web 两路检索）
 *         → merger（归并去重编号）
 *         → fact_checker（LLM 核查证据充分性）
 *         → [条件边]
 *             ├─ 证据不足且 retryCount ≤ 2 → Send 补检索 → searcher
 *             └─ 通过 / 轮次用尽 → writer（流式写报告）→ END
 *
 * 【interrupt + checkpointer 人机协同（与现有 HITL 的区别）】
 *   - 现有 HITL（human-in-the-loop.ts）是工具级、进程内 Promise 确认
 *   - 本图用 LangGraph interrupt 原语 + checkpointer（默认 SQLite，多副本走 Postgres）：
 *     图状态持久化，resume 时从断点续跑；planner 与 confirm 拆成两个节点是关键——
 *     interrupt 恢复时整个节点会重放，若 LLM 调用与 interrupt 同节点，
 *     恢复时会重烧一次 planner 的 token（官方文档明确的重放语义）
 *
 * 【错误边界】
 *   - LLM 异常 / 工具异常 → ResearchAgentError → runner 清理 → prompt.ts 回落 FC 主链路
 *   - 单路检索失败不失败整体（kb 挂了还有 web），只记日志
 *   - interrupt() 绝不能放进 try/catch：它靠抛出控制流错误暂停图，吞掉即破坏暂停语义
 */

import {
  END,
  START,
  StateGraph,
  Send,
  interrupt,
  type BaseCheckpointSaver,
} from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
} from '@langchain/core/messages';
import { logger } from '../logger.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import { getResearchCheckpointer } from './checkpointer.js';
import { executeTool } from '../tools/index.js';
import {
  MAX_EVIDENCE_PER_STEP,
  MAX_FACT_CHECK_RETRIES,
  MAX_MERGED_EVIDENCE,
  MAX_PLAN_STEPS,
  FactCheckerOutputSchema,
  PlannerOutputSchema,
  ResearchState,
  type NumberedEvidence,
  type ResearchCitation,
  type ResearchEvidence,
  type ResearchFactCheck,
  type ResearchPlanStep,
  type ResearchStateType,
} from './state.js';
import {
  accumulateUsage,
  emitContent,
  emitEvidence,
  emitNode,
  getRunContext,
  type ResearchRunContext,
} from './run-context.js';
import { ResearchAgentError } from './errors.js';

// ==================== LLM 超时保护（审查 P1-#2 修正：DeepSeek 挂起会永久阻塞） ====================

/** planner/fact_checker 结构化调用超时 */
const LLM_INVOKE_TIMEOUT_MS = 120 * 1000;
/** writer 流式生成超时（长报告给宽限） */
const LLM_STREAM_TIMEOUT_MS = 300 * 1000;

async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ResearchAgentError(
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

// ==================== 节点实现 ====================

/**
 * planner 节点：LLM 拆解研究计划。
 * 只做 LLM 调用、不放 interrupt——恢复重放时不会重烧 planner 的 token。
 */
async function plannerNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Promise<Partial<ResearchStateType>> {
  const ctx = getRunContext(config);
  if (checkCancelled(ctx)) throw cancelledError();
  emitNode(ctx, 'start', 'planner', '拆解研究计划');

  const historyText = ctx.recentHistory
    .map(
      (m) =>
        `${m.role === 'user' ? '用户' : '助手'}: ${m.content.slice(0, 120)}`,
    )
    .join('\n');

  const systemInstruction =
    '你是深度研究规划师。把用户的研究问题拆解成 3~6 个互不重叠、合起来覆盖全局的检索子问题。\n' +
    '每个子问题标注检索来源：\n' +
    '- kb：领域知识、概念解释、技术细节 → 查本地知识库\n' +
    '- web：时效性信息、外部资料、最新动态 → 查联网搜索\n' +
    '- both：不确定归属 → 两路都查\n' +
    '子问题必须具体、可直接用于检索，不要泛化成大话题。';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(PlannerOutputSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          (historyText ? `${historyText}\n\n` : '') + state.question,
        ),
      ]),
      '研究计划生成',
      LLM_INVOKE_TIMEOUT_MS,
    )) as unknown as { raw: AIMessage; parsed: { steps: ResearchPlanStep[] } };

    accumulateUsage(ctx, raw?.usage_metadata);

    // 上限保护：planner 贪多时硬截断
    const steps = parsed.steps.slice(0, MAX_PLAN_STEPS);
    if (steps.length === 0) {
      throw new ResearchAgentError('planner 未产出任何子问题');
    }
    emitNode(ctx, 'end', 'planner', `拆解出 ${steps.length} 个子问题`);
    return { plan: steps };
  } catch (err) {
    // interrupt 尚未发生，此处的 catch 不会吞掉图控制流
    if (err instanceof ResearchAgentError) throw err;
    throw new ResearchAgentError(
      `研究计划拆解失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * confirm 节点：interrupt 人机协同（唯一含 interrupt 的节点）。
 * 首次执行到此处暂停并把计划持久化；resume 时本节点重放，
 * interrupt() 直接返回用户确认结果，无 LLM 调用、重放零成本。
 */
function confirmNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Partial<ResearchStateType> {
  // interrupt 的 payload 供 runner 读取并推给前端（threadId 由 runner 补齐）
  // resume 值：{ confirmed: boolean }，由 POST /chat/research/resume 写入
  const resumeValue = interrupt({
    type: 'research_plan',
    question: state.question,
    steps: state.plan,
  }) as { confirmed?: boolean } | undefined;

  const confirmed = resumeValue?.confirmed === true;
  const ctx = getRunContext(config);
  logger.info('研究计划确认结果', {
    module: 'ResearchAgent',
    threadId: ctx.threadId,
    confirmed,
  });
  return { cancelled: !confirmed };
}

/** cancelled_node 节点：用户拒绝计划后的终点（runner 识别空报告后发"已取消"文案） */
function cancelledNode(): Partial<ResearchStateType> {
  return { reportMarkdown: '' };
}

/** confirm 后的路由：拒绝走取消分支；确认则按计划步骤 Send 并行 fan-out */
function routerAfterConfirm(
  state: ResearchStateType,
): Array<Send> | 'cancelled_node' {
  if (state.cancelled) return 'cancelled_node';
  return state.plan.map((step) => new Send('searcher', { step }));
}

/**
 * searcher 节点：单步检索（经 Send 并行调用，每次处理一个子问题）。
 * 两路检索互相独立：单路失败只记日志，不失败整体。
 */
async function searcherNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Promise<Partial<ResearchStateType>> {
  const ctx = getRunContext(config);
  if (checkCancelled(ctx)) throw cancelledError();

  // Send 传参：并行实例的输入是 { step }（Send args），不依赖共享通道
  const step = (state as ResearchStateType & { step?: ResearchPlanStep }).step;
  if (!step) {
    throw new ResearchAgentError('searcher 节点缺少 step（Send 传参缺失）');
  }

  const collected: ResearchEvidence[] = [];
  const toolContext = { userId: ctx.userId, sessionId: ctx.sessionId };

  // ---- 知识库路 ----
  if (step.source !== 'web') {
    try {
      const kbResult = (await executeTool(
        'search_knowledge_base',
        { query: step.question, top_k: MAX_EVIDENCE_PER_STEP },
        toolContext,
      )) as {
        results?: Array<{
          content?: string;
          source?: string;
          score?: number;
          documentId?: string;
          rerankScore?: number;
          metadata?: Record<string, unknown>;
        }>;
      };
      for (const r of kbResult.results ?? []) {
        const metaTitle =
          typeof r.metadata?.title === 'string' ? r.metadata.title : '';
        collected.push({
          source: 'kb',
          title: metaTitle || String(r.source ?? '知识库文档'),
          snippet: String(r.content ?? ''),
          documentId: String(r.documentId ?? ''),
          score: r.rerankScore ?? r.score,
        });
      }
    } catch (err) {
      logger.warn('研究检索：知识库路失败（继续联网路）', {
        module: 'ResearchAgent',
        question: step.question,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ---- 联网路 ----
  if (step.source !== 'kb') {
    try {
      const webResult = (await executeTool(
        'search_web',
        { query: step.question, max_results: 5 },
        toolContext,
      )) as {
        results?: Array<{ title?: string; url?: string; snippet?: string }>;
      };
      for (const r of webResult.results ?? []) {
        if (!r.title && !r.snippet) continue;
        collected.push({
          source: 'web',
          title: r.title || '网页',
          snippet: r.snippet || '',
          url: r.url || '',
        });
      }
    } catch (err) {
      logger.warn('研究检索：联网路失败（不阻断研究）', {
        module: 'ResearchAgent',
        question: step.question,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 上限保护：单步证据截断
  const capped = collected.slice(0, MAX_EVIDENCE_PER_STEP);
  for (const ev of capped) emitEvidence(ctx, ev);
  return { evidence: capped };
}

/** merger 节点：归并去重 + 编号（编号与最终 citations、writer 的【n】引用一致） */
function mergerNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Partial<ResearchStateType> {
  const ctx = getRunContext(config);

  // 去重键：kb 用 documentId+内容头；web 用 url。kb 优先保留（引用可溯源到库内文档）
  const seen = new Set<string>();
  const kbFirst = [...state.evidence].sort(
    (a, b) => (a.source === 'kb' ? 0 : 1) - (b.source === 'kb' ? 0 : 1),
  );
  const merged: NumberedEvidence[] = [];
  for (const ev of kbFirst) {
    const key =
      ev.source === 'kb'
        ? `kb:${ev.documentId}:${ev.snippet.slice(0, 100)}`
        : `web:${ev.url || ev.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ ...ev, ref: merged.length + 1 });
    if (merged.length >= MAX_MERGED_EVIDENCE) break;
  }

  emitNode(ctx, 'end', 'merger', `归并后 ${merged.length} 条证据`);
  return { mergedEvidence: merged };
}

/**
 * fact_checker 节点：LLM 核查证据是否足以支撑报告。
 * 不通过时产出补充检索问题，由条件边 Send 回 searcher（≤ MAX_FACT_CHECK_RETRIES 轮）。
 */
async function factCheckerNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Promise<Partial<ResearchStateType>> {
  const ctx = getRunContext(config);
  if (checkCancelled(ctx)) throw cancelledError();
  emitNode(ctx, 'start', 'fact_checker', '核查证据充分性');

  const evidenceText = state.mergedEvidence
    .map((ev) => `[${ev.ref}] ${ev.title}: ${ev.snippet.slice(0, 300)}`)
    .join('\n');
  const planText = state.plan.map((s) => `- ${s.question}`).join('\n');

  const systemInstruction =
    '你是研究事实核查员。给定研究问题、研究计划和已收集的编号证据，' +
    '判断证据是否足以撰写一份覆盖全部子问题的报告。\n' +
    '- 证据足以覆盖 → passed=true，missingQuestions 为空\n' +
    '- 关键子问题完全无证据支撑 → passed=false，给出最多 3 条补充检索问题' +
    '（必须与已有证据不重复的新角度，不要换汤不换药）';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(FactCheckerOutputSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          `研究问题：${state.question}\n\n研究计划：\n${planText}\n\n已收集证据：\n${evidenceText}`,
        ),
      ]),
      '事实核查',
      LLM_INVOKE_TIMEOUT_MS,
    )) as unknown as {
      raw: AIMessage;
      parsed: {
        passed: boolean;
        missingQuestions: string[];
        reason: string;
      };
    };

    accumulateUsage(ctx, raw?.usage_metadata);

    const factCheck: ResearchFactCheck = {
      passed: parsed.passed,
      missingSteps: parsed.passed
        ? []
        : parsed.missingQuestions.map((q) => ({
            question: q,
            source: 'both' as const,
          })),
      reason: parsed.reason,
    };
    emitNode(
      ctx,
      'end',
      'fact_checker',
      factCheck.passed
        ? '证据充分'
        : `缺 ${factCheck.missingSteps.length} 个证据缺口`,
      factCheck.reason,
    );
    return { factCheck, retryCount: state.retryCount + 1 };
  } catch (err) {
    if (err instanceof ResearchAgentError) throw err;
    throw new ResearchAgentError(
      `事实核查失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** fact_checker 后的路由：通过 → writer；有缺口且轮次未用尽 → Send 补检索 */
function routerAfterFactChecker(
  state: ResearchStateType,
): Array<Send> | 'writer' {
  const fc = state.factCheck;
  if (!fc || fc.passed) return 'writer';
  if (
    state.retryCount <= MAX_FACT_CHECK_RETRIES &&
    fc.missingSteps.length > 0
  ) {
    return fc.missingSteps.map((step) => new Send('searcher', { step }));
  }
  // 轮次用尽：带着现有证据直接写报告（降级容忍，不无限回环烧钱）
  return 'writer';
}

/**
 * writer 节点：流式撰写带引用的研究报告。
 * 输出直接 emitContent 转发到原始 SSE 连接（与 FC 模式同一 content 事件协议）。
 */
async function writerNode(
  state: ResearchStateType,
  config: RunnableConfig,
): Promise<Partial<ResearchStateType>> {
  const ctx = getRunContext(config);
  if (checkCancelled(ctx)) throw cancelledError();
  emitNode(ctx, 'start', 'writer', '撰写研究报告');

  const evidence = state.mergedEvidence;
  if (evidence.length === 0) {
    const empty = '抱歉，本轮研究未能检索到与问题相关的资料，无法生成报告。';
    emitContent(ctx, empty);
    return { reportMarkdown: empty };
  }

  // 编号证据清单与 citations 的 ref 严格一致（merger 定序，writer 只引用不重排）
  const numberedText = evidence
    .map(
      (ev) =>
        `[${ev.ref}] ${ev.title}${ev.url ? `（${ev.url}）` : ''}\n${ev.snippet.slice(0, 500)}`,
    )
    .join('\n\n');

  const systemInstruction =
    '你是深度研究报告撰写者。基于给定证据撰写一份结构化中文研究报告（markdown）。\n' +
    '要求：\n' +
    '- 结论先行：开头给出核心结论摘要\n' +
    '- 分节展开：按研究计划的子问题组织小节\n' +
    '- 每个依据句/段落末尾用【n】标注来源编号，编号必须来自证据清单，不得编造\n' +
    '- 只基于证据撰写，证据不足的方面如实说明"证据有限"，不得臆测\n' +
    '- 不要在报告末尾附加参考文献列表（引用由前端单独渲染）';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0.3,
    });
    const stream = await withTimeout(
      llm.stream([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          `研究问题：${state.question}\n\n证据清单：\n${numberedText}`,
        ),
      ]),
      '报告撰写建立流',
      LLM_STREAM_TIMEOUT_MS,
    );

    let full = '';
    let lastActivity = Date.now();
    for await (const chunk of stream) {
      // 流式整体超时：单 chunk 间隔过长也算挂死（审查 P1-#2）
      if (Date.now() - lastActivity > LLM_STREAM_TIMEOUT_MS) {
        throw new ResearchAgentError(
          `报告撰写流超时（>${Math.round(LLM_STREAM_TIMEOUT_MS / 1000)}s 无新 chunk）`,
        );
      }
      lastActivity = Date.now();
      const delta = extractChunkText(chunk.content);
      if (delta) {
        full += delta;
        emitContent(ctx, delta);
      }
      // 流式 usage：OpenAI 兼容流仅在末尾聚合 chunk 携带 usage_metadata；
      // Anthropic 形态的 chunk 携带累计值——取"最后一次出现的值"而非逐 chunk 累加，
      // 防止累计型流 usage 虚高几十倍（审查 P1-#5）。
      // 注意：ctx.usage 是 runner 持有的同一对象引用，必须原位 mutate 不能整体替换
      if (chunk.usage_metadata) {
        const u = extractUsage(chunk.usage_metadata);
        ctx.usage.inputTokens = u.inputTokens;
        ctx.usage.outputTokens = u.outputTokens;
      }
    }

    emitNode(ctx, 'end', 'writer', `报告 ${full.length} 字`);
    return { reportMarkdown: full };
  } catch (err) {
    if (err instanceof ResearchAgentError) throw err;
    throw new ResearchAgentError(
      `报告撰写失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ==================== 工具函数 ====================

/** 客户端取消检测（断连/取消后立即终止，不再烧 LLM token） */
function checkCancelled(ctx: ResearchRunContext): boolean {
  if (ctx.cancelled) return true;
  if (ctx.isCancelled?.()) {
    ctx.cancelled = true;
    return true;
  }
  return false;
}

function cancelledError(): ResearchAgentError {
  return new ResearchAgentError('用户已取消研究', { cancelled: true });
}

/** 提取 chunk 文本（content 可能是 string 或 content blocks 数组） */
function extractChunkText(content: AIMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === 'string'
          ? block
          : typeof block === 'object' && block !== null && 'text' in block
            ? String((block as { text: unknown }).text ?? '')
            : '',
      )
      .join('');
  }
  return '';
}

/** 解析 usage_metadata 为 token 计数（缺失字段回退 0） */
function extractUsage(um: unknown): {
  inputTokens: number;
  outputTokens: number;
} {
  const m = um as { input_tokens?: number; output_tokens?: number } | null;
  return {
    inputTokens: m?.input_tokens ?? 0,
    outputTokens: m?.output_tokens ?? 0,
  };
}

// ==================== 图构建 ====================

/** 编译结果类型从函数推断，避免手写 CompiledStateGraph 递归泛型（同 supervisor-graph） */
function compileGraph(checkpointer: BaseCheckpointSaver) {
  return new StateGraph(ResearchState)
    .addNode('planner', plannerNode)
    .addNode('confirm', confirmNode)
    .addNode('cancelled_node', cancelledNode)
    .addNode('searcher', searcherNode)
    .addNode('merger', mergerNode)
    .addNode('fact_checker', factCheckerNode)
    .addNode('writer', writerNode)
    .addEdge(START, 'planner')
    .addEdge('planner', 'confirm')
    .addConditionalEdges('confirm', routerAfterConfirm)
    .addEdge('searcher', 'merger')
    .addEdge('merger', 'fact_checker')
    .addConditionalEdges('fact_checker', routerAfterFactChecker)
    .addEdge('writer', END)
    .addEdge('cancelled_node', END)
    .compile({ checkpointer });
}

export type CompiledResearchGraph = ReturnType<typeof compileGraph>;

/**
 * 构建研究图。
 * @param deps.checkpointer 生产不传（走 config 选择的 SQLite/Postgres 单例）；
 *        单测传 MemorySaver，避免测试落盘。
 */
export function buildResearchGraph(deps?: {
  checkpointer?: BaseCheckpointSaver;
}): CompiledResearchGraph {
  // 生产：checkpointer 由 runner 的 SQLite 单例提供；单测传入 MemorySaver
  const checkpointer = deps?.checkpointer ?? getResearchCheckpointer();
  return compileGraph(checkpointer);
}

/** 引用编号证据 → SSE/落库共用的 citations 形状 */
export function toCitations(evidence: NumberedEvidence[]): ResearchCitation[] {
  return evidence.map((ev) => ({
    ref: ev.ref,
    // web 来源没有文档 id，用 url 作为引用标识：citations 出口契约要求 documentId 非空，
    // 置空串会让整批引用校验失败（前端来源卡片与角标全部丢失）
    documentId: ev.documentId ?? ev.url ?? '',
    title: ev.title,
    snippet: ev.snippet,
    url: ev.url,
    source: ev.source,
  }));
}
