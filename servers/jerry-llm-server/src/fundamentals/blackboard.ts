/**
 * fundamentals/blackboard.ts
 *
 * 【共享工作区（Blackboard）】多轮多 Agent 编排的共享状态协议（P3）。
 *
 * 为什么需要：多轮编排里 planner / specialist / reflection 是不同节点、不同 LLM
 * 调用，彼此只能通过显式状态通道通信。如果每轮都把所有中间产物塞进图状态：
 *   - 上下文迅速膨胀（LangGraph 每步都会序列化整个 state）
 *   - 后续节点无法选择性读取，只能全量看到，推理噪声大
 * Blackboard 把中间产物落到一个"带类型、带来源、可检索、有容量上限"的共享区：
 *   - 写入方 append（decision / finding / evidence / artifact / critique / summary）
 *   - 消费方按 kind / agentId / limit 读取，或渲染成预算受控的 prompt 摘要
 *
 * 【存储后端】
 *   - Redis List：`blackboard:{runId}`，RPUSH 追加，LTRIM 保留最新 N 条，
 *     EXPIRE 30 分钟（对齐一次编排的生命周期），多副本共享
 *   - Redis 不可用 / 写失败：降级进程内 Map（单副本语义不变）
 *   - 读优先 Redis；Redis 读失败再回落本地镜像
 *
 * 【容量防线（防止一次编排把 Redis / 上下文打爆）】
 *   - 单条正文 ≤ 8000 字符（超出截断并标记）
 *   - 每个 run 最多 200 条（LTRIM，保留最新）
 *   - 渲染给 LLM 的摘要总预算 ≤ 12000 字符，从最新往前取
 *
 * 【协议约定】
 *   - runId 由编排入口生成（`orch_<ts>_<rand>`），贯穿整次编排；
 *     不与会话级长期记忆混用，编排结束后调用 clearBlackboard 释放
 *   - metadata 只放可 JSON 序列化的轻量字段（documentId / url / score / stepId 等），
 *     禁止塞入大对象或二进制
 */

import { randomBytes } from 'crypto';
import { z } from 'zod';
import { logger } from './logger.js';
import { getRedis, isRedisReady } from './redis-client.js';

// ==================== 常量 ====================

/** 单条正文上限（字符）：超出截断，避免单个产物挤占整个预算 */
export const BLACKBOARD_MAX_CONTENT_CHARS = 8000;
/** 单 run 最多保留条数：LTRIM 保留最新，旧条目自动淘汰 */
export const BLACKBOARD_MAX_ENTRIES = 200;
/** 渲染给 LLM 的摘要总预算（字符） */
export const BLACKBOARD_PROMPT_BUDGET = 12000;
/** 编排生命周期：30 分钟（覆盖多轮 + 人工确认等待） */
const BLACKBOARD_TTL_SECONDS = 30 * 60;

// ==================== Schema ====================

/** 条目类型：覆盖一次编排里的决策、发现、证据、产物、批判意见、阶段总结 */
const BlackboardKindSchema = z.enum([
  'decision',
  'finding',
  'evidence',
  'artifact',
  'critique',
  'summary',
]);
export type BlackboardKind = z.infer<typeof BlackboardKindSchema>;

const BlackboardEntrySchema = z.object({
  id: z.string().min(1),
  /** 写入方 Agent id（general / research / doc-qa / kb-ops / eval-ops / planner / reflection） */
  agentId: z.string().min(1).max(64),
  kind: BlackboardKindSchema,
  title: z.string().min(1).max(200),
  content: z.string().max(BLACKBOARD_MAX_CONTENT_CHARS),
  /** 可选的结构化线索（documentId / url / score / stepId 等轻量字段） */
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** 编排轮次（从 0 开始；单 Agent 场景固定 0） */
  round: z.number().int().min(0),
  createdAt: z.number(),
});
export type BlackboardEntry = z.infer<typeof BlackboardEntrySchema>;

/** 写入入参（id / createdAt / 截断由本模块统一补齐） */
export interface AppendBlackboardEntryInput {
  agentId: string;
  kind: BlackboardKind;
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
  round?: number;
}

