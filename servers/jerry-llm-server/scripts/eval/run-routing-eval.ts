/**
 * Supervisor 路由评测脚本（P0 护栏：多轮编排等行为改动的前置基准）
 *
 * 作用：加载 routing-cases.json → 逐条调用 Supervisor 决策 → 统计准确率 /
 * 各标签召回 / 混淆矩阵 / 延迟 / 回落原因 → 输出 JSON 报告。
 *
 * 为什么需要：AgentCard 描述与 Supervisor prompt 的任何文案改动都会影响路由，
 * 没有标注集就无法量化"改好了还是改坏了"。后续多轮编排（P2）的 A/B 也复用同一基准。
 *
 * 用法（在 servers/jerry-llm-server 下）：
 *   pnpm eval:routing
 *   pnpm eval:routing -- --limit=10
 *   pnpm eval:routing -- --model=deepseek:deepseek-v4-flash
 *   pnpm eval:routing -- --dataset=scripts/eval/routing-cases.json
 *
 * 模型口径：评测必须固定模型（--model），否则会受前端当前选择影响导致基线不可比。
 * 未指定时沿用当前激活模型，但会校验其支持 function calling（结构化输出前提）。
 *
 * 前置：.env 中 SUPERVISOR_ENABLED=true，且模型 API Key 可用（Redis 或 .env）。
 * 输出：scripts/eval/reports/routing-report-{timestamp}.json
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { config } from '../../src/fundamentals/config.js';
import { closeRedis, getRedis, waitForRedisReady } from '../../src/fundamentals/redis-client.js';
import {
  AVAILABLE_MODELS,
  getCurrentModelId,
  loadApiKeysFromStorage,
  switchModel,
} from '../../src/fundamentals/model-provider.js';
import { runSupervisorRouting } from '../../src/fundamentals/supervisor/supervisor-graph.js';

// ==================== 数据集 Schema（zod 校验，防止手工编辑漂移） ====================

const RoutingCaseSchema = z.object({
  id: z.string().min(1),
  message: z.string().min(1),
  expected: z.array(z.string().min(1)).min(1),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  category: z.enum(['single', 'boundary', 'compound', 'context']),
  note: z.string().optional(),
});

const RoutingDatasetSchema = z.object({
  version: z.string(),
  description: z.string(),
  cases: z.array(RoutingCaseSchema).min(1),
});

type RoutingCase = z.infer<typeof RoutingCaseSchema>;

/** 单条评测结果 */
interface CaseResult {
  id: string;
  message: string;
  expected: string[];
  actual: string;
  pass: boolean;
  matchedBy: string;
  fallbackReason?: string;
  instruction?: string;
  latencyMs: number;
  error?: string;
}

// ==================== 工具函数 ====================

function parseArg(args: string[], name: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1) : undefined;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/**
 * 把 RoutingResult 映射为「实际标签」。
 * - direct 决策在 specialist 节点会回落 general，故必须靠 fallbackReason 还原，
 *   否则会把「正确的寒暄直答」误判成「错误的 general」。
 * - 未注册 id 单独标记，便于暴露 AgentCard 与 prompt 枚举不同步的问题。
 */
function toActualLabel(
  routing: Awaited<ReturnType<typeof runSupervisorRouting>>,
): { label: string; matchedBy: string; fallbackReason?: string; instruction?: string } {
  if (!routing) {
    return { label: 'null', matchedBy: 'none' };
  }
  const { fallbackReason, matchedBy, instruction } = routing;
  if (fallbackReason === 'supervisor_direct') {
    return { label: 'direct', matchedBy, fallbackReason, instruction };
  }
  if (fallbackReason?.startsWith('agent_not_registered:')) {
    const id = fallbackReason.split(':')[1] ?? 'unknown';
    return { label: `invalid:${id}`, matchedBy, fallbackReason, instruction };
  }
  return { label: routing.agent.role, matchedBy, fallbackReason, instruction };
}

