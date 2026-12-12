/**
 * 深度研究 Agent A/B 对照评测（方案第⑤项准入评测，多agent.md §6.8 挂起待办）
 *
 * 【A/B 两组口径】
 *   A 组 = 深度研究图（planner 拆解 → Send 并行检索 → merger → fact_checker → writer 带引用报告）
 *   B 组 = 单 Agent FC 主链路（promptTemplate headless，Supervisor/研究分支全部关闭，
 *          与第⑤项引入前的线上行为完全一致）
 *   两组同题库同模型同检索基建，唯一变量 = 是否走研究图。
 *
 * 【A 组执行载体与线上差异（评测口径声明）】
 *   不走 runResearchAgent（LangGraph interrupt 挂起等用户确认，headless 无法确认），
 *   直接 buildResearchGraph + 两段 invoke：第一次 invoke 跑到 confirm 处 interrupt 暂停，
 *   第二次 invoke 用 Command({ resume: { confirmed: true } }) 自动确认续跑。
 *   与线上差异仅两点：① 确认自动化（人工确认不影响答案质量，只影响是否执行）；
 *   ② checkpointer 用 MemorySaver（不落 SQLite 线程，评测零残留）。
 *   图节点逻辑（planner/searcher/merger/fact_checker/writer）与线上逐字节一致。
 *
 * 【公平性守卫】
 *   - SUPERVISOR_ENABLED / RESEARCH_AGENT_ENABLED 由本脚本经子进程 env 强制 false
 *     （B 组必须走纯 FC 主链路，防止关键词路由或 Supervisor 把题又送回研究图）；
 *   - 题目级串行执行（研究图内部已有 ≤6 路并行检索，题目级并行会挤兑限流）；
 *   - 复用 bench 三重启动守卫（生产隔离 / tantivy / 语义缓存关闭）。
 *
 * 【judge 阶段】--judge 模式：A/B 两份 answers 独立盲评（不做 pairwise，规避位置偏差），
 *   LLM withStructuredOutput(zod) 按 gold_answer + answer_facts 评三维度
 *   （事实覆盖 / 完整性 / 依据性各 0-10），报告汇总均值对比 + 引用条数统计。
 *
 * 【产物】E:\ragbench\ab\research-ab\ 目录：
 *   answers-A.jsonl / answers-B.jsonl（每行 question_id/answer/citations/bench_meta）
 *   judge-result.json / report.md
 *
 * 【费用预估】20 题 ×（A ≈¥0.02 + B ≈¥0.01）+ judge 40 次 ≈¥0.005 ≈ 合计 ¥1 以内
 *
 * 用法：
 *   # 冒烟（1 题 × 两组）
 *   node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/bench/run-research-ab.ts --limit 1 --model deepseek:deepseek-v4-flash
 *   # 全量（默认题型 high_level,intra_document_reasoning = 20 题 × 两组）
 *   node ... --model deepseek:deepseek-v4-flash
 *   # 只跑某一组 / 断点续传
 *   node ... --group A --resume
 *   # 只做 judge 聚合（不执行题目）
 *   node ... --judge
 */