export interface ReadBlackboardOptions {
  /** 只取最新 N 条（返回仍按从旧到新排序） */
  limit?: number;
  kind?: BlackboardKind;
  agentId?: string;
}

export interface BlackboardSnapshot {
  runId: string;
  entries: BlackboardEntry[];
  countByKind: Record<string, number>;
  totalChars: number;
}

/** 编排层可捕获的业务异常（入参非法等编程错误） */
export class BlackboardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlackboardError';
  }
}

// ==================== 降级存储（进程内） ====================

interface MemoryBoard {
  entries: BlackboardEntry[];
  expiresAt: number;
}

const memoryBoards = new Map<string, MemoryBoard>();

function getMemoryBoard(runId: string): MemoryBoard {
  const now = Date.now();
  const board = memoryBoards.get(runId);
  if (board && board.expiresAt > now) return board;
  if (board) memoryBoards.delete(runId);
  const fresh: MemoryBoard = {
    entries: [],
    expiresAt: now + BLACKBOARD_TTL_SECONDS * 1000,
  };
  memoryBoards.set(runId, fresh);
  return fresh;
}

function memoryAppend(runId: string, entry: BlackboardEntry): void {
  const board = getMemoryBoard(runId);
  board.entries.push(entry);
  if (board.entries.length > BLACKBOARD_MAX_ENTRIES) {
    board.entries.splice(0, board.entries.length - BLACKBOARD_MAX_ENTRIES);
  }
  board.expiresAt = Date.now() + BLACKBOARD_TTL_SECONDS * 1000;
}

// ==================== 写入 ====================

/**
 * 追加一条共享记录。
 * 内容超长自动截断；Redis 写失败自动降级进程内，保证编排不因共享区故障中断。
 */
