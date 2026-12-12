/**
 * fundamentals/research-agent/pending-registry.ts
 *
 * 【分布式确认总线（多副本演进 P1-3）】研究图计划确认的跨副本协作。
 *
 * 背景：interrupt 挂起时，SSE 连接与确认 Promise 都在「发起研究的副本」内存中。
 * Nginx 把确认 POST 路由到另一副本时，旧实现直接返回"研究已失效"——即使研究
 * 本身还活着。本模块解决的就是这个路由不确定性问题：
 *
 *   1. 挂起时把轻量元数据写入 Redis（threadId / userId / ownerId / 计划摘要），
 *      TTL 略大于 runner 的 10 分钟确认窗口
 *   2. 确认请求落到非 owner 副本时，通过 Pub/Sub 把 {threadId, confirmed}
 *      广播给 owner；owner 收到后 resolve 本地 Promise，续跑输出仍走原始 SSE
 *   3. 确认完成 / 超时 / 客户端断连 / 服务重启后清理 Redis 元数据
 *
 * 【边界与取舍】
 *   - SSE 连接本身无法迁移，所以真正的续跑必须在 owner 副本上执行；
 *     Pub/Sub 只负责"把确认意图送到 owner"
 *   - 元数据只存可序列化字段（不下发完整计划正文，避免 Redis 大 value）
 *   - Redis 未启用 / 不可用：本模块全部静默降级，行为回到单副本进程内确认
 *   - 频道不使用 keyPrefix（ioredis 只给 key 加前缀，不处理 publish 频道）
 */

import { hostname } from 'os';
import type Redis from 'ioredis';
import { z } from 'zod';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { getRedis, isRedisReady } from '../redis-client.js';

/** 确认频道名（全局唯一，不经过 keyPrefix） */
const CONFIRM_CHANNEL = 'jerry:research:confirm';

/**
 * 挂起元数据 TTL：runner 的确认窗口是 10 分钟，元数据多留 1 分钟，
 * 保证窗口内到达任一副本的确认请求都能查到 owner
 */
const PENDING_TTL_MS = 11 * 60 * 1000;

/** 本副本标识：容器 hostname + 进程号，足够区分副本与滚动重启 */
const REPLICA_ID = `${hostname()}:${process.pid}`;

/** 挂起元数据（写入 Redis 的轻量形态） */
export interface PendingConfirmationMeta {
  threadId: string;
  runId: string;
  userId: string;
  sessionId?: string;
  /** 研究问题（截断，仅用于日志排障） */
  question: string;
  /** 计划步骤数（前端确认卡片的计划正文由 SSE 推送，这里只留摘要） */
  stepCount: number;
  /** 持有挂起 Promise 的副本标识 */
  ownerId: string;
  createdAt: number;
}

/** 确认广播消息（跨副本，必须做运行时校验） */
const ConfirmationMessageSchema = z.object({
  threadId: z.string().min(1),
  userId: z.string().min(1),
  confirmed: z.boolean(),
  from: z.string().min(1),
});
export type ConfirmationMessage = z.infer<typeof ConfirmationMessageSchema>;

/** 收到远端确认时的本地处理器（runner 注册） */
export type ConfirmationHandler = (
  message: ConfirmationMessage,
) => void | Promise<void>;

let handler: ConfirmationHandler | null = null;
/** 订阅连接：ioredis 订阅模式必须独占连接，从主客户端 duplicate */
let subscriber: Redis | null = null;

/** 本副本标识（供 runner 比对 owner） */
export function getReplicaId(): string {
  return REPLICA_ID;
}

/** 注册远端确认处理器（重复调用以最后一次为准） */
export function setConfirmationHandler(h: ConfirmationHandler): void {
  handler = h;
}

// ==================== 挂起元数据 ====================

function pendingKey(threadId: string): string {
  return `research:pending:${threadId}`;
}

