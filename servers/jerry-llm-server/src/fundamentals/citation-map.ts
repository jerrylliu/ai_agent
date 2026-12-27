/**
 * citation-map 协议解析（plan 3.3，纯函数模块）
 *
 * 职责：从模型回答的原始文本中解析流末的 <citation-map> 结构化引用块，
 * 产出 quote 摘录映射与剥离协议块后的正文（cleanText）。
 *
 * 协议格式（plan 3.1，v1；引用协议 v2 增加 refId 字符串令牌；v3 逐次摘录）：
 *   <citation-map>
 *   {"v":3,"citations":[{"ref":"E8","quote":"...逐字摘录..."},{"ref":"E8","quote":"...另一次出现..."}]}
 *   </citation-map>
 *
 * v2 说明：`ref` 允许 refId 字符串（"E8" = 上下文 `[E8]` 令牌，与【文档 8】
 * 同号）；v1 的数字 ref 仍兼容解析（统一归一化为数字 8，下游解析链不变）。
 * v3 说明：一条 entry 对应正文中一次角标出现（同一 ref 可出现多条，按正文
 * 顺序一一对应各自 occurrence）；v1/v2 保持“同 ref 取首条”的旧语义。模型
 * 多次引用不同句子时，v3 才能真正逐次定位，不再让所有角标共享同一段摘录。
 *
 * 解析规则（含对抗防护）：
 * - 取最后一个完整块（正文冒充防护）：正文/检索内容泄漏可能出现同名块，
 *   模型被要求在末尾输出，最后的才是协议输出，其之前的同名块保留在正文中；
 * - 流式未闭合（只有开标记）→ 从开标记处截断到末尾（与 DSML 同策略）；
 *   此时正文保留（含半块），由调用方决定是否清洗——SSE 出口在流结束后才
 *   解析，半块只会出现在异常中断的回答里；
 * - JSON 解析失败 / schema 不符 / v 不匹配 → map = null，正文保留
 *   （宁可正文带残留标记走前端清洗，也不吞正文）；
 * - map 内 ref/quote 非法的 entry 单条丢弃（不牵连其他 entry）。
 */

import { z } from 'zod';
import { logger } from './logger.js';

/** 协议标记（正文剥离与提示词共用同一字面量） */
export const CITATION_MAP_OPEN_TAG = '<citation-map>';
export const CITATION_MAP_CLOSE_TAG = '</citation-map>';

/** 单条引用摘录 schema（ref 为正整数或 refId 字符串 E<数字>；quote 非空） */
const CitationMapEntrySchema = z.object({
  ref: z
    .union([
      z.number().int().min(1),
      z
        .string()
        .regex(/^E\d+$/i)
        .describe('refId 令牌（如 E8，对应正文 [E8]）'),
    ])
    .describe('对应正文 [E N] /【文档 N】的编号（数字或 refId 字符串）'),
  quote: z.string().min(1).describe('从对应 chunk 原文逐字摘录的片段'),
});

/**
 * citation-map 块内 JSON 的整体 schema（v3 主协议；兼容 v1/v2）。
 * citations 用 unknown[] 接收，entry 逐条用 CitationMapEntrySchema 校验：
 * 单条 entry 非法只丢弃该条，不牵连整块 map（对齐"单条丢弃"约定）。
 */
const CitationMapPayloadSchema = z.object({
  v: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  citations: z.array(z.unknown()),
});

export interface CitationMapEntry {
  ref: number;
  quote: string;
}

export type CitationMapVersion = 1 | 2 | 3;

export interface CitationMapParseResult {
  /**
   * 协议摘录映射：
   * - v3：正文每次角标出现对应一条，按正文顺序排列（同一 ref 可重复）；
   * - v1/v2：按 ref 去重，同一 ref 取首次出现（旧协议每 ref 仅一条）。
   * 块缺失/解析失败为 null（走兜底）。
   */
  map: CitationMapEntry[] | null;
  /** 成功解析时的协议版本；无协议块/解析失败为 null */
  version: CitationMapVersion | null;
  /** 剥除协议块（最后一个完整块）后的正文；无协议块时与输入相同 */
  cleanText: string;
  /**
   * 是否存在流式未闭合的开标记（只有 <citation-map> 没有闭标记）。
   * true 时 cleanText 仍含半块原文（截断策略不删原文），调用方可据此
   * 记日志/告警——SSE 正常结束不应出现此状态。
   */
  truncated: boolean;
}

/** citation-map 协议块切分结果（可见正文与原始协议块分离） */
export interface CitationMapBlockSplit {
  /** 剥除最后一个完整协议块（或截断半块）后的可见正文 */
  cleanText: string;
  /** 最后一个完整协议块原文（含开闭标签）；无完整块时为 null */
  block: string | null;
  /** 是否存在未闭合的开标记（流式截断） */
  truncated: boolean;
}

