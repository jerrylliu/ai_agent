/**
 * fundamentals/eval-ops/bench-runner.ts
 *
 * 【runner 子进程封装】评测运维 Agent 的 bench 执行层（方案第⑥项）。
 *
 * 为什么用子进程而不是进程内 import：
 *   1. bench 脚本有自己的环境变量守卫（CHROMA_URL=8001 禁 8000、BM25_ENGINE=tantivy、
 *      SEMANTIC_CACHE_ENABLED=false），进程内跑会污染主服务的生产 Chroma 连接
 *   2. run-erb-eval 单题走完整 promptTemplate 链路，内存占用与主服务叠加不可控
 *   3. 脚本零改造复用——门闩体系已是成熟资产
 *
 * 【递归防护（关键）】bench 子进程每题调用 promptTemplate。若继承父进程的
 *   SUPERVISOR_ENABLED=true，每道评测题会先走一次 Supervisor 决策（多烧钱），
 *   甚至被路由进研究图（评测题被当成研究请求）。必须显式压掉全部 Agent 开关。
 *
 * 【输出目录】每次评测落盘 E:\ragbench\eval-ops\<runId>\，产物：
 *   answers-exp.jsonl / baseline-subset.jsonl / retrieval-gate-data.json / report.md
 *   （与人工跑 bench 的产物同结构，可互相回放验证）
 */

import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  BENCH_SUBPROCESS_TIMEOUT_MS,
  GATE_SUBPROCESS_TIMEOUT_MS,
  type EvalCasePlan,
  type EvalRunResult,
} from './state.js';

// ==================== 路径约定 ====================

/** bench 脚本所在目录（子进程 cwd = 服务根目录，路径按服务根解析） */
const SERVER_ROOT = process.cwd();
const RUN_ERB_EVAL_SCRIPT = join(SERVER_ROOT, 'scripts', 'bench', 'run-erb-eval.ts');
const GATE_SCRIPT = join(SERVER_ROOT, 'scripts', 'bench', 'compare-retrieval-gate.ts');

/**
 * 评测产物根目录（审查 P1-#4 修正：从 config 读取，默认保持既有 E:\ragbench\eval-ops
 * 兼容现有产物；换机部署可通过 RAGBENCH_ROOT 环境变量迁移）。
 */
export const EVAL_OPS_ROOT = config.evalOps?.ragbenchRoot
  ? `${config.evalOps.ragbenchRoot}\\eval-ops`
  : 'E:\\ragbench\\eval-ops';

/**
 * 历史基线 answers.jsonl（500 题主跑重跑版，按 question_id 抽子集做对照）。
 * 注意：full500-baseline.jsonl 是早期 20 行存档（文件名误导），
 * 真正的全量基线是 full500-baseline-rerun.jsonl（500 题唯一 id，9.9MB）。
 */
export const DEFAULT_BASELINE_PATH = config.evalOps?.baselinePath
  ? config.evalOps.baselinePath
  : 'E:\\ragbench\\ab\\full500-baseline-rerun.jsonl';

/** bench 题库根目录（与 erb-loader 的 ERB_DATA_DIR 缺省一致；可用 ERB_DATA_DIR 环境变量覆盖） */
export const ERB_DATA_DIR_DEFAULT =
  process.env.ERB_DATA_DIR?.trim() || 'D:\\ragatest';

/**
 * bench 子进程环境变量（在父进程 env 基础上覆盖）。
 * guards 来自 run-erb-eval.ts 头部注释的既有约定（bench 环境铁律）。
 */
export function buildBenchEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // bench 环境守卫：禁产库
    CHROMA_URL: 'http://localhost:8001',
    CHROMA_PERSIST_DIR: 'E:\\ragbench\\bm25',
    BM25_ENGINE: 'tantivy',
    SEMANTIC_CACHE_ENABLED: 'false',
    ERB_DATA_DIR: ERB_DATA_DIR_DEFAULT,
    // 递归防护：评测题不走任何 Agent 分支（见文件头注释）
    SUPERVISOR_ENABLED: 'false',
    RESEARCH_AGENT_ENABLED: 'false',
    EVAL_OPS_AGENT_ENABLED: 'false',
  };
}

// ==================== 子进程工具 ====================

/** spawn 封装：收集 stdout/stderr、超时 kill、退出码判定 */
function runSubprocess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  label: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd: SERVER_ROOT, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${label} 子进程超时（${Math.round(timeoutMs / 1000)}s）已终止`));
    }, timeoutMs);

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`${label} 子进程启动失败: ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

// ==================== 环境检查（change_detector 用） ====================

/**
 * bench 前置条件检查（同步、零成本，只查文件与端口配置）。
 * 端口连通性由 runner 子进程自己暴露（连不上会报错），此处不预探测。
 */
