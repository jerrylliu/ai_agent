/**
 * fundamentals/eval-ops/graph.ts
 *
 * 【执行层】评测运维 Agent 的 LangGraph 图（方案第⑥项，多agent.md §4）。
 *
 * 图拓扑（纯线性流水线，无 interrupt / 无并行 fan-out / 无 checkpointer——
 * 没有挂起等待，进程内状态即可，重启重来一次的成本只是重跑）：
 *
 *   START → change_detector（bench 前置检查 + 配置快照 + 题库概况）
 *         → case_selector（LLM 定题型配比与总题数，代码确定性选题）
 *         → runner（子进程跑 run-erb-eval + compare-retrieval-gate）
 *         → analyzer（LLM 读 gate-data 归因退化）
 *         → reporter（LLM 流式输出评测报告）→ END
 *
 * 【错误边界】
 *   - 环境不 ready：change_detector 记录 missing → runner 短路 → reporter 输出
 *     "无法执行 + 缺失清单"（正常路径，不抛错）
 *   - bench 子进程失败 / 超时 / 基线配对不足：EvalOpsError → prompt.ts 回落 FC 主链路
 *   - analyzer/reporter LLM 失败：同样 EvalOpsError 回落
 *   - 与 research-agent 的差别：本图没有用户确认环节（用户发起评测请求本身就是授权，
 *     费用由 case_selector 的 ≤20 题上限兜底）
 */

import { END, START, StateGraph } from '@langchain/langgraph';
import { AIMessageChunk, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { readFileSync } from 'fs';
import { logger } from '../logger.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import { sendAgentNode, sendContent } from '../sse-writer.js';
import {
  AnalyzerOutputSchema,
  CaseSelectorOutputSchema,
  EvalOpsState,
  MAX_EVAL_CASES,
  type EvalEnvReport,
  type EvalOpsStateType,
} from './state.js';
import {
  checkBenchPrerequisites,
  getQuestionPoolStats,
  runBenchEvaluation,
  validateAllocation,
} from './bench-runner.js';
import { EvalOpsError } from './errors.js';

// ==================== 请求级上下文（与 research-agent 同模式） ====================

interface EvalOpsRunContext {
  runId: string;
  userId: string;
  /** SSE 响应（undefined = 非流式） */
  res?: import('express').Response;
  /** 用量上抛（仅 LLM 节点 token；bench 子进程用量见其自身日志） */
  onUsageComplete?: (usage: import('../usage-data.js').UsageData) => void;
  usage: { inputTokens: number; outputTokens: number };
  startedAt: number;
}

const runContexts = new Map<string, EvalOpsRunContext>();

// ==================== 节点实现 ====================

/** change_detector：bench 前置检查 + 配置快照 + 题库概况（零成本同步节点） */
function changeDetectorNode(
  state: EvalOpsStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Partial<EvalOpsStateType> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, { phase: 'start', node: 'change_detector', label: '检查评测环境' });

  const prereq = checkBenchPrerequisites();
  const pool = getQuestionPoolStats();
  const report: EvalEnvReport = {
    ready: prereq.ready,
    missing: prereq.missing,
    configSnapshot: prereq.configSnapshot,
    questionPool: pool.total > 0
      ? `题库 ${pool.path}（共 ${pool.total} 题：${Object.entries(pool.byType).map(([t, n]) => `${t}×${n}`).join('、')}）`
      : `题库不可读: ${pool.path}`,
  };

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'change_detector',
    label: report.ready ? '环境就绪' : '环境缺失',
    detail: report.ready ? report.questionPool : report.missing.join('；'),
  });
  return { envReport: report };
}