import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { Command, MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { config } from '../../src/fundamentals/config.js';
import { logger, closeLogger } from '../../src/fundamentals/logger.js';
import { getRuntimeConfig } from '../../src/fundamentals/runtime-config.js';
import { initializeVectorStore } from '../../src/fundamentals/vector-store/store-state.js';
import { promptTemplate } from '../../src/fundamentals/prompt.js';
import { getRedis, waitForRedisReady } from '../../src/fundamentals/redis-client.js';
import {
  createLLM,
  loadApiKeysFromStorage,
  setDeepseekApiKey,
  setZhipuApiKey,
  switchModel,
  getCurrentModelId,
} from '../../src/fundamentals/model-provider.js';
import { llmRateLimiter } from '../../src/fundamentals/llm-rate-limiter.js';
import type { UsageData } from '../../src/fundamentals/usage-data.js';
import { loadQuestions, type ErbQuestion } from './lib/erb-loader.js';
import { buildResearchGraph } from '../../src/fundamentals/research-agent/graph.js';
import {
  registerRunContext,
  removeRunContext,
  type ResearchRunContext,
} from '../../src/fundamentals/research-agent/run-context.js';

const MODULE = 'ResearchAB';

/** 产物根目录（与人工 bench 产物同区，E:\ragbench\ab\research-ab\） */
const OUTPUT_DIR = path.join('E:\\ragbench', 'ab', 'research-ab');

/** 默认研究类题型：high_level（跨文档综合）+ intra_document_reasoning（单文档深读） */
const DEFAULT_TYPES = ['high_level', 'intra_document_reasoning'];

// ==================== CLI ====================

interface AbCliOptions {
  group: 'A' | 'B' | 'both';
  limit?: number;
  questionId?: string;
  model?: string;
  deepseekKey?: string;
  zhipuKey?: string;
  types: string[];
  resume: boolean;
  judge: boolean;
  outputDir: string;
}

function parseArgs(argv: string[]): AbCliOptions {
  const opts: AbCliOptions = {
    group: 'both',
    types: DEFAULT_TYPES,
    resume: false,
    judge: false,
    outputDir: OUTPUT_DIR,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      if (i + 1 >= argv.length) {
        console.error(`缺少参数值：${arg}`);
        process.exit(1);
      }
      return argv[++i];
    };
    switch (arg) {
      case '--group':
        opts.group = next() as 'A' | 'B' | 'both';
        break;
      case '--limit':
        opts.limit = Number(next());
        break;
      case '--question-id':
        opts.questionId = next();
        break;
      case '--model':
        opts.model = next();
        break;
      case '--deepseek-key':
        opts.deepseekKey = next();
        break;
      case '--zhipu-key':
        opts.zhipuKey = next();
        break;
      case '--type':
        opts.types = (opts.types ?? []).concat(
          next().split(',').map((t) => t.trim()).filter((t) => t.length > 0),
        );
        break;
      case '--resume':
        opts.resume = true;
        break;
      case '--judge':
        opts.judge = true;
        break;
      case '--output-dir':
        opts.outputDir = next();
        break;
      case '--help':
      case '-h':
        console.log(
          [
            '用法：node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/bench/run-research-ab.ts [options]',
            '  --group <A|B|both>    只跑某一组（缺省 both：先 A 后 B）',
            '  --limit <n>           每组最多跑前 n 题（缺省全部命中题型）',
            '  --question-id <id>    只跑单题（冒烟判据入口）',
            '  --model <modelId>     评测模型（如 deepseek:deepseek-v4-flash）',
            '  --deepseek-key <key>  DeepSeek API Key 直传（Redis 未恢复时兜底，不落日志）',
            '  --zhipu-key <key>     智谱 API Key 直传',
            '  --type <t1,t2>        限定题型（缺省 high_level,intra_document_reasoning）',
            '  --resume              断点续传：跳过已落盘成功行',
            '  --judge               只做 A/B 独立盲评聚合（不执行题目，需已有 answers-A/B.jsonl）',
            '  --output-dir <path>   产物目录（缺省 E:\\ragbench\\ab\\research-ab）',
          ].join('\n'),
        );
        process.exit(0);
      default:
        console.error(`未知参数：${arg}（--help 查看用法）`);
        process.exit(1);
    }
  }
  if (!['A', 'B', 'both'].includes(opts.group)) {
    console.error('--group 只接受 A / B / both');
    process.exit(1);
  }
  // --judge 是纯离线模式（不执行题目），但 judge 本身要调 LLM——
  // 模型与 Key 参数仍然有意义（审查冒烟修正：judge 缺 Key/模型恢复会落到
  // 进程默认 ollama:minicpm，structured output 全部失败）
  if (opts.judge && (opts.limit || opts.questionId)) {
    console.error('--judge 是纯离线模式，不接受 --limit/--question-id');
    process.exit(1);
  }
  return opts;
}

// ==================== 启动守卫（复用 bench 三重守卫口径） ====================

