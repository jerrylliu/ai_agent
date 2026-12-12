/**
 * fundamentals/kb-ops/graph.ts
 *
 * 【执行层】知识库运维 Agent 的 LangGraph 图（方案第⑧项）。
 *
 * 线性流水线（六维采集在 collector 内部 Promise.all 并行，无需 Send 分发）：
 *
 *   START → collector（六维只读采集，零 LLM）
 *         → assessor（规则判定发现项，零 LLM）
 *         → fixer（白名单自动修复，autoFix 时执行，零 LLM）
 *         → reporter（LLM 健康总结 1 次 + 代码拼装 markdown）→ END
 *
 * 【设计要点】
 *   - 判定/修复全确定性代码，唯一 LLM 调用在 reporter（≈¥0.01）
 *   - findings 为空时 reporter 跳过 LLM 直接出健康报告（省钱）
 *   - 修复失败不炸巡检：executeFix 内部 catch 为失败结果，报告如实呈现
 *   - 巡检采集全只读，只有 fixer 有写操作且限白名单 3 项
 */

import { AIMessageChunk, HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { END, START, StateGraph } from '@langchain/langgraph';
import { logger } from '../logger.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import { sendAgentNode, sendContent } from '../sse-writer.js';
import { collectKbOpsData } from './collector.js';
import { assessKbOps } from './assessor.js';
import { executeWhitelistedFixes } from './fixers.js';
import { getDataSource } from './collector.js';
import {
  KbOpsReportSummarySchema,
  KbOpsState,
  type KbOpsReportSummary,
  type KbOpsStateType,
} from './state.js';
import { KbOpsError } from './errors.js';
import { STALE_DAYS } from './state.js';

// ==================== 请求级上下文（与 doc-qa / eval-ops 同模式） ====================

interface KbOpsRunContext {
  runId: string;
  userId: string;
  res?: import('express').Response;
  onUsageComplete?: (usage: import('../usage-data.js').UsageData) => void;
  usage: { inputTokens: number; outputTokens: number };
  startedAt: number;
}

const runContexts = new Map<string, KbOpsRunContext>();

export { runContexts as kbOpsRunContexts };

// ==================== LLM 超时保护 ====================

const REPORTER_TIMEOUT_MS = 90 * 1000;

async function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new KbOpsError(`${label} 超时（${Math.round(timeoutMs / 1000)}s）`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ==================== 节点实现 ====================

/** collector：六维只读采集（零 LLM；探活最慢一维决定整体时延） */
async function collectorNode(
  state: KbOpsStateType,
  config: RunnableConfig,
): Promise<Partial<KbOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, {
    phase: 'start',
    node: 'collector',
    label: '采集知识库巡检数据（六维）',
  });

  const collected = await collectKbOpsData();

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'collector',
    label: `采集完成（${collected.sources.length} 源 / ${collected.orphan.orphanCount} 孤块 / ${collected.duplicateGroups.length} 重复组）`,
    detail: collected.chromaReachable ? '向量库可达' : '向量库不可达（部分维度降级）',
  });
  return { collected };
}

/** assessor：六维规则判定发现项（纯函数，零 LLM） */
async function assessorNode(
  state: KbOpsStateType,
  config: RunnableConfig,
): Promise<Partial<KbOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  const collected = state.collected;
  if (!collected) throw new KbOpsError('巡检数据缺失（collector 未产出）');

  const findings = assessKbOps(collected);

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'assessor',
    label: `判定完成（${findings.length} 项发现）`,
    detail: findings.map((f) => f.code).join(', ') || '全部健康',
  });
  return { findings };
}

/** fixer：白名单自动修复（autoFix 时执行；CLI 默认只报告） */
async function fixerNode(
  state: KbOpsStateType,
  config: RunnableConfig,
): Promise<Partial<KbOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  if (!state.autoFix) {
    sendAgentNode(ctx?.res, {
      phase: 'end',
      node: 'fixer',
      label: '只报告模式（未执行自动修复）',
    });
    return { fixResults: [] };
  }

  sendAgentNode(ctx?.res, {
    phase: 'start',
    node: 'fixer',
    label: '执行白名单自动修复',
  });

  const ds = await getDataSource();
  const results = await executeWhitelistedFixes(state.findings, ds);

  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'fixer',
    label: `修复执行完成（${results.filter((r) => r.success).length}/${results.length} 成功）`,
    detail: results.map((r) => `${r.fixAction}:${r.success ? 'ok' : 'fail'}`).join(', ') || '无白名单修复项',
  });
  return { fixResults: results };
}

