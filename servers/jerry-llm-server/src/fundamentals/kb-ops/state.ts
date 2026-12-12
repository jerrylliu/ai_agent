/**
 * fundamentals/kb-ops/state.ts
 *
 * 【状态层】知识库运维 Agent 的发现项模型 / 阈值常量 / 图状态（方案第⑧项）。
 *
 * 与 doc-qa（第⑦项）的分工：doc-qa 管单篇文档的质量缺陷（分块/图片/乱码），
 * kb-ops 管知识库全局基础设施健康（同步/孤块/重复/KG积压/链接/过期）。
 * 两者在 vector 一致性维度衔接：doc-qa 的 chunks_missing 在 kb-ops 升级为
 * 可自动修复项（reindex）。
 *
 * 巡检主链路零 LLM（规则判定）；仅 reporter 一次 LLM 总结（≈¥0.01）。
 */

import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';

// ==================== 阈值常量（判定规则的唯一真相源，测试与报告共用） ====================

/** 链接探活超时（毫秒）——巡检不是爬虫，超时即视为异常 */
export const LINK_TIMEOUT_MS = 10_000;
/** 链接探活并发上限（避免瞬间打爆目标站） */
export const LINK_MAX_CONCURRENCY = 5;
/** 文档过期线（天）：updatedAt 早于该值视为长期未更新（只报告不修复） */
export const STALE_DAYS = 180;
/** KG 抽取积压告警线：pending+processing 达到该值提示「全量提取未跑完或卡住」 */
export const KG_BACKLOG_WARN = 5;
/** KG 抽取失败堆积告警线 */
export const KG_FAILED_WARN = 3;
/** 已启用知识源同步失败告警线（近 N 小时内有失败记录） */
export const SYNC_RECENT_HOURS = 48;
/** 声明分块数与 Chroma 实际允许偏差比例（与 doc-qa CHUNK_COUNT_MISMATCH_RATIO 同值） */
export const VECTOR_MISMATCH_RATIO = 0.1;

// ==================== 发现项模型 ====================

export type KbDimension =
  | 'sync'
  | 'orphan'
  | 'duplicate'
  | 'kg'
  | 'link'
  | 'stale'
  | 'vector';
export type KbSeverity = 'critical' | 'warning' | 'info';

/**
 * 白名单自动修复动作（方案确认：仅 3 项低风险动作可自动执行，
 * 第⑧项实战后追加第 4 项 sync_reset_retry——复位卡死状态再重试同步）。
 * - sync_retry：触发知识源同步（现成 syncSource，幂等只读上游）
 * - sync_reset_retry：先复位 syncing 卡死状态（resetSyncStatus 仅在 SYNCING 时生效，
 *   幂等安全）再触发同步——针对"同步进程中断后永久卡死"（本地服务中途关停的常见后遗症）
 * - orphan_cleanup：清理孤岛向量（现成 cleanOrphanVectors，只删无主块）
 * - reindex_missing：重建缺失分块（实战验证过的 enqueueFullReindex 路径）
 * 其余发现（重复归档/KG重试/失效链接/过期文档）一律只报告，决定权在人工。
 */
export type KbFixAction = 'sync_retry' | 'sync_reset_retry' | 'orphan_cleanup' | 'reindex_missing';

/** 单条巡检发现项（确定性判定产出，全 JSON 可序列化） */
export interface KbOpsFinding {
  dimension: KbDimension;
  /** 缺陷代码（报告/修复按 code 索引，如 sync_failed） */
  code: string;
  severity: KbSeverity;
  message: string;
  /** 证据定位（源 id / 文档 id / 统计数字） */
  evidence?: string;
  /** 非空表示在自动修复白名单内，fixer 会执行 */
  fixAction?: KbFixAction;
  /** 修复目标（源 id / 修复批次说明），fixAction 执行时消费 */
  fixTarget?: string;
}

// ==================== 采集数据包 ====================

/** 知识源概况（sync / link 维度共用） */
export interface KbSourceInfo {
  id: number;
  name: string;
  type: 'web' | 'feishu';
  enabled: boolean;
  lastSyncStatus: 'idle' | 'syncing' | 'success' | 'failed';
  lastSyncAt: string | null;
  lastSyncError: string | null;
  /** web 源的探活目标（config.startUrl || config.url，feishu 源为空） */
  startUrl: string | null;
}

/** 链路探活结果 */
export interface KbLinkProbe {
  sourceId: number;
  url: string;
  ok: boolean;
  /** HTTP 状态码或错误消息 */
  detail: string;
  latencyMs: number;
}