/** 写入挂起元数据（best-effort：Redis 不可用时静默跳过，单副本行为不变） */
export async function registerPendingConfirmation(
  meta: PendingConfirmationMeta,
): Promise<void> {
  const redis = getRedis();
  if (!redis || !isRedisReady()) return;
  try {
    await redis.set(
      pendingKey(meta.threadId),
      JSON.stringify(meta),
      'PX',
      PENDING_TTL_MS,
    );
  } catch (err) {
    logger.warn('ResearchPending: 写入挂起元数据失败（降级单副本确认）', {
      module: 'ResearchAgent',
      threadId: meta.threadId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 删除挂起元数据（确认完成 / 超时 / 断连 / 清理） */
export async function unregisterPendingConfirmation(
  threadId: string,
): Promise<void> {
  const redis = getRedis();
  if (!redis || !isRedisReady()) return;
  try {
    await redis.del(pendingKey(threadId));
  } catch (err) {
    logger.warn('ResearchPending: 删除挂起元数据失败（将随 TTL 过期）', {
      module: 'ResearchAgent',
      threadId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 读取挂起元数据；不存在 / 解析失败 / Redis 不可用均返回 null */
export async function getPendingConfirmationMeta(
  threadId: string,
): Promise<PendingConfirmationMeta | null> {
  const redis = getRedis();
  if (!redis || !isRedisReady()) return null;
  try {
    const raw = await redis.get(pendingKey(threadId));
    if (!raw) return null;
    return JSON.parse(raw) as PendingConfirmationMeta;
  } catch (err) {
    logger.warn('ResearchPending: 读取挂起元数据失败', {
      module: 'ResearchAgent',
      threadId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ==================== 跨副本确认广播 ====================

/**
 * 把确认意图广播给 owner 副本。
 * @returns true=至少有一个订阅者收到（当前副本不是 owner，已转发）；false=无订阅者/Redis 不可用
 */
export async function publishConfirmation(
  threadId: string,
  userId: string,
  confirmed: boolean,
): Promise<boolean> {
  const redis = getRedis();
  if (!redis || !isRedisReady()) return false;
  const message: ConfirmationMessage = {
    threadId,
    userId,
    confirmed,
    from: REPLICA_ID,
  };
  try {
    const receivers = await redis.publish(
      CONFIRM_CHANNEL,
      JSON.stringify(message),
    );
    return receivers > 0;
  } catch (err) {
    logger.warn('ResearchPending: 广播确认失败', {
      module: 'ResearchAgent',
      threadId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 启动确认订阅（main.ts 启动阶段调用一次，幂等）。
 * Redis 未启用 / 主客户端未就绪时直接返回（单副本模式无需订阅）。
 */
export function startConfirmationSubscriber(): void {
  if (subscriber) return;
  if (!config.redis.enabled) return;

  const base = getRedis();
  if (!base) return;

  try {
    subscriber = base.duplicate();
  } catch (err) {
    logger.warn('ResearchPending: 创建订阅连接失败（降级单副本确认）', {
      module: 'ResearchAgent',
      error: err instanceof Error ? err.message : String(err),
    });
    subscriber = null;
    return;
  }

  subscriber.on('error', (err) => {
    logger.warn('ResearchPending: 订阅连接错误', {
      module: 'ResearchAgent',
      error: (err?.message || String(err)).slice(0, 200),
    });
  });

  subscriber.on('message', (channel: string, payload: string) => {
    if (channel !== CONFIRM_CHANNEL) return;
    const parsed = ConfirmationMessageSchema.safeParse(safeJson(payload));
    if (!parsed.success) {
      logger.warn('ResearchPending: 忽略非法确认消息', {
        module: 'ResearchAgent',
      });
      return;
    }
    logger.info('ResearchPending: 收到跨副本确认', {
      module: 'ResearchAgent',
      threadId: parsed.data.threadId,
      confirmed: parsed.data.confirmed,
      from: parsed.data.from,
    });
    void Promise.resolve(handler?.(parsed.data)).catch((err) => {
      logger.warn('ResearchPending: 本地处理远端确认失败', {
        module: 'ResearchAgent',
        threadId: parsed.data.threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  void subscriber
    .subscribe(CONFIRM_CHANNEL)
    .then(() => {
      logger.info('ResearchPending: 跨副本确认订阅已就绪', {
        module: 'ResearchAgent',
        channel: CONFIRM_CHANNEL,
        replicaId: REPLICA_ID,
      });
    })
    .catch((err) => {
      logger.warn('ResearchPending: 订阅确认频道失败（降级单副本确认）', {
        module: 'ResearchAgent',
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

/** 关闭订阅连接（优雅停机调用） */
export async function stopConfirmationSubscriber(): Promise<void> {
  const conn = subscriber;
  subscriber = null;
  if (!conn) return;
  try {
    await conn.quit();
  } catch {
    conn.disconnect();
  }
}

/** 安全 JSON.parse：非法 payload 返回 null，由 zod 统一拦截 */
function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
