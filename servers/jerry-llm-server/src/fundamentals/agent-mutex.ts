/**
 * fundamentals/agent-mutex.ts
 *
 * 【Agent 并发互斥（审查 P2 遗留修复，多副本演进 P1-2）】同会话同 Agent 单飞锁。
 *
 * 为什么需要：Supervisor 分派的四个 Agent（research/eval-ops/doc-qa/kb-ops）
 * 均为长耗时任务（几十秒到十几分钟）。用户在执行期间再发一条同类请求会双开
 * 第二个图实例——双倍烧 LLM 费用，且两次报告先后写入同一会话造成内容交错。
 *
 * 【P1-2 为什么要从进程内 Set 迁到 Redis】
 *   原实现锁表在进程内存：Nginx 把同一会话的两条请求路由到不同副本时，
 *   两边各自加锁成功 → 单飞锁在多副本下完全失效。迁移后：
 *   - 互斥：SET key token PX ttl NX（原子"持有 + 过期"，进程崩溃自动解锁）
 *   - 续期：守护定时器每 ttl/3 用「GET 校验 token → PEXPIRE」延长，
 *     覆盖研究图挂起等待用户确认（最长 10 分钟）这类超长任务
 *   - owner 校验：释放/续期都先比对 token，超时被他人抢占时绝不误删他人锁
 *
 * 【降级策略】
 *   Redis 未启用 / 连接异常 → 回退进程内 Set（与旧行为一致）。
 *   单飞锁是"省钱与防交错"的优化，不是数据正确性约束，因此选择降级而非 fail-close；
 *   降级期间跨副本互斥失效，但单副本内仍按旧逻辑生效。
 *
 * 【非原子性取舍】
 *   ioredis 的 keyPrefix 对 EVAL 的 KEYS 参数不生效（见 distributed-lock.ts 注释），
 *   因此释放/续期采用 GET 校验 + DEL/PEXPIRE 两步，而非 Lua。
 *   两步之间的微小窗口内若锁刚好过期并被他人抢占，理论上可能误删；
 *   本项目的并发模型（同会话串行）下该窗口可忽略，且 ttl 有心跳续期，
 *   正常执行期间不会过期。
 */

import { randomBytes } from 'crypto';
import { logger } from './logger.js';
import { getRedis, isRedisReady } from './redis-client.js';

/** 锁 TTL（毫秒）：只需覆盖心跳间隔的容错，任务再长也由心跳续期 */
const LOCK_TTL_MS = 90_000;
/** 心跳续期间隔（毫秒）：ttl/3，允许两次网络抖动不丢锁 */
const RENEW_INTERVAL_MS = 30_000;

/** 本进程持有的锁：key → 持有信息（token 为空表示 Redis 不可用时的进程内降级锁） */
interface HeldLock {
  /** Redis 锁持有者标识；进程内降级锁为 null */
  token: string | null;
  /** 心跳续期定时器 */
  timer: NodeJS.Timeout | null;
  /** 是否已因 token 丢失而失效（用于 release 时避免误删他人锁） */
  lost?: boolean;
}

const heldLocks = new Map<string, HeldLock>();

/** 业务键 → Redis 键（keyPrefix 由 ioredis 统一注入，这里只加命名空间） */
function redisKey(key: string): string {
  return `lock:agent:${key}`;
}

/**
 * 尝试获取 Agent 单飞锁（原子 check-and-set）。
 * @returns true=获取成功（调用方负责在 finally 中 await releaseAgentLock）；false=已在执行
 */