function assertEvalGuards(): void {
  const problems: string[] = [];
  if (!config.chromaPersistDir) {
    problems.push('CHROMA_PERSIST_DIR 未设置（生产隔离红线 #3）');
  }
  const chromaUrl = config.chromaUrl.replace(/\/+$/, '');
  if (chromaUrl === 'http://localhost:8000') {
    problems.push('CHROMA_URL 指向生产实例 8000（红线 #3），请用 8001');
  }
  if (config.bm25Engine !== 'tantivy') {
    problems.push('BM25_ENGINE 必须为 tantivy（红线 #12）');
  }
  if (config.semanticCacheEnabled !== false) {
    problems.push('SEMANTIC_CACHE_ENABLED 必须为 false（红线 #4）');
  }
  // A/B 公平性守卫：B 组必须是纯 FC 主链路
  if (config.supervisorEnabled) {
    problems.push('SUPERVISOR_ENABLED 必须为 false（B 组公平性：评测进程内不允许编排层介入）');
  }
  if (config.researchAgentEnabled) {
    problems.push('RESEARCH_AGENT_ENABLED 必须为 false（A 组由本脚本直调研究图，B 组绝不可经路由进研究分支）');
  }
  if (problems.length > 0) {
    console.error('🔴 A/B 评测启动守卫拦截，拒绝运行：');
    for (const p of problems) console.error(`  - ${p}`);
    console.error('提示：启动命令前设置 CHROMA_URL=http://localhost:8001 CHROMA_PERSIST_DIR=E:\\ragbench\\bm25 BM25_ENGINE=tantivy SEMANTIC_CACHE_ENABLED=false SUPERVISOR_ENABLED=false RESEARCH_AGENT_ENABLED=false');
    process.exit(1);
  }
}

// ==================== 产物记录 ====================

interface ResearchAnswerRecord {
  question_id: string;
  question_type: string;
  group: 'A' | 'B';
  answer: string;
  /** A 组 writer 产出的引用列表（B 组恒为 []，报告里单独统计不进 judge 分） */
  citations: Array<{ index?: number; title?: string; url?: string; documentId?: string }>;
  /** A 组研究图计划步数（报告对比用） */
  planSteps?: number;
  bench_meta: {
    model_id: string;
    duration_ms: number;
    input_tokens: number;
    output_tokens: number;
  };
}

interface JudgeRecord {
  question_id: string;
  question_type: string;
  A: { factCoverage: number; completeness: number; groundedness: number; notes: string };
  B: { factCoverage: number; completeness: number; groundedness: number; notes: string };
}

function readAnswerLines(filePath: string): Map<string, ResearchAnswerRecord> {
  const map = new Map<string, ResearchAnswerRecord>();
  if (!fs.existsSync(filePath)) return map;
  for (const line of fs.readFileSync(filePath, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as ResearchAnswerRecord & { error?: string };
      if (!row.error && row.answer !== undefined) map.set(row.question_id, row);
    } catch {
      // malformed 行跳过（--resume 重跑会补）
    }
  }
  return map;
}

// ==================== A 组：研究图两段 invoke ====================

/**
 * headless 执行研究图（A 组）：
 *   第一段 invoke 到 confirm 处 interrupt 暂停 → 自动确认 → 第二段 Command resume。
 *   与线上唯一实质差异 = 确认自动化（见文件头【A 组执行载体与线上差异】）。
 */
