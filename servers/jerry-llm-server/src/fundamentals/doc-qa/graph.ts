/**
 * fundamentals/doc-qa/graph.ts
 *
 * 【执行层】文档入库质检 Agent 的 LangGraph 图（方案第⑦项，多agent.md §3）。
 *
 * 图拓扑（Send 并行 map-reduce，与 research 图同模式）：
 *
 *   START → collector（DB + Chroma 采集，零 LLM）
 *         ├─ Send → structure_checker（规则）─┐
 *         ├─ Send → content_checker（规则）──┼→ scorer（代码汇总打分）
 *         └─ Send → media_checker（规则）────┘        ↓
 *                                              advisor（LLM 修复建议，1 次调用）
 *                                                    ↓
 *                                              reporter（代码拼装 markdown，零 LLM）→ END
 *
 * 【设计要点】
 *   - scorer 是确定性代码（critical -15 / warning -5 / info -1），不是 LLM——
 *     评分口径可审计，advisor 只负责"怎么修"
 *   - collector 发现文档不存在时跳过 Send 直接进 scorer（critical 缺陷照常出报告）
 *   - Chroma 不可达 = 降级（分块类检查跳过，报告注明），不是失败
 *   - 质检默认不阻断发布：block_recommended 只是建议，决定权在调用方
 */

import { END, Send, START, StateGraph } from '@langchain/langgraph';
import { AIMessageChunk, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { logger } from '../logger.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import { sendAgentNode, sendContent } from '../sse-writer.js';
import { collectDocQaData } from './collector.js';
import {
  runContentChecker,
  runMediaChecker,
  runStructureChecker,
} from './checkers.js';
import {
  DocQaState,
  QaAdvisorOutputSchema,
  type DocQaStateType,
  type QaIssue,
  type QaAdvisorOutput,
} from './state.js';
import { DocQaError } from './errors.js';
// 评分口径抽到独立纯模块 score.ts（验收脚本需脱离 TypeORM 链复算评分）
import { scoreIssues } from './score.js';

export { scoreIssues };

// ==================== 请求级上下文（与 eval-ops 同模式） ====================

interface DocQaRunContext {
  runId: string;
  userId: string;
  res?: import('express').Response;
  onUsageComplete?: (usage: import('../usage-data.js').UsageData) => void;
  usage: { inputTokens: number; outputTokens: number };
  startedAt: number;
}

const runContexts = new Map<string, DocQaRunContext>();

export { runContexts as docQaRunContexts };

// ==================== 节点实现 ====================

/** collector：DB + Chroma 采集（零 LLM） */
async function collectorNode(
  state: DocQaStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<DocQaStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, {
    phase: 'start',
    node: 'collector',
    label: `采集文档 #${state.documentId} 质检数据`,
  });

  const collected = await collectDocQaData(state.documentId);
  const issues: QaIssue[] = [];
  if (!collected.found) {
    issues.push({
      checker: 'structure',
      code: 'document_not_found',
      severity: 'critical',
      message: `文档 #${state.documentId} 不存在（已删除或 ID 错误）`,
    });
  }
  if (collected.found && collected.chunkTexts.length === 0 && collected.declaredChunkCount > 0) {
    // 两种情形语义完全不同，必须区分（真实抽查 #85 教训）：
    //   不可达 = 环境降级（本次质检不完整，文档本身未必有问题）
    //   可达但 0 块 = 分块缺失（文档声明有块却检索不到任何内容，critical）
    if (collected.chromaReachable) {
      issues.push({
        checker: 'structure',
        code: 'chunks_missing',
        severity: 'critical',
        message: `向量库可达但未找到任何分块：版本声明 ${collected.declaredChunkCount} 块，实际 0 块（文档当前完全不可检索）`,
        evidence: `declared=${collected.declaredChunkCount},actual=0`,
      });
    } else {
      issues.push({
        checker: 'structure',
        code: 'vector_store_unreachable',
        severity: 'warning',
        message: '向量库不可达，分块类检查已跳过（本次质检结果不完整）',
      });
    }
  }

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'collector',
    label: collected.found
      ? `采集完成（${collected.actualChunkCount} 块 / ${collected.imageStats.total} 图）`
      : '文档不存在',
  });
  return { collected, issues };
}