/** 孤儿向量统计（采集阶段只计数不删除，删除在 fixer） */
export interface KbOrphanStats {
  /** Chroma 全库向量数（探活失败为 -1，表示向量库不可达） */
  totalVectors: number;
  /** MySQL 有效（ACTIVE）versionId 数 */
  validVersionCount: number;
  /** 孤儿向量数（有 versionId 但不在有效集合） */
  orphanCount: number;
  /** 孤儿向量所属的 versionId（去重，供证据展示） */
  orphanVersionIds: string[];
}

/** 版本分块计数失配（chunks_missing，与 doc-qa 语义一致） */
export interface KbVectorMismatch {
  documentId: number;
  versionId: number;
  documentTitle: string;
  declared: number;
  actual: number;
}

/** KG 抽取队列统计 */
export interface KbKgStats {
  pending: number;
  processing: number;
  failed: number;
  /** 最老一条未完成 op 的滞留天数（无未完成项为 0） */
  oldestPendingAgeDays: number;
}

/** kb-ops 采集数据包（六维 + vector 一致性，全只读） */
export interface KbOpsCollected {
  sources: KbSourceInfo[];
  linkProbes: KbLinkProbe[];
  orphan: KbOrphanStats;
  /** 重复文档组（contentHash 相同且非空，count ≥2） */
  duplicateGroups: Array<{ contentHash: string; count: number; docIds: number[] }>;
  kg: KbKgStats;
  /** 过期文档（updatedAt 早于 STALE_DAYS 天，只报告）。列表封顶 200 篇供摘录 */
  staleDocs: Array<{ documentId: number; title: string; ageDays: number }>;
  /** 过期文档精确总数（审查 P2 修复：列表封顶后报告口径仍用真实总数；旧数据无此字段时回退 list.length） */
  staleDocsTotal?: number;
  vectorMismatches: KbVectorMismatch[];
  /** 向量库是否可达（不可达时 orphan/mismatch 维度降级跳过） */
  chromaReachable: boolean;
}

// ==================== zod Schema（reporter LLM 结构化输出） ====================

/** reporter 健康总结输出 schema */
export const KbOpsReportSummarySchema = z.object({
  summary: z.string().max(300).describe('知识库整体健康度评价（一句话，点出最严重的问题）'),
  priorities: z
    .array(
      z.object({
        code: z.string().describe('对应的发现项 code'),
        reason: z.string().max(150).describe('为什么建议优先处理（影响什么）'),
      }),
    )
    .max(5)
    .describe('建议人工优先处理的发现项（按影响排序；已自动修复的不列入）'),
  healthVerdict: z
    .enum(['healthy', 'needs_attention', 'degraded'])
    .describe('healthy=无需处理；needs_attention=有非紧急问题需跟进；degraded=存在影响检索可用性的问题'),
});
export type KbOpsReportSummary = z.infer<typeof KbOpsReportSummarySchema>;

// ==================== 修复执行结果 ====================

/** fixer 单条修复执行结果 */
export interface KbFixResult {
  fixAction: KbFixAction;
  target: string;
  success: boolean;
  detail: string;
}

// ==================== 图状态 ====================

/**
 * 运维图状态（线性流水线：collector → assessor → fixer → reporter）。
 * findings 用拼接 reducer（assessor 一次写入；预留与 doc-qa 同款扩展）。
 */
export const KbOpsState = Annotation.Root({
  /** 触发来源描述（聊天请求原文 / "cli"） */
  trigger: Annotation<string>({
    reducer: (_, b) => b,
    default: () => '',
  }),
  /** 是否执行白名单自动修复（CLI 默认 false 只报告；聊天入口默认 true） */
  autoFix: Annotation<boolean>({
    reducer: (_, b) => b,
    default: () => false,
  }),
  /** collector 采集的数据包 */
  collected: Annotation<KbOpsCollected | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 发现项清单（assessor 写入） */
  findings: Annotation<KbOpsFinding[]>({
    reducer: (a, b) => [...(a ?? []), ...(b ?? [])],
    default: () => [],
  }),
  /** 修复执行结果（fixer 写入） */
  fixResults: Annotation<KbFixResult[]>({
    reducer: (_, b) => b ?? [],
    default: () => [],
  }),
  /** LLM 健康总结（reporter 写入） */
  reportSummary: Annotation<KbOpsReportSummary | null>({
    reducer: (_, b) => b ?? null,
    default: () => null,
  }),
  /** 最终运维报告 markdown（reporter 写入，代码拼装零 LLM） */
  reportMarkdown: Annotation<string>({
    reducer: (_, b) => b,
    default: () => '',
  }),
});

export type KbOpsStateType = typeof KbOpsState.State;