// ==================== 主流程 ====================

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const datasetPath = parseArg(args, '--dataset') || path.join(__dirname, 'routing-cases.json');
  const limitRaw = parseArg(args, '--limit');
  const limit = limitRaw ? parseInt(limitRaw, 10) : undefined;
  const modelArg = parseArg(args, '--model');

  if (!config.supervisorEnabled) {
    console.error('SUPERVISOR_ENABLED=false，无法评测 LLM 路由。请先在 .env 中开启后重试。');
    process.exit(1);
  }

  // 与应用启动口径一致：先建立 Redis 连接，再从 Redis 恢复 API Key（.env 兜底）
  getRedis();
  await waitForRedisReady(3000);
  await loadApiKeysFromStorage();

  if (modelArg) {
    switchModel(modelArg);
  }
  const evalModelId = getCurrentModelId();
  const modelInfo = AVAILABLE_MODELS.find((m) => m.id === evalModelId);
  if (!modelInfo) {
    console.error(`未知模型: ${evalModelId}`);
    process.exit(1);
  }
  if (!modelInfo.supportsFunctionCalling) {
    console.error(
      `模型 ${evalModelId} 不支持 function calling，Supervisor 的结构化决策无法执行。\n` +
        '请用 --model 指定支持 function calling 的模型，例如 deepseek:deepseek-v4-flash。',
    );
    process.exit(1);
  }

  if (!fs.existsSync(datasetPath)) {
    console.error(`评测集不存在: ${datasetPath}`);
    process.exit(1);
  }

  const parsed = RoutingDatasetSchema.safeParse(JSON.parse(fs.readFileSync(datasetPath, 'utf-8')));
  if (!parsed.success) {
    console.error('评测集格式非法:', parsed.error.issues.slice(0, 5));
    process.exit(1);
  }

  const allCases: RoutingCase[] = parsed.data.cases;
  const cases = typeof limit === 'number' && limit > 0 ? allCases.slice(0, limit) : allCases;

  console.log('=== Supervisor 路由评测 ===\n');
  console.log(`评测集: ${datasetPath}（${cases.length}/${allCases.length} 条）`);
  console.log(`模型: ${evalModelId}\n`);

  const results: CaseResult[] = [];

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const started = Date.now();
    try {
      const routing = await runSupervisorRouting({ userMessage: c.message });
      const latencyMs = Date.now() - started;
      const actual = toActualLabel(routing);
      const pass = c.expected.includes(actual.label);
      results.push({
        id: c.id,
        message: c.message,
        expected: c.expected,
        actual: actual.label,
        pass,
        matchedBy: actual.matchedBy,
        fallbackReason: actual.fallbackReason,
        instruction: actual.instruction,
        latencyMs,
      });
      console.log(
        `  [${i + 1}/${cases.length}] ${c.id} ${pass ? 'PASS' : 'FAIL'} ` +
          `期望=${c.expected.join('|')} 实际=${actual.label} ${latencyMs}ms`,
      );
      if (!pass) console.log(`        消息: ${c.message}`);
    } catch (err: any) {
      const latencyMs = Date.now() - started;
      results.push({
        id: c.id,
        message: c.message,
        expected: c.expected,
        actual: 'error',
        pass: false,
        matchedBy: 'none',
        latencyMs,
        error: err?.message ?? String(err),
      });
      console.log(`  [${i + 1}/${cases.length}] ${c.id} ERROR ${latencyMs}ms ${err?.message}`);
    }
  }

  // ==================== 汇总指标 ====================
  const total = results.length;
  const passed = results.filter((r) => r.pass).length;
  const accuracy = total > 0 ? passed / total : 0;

  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const latency = {
    avg: latencies.length ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : 0,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    max: latencies.length ? latencies[latencies.length - 1] : 0,
  };

  const fallback: Record<string, number> = {};
  for (const r of results) {
    const reason = r.fallbackReason ?? (r.error ? 'error' : 'none');
    fallback[reason] = (fallback[reason] ?? 0) + 1;
  }

  const labels = new Set<string>();
  for (const r of results) {
    r.expected.forEach((e) => labels.add(e));
    labels.add(r.actual);
  }

  const perLabel: Record<string, { support: number; predicted: number; correct: number; recall: number; precision: number; f1: number }> = {};
  for (const label of labels) {
    const support = results.filter((r) => r.expected.includes(label)).length;
    const predicted = results.filter((r) => r.actual === label).length;
    const correct = results.filter((r) => r.actual === label && r.expected.includes(label)).length;
    const recall = support ? correct / support : 0;
    const precision = predicted ? correct / predicted : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    perLabel[label] = { support, predicted, correct, recall, precision, f1 };
  }

  const confusion: Record<string, number> = {};
  for (const r of results) {
    for (const e of r.expected) {
      const key = `${e}->${r.actual}`;
      confusion[key] = (confusion[key] ?? 0) + 1;
    }
  }

  // ==================== 控制台报告 ====================
  console.log('\n=== 汇总 ===\n');
  console.log(`样本: ${total}  通过: ${passed}  准确率: ${(accuracy * 100).toFixed(1)}%`);
  console.log(`延迟: avg=${latency.avg}ms p50=${latency.p50}ms p95=${latency.p95}ms max=${latency.max}ms`);
  console.log(`回落分布: ${Object.entries(fallback).map(([k, v]) => `${k}=${v}`).join(', ')}`);

  console.log('\n按标签:');
  for (const [label, s] of Object.entries(perLabel).sort((a, b) => b[1].support - a[1].support)) {
    console.log(
      `  ${label.padEnd(12)} support=${String(s.support).padStart(2)} ` +
        `recall=${s.recall.toFixed(2)} precision=${s.precision.toFixed(2)} f1=${s.f1.toFixed(2)}`,
    );
  }

  const failures = results.filter((r) => !r.pass);
  if (failures.length) {
    console.log('\n失败用例:');
    for (const f of failures) {
      console.log(`  ${f.id} 期望=${f.expected.join('|')} 实际=${f.actual}${f.error ? ` 错误=${f.error}` : ''}`);
      console.log(`    ${f.message}`);
    }
  }

  // ==================== 落盘 ====================
  const reportsDir = path.join(__dirname, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(reportsDir, `routing-report-${timestamp}.json`);
  const report = {
    generatedAt: new Date().toISOString(),
    dataset: { path: datasetPath, version: parsed.data.version, total },
    supervisorEnabled: config.supervisorEnabled,
    model: evalModelId,
    accuracy,
    total,
    passed,
    latency,
    fallback,
    perLabel,
    confusion,
    cases: results,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8');
  console.log(`\n报告已写入: ${reportPath}`);

  // ioredis 连接会持有事件循环，必须显式关闭，否则脚本跑完不退出
  await closeRedis();
}

main().catch(async (err) => {
  console.error('评测执行失败:', err);
  await closeRedis().catch(() => undefined);
  process.exit(1);
});