export function checkBenchPrerequisites(): {
  ready: boolean;
  missing: string[];
  configSnapshot: Record<string, string | number | boolean>;
} {
  const missing: string[] = [];
  if (!existsSync(RUN_ERB_EVAL_SCRIPT)) missing.push(`评测脚本不存在: ${RUN_ERB_EVAL_SCRIPT}`);
  if (!existsSync(GATE_SCRIPT)) missing.push(`门闩脚本不存在: ${GATE_SCRIPT}`);
  if (!existsSync(ERB_DATA_DIR_DEFAULT)) {
    missing.push(`bench 题库目录不存在: ${ERB_DATA_DIR_DEFAULT}（ERB_DATA_DIR）`);
  }
  if (!existsSync(DEFAULT_BASELINE_PATH)) {
    missing.push(`历史基线文件不存在: ${DEFAULT_BASELINE_PATH}（回归对照必需）`);
  }
  if (!process.env.DEEPSEEK_API_KEY) {
    missing.push('DEEPSEEK_API_KEY 未配置（评测子进程需要 LLM Key）');
  }

  // 检索相关配置快照（case_selector / 报告用；新增评测相关配置时同步加这里）
  const configSnapshot: Record<string, string | number | boolean> = {
    supervisorEnabled: config.supervisorEnabled,
    researchAgentEnabled: config.researchAgentEnabled,
    evalOpsAgentEnabled: config.evalOpsAgentEnabled,
  };

  return { ready: missing.length === 0, missing, configSnapshot };
}

// ==================== 评测执行（runner 节点用） ====================

export interface RunBenchParams {
  runId: string;
  /** 选题计划（typeAllocation + totalCases） */
  plan: EvalCasePlan;
  /** 进度回调（node 级 SSE 转发） */
  onProgress?: (message: string) => void;
}

/**
 * 题库概况统计（change_detector 用）：题型分布 + 总题数。
 * malformed 行跳过（与 erb-loader 容忍策略一致）。
 */
export function getQuestionPoolStats(): {
  total: number;
  byType: Record<string, number>;
  path: string;
} {
  const questionsPath = join(ERB_DATA_DIR_DEFAULT, 'questions.jsonl');
  const byType: Record<string, number> = {};
  let total = 0;
  if (existsSync(questionsPath)) {
    for (const line of readFileSync(questionsPath, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { question_type?: string };
        const type = String(row.question_type ?? 'unknown');
        byType[type] = (byType[type] ?? 0) + 1;
        total += 1;
      } catch {
        // 跳过 malformed 行
      }
    }
  }
  return { total, byType, path: questionsPath };
}

/**
 * 执行一轮回归评测：
 *   1. 校验选题计划与题库分布匹配（脚本语义：--type 过滤后取前 n，见下）
 *   2. 每个题型一个 run-erb-eval 子进程（--type <t> --limit <n> --output <t>.jsonl）：
 *      脚本自身"先按题型过滤再取前 n"是确定性语义（ERB 题库按题型分块存放），
 *      与其复用采样逻辑不如直接消费它——零改造、可复现
 *   3. 合并各题型产物 → answers-exp.jsonl
 *   4. 从历史基线抽取同 question_id 子集 → baseline-subset.jsonl
 *   5. 子进程跑 compare-retrieval-gate → retrieval-gate-data.json
 *   6. 读取 gate-data 返回 EvalRunResult
 */