export async function tryAcquireAgentLock(key: string): Promise<boolean> {
  // 进程内快速互斥：先同步占位，防止同进程两个并发请求同时穿透到 Redis
  if (heldLocks.has(key)) return false;
  heldLocks.set(key, { token: null, timer: null });

  const redis = getRedis();
  if (redis && isRedisReady()) {
    const token = randomBytes(16).toString('hex');
    try {
      // SET key token PX ttl NX：原子持有 + 自动过期（不能拆成 SETNX + PEXPIRE）
      const result = await redis.set(
        redisKey(key),
        token,
        'PX',
        LOCK_TTL_MS,
        'NX',
      );
      if (result !== 'OK') {
        heldLocks.delete(key);
        return false;
      }
      const entry = heldLocks.get(key);
      if (!entry) {
        // 极端情况：await 期间被 reset（仅单测会触发），尽力清掉刚拿到的 Redis 锁
        void redis.del(redisKey(key)).catch(() => undefined);
        return false;
      }
      entry.token = token;
      startHeartbeat(key, token);
      logger.debug('AgentMutex: 获取锁成功（redis）', {
        module: 'AgentMutex',
        key,
        ttlMs: LOCK_TTL_MS,
      });
      return true;
    } catch (err) {
      // Redis 异常：降级为进程内锁（占位已在 heldLocks 中，直接复用）
      logger.warn('AgentMutex: Redis 获取锁异常，降级进程内锁', {
        module: 'AgentMutex',
        key,
        error: err instanceof Error ? err.message : String(err),
      });
      return true;
    }
  }

  logger.debug('AgentMutex: 获取锁成功（进程内降级）', {
    module: 'AgentMutex',
    key,
  });
  return true;
}

/** 释放单飞锁（幂等：未持有/已丢失时静默返回，绝不误删他人锁） */
export async function releaseAgentLock(key: string): Promise<void> {
  const entry = heldLocks.get(key);
  if (!entry) return;
  heldLocks.delete(key);
  if (entry.timer) clearInterval(entry.timer);

  // 进程内降级锁 或 已因 token 不匹配而失效：无需操作 Redis
  if (!entry.token || entry.lost) return;

  const redis = getRedis();
  if (!redis || !isRedisReady()) {
    // 锁会随 TTL 自动过期，不阻塞调用方
    logger.warn('AgentMutex: Redis 不可用，锁将随 TTL 过期', {
      module: 'AgentMutex',
      key,
    });
    return;
  }

  try {
    const current = await redis.get(redisKey(key));
    if (current !== entry.token) {
      logger.debug('AgentMutex: 释放跳过（token 不匹配，锁已过期或被接管）', {
        module: 'AgentMutex',
        key,
      });
      return;
    }
    await redis.del(redisKey(key));
    logger.debug('AgentMutex: 释放锁成功', { module: 'AgentMutex', key });
  } catch (err) {
    logger.warn('AgentMutex: 释放锁异常（锁将随 TTL 过期）', {
      module: 'AgentMutex',
      key,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 构造锁键：`agentId:sessionId`（无 sessionId 回退 userId，都无则 'default'）。
 * 与 AgentCard id 同源的 agentId 字符串（'research' / 'eval-ops' / 'doc-qa' / 'kb-ops'）。
 */
export function buildAgentLockKey(
  agentId: string,
  userId?: string,
  sessionId?: string,
): string {
  return `${agentId}:${sessionId ?? userId ?? 'default'}`;
}

/** 仅供单测：清空锁表与心跳（生产代码不得调用） */
export function resetAgentLocksForTest(): void {
  for (const entry of heldLocks.values()) {
    if (entry.timer) clearInterval(entry.timer);
  }
  heldLocks.clear();
}

// ==================== 内部实现 ====================

/** 启动心跳续期（unref 防止定时器阻止进程退出） */
function startHeartbeat(key: string, token: string): void {
  const entry = heldLocks.get(key);
  if (!entry) return;
  const timer = setInterval(() => {
    void renewOnce(key, token);
  }, RENEW_INTERVAL_MS);
  timer.unref?.();
  entry.timer = timer;
}

/** 续期一次：token 匹配才 PEXPIRE；不匹配说明锁已被他人接管，本地失锁 */
async function renewOnce(key: string, token: string): Promise<void> {
  const redis = getRedis();
  if (!redis || !isRedisReady()) return;

  try {
    const current = await redis.get(redisKey(key));
    if (current !== token) {
      const entry = heldLocks.get(key);
      if (entry && entry.token === token) {
        entry.lost = true;
        if (entry.timer) clearInterval(entry.timer);
        entry.timer = null;
        logger.warn('AgentMutex: 续期发现锁已丢失（可能 TTL 到期被接管）', {
          module: 'AgentMutex',
          key,
        });
      }
      return;
    }
    await redis.pexpire(redisKey(key), LOCK_TTL_MS);
  } catch (err) {
    // 心跳失败不释放本地锁：下一轮继续尝试；最坏情况 TTL 到期后失锁（会记 warn）
    logger.warn('AgentMutex: 续期异常', {
      module: 'AgentMutex',
      key,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