async function runGroupA(q: ErbQuestion): Promise<ResearchAnswerRecord> {
  const startedAt = Date.now();
  const runId = `ab_research_A_${q.question_id}_${Date.now()}`;
  const threadId = `ab_research_${q.question_id}_${Date.now()}`;

  const ctx: ResearchRunContext = {
    runId,
    threadId,
    question: q.question,
    userId: 'bench',
    res: undefined, // headless 非流式：SSE 写入全部静默跳过（res? 守卫）
    recentHistory: [],
    heartbeatTimer: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    cancelled: false,
    startedAt,
  };
  registerRunContext(ctx);

  try {
    const graph = buildResearchGraph({ checkpointer: new MemorySaver() });
    const invokeConfig = { configurable: { thread_id: threadId, runId } };

    // ---- 第一段：planner → confirm 处 interrupt 暂停 ----
    const first = (await graph.invoke({ question: q.question }, invokeConfig)) as {
      __interrupt__?: Array<{ value?: { steps?: unknown[] } }>;
    };
    const planSteps = first.__interrupt__?.[0]?.value?.steps?.length ?? 0;
    if (!first.__interrupt__) {
      logger.warn('A/B 评测：研究图未在 confirm 处暂停（异常路径），按取消收尾', {
        module: MODULE,
        questionId: q.question_id,
      });
      throw new Error('研究图未产生 interrupt（异常路径）');
    }

    // ---- 第二段：自动确认续跑（confirmed: true，与 runner 的 resume 载荷同形） ----
    const finalState = (await graph.invoke(
      new Command({ resume: { confirmed: true } }),
      invokeConfig,
    )) as { reportMarkdown?: string };

    const report = finalState.reportMarkdown ?? '';
    if (!report.trim()) {
      throw new Error('研究图产出空报告');
    }

    return {
      question_id: q.question_id,
      question_type: q.question_type,
      group: 'A',
      answer: report,
      // 引用从报告正文的【n】标记统计（writer 口径）；title/url 细节在报告内，不重复落盘
      citations: extractCitations(report),
      planSteps,
      bench_meta: {
        model_id: getCurrentModelId(),
        duration_ms: Date.now() - startedAt,
        input_tokens: ctx.usage.inputTokens,
        output_tokens: ctx.usage.outputTokens,
      },
    };
  } finally {
    removeRunContext(runId);
  }
}

/** 统计报告中【n】引用标记（去重取序号，报告统计用） */
function extractCitations(report: string): Array<{ index: number }> {
  const indexes = new Set<number>();
  for (const m of report.matchAll(/【(\d{1,2})】/g)) {
    indexes.add(Number(m[1]));
  }
  return [...indexes].sort((a, b) => a - b).map((index) => ({ index }));
}

// ==================== B 组：FC 主链路 headless ====================

async function runGroupB(q: ErbQuestion): Promise<ResearchAnswerRecord> {
  const startedAt = Date.now();
  let usage: UsageData | null = null;

  const aiMessage = await promptTemplate(
    q.question,
    undefined, // images：评测无图片输入
    [], // history：题目互相独立
    undefined, // res：headless 非流式分支
    undefined, // sessionSummary
    [], // userMemories：不注入记忆
    () => false, // isCancelled
    undefined, // abortController
    'bench', // userId
    undefined, // sessionId：会话副作用全部短路
    (u: UsageData) => {
      usage = u;
    }, // onUsageComplete
    undefined, // imageModel
  );

  const u = usage as UsageData | null;
  const rawContent: unknown = (aiMessage as { content?: unknown } | null)?.content;
  const answer =
    typeof rawContent === 'string'
      ? rawContent
      : rawContent == null
        ? ''
        : JSON.stringify(rawContent);

  return {
    question_id: q.question_id,
    question_type: q.question_type,
    group: 'B',
    answer,
    citations: [],
    bench_meta: {
      model_id: getCurrentModelId(),
      duration_ms: Date.now() - startedAt,
      input_tokens: u?.inputTokens ?? 0,
      output_tokens: u?.outputTokens ?? 0,
    },
  };
}

// ==================== judge：A/B 独立盲评 ====================

/** judge 评分结构（zod schema，withStructuredOutput 消费） */
const JudgeVerdictSchema = z.object({
  factCoverage: z
    .number()
    .min(0)
    .max(10)
    .describe('事实覆盖率 0-10：答案对 answer_facts 各条事实的覆盖程度，逐条判定后按比例给分'),
  completeness: z
    .number()
    .min(0)
    .max(10)
    .describe('完整性 0-10：相对 gold_answer 的要点完整程度，遗漏关键要点酌情扣分'),
  groundedness: z
    .number()
    .min(0)
    .max(10)
    .describe('依据性 0-10：答案是否立足给定材料的问题语境作答，编造事实/数字/结论酌情扣分'),
  notes: z.string().describe('一句中文点评：本答案的主要得失'),
});
type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;