export async function runBenchEvaluation(params: RunBenchParams): Promise<EvalRunResult> {
  const { runId, plan } = params;
  const runDir = join(EVAL_OPS_ROOT, runId);
  mkdirSync(runDir, { recursive: true });

  const env = buildBenchEnv();
  const allocations = Object.entries(plan.typeAllocation).filter(([, n]) => n > 0);
  if (allocations.length === 0) {
    throw new Error('选题结果为空：题型分配全为 0');
  }

  // ---- Step 2: 每题型一个评测子进程（顺序执行，避免并发挤兑限流与 Chroma） ----
  const expAnswersPath = join(runDir, 'answers-exp.jsonl');
  const totalCases = allocations.reduce((sum, [, n]) => sum + n, 0);
  params.onProgress?.(
    `启动评测子进程（${totalCases} 题 / ${allocations.length} 个题型，预计 5~12 分钟）...`,
  );

  for (const [type, limit] of allocations) {
    const typeOutput = join(runDir, `answers-${type}.jsonl`);
    const evalResult = await runSubprocess(
      process.execPath,
      [
        '--import', './scripts/ts-loader.mjs',
        '--experimental-transform-types',
        RUN_ERB_EVAL_SCRIPT,
        '--type', type,
        '--limit', String(limit),
        // 审查 P1-#4 修正：模型不再硬编码——评测模型可经 config.evalOps.model（EVAL_OPS_MODEL 环境变量）覆盖，默认与历史基线同款
        '--model', config.evalOps?.model?.trim() || 'deepseek:deepseek-v4-flash',
        '--output', typeOutput,
      ],
      env,
      BENCH_SUBPROCESS_TIMEOUT_MS,
      `run-erb-eval(${type})`,
    );
    if (evalResult.code !== 0 || !existsSync(typeOutput)) {
      logger.error('评测子进程失败', {
        module: 'EvalOps',
        type,
        code: evalResult.code,
        stderr: evalResult.stderr.slice(-2000),
      });
      throw new Error(
        `run-erb-eval(${type}) 失败（exit=${evalResult.code}）: ${evalResult.stderr.slice(-500)}`,
      );
    }
    params.onProgress?.(`题型 ${type} 完成（${limit} 题）`);
  }

  // ---- Step 3: 合并各题型产物 ----
  let mergedRows = 0;
  for (const [type] of allocations) {
    const typeOutput = join(runDir, `answers-${type}.jsonl`);
    for (const line of readFileSync(typeOutput, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      appendFileSync(expAnswersPath, line + '\n', 'utf-8');
      mergedRows += 1;
    }
  }
  if (mergedRows === 0) {
    throw new Error('评测产物为空（各题型 answers.jsonl 均无有效行）');
  }
  params.onProgress?.(`评测完成，合并 ${mergedRows} 行 → ${expAnswersPath}`);

  // ---- Step 4: 基线子集抽取（按 question_id 配对） ----
  const baselineSubsetPath = join(runDir, 'baseline-subset.jsonl');
  const baselineRows = readFileSync(DEFAULT_BASELINE_PATH, 'utf-8')
    .split('\n')
    .filter((line) => line.trim());
  const expIds = new Set<string>();
  for (const line of readFileSync(expAnswersPath, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      expIds.add(String(JSON.parse(line).question_id));
    } catch {
      // 跳过 malformed 行
    }
  }
  const matched = baselineRows.filter((line) => {
    try {
      return expIds.has(String(JSON.parse(line).question_id));
    } catch {
      return false;
    }
  });
  writeFileSync(baselineSubsetPath, matched.join('\n') + (matched.length ? '\n' : ''), 'utf-8');
  if (matched.length < 5) {
    throw new Error(
      `基线配对题数不足（${matched.length}/${expIds.size}）：历史基线中找不到这些 question_id，回归对照不成立`,
    );
  }
  params.onProgress?.(`基线子集抽取完成（${matched.length} 题配对）`);

  // ---- Step 5: compare-retrieval-gate 子进程 ----
  params.onProgress?.('启动检索门闩对照...');
  const gateResult = await runSubprocess(
    process.execPath,
    [
      '--import', './scripts/ts-loader.mjs',
      '--experimental-transform-types',
      GATE_SCRIPT,
      '--baseline', baselineSubsetPath,
      '--exp', expAnswersPath,
      '--out-dir', runDir,
    ],
    env,
    GATE_SUBPROCESS_TIMEOUT_MS,
    'compare-retrieval-gate',
  );
  const gateDataPath = join(runDir, 'retrieval-gate-data.json');
  if (!existsSync(gateDataPath)) {
    throw new Error(
      `compare-retrieval-gate 未产出 gate-data（exit=${gateResult.code}）: ${gateResult.stderr.slice(-500)}`,
    );
  }

  // ---- Step 6: 解析 gate-data ----
  const gateData = JSON.parse(readFileSync(gateDataPath, 'utf-8')) as {
    pairing?: { paired?: number };
    verdict?: { decision?: string };
  };
  return {
    expAnswersPath,
    baselineSubsetPath,
    gateDataPath,
    pairedCount: gateData.pairing?.paired ?? 0,
    verdict: gateData.verdict?.decision ?? 'unknown',
  };
}

/**
 * 校验题型分配：分配的题型必须存在于题库，且分配数不得超过该题型题量。
 * 供 runner 前置校验（case_selector 的 LLM 输出可能幻觉出不存在的题型）。
 */
export function validateAllocation(plan: EvalCasePlan): string[] {
  const questionsPath = join(ERB_DATA_DIR_DEFAULT, 'questions.jsonl');
  if (!existsSync(questionsPath)) {
    return [`题库不存在: ${questionsPath}`];
  }
  const distribution = new Map<string, number>();
  for (const line of readFileSync(questionsPath, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { question_type?: string };
      const type = String(row.question_type ?? 'unknown');
      distribution.set(type, (distribution.get(type) ?? 0) + 1);
    } catch {
      // 跳过 malformed 行
    }
  }
  const issues: string[] = [];
  for (const [type, count] of Object.entries(plan.typeAllocation)) {
    const available = distribution.get(type);
    if (available === undefined) {
      issues.push(`题型 "${type}" 在题库中不存在（可用: ${[...distribution.keys()].join(', ')}）`);
    } else if (count > available) {
      issues.push(`题型 "${type}" 分配 ${count} 题超过题库存量 ${available}`);
    }
  }
  return issues;
}