/** collector 之后的条件路由：文档存在才并行分发 checker */
function fanOutCheckers(state: DocQaStateType): Send[] {
  if (!state.collected?.found) {
    // 不存在：跳过 checker，直奔 scorer（document_not_found 已在 issues 里）。
    // Send 传参：并行实例的输入就是 Send args（不依赖共享通道，与 research 图同约定），
    // 所以必须把 issues 显式带过去，否则 scorer 会按 0 缺陷评 100 分
    return [new Send('scorer', { issues: state.issues })];
  }
  // 同理：checker 节点的输入是 Send args，必须把 collected 显式传过去
  return [
    new Send('structure_checker', { collected: state.collected }),
    new Send('content_checker', { collected: state.collected }),
    new Send('media_checker', { collected: state.collected }),
  ];
}

/** 三个规则 checker：共享同一实现（从 state.collected 读数据，返回 issues 拼接） */
function makeCheckerNode(
  checker: 'structure' | 'content' | 'media',
): (state: DocQaStateType, config: import('@langchain/core/runnables').RunnableConfig) => Partial<DocQaStateType> {
  return (state, config) => {
    const ctx = runContexts.get(String(config.configurable?.runId));
    const collected = state.collected;
    if (!collected) return { issues: [] };

    const issues =
      checker === 'structure'
        ? runStructureChecker(collected)
        : checker === 'content'
          ? runContentChecker(collected)
          : runMediaChecker(collected);

    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: `${checker}_checker`,
      label: `${checker} 检查完成（${issues.length} 项发现）`,
      detail: issues.map((i) => i.code).join(', ') || '无问题',
    });
    return { issues };
  };
}

/** scorer：确定性汇总打分（代码，非 LLM——评分口径可审计） */
function scorerNode(
  state: DocQaStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Partial<DocQaStateType> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  const score = scoreIssues(state.issues ?? []);

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'scorer',
    label: `质检评分 ${score.score}/100（${score.verdict}）`,
    detail: `critical×${score.counts.critical} warning×${score.counts.warning} info×${score.counts.info}`,
  });
  return { score };
}

// ==================== LLM 超时保护（与 eval-ops 同模式） ====================

const ADVISOR_TIMEOUT_MS = 120 * 1000;