// ==================== reporter ====================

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

function accumulateUsage(ctx: KbOpsRunContext | undefined, usageMetadata: unknown): void {
  if (!ctx) return;
  const um = usageMetadata as { input_tokens?: number; output_tokens?: number } | undefined;
  if (!um) return;
  ctx.usage.inputTokens += um.input_tokens ?? 0;
  ctx.usage.outputTokens += um.output_tokens ?? 0;
}

const SEVERITY_LABEL: Record<string, string> = {
  critical: '⛔ critical',
  warning: '⚠️ warning',
  info: 'ℹ️ info',
};

const FIX_LABEL: Record<string, string> = {
  sync_retry: '自动重试同步',
  sync_reset_retry: '自动复位并重试同步',
  orphan_cleanup: '自动清理孤块',
  reindex_missing: '自动重建分块',
};

/**
 * 拼装运维报告 markdown（导出供单测与 CLI 复用）。
 * zero-LLM 拼装；LLM 只贡献 summary/priorities 两段。
 */
export function buildReportMarkdown(
  state: KbOpsStateType,
  summary: KbOpsReportSummary | null,
): string {
  const c = state.collected;
  const lines: string[] = [];

  lines.push('## 知识库运维巡检报告');
  lines.push('');
  const verdictLabel =
    summary?.healthVerdict === 'healthy'
      ? '✅ 健康'
      : summary?.healthVerdict === 'degraded'
        ? '⛔ 存在影响可用性的问题'
        : '⚠️ 需要关注';
  lines.push(`**巡检时间 ${new Date().toLocaleString('zh-CN')} · 判定 ${verdictLabel}**`);
  lines.push('');
  if (summary) {
    lines.push(`**总评**：${summary.summary}`);
    lines.push('');
  }

  // ---- 采集概况 ----
  lines.push('| 维度 | 概况 |');
  lines.push('|------|------|');
  lines.push(`| 知识源 | ${c?.sources.length ?? 0} 个（${c?.sources.filter((s) => s.enabled).length ?? 0} 启用） |`);
  lines.push(
    c?.chromaReachable
      ? `| 向量库 | 可达，${c.orphan.totalVectors} 向量 / ${c.orphan.validVersionCount} 有效版本 |`
      : '| 向量库 | ❌ 不可达（orphan/chunks_missing 维度跳过） |',
  );
  lines.push(`| 重复文档组 | ${c?.duplicateGroups.length ?? 0} 组 |`);
  lines.push(`| KG 抽取队列 | pending×${c?.kg.pending ?? 0} processing×${c?.kg.processing ?? 0} failed×${c?.kg.failed ?? 0} |`);
  lines.push(`| 链接探活 | ${c?.linkProbes.length ?? 0} 个源（${c?.linkProbes.filter((p) => p.ok).length ?? 0} 通） |`);
  lines.push(`| 过期文档（超 ${STALE_DAYS} 天） | ${c?.staleDocsTotal ?? c?.staleDocs.length ?? 0} 篇 |`);
  lines.push('');

  // ---- 发现项 ----
  if (state.findings.length > 0) {
    lines.push('| 发现 | 级别 | 说明 | 处置 |');
    lines.push('|------|------|------|------|');
    for (const f of state.findings) {
      const fixCell = f.fixAction
        ? `${FIX_LABEL[f.fixAction] ?? f.fixAction}（${state.fixResults.find((r) => r.fixAction === f.fixAction)?.success === true ? '✅ 已执行' : state.autoFix ? '❌ 执行失败' : '待 --fix'}）`
        : '人工处理';
      lines.push(
        `| ${f.code} | ${SEVERITY_LABEL[f.severity]} | ${f.message} | ${fixCell} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('未检出运维异常，知识库健康。');
    lines.push('');
  }

  // ---- 修复执行明细 ----
  if (state.fixResults.length > 0) {
    lines.push('### 自动修复执行结果');
    lines.push('');
    for (const r of state.fixResults) {
      lines.push(`- ${r.success ? '✅' : '❌'} \`${r.fixAction}\`（${r.target}）：${r.detail}`);
    }
    lines.push('');
  }

  // ---- 人工优先项 ----
  if (summary && summary.priorities.length > 0) {
    lines.push('### 建议人工优先处理');
    lines.push('');
    for (const p of summary.priorities) {
      lines.push(`- \`${p.code}\`：${p.reason}`);
    }
    lines.push('');
  }

  lines.push('> 注：白名单外发现项不自动执行（重复归档/KG重试/链接处理属业务决策）。巡检采集全只读，自动修复仅限同步重试/孤块清理/缺失重建三项幂等操作。');
  return lines.join('\n');
}