/**
 * 把回答原文切分为「可见正文」与「citation-map 协议块」。
 *
 * 用途一：输出自检等审核环节只应审用户可见正文，协议块是给引用解析器的
 * 元数据，不参与内容质检（否则会被误判为协议文本泄漏并触发重写，重写又
 * 会把协议块丢掉，导致全部引用退化为不可定位）。
 * 用途二：自检重写触发时保留原始协议块，重写完成后再交给引用解析器消费。
 *
 * @param rawAnswer 模型回答原始文本
 */
export function splitCitationMapBlock(rawAnswer: string): CitationMapBlockSplit {
  // 未闭合防护：尾部截断（不吞正文）。记下截断位置供 cleanText 计算，
  // 但协议解析只认完整块——半块里的 JSON 是流式残片，不可信
  const openIdx = rawAnswer.lastIndexOf(CITATION_MAP_OPEN_TAG);
  const closeIdx = rawAnswer.lastIndexOf(CITATION_MAP_CLOSE_TAG);
  const truncated = openIdx !== -1 && (closeIdx === -1 || closeIdx < openIdx);

  // 取最后一个完整块（正文冒充防护，plan 3.3）：无完整块时按截断/无块分支
  const lastCompleteClose = truncated ? -1 : closeIdx;
  if (lastCompleteClose === -1) {
    return {
      cleanText: truncated ? rawAnswer.slice(0, openIdx) : rawAnswer,
      block: null,
      truncated,
    };
  }

  const blockStart = rawAnswer.lastIndexOf(
    CITATION_MAP_OPEN_TAG,
    lastCompleteClose,
  );
  if (blockStart === -1) {
    // 闭标记存在但开标记缺失（畸形）：视为无协议块，正文原样保留
    return { cleanText: rawAnswer, block: null, truncated: false };
  }

  // 剥离正文：完整块整段删除（含标记）。块之前的冒充同名块保留在正文中
  // （正文是模型输出的一部分，删了会丢内容；定位解析只认末块，冒充块自然失效）
  return {
    cleanText:
      rawAnswer.slice(0, blockStart) +
      rawAnswer.slice(lastCompleteClose + CITATION_MAP_CLOSE_TAG.length),
    block: rawAnswer.slice(blockStart, lastCompleteClose + CITATION_MAP_CLOSE_TAG.length),
    truncated: false,
  };
}

/**
 * 解析回答原文中的 citation-map 协议块。
 *
 * @param rawAnswer 模型回答原始文本（流结束后的完整累积）
 */
export function extractCitationMap(rawAnswer: string): CitationMapParseResult {
  const { cleanText, block, truncated } =
    splitCitationMapBlock(rawAnswer);
  if (!block) {
    return { map: null, version: null, cleanText, truncated };
  }

  const jsonBody = block
    .slice(CITATION_MAP_OPEN_TAG.length, block.length - CITATION_MAP_CLOSE_TAG.length)
    .trim();

  // 解析末块 JSON；失败 → map=null + 正文保留（不吞正文，残留标记走前端清洗）
  let payloadUnknown: unknown;
  try {
    payloadUnknown = JSON.parse(jsonBody);
  } catch {
    logger.warn('citation-map JSON 解析失败，走兜底路径（正文已剥除协议块）', {
      module: 'CitationMap',
      bodyPreview: jsonBody.slice(0, 200),
    });
    return { map: null, version: null, cleanText, truncated: false };
  }

  const parsed = CitationMapPayloadSchema.safeParse(payloadUnknown);
  if (!parsed.success) {
    logger.warn('citation-map 结构不符合 v1/v2/v3 schema，走兜底路径', {
      module: 'CitationMap',
      issues: parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .slice(0, 10),
    });
    return { map: null, version: null, cleanText, truncated: false };
  }

  const version = parsed.data.v;
  const entries: CitationMapEntry[] = [];
  // v1/v2 旧语义：同 ref 取首条；v3 逐次语义：保留全部（同 ref 可多条）
  const seenRefs = new Set<number>();
  let dropped = 0;
  for (const rawEntry of parsed.data.citations) {
    const entryParsed = CitationMapEntrySchema.safeParse(rawEntry);
    if (!entryParsed.success) {
      dropped++;
      continue;
    }
    const entry = entryParsed.data;
    // v2/v3 refId "E8" → 8（E# 与【文档 #】同号）；v1 数字 ref 原样
    const ref =
      typeof entry.ref === 'number'
        ? entry.ref
        : Number.parseInt(entry.ref.slice(1), 10);
    if (!Number.isInteger(ref) || ref < 1) {
      dropped++;
      continue;
    }
    if (version !== 3 && seenRefs.has(ref)) {
      dropped++;
      continue;
    }
    seenRefs.add(ref);
    entries.push({ ref, quote: entry.quote });
  }
  if (dropped > 0) {
    logger.info(
      version === 3
        ? 'citation-map 含非法 entry（已逐条丢弃）'
        : 'citation-map 存在重复 ref（旧协议按首条为准）',
      {
        module: 'CitationMap',
        version,
        dropped,
      },
    );
  }

  return {
    map: entries.length > 0 ? entries : null,
    version: entries.length > 0 ? version : null,
    cleanText,
    truncated: false,
  };
}