async function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DocQaError(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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

function accumulateUsage(ctx: DocQaRunContext | undefined, usageMetadata: unknown): void {
  if (!ctx) return;
  const um = usageMetadata as { input_tokens?: number; output_tokens?: number } | undefined;
  if (!um) return;
  ctx.usage.inputTokens += um.input_tokens ?? 0;
  ctx.usage.outputTokens += um.output_tokens ?? 0;
}

/** advisor：LLM 生成修复建议（全图唯一一次 LLM 调用） */
async function advisorNode(
  state: DocQaStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Promise<Partial<DocQaStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));

  // 审查修正：无缺陷时跳过 LLM（CLI 批量场景健康文档不再白花 ¥0.01/篇）
  if (state.issues.length === 0) {
    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'advisor',
      label: '无缺陷，跳过修复建议',
    });
    return {
      advisor: {
        summary: '未检出质量缺陷，文档结构、内容与图片管线均健康。',
        fixes: [],
        verdict: 'pass',
      },
    };
  }

  sendAgentNode(ctx?.res, { phase: 'start', node: 'advisor', label: '生成修复建议' });

  const systemInstruction =
    '你是文档入库质检顾问。给定一篇文档的质检发现项清单与统计数据，给出修复建议。\n' +
    '要求：\n' +
    '- 每个 critical 缺陷必须有对应建议；建议要具体可执行（指出修什么、用什么方式）\n' +
    '- risk=low 表示可自动化的低风险修复（如重跑解析、删除空块后重分块）；\n' +
    '  risk=manual_only 表示必须人工处理（如源文件本身有问题、需要人工重录）\n' +
    '- verdict 判定标准：存在影响检索可用性的 critical（空块/乱码/管线未跑）→ block_recommended；' +
    '仅 warning/info → conditional_pass 或 pass\n' +
    '- 不编造未在清单中的问题';

  const collected = state.collected;
  const input =
    `文档：#${collected?.documentId ?? state.documentId} ${collected?.title ?? ''}\n` +
    `解析状态：${collected?.parsingStatus ?? '未知'} / 声明分块 ${collected?.declaredChunkCount ?? 0} / 实际分块 ${collected?.actualChunkCount ?? 0}\n` +
    `图片统计：${JSON.stringify(collected?.imageStats ?? {})}\n\n` +
    `质检发现项（${state.issues.length} 条）：\n${JSON.stringify(state.issues, null, 2)}`;

  try {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(QaAdvisorOutputSchema, { includeRaw: true });
    const { raw, parsed } = (await withTimeout(
      structured.invoke([new SystemMessage(systemInstruction), new HumanMessage(input)]),
      '修复建议生成',
      ADVISOR_TIMEOUT_MS,
    )) as unknown as { raw: AIMessageChunk; parsed: QaAdvisorOutput };
    accumulateUsage(ctx, raw?.usage_metadata);

    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'advisor',
      label: `建议 ${parsed.fixes.length} 条（判定 ${parsed.verdict}）`,
      detail: parsed.summary,
    });
    return { advisor: parsed };
  } catch (err) {
    throw new DocQaError(
      `修复建议生成失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ==================== 报告拼装（零 LLM） ====================

/** 拼装质检报告 markdown（导出供单测与 CLI 复用） */
export function buildReportMarkdown(
  state: DocQaStateType,
  advisor: QaAdvisorOutput | null,
): string {
  const c = state.collected;
  const s = state.score;
  const lines: string[] = [];

  lines.push(`## 文档质检报告 · #${c?.documentId ?? state.documentId} ${c?.title ?? ''}`);
  lines.push('');
  if (s) {
    const verdictLabel =
      s.verdict === 'pass'
        ? '✅ 通过'
        : s.verdict === 'pass_with_warnings'
          ? '⚠️ 有警告通过'
          : '⛔ 建议修复后发布';
    lines.push(`**评分 ${s.score}/100 · ${verdictLabel}**（critical×${s.counts.critical} / warning×${s.counts.warning} / info×${s.counts.info}）`);
  }
  if (advisor) {
    lines.push('');
    lines.push(`**总评**：${advisor.summary}`);
  }
  lines.push('');
  lines.push('| 缺陷 | 级别 | 说明 | 证据 |');
  lines.push('|------|------|------|------|');
  for (const i of state.issues) {
    const sev = i.severity === 'critical' ? '⛔' : i.severity === 'warning' ? '⚠️' : 'ℹ️';
    lines.push(`| ${i.code} | ${sev} ${i.severity} | ${i.message} | ${i.evidence ?? '-'} |`);
  }
  if (state.issues.length === 0) {
    lines.push('| - | ✅ | 未检出质量缺陷 | - |');
  }
  if (advisor && advisor.fixes.length > 0) {
    lines.push('');
    lines.push('### 修复建议');
    lines.push('');
    for (const f of advisor.fixes) {
      const risk = f.risk === 'low' ? '（可自动化）' : '（需人工）';
      lines.push(`- \`${f.code}\` → ${f.action} ${risk}`);
    }
  }
  lines.push('');
  lines.push('> 注：质检结果为建议性输出，不自动阻断发布。注入扫描（安全门禁）与质量质检相互独立，两者都通过才算完整合格。');
  return lines.join('\n');
}

/** reporter：拼装报告 + 流式下发（零 LLM） */
function reporterNode(
  state: DocQaStateType,
  config: import('@langchain/core/runnables').RunnableConfig,
): Partial<DocQaStateType> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  const report = buildReportMarkdown(state, state.advisor);
  if (ctx?.res) sendContent(ctx.res, report);
  sendAgentNode(ctx?.res, { phase: 'end', node: 'reporter', label: `报告 ${report.length} 字` });
  return { reportMarkdown: report };
}

// ==================== 图构建 ====================

function compileGraph() {
  const structureChecker = makeCheckerNode('structure');
  const contentChecker = makeCheckerNode('content');
  const mediaChecker = makeCheckerNode('media');

  return (
    new StateGraph(DocQaState)
      .addNode('collector', collectorNode)
      .addNode('structure_checker', structureChecker)
      .addNode('content_checker', contentChecker)
      .addNode('media_checker', mediaChecker)
      .addNode('scorer', scorerNode)
      // 节点名不能与 State 通道撞名：通道叫 advisor，节点必须叫 advisor_node
      .addNode('advisor_node', advisorNode)
      .addNode('reporter', reporterNode)
      .addEdge(START, 'collector')
      .addConditionalEdges('collector', fanOutCheckers, [
        'structure_checker',
        'content_checker',
        'media_checker',
        'scorer',
      ])
      // Send 并行分支在 scorer 汇合（LangGraph 等全部分支完成）
      .addEdge('structure_checker', 'scorer')
      .addEdge('content_checker', 'scorer')
      .addEdge('media_checker', 'scorer')
      .addEdge('scorer', 'advisor_node')
      .addEdge('advisor_node', 'reporter')
      .addEdge('reporter', END)
      .compile()
  );
}

export type CompiledDocQaGraph = ReturnType<typeof compileGraph>;

export function buildDocQaGraph(): CompiledDocQaGraph {
  return compileGraph();
}