export async function appendBlackboardEntry(
  runId: string,
  input: AppendBlackboardEntryInput,
): Promise<BlackboardEntry> {
  if (!runId.trim()) throw new BlackboardError('runId 不能为空');

  const content = truncate(
    input.content,
    BLACKBOARD_MAX_CONTENT_CHARS,
    '\n…（内容超长已截断）',
  );
  const parsed = BlackboardEntrySchema.safeParse({
    id: randomBytes(6).toString('hex'),
    agentId: input.agentId,
    kind: input.kind,
    title: input.title,
    content,
    metadata: input.metadata,
    round: input.round ?? 0,
    createdAt: Date.now(),
  });
  if (!parsed.success) {
    // 编程错误（如非法 kind / 空标题）直接抛出，避免脏数据进入共享区
    throw new BlackboardError(
      `共享工作区记录非法: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const entry = parsed.data;

  const redis = getRedis();
  if (redis && isRedisReady()) {
    try {
      const key = blackboardKey(runId);
      await redis.rpush(key, JSON.stringify(entry));
      // 保留最新 MAX_ENTRIES 条 + 刷新 TTL（两次调用都是 O(1) 量级）
      await redis.ltrim(key, -BLACKBOARD_MAX_ENTRIES, -1);
      await redis.expire(key, BLACKBOARD_TTL_SECONDS);
      return entry;
    } catch (err) {
      logger.warn('Blackboard: Redis 写入失败，降级进程内存储', {
        module: 'Blackboard',
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  memoryAppend(runId, entry);
  return entry;
}

// ==================== 读取 ====================

/** 读取共享记录（从旧到新；可按 kind / agentId / 最新 N 条过滤） */
export async function getBlackboardEntries(
  runId: string,
  options: ReadBlackboardOptions = {},
): Promise<BlackboardEntry[]> {
  const entries = await readAll(runId);
  let filtered = entries;
  if (options.kind) {
    filtered = filtered.filter((e) => e.kind === options.kind);
  }
  if (options.agentId) {
    filtered = filtered.filter((e) => e.agentId === options.agentId);
  }
  if (options.limit && options.limit > 0) {
    filtered = filtered.slice(-options.limit);
  }
  return filtered;
}

/** 快照：条目 + 分类计数 + 总字符数（P4 可视化 / 调试接口直接消费） */
export async function getBlackboardSnapshot(
  runId: string,
): Promise<BlackboardSnapshot> {
  const entries = await readAll(runId);
  const countByKind: Record<string, number> = {};
  let totalChars = 0;
  for (const entry of entries) {
    countByKind[entry.kind] = (countByKind[entry.kind] ?? 0) + 1;
    totalChars += entry.content.length;
  }
  return { runId, entries, countByKind, totalChars };
}

/** 清空共享区（编排结束时调用，避免 Redis 里留下无主数据） */
export async function clearBlackboard(runId: string): Promise<void> {
  memoryBoards.delete(runId);
  const redis = getRedis();
  if (!redis || !isRedisReady()) return;
  try {
    await redis.del(blackboardKey(runId));
  } catch (err) {
    logger.warn('Blackboard: 清理失败（将随 TTL 过期）', {
      module: 'Blackboard',
      runId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ==================== Prompt 渲染 ====================

/**
 * 把共享区渲染为预算受控的 prompt 摘要。
 * 从最新记录往回取，装满预算为止——多轮场景下最新结论优先级最高；
 * 预算不足时宁可省略早期记录，也不截断到半句话导致模型误读。
 *
 * @returns 空字符串表示无记录（调用方可直接拼接，无需判空）
 */
export function renderBlackboardForPrompt(
  entries: BlackboardEntry[],
  budget = BLACKBOARD_PROMPT_BUDGET,
): string {
  if (entries.length === 0) return '';

  const header = `【共享工作区 Blackboard】共 ${entries.length} 条记录（按时间从旧到新）`;
  const picked: string[] = [];
  let used = header.length;

  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const block = [
      `#${i + 1} [${e.agentId}/${e.kind}] 第 ${e.round} 轮 · ${e.title}`,
      truncate(e.content, 1200, '…'),
    ].join('\n');
    if (used + block.length > budget) break;
    picked.unshift(block);
    used += block.length + 2;
  }

  if (picked.length === 0) {
    return `${header}\n（记录均超出预算，已省略）`;
  }
  if (picked.length < entries.length) {
    return `${header}\n（已省略较早的 ${entries.length - picked.length} 条）\n\n${picked.join('\n\n')}`;
  }
  return `${header}\n\n${picked.join('\n\n')}`;
}

// ==================== 内部实现 ====================

function blackboardKey(runId: string): string {
  return `blackboard:${runId}`;
}

/** 读全量：Redis 优先，失败回落进程内镜像 */
async function readAll(runId: string): Promise<BlackboardEntry[]> {
  const redis = getRedis();
  if (redis && isRedisReady()) {
    try {
      const raw = await redis.lrange(blackboardKey(runId), 0, -1);
      return parseEntries(raw, runId);
    } catch (err) {
      logger.warn('Blackboard: Redis 读取失败，回落进程内镜像', {
        module: 'Blackboard',
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return [...getMemoryBoard(runId).entries];
}

/** 逐条 zod 校验：历史脏数据 / 版本不兼容条目直接丢弃，不阻塞整次编排 */
function parseEntries(raw: string[], runId: string): BlackboardEntry[] {
  const entries: BlackboardEntry[] = [];
  let invalid = 0;
  for (const item of raw) {
    try {
      const parsed = BlackboardEntrySchema.safeParse(JSON.parse(item));
      if (parsed.success) entries.push(parsed.data);
      else invalid++;
    } catch {
      invalid++;
    }
  }
  if (invalid > 0) {
    logger.warn('Blackboard: 丢弃非法条目', {
      module: 'Blackboard',
      runId,
      invalid,
      total: raw.length,
    });
  }
  return entries;
}

/** 按字符数截断（避免按字节切坏中文） */
function truncate(text: string, maxChars: number, suffix: string): string {
  if (text.length <= maxChars) return text;
  const keep = Math.max(0, maxChars - suffix.length);
  return text.slice(0, keep) + suffix;
}
