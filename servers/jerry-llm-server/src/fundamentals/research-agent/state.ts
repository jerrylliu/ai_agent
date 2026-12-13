/**
 * fundamentals/research-agent/state.ts
 *
 * 【状态层】深度研究 Agent 的图状态与 zod schema（方案第⑤项）。
 *
 * 设计要点（多agent.md §0.3 通用约定）：
 *   - LLM 结构化输出一律 zod schema（withStructuredOutput），字段带中文 .describe()
 *   - 类型与 schema 同源（z.infer），禁止重复 interface
 *   - 并行写入的通道（evidence）必须带 reducer，Send 多实例并发写才能正确聚合
 *
 * 【通道语义】
 *   evidence（累加）：searcher 各并行实例各自写入原始证据，reducer 拼接。
 *   mergedEvidence（替换）：merger 归并去重后重写整个列表——fact_checker /
 *   writer / 引用编号都以它为准。为什么分开两个通道：若 merger 也写 evidence，
 *   reducer 会把归并结果再拼接一遍造成重复；"原始流水"与"归并快照"必须分离。
 */

import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';

// ==================== 上限保护（路线图硬性约束） ====================

/** 研究计划子问题上限（超出截断，防止 planner 贪多导致检索成本失控） */
export const MAX_PLAN_STEPS = 6;

/** 单个子问题的证据条数上限 */
export const MAX_EVIDENCE_PER_STEP = 8;

/** 归并后证据总量上限（6 步 × 8 条 = 48 原始，去重后仍需截断保护 writer 上下文）。
 * 20 = SSE CitationsEventSchema 的数组上限，保证 writer 引用编号、citations 事件、
 * UsageData 落库三方严格一致（超 20 会导致 citations 事件被 zod 出口拦截、引用悬空） */
export const MAX_MERGED_EVIDENCE = 20;

/** 事实核查补检索轮次上限（路线图：补检索轮次 ≤ 2） */
export const MAX_FACT_CHECK_RETRIES = 2;

// ==================== 类型 ====================

/** 研究计划步骤（planner 产出 / fact-checker 补检索复用同一形状） */
export interface ResearchPlanStep {
  /** 子问题（具体、可检索的一句话） */
  question: string;
  /** 检索来源：kb=知识库 / web=联网 / both=两路都查 */
  source: 'kb' | 'web' | 'both';
}

/** 检索证据（searcher 产出 / merger 归并 / writer 引用的统一形状） */
export interface ResearchEvidence {
  /** 来源：kb=知识库文档 / web=联网网页 */
  source: 'kb' | 'web';
  /** 标题（文档标题或网页 title） */
  title: string;
  /** 内容片段 */
  snippet: string;
  /** 知识库文档 id（kb 来源时存在，引用落库/前端角标依赖） */
  documentId?: string;
  /** 网页 URL（web 来源时存在） */
  url?: string;
  /** 相关性分数（kb 检索返回，排序用） */
  score?: number;
}

/** 带引用编号的证据（merger 产出，编号与最终 citations 一一对应） */
export type NumberedEvidence = ResearchEvidence & { ref: number };

/** 事实核查结论 */
export interface ResearchFactCheck {
  /** 证据是否足以回答全部子问题 */
  passed: boolean;
  /** 证据缺口对应的补充检索步骤（passed=true 时为空） */
  missingSteps: ResearchPlanStep[];
  /** 判定理由（一句话，日志与调试用） */
  reason: string;
}

/** 引用条目（SSE citations 事件 / UsageData 落库共用形状） */
export interface ResearchCitation {
  ref: number;
  /** kb 用文档 id；web 用 url 兜底（citations 出口契约要求非空，空串会丢弃整批引用） */
  documentId: string;
  title: string;
  snippet: string;
  /** web 来源时存在 */
  url?: string;
  source: 'kb' | 'web';
}

// ==================== zod Schema（LLM 结构化输出） ====================

/**
 * planner 输出 schema。
 * describe 文案即 LLM 的字段说明，直接影响拆解质量，必须写清中文边界。
 */
export const PlannerOutputSchema = z.object({
  steps: z
    .array(
      z.object({
        question: z
          .string()
          .min(1)
          .max(200)
          .describe('子问题：具体、可直接用于检索的一句话，不要泛化'),
        source: z
          .enum(['kb', 'web', 'both'])
          .describe(
            '检索来源：kb=领域知识查知识库；web=时效性/外部信息查联网；' +
              '不确定或两边都可能有就用 both',
          ),
      }),
    )
    .max(6)
    .describe(
      '研究子问题列表：把用户的研究问题拆成 3~6 个互不重叠、合起来覆盖全局的子问题，' +
        '按信息依赖顺序排列',
    ),
});
export type PlannerOutput = z.infer<typeof PlannerOutputSchema>;

/** fact_checker 输出 schema */
export const FactCheckerOutputSchema = z.object({
  passed: z
    .boolean()
    .describe('证据是否足以回答全部子问题（足以支撑报告则 true）'),
  missingQuestions: z
    .array(z.string().min(1).max(200))
    .max(3)
    .describe(
      '证据缺口的补充检索问题（最多 3 条；passed=true 时必须为空数组）',
    ),
  reason: z.string().max(300).describe('判定理由（一句话）'),
});
export type FactCheckerOutput = z.infer<typeof FactCheckerOutputSchema>;

// ==================== 图状态 ====================

/**
 * 深度研究图状态。
 * 注意 evidence 的 reducer 必须是拼接：Send 并行实例并发写同一通道，
 * 默认的"后写覆盖"会丢掉其他实例的证据。
 */
export const ResearchState = Annotation.Root({
  /** 用户原始研究问题 */
  question: Annotation<string>,
  /** 研究计划（planner 写入，confirm/resume 后不变） */
  plan: Annotation<ResearchPlanStep[]>({
    reducer: (_, b) => b,
    default: () => [],
  }),
  /** 用户是否拒绝确认计划（confirm 节点写入，决定走取消分支） */
  cancelled: Annotation<boolean>({
    reducer: (_, b) => b,
    default: () => false,
  }),
  /** 原始证据流水（searcher 并发写入，reducer 拼接） */
  evidence: Annotation<ResearchEvidence[]>({
    reducer: (a, b) => [...a, ...b],
    default: () => [],
  }),
  /** 归并去重后的编号证据快照（merger 写入，替换语义） */
  mergedEvidence: Annotation<NumberedEvidence[]>({
    reducer: (_, b) => b,
    default: () => [],
  }),
  /** 事实核查结论（fact_checker 写入，替换语义） */
  factCheck: Annotation<ResearchFactCheck | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 事实核查已执行轮数（判定是否还能补检索：≤ MAX_FACT_CHECK_RETRIES 才回环） */
  retryCount: Annotation<number>({
    // 多实例并发时取最大值，防止回环轮次被并发写覆盖变小
    reducer: (a, b) => Math.max(a, b),
    default: () => 0,
  }),
  /** 最终研究报告 markdown（writer 写入） */
  reportMarkdown: Annotation<string>({
    reducer: (_, b) => b ?? '',
    default: () => '',
  }),
});

export type ResearchStateType = typeof ResearchState.State;