function buildJudgePrompt(
  q: ErbQuestion,
  answer: string,
): string {
  const facts = (q.answer_facts ?? []).map((f, i) => `${i + 1}. ${f}`).join('\n');
  return [
    `你是严格的评测裁判。请依据参考答案与事实清单，独立评阅下面这份"被评测答案"。`,
    ``,
    `【问题】${q.question}`,
    ``,
    `【参考答案（gold）】${q.gold_answer ?? '（无）'}`,
    ``,
    `【事实清单（逐条覆盖判定）】`,
    facts || '（无）',
    ``,
    `【被评测答案】`,
    answer.slice(0, 12000),
    ``,
    `评分要求：`,
    `- factCoverage：逐条核对事实清单，覆盖率按命中比例给分（全中 10 分，全 miss 0 分）`,
    `- completeness：对照参考答案要点，关键要点遗漏酌情扣分`,
    `- groundedness：编造事实/数字/结论要扣分；答案超出事实清单但合理不加分也不扣分`,
    `- notes：一句中文点评`,
    `只输出结构化评分结果。`,
  ].join('\n');
}

async function judgeOne(
  q: ErbQuestion,
  a: ResearchAnswerRecord,
  b: ResearchAnswerRecord,
): Promise<JudgeRecord> {
  // judge 模型 = 当前评测模型（createLLM() 无参 = buildModelConfig(getCurrentModelId())）
  const judgeModel = createLLM().withStructuredOutput(JudgeVerdictSchema);

  // A/B 独立盲评：两次独立调用（不做 pairwise，规避位置偏差）
  const [verdictA, verdictB] = (await Promise.all([
    judgeModel.invoke(buildJudgePrompt(q, a.answer)),
    judgeModel.invoke(buildJudgePrompt(q, b.answer)),
  ])) as [JudgeVerdict, JudgeVerdict];

  return {
    question_id: q.question_id,
    question_type: q.question_type,
    A: verdictA,
    B: verdictB,
  };
}

function buildJudgeReport(
  judgments: JudgeRecord[],
  answersA: Map<string, ResearchAnswerRecord>,
  answersB: Map<string, ResearchAnswerRecord>,
): string {
  const lines: string[] = [];
  lines.push('# 深度研究 Agent A/B 对照评测报告');
  lines.push('');
  lines.push(`- 评测模型：${getCurrentModelId()}`);
  lines.push(`- 题集：ERB 研究类题型（${DEFAULT_TYPES.join(' + ')}），judge 独立盲评（非 pairwise）`);
  lines.push(`- A 组 = 深度研究图（planner/并行检索/fact_checker/writer 带引用）`);
  lines.push(`- B 组 = 单 Agent FC 主链路（第⑤项引入前的线上行为）`);
  lines.push('');

  const n = judgments.length;
  if (n === 0) {
    lines.push('（无有效配对结果）');
    return lines.join('\n');
  }

  const avg = (arr: number[]): number =>
    arr.length === 0 ? 0 : Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100) / 100;

  const dims: Array<keyof Omit<JudgeVerdict, 'notes'>> = ['factCoverage', 'completeness', 'groundedness'];
  lines.push('## 总分对比（均值，0-10）');
  lines.push('');
  lines.push('| 维度 | A 组（研究图） | B 组（FC） | Δ(A-B) |');
  lines.push('|------|--------------|-----------|--------|');
  for (const d of dims) {
    const aAvg = avg(judgments.map((j) => j.A[d]));
    const bAvg = avg(judgments.map((j) => j.B[d]));
    const delta = Math.round((aAvg - bAvg) * 100) / 100;
    lines.push(`| ${d} | ${aAvg} | ${bAvg} | ${delta >= 0 ? '+' : ''}${delta} |`);
  }
  const aTotal = avg(judgments.map((j) => j.A.factCoverage + j.A.completeness + j.A.groundedness));
  const bTotal = avg(judgments.map((j) => j.B.factCoverage + j.B.completeness + j.B.groundedness));
  lines.push(`| **三维度合计** | **${Math.round(aTotal * 100) / 100}** | **${Math.round(bTotal * 100) / 100}** | ${aTotal >= bTotal ? '**A 优**' : '**B 优**'} |`);
  lines.push('');

  // 耗时 / 用量 / 引用对比（judge 分之外的工程指标）
  const durationsA = [...answersA.values()].map((r) => r.bench_meta.duration_ms);
  const durationsB = [...answersB.values()].map((r) => r.bench_meta.duration_ms);
  const tokensA = [...answersA.values()].reduce((s, r) => s + r.bench_meta.input_tokens + r.bench_meta.output_tokens, 0);
  const tokensB = [...answersB.values()].reduce((s, r) => s + r.bench_meta.input_tokens + r.bench_meta.output_tokens, 0);
  const citeCountsA = [...answersA.values()].map((r) => r.citations.length);
  lines.push('## 工程指标');
  lines.push('');
  lines.push(`- 平均耗时：A = ${Math.round(avg(durationsA) / 100) / 10}s，B = ${Math.round(avg(durationsB) / 100) / 10}s`);
  lines.push(`- 总 token（输入+输出）：A = ${tokensA}，B = ${tokensB}`);
  lines.push(`- A 组引用条数（【n】标记去重）：均值 ${avg(citeCountsA)}，B 组无引用体系（特性差异，不进 judge 分）`);
  lines.push('');

  lines.push('## 逐题明细');
  lines.push('');
  lines.push('| question_id | 题型 | A 事实/完整/依据 | B 事实/完整/依据 | A 点评 | B 点评 |');
  lines.push('|---|---|---|---|---|---|');
  for (const j of judgments) {
    lines.push(
      `| ${j.question_id} | ${j.question_type} ` +
        `| ${j.A.factCoverage}/${j.A.completeness}/${j.A.groundedness} ` +
        `| ${j.B.factCoverage}/${j.B.completeness}/${j.B.groundedness} ` +
        `| ${j.A.notes.slice(0, 40)} | ${j.B.notes.slice(0, 40)} |`,
    );
  }

  return lines.join('\n');
}

