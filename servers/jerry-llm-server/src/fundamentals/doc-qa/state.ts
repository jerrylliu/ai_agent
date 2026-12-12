/**
 * fundamentals/doc-qa/state.ts
 *
 * 【状态层】文档入库质检 Agent 的图状态 / 缺陷模型 / 阈值常量（方案第⑦项）。
 *
 * 与 document-scan（注入扫描安全门禁）正交：本模块管"质量缺陷"（结构/内容/媒体），
 * 不碰 prompt injection。检测项绝大多数是确定性规则（零 LLM），仅 advisor 一次 LLM 调用
 * 生成修复建议（≈¥0.01/篇）。
 */

import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';

// ==================== 阈值常量（检出规则的唯一真相源，测试与报告共用） ====================

/** 空块字符数下限（低于此值视为空块） */
export const EMPTY_CHUNK_CHARS = 10;
/** 过小块（低于此值信息量不足） */
export const TOO_SMALL_CHARS = 30;
/** 过大块（超过此值检索粒度过粗） */
export const TOO_LARGE_CHARS = 3000;
/** 过大块占比告警阈值 */
export const TOO_LARGE_RATIO = 0.2;
/** 过小块占比升级阈值（超过该比例的块过小 → warning，否则 info；审查修正：与 TOO_LARGE_RATIO 解耦） */
export const TOO_SMALL_RATIO = 0.2;
/** 重复块占比告警阈值 */
export const DUPLICATE_RATIO = 0.05;
/** 乱码率告警 / 阻断阈值 */
export const GARBLED_WARN_RATIO = 0.05;
export const GARBLED_CRITICAL_RATIO = 0.2;
/** 页眉页脚残留：同一短行出现在超过该比例的块中视为残留 */
export const HEADER_RESIDUE_RATIO = 0.3;
export const HEADER_RESIDUE_MIN_HITS = 3;
/** 声明分块数与实际数的允许偏差比例 */
export const CHUNK_COUNT_MISMATCH_RATIO = 0.1;
/** 标题层级跳级（h1→h3）视为断裂 */
export const HEADING_LEVEL_JUMP = 1;

// ==================== 缺陷模型 ====================

export type QaChecker = 'structure' | 'content' | 'media';
export type QaSeverity = 'critical' | 'warning' | 'info';

/** 单条质检发现项（确定性检查产出，全 JSON 可序列化） */
export interface QaIssue {
  checker: QaChecker;
  /** 缺陷代码（advisor/报告/未来自动修复按 code 索引，如 empty_chunk） */
  code: string;
  severity: QaSeverity;
  message: string;
  /** 证据定位（chunk 序号 / 图片 id / 统计数字） */
  evidence?: string;
}

/** collector 采集的质检数据包（DB + Chroma，纯读） */
export interface DocQaCollected {
  documentId: number;
  title: string;
  /** 文档行是否存在（不存在 = critical 直接出报告） */
  found: boolean;
  /** ACTIVE 版本状态（parsingStatus 不是 success 也照常质检，报告里说明） */
  parsingStatus?: string;
  /** 声明分块数（DocumentVersion.chunkCount，0 = 无声明） */
  declaredChunkCount: number;
  /** Chroma 实际分块数 */
  actualChunkCount: number;
  /**
   * Chroma 是否可达（false = 环境降级，分块类检查跳过并在报告注明；
   * true 但 actualChunkCount=0 且声明 >0 = 分块缺失，文档不可检索的 critical 缺陷）
   */
  chromaReachable: boolean;
  /** 分块文本数组（供 content/structure 检查） */
  chunkTexts: string[];
  /** 图片统计（image_description 表聚合 + documents 行对照） */
  imageStats: {
    total: number;
    processed: number;
    failed: number;
    pendingOrProcessing: number;
    skipped: number;
    noDescription: number;
    fallbackLayer4: number;
  };
}

/** scorer 产出的汇总评分 */
export interface QaScore {
  /** 0~100，critical -15 / warning -5 / info -1，下限 0 */
  score: number;
  /** pass / pass_with_warnings / critical_need_fix */
  verdict: 'pass' | 'pass_with_warnings' | 'critical_need_fix';
  /** 统计口径（报告表格用） */
  counts: { critical: number; warning: number; info: number };
}

// ==================== zod Schema（advisor LLM 结构化输出） ====================

/** advisor 修复建议输出 schema */
export const QaAdvisorOutputSchema = z.object({
  summary: z.string().max(300).describe('整体质量评价（一句话，含最严重的问题）'),
  fixes: z
    .array(
      z.object({
        code: z.string().describe('对应的缺陷代码（与 issues 中的 code 一致）'),
        action: z.string().max(200).describe('建议的修复动作（具体可执行，一句话）'),
        risk: z
          .enum(['low', 'manual_only'])
          .describe('low=可自动化修复；manual_only=必须人工处理'),
      }),
    )
    .max(10)
    .describe('修复建议清单（按严重度排序，critical 问题必须有对应建议）'),
  verdict: z
    .enum(['pass', 'conditional_pass', 'block_recommended'])
    .describe(
      '最终判定：pass=可放行；conditional_pass=可放行但需跟进修复；' +
        'block_recommended=建议阻断发布（critical 缺陷影响检索可用性时才选）',
    ),
});
export type QaAdvisorOutput = z.infer<typeof QaAdvisorOutputSchema>;

// ==================== 图状态 ====================

/**
 * 质检图状态。
 * issues 通道是拼接 reducer：collector / 三个并行 checker 各自追加发现项，
 * LangGraph 在 Send 分支汇合时自动拼接（map-reduce 模式，与 research 图一致）。
 */
export const DocQaState = Annotation.Root({
  /** 触发来源描述（聊天请求原文 / "publish_hook:文档ID" / "cli"） */
  trigger: Annotation<string>({
    reducer: (_, b) => b,
    default: () => '',
  }),
  /** 目标文档 ID */
  documentId: Annotation<number>({
    reducer: (_, b) => b,
    default: () => 0,
  }),
  /** collector 采集的数据包 */
  collected: Annotation<DocQaCollected | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 发现项清单（collector + 三 checker 拼接） */
  issues: Annotation<QaIssue[]>({
    reducer: (a, b) => [...(a ?? []), ...(b ?? [])],
    default: () => [],
  }),
  /** 汇总评分（scorer 写入） */
  score: Annotation<QaScore | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** advisor 修复建议（LLM 写入） */
  advisor: Annotation<QaAdvisorOutput | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 最终质检报告 markdown（reporter 环节写入，代码拼装零 LLM） */
  reportMarkdown: Annotation<string>({
    reducer: (_, b) => b,
    default: () => '',
  }),
});

export type DocQaStateType = typeof DocQaState.State;