/** reporter：LLM 健康总结（全图唯一 LLM 调用；findings 为空时跳过省钱） */
async function reporterNode(
  state: KbOpsStateType,
  config: RunnableConfig,
): Promise<Partial<KbOpsStateType>> {
  const ctx = runContexts.get(String(config.configurable?.runId));
  sendAgentNode(ctx?.res, { phase: 'start', node: 'reporter', label: '生成巡检报告' });

  let summary: KbOpsReportSummary | null = null;

  if (state.findings.length > 0) {
    const systemInstruction =
      '你是知识库运维顾问。给定巡检发现项清单与统计数据，给出健康评价。\n' +
      '要求：\n' +
      '- summary 一句话点出最严重的问题（无严重问题则给整体健康描述）\n' +
      '- priorities 只列"需要人工决策"的发现项（自动修复已覆盖的不列）；没有则空数组\n' +
      '- healthVerdict 判定标准：存在 chunks_missing（文档不可检索）→ degraded；' +
      '仅 warning/info → needs_attention；无发现 → healthy\n' +
      '- 不编造未在清单中的问题';

    const input =
      `发现项（${state.findings.length} 条）：\n${JSON.stringify(state.findings, null, 2)}\n\n` +
      `修复执行结果：\n${JSON.stringify(state.fixResults, null, 2)}\n\n` +
      `采集概况：源 ${state.collected?.sources.length} 个，向量 ${state.collected?.orphan.totalVectors}，重复组 ${state.collected?.duplicateGroups.length}，KG pending/processing/failed=${state.collected?.kg.pending}/${state.collected?.kg.processing}/${state.collected?.kg.failed}`;

    try {
      const llm = createRateLimitedLLM({
        ...buildModelConfig(getCurrentModelId()),
        temperature: 0,
      });
      const structured = llm.withStructuredOutput(KbOpsReportSummarySchema, { includeRaw: true });
      const { raw, parsed } = (await withTimeout(
        structured.invoke([new SystemMessage(systemInstruction), new HumanMessage(input)]),
        '巡检报告生成',
        REPORTER_TIMEOUT_MS,
      )) as unknown as { raw: AIMessageChunk; parsed: KbOpsReportSummary };
      accumulateUsage(ctx, raw?.usage_metadata);
      summary = parsed;
    } catch (err) {
      // 报告总结失败降级：LLM 段缺失，markdown 照常出（发现项表格是主体价值）
      logger.warn('巡检报告 LLM 总结失败（降级为纯表格报告）', {
        module: 'KbOps',
        err: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    summary = {
      summary: '知识库六维巡检全部健康，未发现异常。',
      priorities: [],
      healthVerdict: 'healthy',
    };
  }

  const report = buildReportMarkdown(state, summary);
  if (ctx?.res) sendContent(ctx.res, report);
  sendAgentNode(ctx?.res, {
    phase: 'end',
    node: 'reporter',
    label: `报告 ${report.length} 字`,
  });
  return { reportSummary: summary, reportMarkdown: report };
}

// ==================== 图构建 ====================

let compiled: ReturnType<typeof buildKbOpsGraph> | null = null;

function buildKbOpsGraph() {
  return new StateGraph(KbOpsState)
    .addNode('collector', collectorNode)
    .addNode('assessor', assessorNode)
    .addNode('fixer', fixerNode)
    .addNode('reporter', reporterNode)
    .addEdge(START, 'collector')
    .addEdge('collector', 'assessor')
    .addEdge('assessor', 'fixer')
    .addEdge('fixer', 'reporter')
    .addEdge('reporter', END)
    .compile();
}

/** 编译单例（图结构不可变，进程内复用） */
export function buildKbOpsGraphCompiled() {
  if (!compiled) compiled = buildKbOpsGraph();
  return compiled;
}