// ==================== main ====================

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outputDir, { recursive: true });

  // ---- judge 离线模式：纯 LLM 聚合，不执行题目（但仍需模型 Key 恢复流程） ----
  if (opts.judge) {
    getRedis();
    await waitForRedisReady(5000);
    await loadApiKeysFromStorage();
    if (opts.deepseekKey) setDeepseekApiKey(opts.deepseekKey);
    if (opts.zhipuKey) setZhipuApiKey(opts.zhipuKey);
    // judge 模型显式指定（缺省 deepseek fast：支持 FC 结构化输出，与评测模型同款）
    switchModel(opts.model ?? 'deepseek:deepseek-v4-flash');
    logger.info('judge 模型已切换', { module: MODULE, model: getCurrentModelId() });

    const answersA = readAnswerLines(path.join(opts.outputDir, 'answers-A.jsonl'));
    const answersB = readAnswerLines(path.join(opts.outputDir, 'answers-B.jsonl'));
    const questions = loadQuestions();
    const paired = questions.filter((q) => answersA.has(q.question_id) && answersB.has(q.question_id));
    if (paired.length === 0) {
      console.error('🔴 无可配对的 A/B 结果（先执行评测：--group both）');
      await closeLogger();
      process.exit(1);
    }
    logger.info('judge 开始', { module: MODULE, pairs: paired.length });

    const judgments: JudgeRecord[] = [];
    for (const q of paired) {
      const a = answersA.get(q.question_id)!;
      const b = answersB.get(q.question_id)!;
      process.stdout.write(`judge ${q.question_id} ...`);
      try {
        judgments.push(await judgeOne(q, a, b));
        console.log(' ok');
      } catch (err) {
        console.log(' fail');
        logger.warn('judge 单题失败（跳过）', {
          module: MODULE,
          questionId: q.question_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const judgePath = path.join(opts.outputDir, 'judge-result.json');
    fs.writeFileSync(judgePath, JSON.stringify(judgments, null, 2), 'utf-8');
    const report = buildJudgeReport(judgments, answersA, answersB);
    const reportPath = path.join(opts.outputDir, 'report.md');
    fs.writeFileSync(reportPath, report, 'utf-8');
    console.log(`\njudge 完成：${judgments.length}/${paired.length} 题配对`);
    console.log(`评分明细：${judgePath}`);
    console.log(`评测报告：${reportPath}`);
    await closeLogger();
    return;
  }

  // ---- 评测模式 ----
  assertEvalGuards();

  const runtimeConfig = getRuntimeConfig();
  logger.info('runtime-config 已加载', { module: MODULE, runtimePath: runtimeConfig ? '(loaded)' : '(empty)' });

  // 抬升本地令牌桶（同 run-erb-eval 口径：评测批量不能被自限排队扭曲耗时数据）
  llmRateLimiter.updateConfig({ providerRPM: { deepseek: 600, zhipu: 600 } });

  getRedis();
  await waitForRedisReady(5000);
  await loadApiKeysFromStorage();
  if (opts.deepseekKey) setDeepseekApiKey(opts.deepseekKey);
  if (opts.zhipuKey) setZhipuApiKey(opts.zhipuKey);
  if (opts.model) {
    switchModel(opts.model);
  }

  await initializeVectorStore();

  // 选题：--question-id 精确匹配 > 题型过滤 + --limit
  const questions = loadQuestions();
  let selected: ErbQuestion[];
  if (opts.questionId) {
    const hit = questions.find((q) => q.question_id === opts.questionId);
    if (!hit) {
      console.error(`🔴 未找到 question_id=${opts.questionId}`);
      await closeLogger();
      process.exit(1);
    }
    selected = [hit];
  } else {
    const typeSet = new Set(opts.types);
    selected = questions.filter((q) => typeSet.has(q.question_type));
    if (selected.length === 0) {
      console.error(`🔴 题型过滤后无题（--type=${opts.types.join(',')}）`);
      await closeLogger();
      process.exit(1);
    }
    if (opts.limit) selected = selected.slice(0, opts.limit);
  }
  logger.info('A/B 评测选题完成', {
    module: MODULE,
    count: selected.length,
    types: opts.types,
    group: opts.group,
    model: getCurrentModelId(),
  });
  console.log(`选题 ${selected.length} 题（题型=${opts.types.join(',')}，模型=${getCurrentModelId()}）`);

  // ---- 逐组逐题串行执行（研究图内部已有并行，题目级串行防限流） ----
  const groups: Array<'A' | 'B'> = opts.group === 'both' ? ['A', 'B'] : [opts.group];
  for (const group of groups) {
    const outputPath = path.join(opts.outputDir, `answers-${group}.jsonl`);
    const done = opts.resume ? readAnswerLines(outputPath) : new Map<string, ResearchAnswerRecord>();
    if (!opts.resume) fs.writeFileSync(outputPath, '', 'utf-8');

    const runner = group === 'A' ? runGroupA : runGroupB;
    let ok = 0;
    let fail = 0;
    for (const q of selected) {
      if (done.has(q.question_id)) {
        console.log(`[${group}] ${q.question_id} 已有成功行，跳过（--resume）`);
        ok += 1;
        continue;
      }
      process.stdout.write(`[${group}] ${q.question_id} (${q.question_type}) ...`);
      try {
        const record = await runner(q);
        fs.appendFileSync(outputPath, JSON.stringify(record) + '\n', 'utf-8');
        ok += 1;
        console.log(
          ` ok ${Math.round(record.bench_meta.duration_ms / 100) / 10}s ` +
            `tokens=${record.bench_meta.input_tokens}+${record.bench_meta.output_tokens}`,
        );
      } catch (err) {
        fail += 1;
        console.log(' fail');
        const errorRecord = { question_id: q.question_id, group, error: err instanceof Error ? err.message : String(err) };
        fs.appendFileSync(outputPath, JSON.stringify(errorRecord) + '\n', 'utf-8');
        logger.warn('A/B 评测单题失败', {
          module: MODULE,
          group,
          questionId: q.question_id,
          error: errorRecord.error,
        });
      }
    }
    console.log(`[${group}] 完成：成功 ${ok} / 失败 ${fail} → ${outputPath}`);
    logger.info('A/B 评测分组完成', { module: MODULE, group, ok, fail, outputPath });
  }

  console.log('\n评测执行完成。下一步：node ... --judge 生成对照报告（judge 阶段独立计费 ≈¥0.2）');
  await closeLogger();
}

main().catch(async (err) => {
  console.error('A/B 评测失败:', err);
  logger.error('A/B 评测进程失败', {
    module: MODULE,
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  await closeLogger();
  process.exit(1);
});
