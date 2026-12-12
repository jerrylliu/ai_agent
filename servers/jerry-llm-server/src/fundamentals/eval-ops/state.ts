/**
 * fundamentals/eval-ops/state.ts
 *
 * 【状态层】评测运维 Agent 的图状态与 zod schema（方案第⑥项）。
 *
 * 设计要点（与 research-agent/state.ts 同约定）：
 *   - LLM 结构化输出一律 zod schema（withStructuredOutput），字段带中文 .describe()
 *   - 类型与 schema 同源（z.infer），禁止重复 interface
 *   - 本图是纯线性流水线（无 interrupt / 无并行 fan-out），所有通道都是
 *     替换语义（reducer (_, b) => b），不需要并发拼接
 */

import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';

// ==================== 上限保护（费用护栏，方案评审确认） ====================

/** 单次评测题数上限（约 ¥0.1~0.15/题，20 题 ≈ ¥2~3 封顶） */
export const MAX_EVAL_CASES = 20;

/** bench 子进程超时（毫秒）——run-erb-eval 20 题实测约 8~12 分钟，15 分钟留余量 */
export const BENCH_SUBPROCESS_TIMEOUT_MS = 15 * 60 * 1000;

/** gate 子进程超时（毫秒）——纯离线指标计算，秒级，5 分钟留余量 */
export const GATE_SUBPROCESS_TIMEOUT_MS = 5 * 60 * 1000;

// ==================== 类型 ====================

/** change_detector 产出的环境就绪报告 */
export interface EvalEnvReport {
  /** bench 前置条件是否全部满足（不满足则 runner 节点直接短路报错） */
  ready: boolean;
  /** 缺失项清单（ready=false 时非空，直接进 reporter 输出"无法执行"说明） */
  missing: string[];
  /** 当前检索相关配置快照（case_selector 的选题依据） */
  configSnapshot: Record<string, string | number | boolean>;
  /** 题库概况（题库路径 + 总题数 + 题型分布） */
  questionPool: string;
}

/** case_selector 产出的选题计划 */
export interface EvalCasePlan {
  /** 按题型抽取的数量分配（键 = ERB 题型，值 = 抽取题数） */
  typeAllocation: Record<string, number>;
  /** 总题数（≤ MAX_EVAL_CASES） */
  totalCases: number;
  /** 选题理由（一句话，进报告） */
  reason: string;
}

/** runner 产出的执行结果 */
export interface EvalRunResult {
  /** 实验组 answers.jsonl 路径 */
  expAnswersPath: string;
  /** 基线子集 answers.jsonl 路径（从基线库按 question_id 抽取） */
  baselineSubsetPath: string;
  /** retrieval-gate-data.json 路径（compare-retrieval-gate 产出） */
  gateDataPath: string;
  /** 配对成功题数（0 = 门闩拒绝判定，样本不足） */
  pairedCount: number;
  /** 门闩判定（pass/reject/inconclusive，语义见 compare-retrieval-gate.ts） */
  verdict: string;
}

// ==================== zod Schema（LLM 结构化输出） ====================

/**
 * case_selector 输出 schema。
 * 选题由"LLM 定分配 + 代码确定性抽样"两段完成：LLM 只决定题型配比和总量，
 * 具体抽哪些题由代码按 questions.jsonl 原序均匀抽样——保证可复现、
 * LLM 无法把成本推到上限之外。
 */
export const CaseSelectorOutputSchema = z.object({
  typeAllocation: z
    .record(z.string(), z.coerce.number().int().min(0).max(20))
    .describe(
      '按题型的抽取数量分配，键是题型名（如 basic / semantic），' +
        '值是该题型抽几题；各键之和不得超过总题数上限',
    ),
  totalCases: z.coerce
    .number()
    .int()
    .min(5)
    .max(20)
    .describe('总题数：回归评测默认 10~15 题，控制在 20 以内'),
  reason: z.string().max(300).describe('选题理由（一句话，写进评测报告）'),
});
export type CaseSelectorOutput = z.infer<typeof CaseSelectorOutputSchema>;

/** analyzer 归因输出 schema */
export const AnalyzerOutputSchema = z.object({
  /** 对门闩判定的人话解读（一句话结论） */
  verdictSummary: z.string().max(200),
  /** 退化指标清单（按 |delta| 降序，仅列退化的） */
  degradedMetrics: z
    .array(
      z.object({
        name: z.string().describe('指标名（如 Recall@3 / NDCG@5）'),
        delta: z.coerce.number().describe('变化量（负数 = 退化）'),
        baseline: z.coerce.number(),
        experiment: z.coerce.number(),
      }),
    )
    .max(10),
  /** 退化模式归因（分题型/分文档类型下钻后发现的规律，每条一句话） */
  patterns: z.array(z.string().max(200)).max(5),
  /** 归因假设（指向可能原因：检索配置/索引覆盖/题集分布等，不做自动修复） */
  hypotheses: z.array(z.string().max(200)).max(5),
  /** 风险等级（决定报告的建议力度） */
  riskLevel: z.enum(['low', 'medium', 'high']),
});
export type AnalyzerOutput = z.infer<typeof AnalyzerOutputSchema>;

// ==================== 图状态 ====================

/** 评测运维图状态（纯线性流水线，通道全部替换语义） */
export const EvalOpsState = Annotation.Root({
  /** 用户原始请求（如"跑一轮回归评测看看检索有没有退化"） */
  userRequest: Annotation<string>({
    reducer: (_, b) => b,
    default: () => '',
  }),
  /** 环境就绪报告（change_detector 写入） */
  envReport: Annotation<EvalEnvReport | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 选题计划（case_selector 写入） */
  casePlan: Annotation<EvalCasePlan | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** runner 执行结果（runner 写入；环境不 ready 时为 null 直接跳 reporter） */
  runResult: Annotation<EvalRunResult | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** gate-data 原始 JSON 字符串（runner 落盘内容透传，analyzer 输入） */
  gateDataJson: Annotation<string>({
    reducer: (_, b) => b ?? '',
    default: () => '',
  }),
  /** 归因结论（analyzer 写入） */
  attribution: Annotation<z.infer<typeof AnalyzerOutputSchema> | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 最终报告 markdown（reporter 写入） */
  reportMarkdown: Annotation<string>({
    reducer: (_, b) => b ?? '',
    default: () => '',
  }),
});

export type EvalOpsStateType = typeof EvalOpsState.State;