/** case_selector：LLM 定题型配比与总题数（代码做合法性校验与截断） */
async function caseSelectorNode(
  state: EvalOpsStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<EvalOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, { phase: 'start', node: 'case_selector', label: '规划回归选题' });

  const envReport = state.envReport;
  if (!envReport?.ready) {
    // 环境 缺失：跳过选题与执行，直接进 reporter（由条件边路由）
    return { casePlan: null };
  }

  const systemInstruction =
    '你是回归评测规划师。根据用户诉求和题库概况，决定本轮回归评测的题型配比与总题数。\n' +
    '原则：\n' +
    `- 总题数 5~${MAX_EVAL_CASES}；默认 10 题（成本约 ¥1），用户要求更全面时最多 20 题\n` +
    '- 按题库存量比例分配题型；退化风险高的题型（semantic/multi-hop）可适当加权\n' +
    '- typeAllocation 的键必须来自题库实际存在的题型';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(CaseSelectorOutputSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await structured.invoke([
      new SystemMessage(systemInstruction),
      new HumanMessage(
        `用户诉求：${state.userRequest}\n\n${envReport.questionPool}\n\n当前配置快照：${JSON.stringify(envReport.configSnapshot)}`,
      ),
    ])) as unknown as {
      raw: AIMessageChunk;
      parsed: { typeAllocation: Record<string, number>; totalCases: number; reason: string };
    };
    accumulateUsage(ctx, raw?.usage_metadata);

    // 护栏：分配求和硬截断到 MAX_EVAL_CASES（LLM 贪多时不许把成本推上去），
    // 按比例缩配比、最后一个题型吃余数，保证 sum === cappedTotal
    const cappedTotal = Math.min(parsed.totalCases, MAX_EVAL_CASES);
    const allocEntries = Object.entries(parsed.typeAllocation).filter(([, n]) => n > 0);
    const allocation: Record<string, number> = {};
    if (allocEntries.length === 0) {
      allocation[firstType(envReport.questionPool)] = cappedTotal;
    } else {
      const allocSum = allocEntries.reduce((sum, [, n]) => sum + n, 0);
      let remaining = Math.min(allocSum, cappedTotal);
      allocEntries.forEach(([type, n], idx) => {
        if (idx === allocEntries.length - 1) {
          allocation[type] = remaining;
        } else {
          const share = Math.min(remaining, Math.max(0, Math.floor((n / allocSum) * cappedTotal)));
          allocation[type] = share;
          remaining -= share;
        }
      });
    }
    const plan = {
      typeAllocation: allocation,
      totalCases: Object.values(allocation).reduce((a, b) => a + b, 0),
      reason: parsed.reason,
    };
    const issues = validateAllocation(plan);
    if (issues.length > 0) {
      throw new EvalOpsError(`选题计划不合法: ${issues.join('；')}`);
    }
    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'case_selector',
      label: `选定 ${plan.totalCases} 题`,
      detail: Object.entries(plan.typeAllocation).map(([t, n]) => `${t}×${n}`).join(' + '),
    });
    return { casePlan: plan };
  } catch (err) {
    if (err instanceof EvalOpsError) throw err;
    throw new EvalOpsError(
      `选题规划失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** runner：子进程跑 bench（最耗时的一步，进度经 SSE 转发） */
async function runnerNode(
  state: EvalOpsStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<EvalOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  if (!state.casePlan) {
    // 环境 不 ready，短路（gateDataJson 留空，reporter 输出缺失说明）
    return { runResult: null, gateDataJson: '' };
  }
  sendAgentNode(ctx?.res, { phase: 'start', node: 'runner', label: '执行回归评测（子进程）' });

  try {
    const result = await runBenchEvaluation({
      runId: ctx?.runId ?? `eval_ops_orphan_${Date.now()}`,
      plan: state.casePlan,
      onProgress: (message) => {
        sendAgentNode(ctx?.res, {
          phase: 'start',
          node: 'runner',
          label: '执行回归评测（子进程）',
          detail: message,
        });
      },
    });
    const gateDataJson = readFileSync(result.gateDataPath, 'utf-8');
    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'runner',
      label: `评测完成（${result.pairedCount} 题配对，判定 ${result.verdict}）`,
    });
    return { runResult: result, gateDataJson };
  } catch (err) {
    throw new EvalOpsError(
      `回归评测执行失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** analyzer：LLM 读 gate-data 归因退化（分指标下钻 + 模式归纳 + 假设）。
 *  导出供回放脚本复用（历史 gate-data 归因验证，跳过 runner 子进程） */
export async function analyzerNode(
  state: EvalOpsStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<EvalOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  if (!state.runResult) return { attribution: null };
  sendAgentNode(ctx?.res, { phase: 'start', node: 'analyzer', label: '归因分析退化指标' });

  const systemInstruction =
    '你是 RAG 评测归因分析师。给定检索门闩对照数据（基线 vs 实验组），做退化归因。\n' +
    '要求：\n' +
    '- degradedMetrics 只列退化的指标（delta < 0），按 |delta| 降序\n' +
    '- patterns 归纳退化模式：结合 perQuestion 分布与 metrics 全景，指出退化集中在哪类题/哪类指标\n' +
    '- hypotheses 给出可能原因假设（检索配置变更/索引覆盖/题集分布偏移/噪声波动），标注置信度倾向；' +
    '样本量小于 15 时必须提示"样本不足，结论可能有噪声"\n' +
    '- 不做自动修复决策，只给分析';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(AnalyzerOutputSchema, {
      includeRaw: true,
    });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          `用户诉求：${state.userRequest}\n\n门闩对照数据（截断至 12000 字符）：\n${state.gateDataJson.slice(0, 12000)}`,
        ),
      ]),
      '归因分析',
      ANALYZER_TIMEOUT_MS,
    )) as unknown as { raw: AIMessageChunk; parsed: import('zod').infer<typeof AnalyzerOutputSchema> };
    accumulateUsage(ctx, raw?.usage_metadata);

    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'analyzer',
      label: `归因完成（${parsed.degradedMetrics.length} 项退化，风险 ${parsed.riskLevel}）`,
      detail: parsed.verdictSummary,
    });
    return { attribution: parsed };
  } catch (err) {
    throw new EvalOpsError(
      `归因分析失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** reporter：LLM 流式输出评测报告（结论先行 + 证据 + 建议）。
 *  导出供回放脚本复用（同 analyzerNode） */
export async function reporterNode(
  state: EvalOpsStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<EvalOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, { phase: 'start', node: 'reporter', label: '生成评测报告' });

  // 环境 不 ready：直接输出缺失说明（正常业务路径，不抛错）
  if (!state.runResult || !state.attribution) {
    const missing = state.envReport?.missing ?? [];
    const note =
      '本轮回归评测未能执行。缺失项：\n' +
      (missing.length > 0
        ? missing.map((m) => `- ${m}`).join('\n')
        : '- 评测执行前置条件不满足');
    if (ctx?.res) sendContent(ctx.res, note);
    return { reportMarkdown: note };
  }

  const a = state.attribution;
  const systemInstruction =
    '你是评测运维报告撰写者。基于给定归因结论与门闩数据，输出一份中文 markdown 评测报告（流式）。\n' +
    '结构：\n' +
    '1. 结论先行（门闩判定 + 风险等级 + 一句话建议）\n' +
    '2. 指标对照表（退化指标 markdown 表格：指标/基线/实验/变化）\n' +
    '3. 退化模式与归因假设（含样本量提示）\n' +
    '4. 风险与建议（只建议人工动作，不做自动修复决策）\n' +
    '要求克制：数据之外不编造；样本量不足必须明示。';

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0.3,
    });
    // 流式调用也要超时保护（首 token 挂死场景），Promise.race 包住整个流消费。
    // 审查修正（P1-#1）：超时后 reportPromise 内的 for-await 仍在 sendContent——
    // 置空 ctx.res 引用让残留流静默停止写 SSE，避免残篇与 FC 回落内容交错
    const runResult = state.runResult;
    if (!runResult) return { reportMarkdown: '' };
    const reportPromise = (async (): Promise<string> => {
      const stream = await llm.stream([
        new SystemMessage(systemInstruction),
        new HumanMessage(
          `用户诉求：${state.userRequest}\n\n选题理由：${state.casePlan?.reason ?? ''}\n\n` +
            `执行结果：${runResult.pairedCount} 题配对，门闩判定 ${runResult.verdict}，` +
            `产物目录 ${runResult.gateDataPath}\n\n` +
            `归因结论：${JSON.stringify(state.attribution)}\n\n` +
            `门闩数据摘要：${state.gateDataJson.slice(0, 4000)}`,
        ),
      ]);

      let full = '';
      for await (const chunk of stream) {
        const delta = extractChunkText(chunk.content);
        if (delta) {
          full += delta;
          // 每次写之前重取 runContexts（超时后 ctx.res 已被置空 → 停写）
          const freshCtx = runContexts.get(String(config.configurable?.runId));
          if (freshCtx?.res) sendContent(freshCtx.res, delta);
        }
        accumulateUsage(ctx, chunk.usage_metadata);
      }
      return full;
    })();

    const full = await withTimeout(reportPromise, '报告生成', REPORTER_TIMEOUT_MS);
    sendAgentNode(ctx?.res, { phase: 'end', node: 'reporter', label: `报告 ${full.length} 字` });
    return { reportMarkdown: full };
  } catch (err) {
    // 审查修正（P1-#1）：超时/失败时置空 ctx.res，残留的 for-await 流停止写 SSE
    const failedCtx = runContexts.get(String(config.configurable?.runId));
    if (failedCtx) failedCtx.res = undefined;
    throw new EvalOpsError(
      `报告生成失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ==================== 工具函数 ====================

function accumulateUsage(
  ctx: EvalOpsRunContext | undefined,
  usageMetadata: unknown,
): void {
  if (!ctx) return;
  const um = usageMetadata as
    | { input_tokens?: number; output_tokens?: number }
    | undefined;
  if (!um) return;
  ctx.usage.inputTokens += um.input_tokens ?? 0;
  ctx.usage.outputTokens += um.output_tokens ?? 0;
}

/** 从题库概况字符串提取第一个题型名（选题兜底用） */
function firstType(questionPool: string): string {
  const m = questionPool.match(/([a-zA-Z0-9_-]+)×\d+/);
  return m?.[1] ?? 'basic';
}

/** 提取 chunk 文本（content 可能是 string 或 content blocks 数组） */
function extractChunkText(content: AIMessageChunk['content']): string {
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

/**
 * LLM 节点超时保护：ChatOpenAI 未传 timeout（DeepSeek 连接挂起时 invoke 永久阻塞，
 * 真实评测曾在此挂死 16 分钟）。评测图的 analyzer/reporter 是最后一环，
 * 挂死表现为"评测已完成但报告永远不出来"，必须硬超时失败回落。
 * 不改共享 createLLM（影响面是全部主链路），只包评测图节点。
 */
async function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new EvalOpsError(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** analyzer 归因单次 LLM 调用超时（结构化输出，正常 10~30s） */
const ANALYZER_TIMEOUT_MS = 120 * 1000;

/** reporter 流式报告超时（流式输出整报告，正常 30~90s） */
const REPORTER_TIMEOUT_MS = 240 * 1000;

// ==================== 图构建 ====================

function compileGraph() {
  return new StateGraph(EvalOpsState)
    .addNode('change_detector', changeDetectorNode)
    .addNode('case_selector', caseSelectorNode)
    .addNode('runner', runnerNode)
    .addNode('analyzer', analyzerNode)
    .addNode('reporter', reporterNode)
    .addEdge(START, 'change_detector')
    .addEdge('change_detector', 'case_selector')
    .addEdge('case_selector', 'runner')
    .addEdge('runner', 'analyzer')
    .addEdge('analyzer', 'reporter')
    .addEdge('reporter', END)
    .compile();
}

export type CompiledEvalOpsGraph = ReturnType<typeof compileGraph>;

export function buildEvalOpsGraph(): CompiledEvalOpsGraph {
  return compileGraph();
}

export { runContexts as evalOpsRunContexts };
