/**
 * fundamentals/orchestrator/plan-store.ts
 *
 * 编排运行快照持久化（P4：刷新页面后恢复真实 DAG 状态）。
 *
 * 快照 = 计划骨架 + 本次运行已发生的节点事件 + 运行状态：
 *   - plan   ：进入图之前下发/落库的步骤骨架
 *   - events ：runner 累积的 agent_node 事件（按到达顺序）
 *   - status ：运行结束时的结果（done / failed），刷新后据此渲染未完成节点
 *
 * 只持久化"一次运行的最终快照"而非逐事件追加：编排本身是有界流程
 * （≤4 步 × ≤5 轮），结束/失败时一次性写入即可，避免每事件一次 Redis 写。
 *
 * Redis 可用时写 Redis（多副本共享 + 7 天 TTL），不可用时降级到进程内 LRU。
 * 为什么按 sessionId 存：前端会话切换/刷新时只拿得到 sessionId，
 * 且一个会话只展示最近一次编排，无需按消息维度关联。
 */

import { logger } from '../logger.js';
import { getRedis } from '../redis-client.js';
import type { AgentNodeEvent, OrchestrationPlanEvent } from '../sse-writer.js';
import type { TaskPlan } from '../task-graph/schema.js';

/** 编排运行状态（与前端 OrchestrationStreamStatus 对齐） */
export type OrchestrationRunStatus = 'running' | 'done' | 'failed';

/** 一次编排运行的快照 */
export interface OrchestrationSnapshot {
  /** 计划骨架（s1..sN + maxRounds） */
  plan: OrchestrationPlanEvent;
  /**
   * 统一任务图的完整计划（可选）
   * 旧结构最多 4 步，任务图最多 8 个节点：只存旧结构会让刷新后的长计划缺步骤
   */
  taskPlan?: TaskPlan;
  /** 已发生的节点事件，供前端还原每个节点的完成/失败状态 */
  events: AgentNodeEvent[];
  /** 运行结果状态 */
  status: OrchestrationRunStatus;
  /** 快照更新时间（毫秒时间戳） */
  updatedAt: number;
}

const KEY_PREFIX = 'jerry:orch:snapshot:';
/** 与 Blackboard 的 30min 不同：编排记录需要跨天回看，给 7 天 */
const TTL_SECONDS = 7 * 24 * 60 * 60;
/** 内存降级上限，避免无 Redis 时无限增长 */
const MAX_MEMORY_ENTRIES = 200;

interface MemoryEntry {
  snapshot: OrchestrationSnapshot;
  expiresAt: number;
}

const memoryStore = new Map<string, MemoryEntry>();

function setMemory(sessionId: string, snapshot: OrchestrationSnapshot): void {
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey) memoryStore.delete(oldestKey);
  }
  memoryStore.set(sessionId, {
    snapshot,
    expiresAt: Date.now() + TTL_SECONDS * 1000,
  });
}

/**
 * 保存会话最近一次编排运行快照（fire-and-forget 调用方自行 catch）。
 */
export async function saveOrchestrationSnapshot(
  sessionId: string | undefined,
  snapshot: OrchestrationSnapshot,
): Promise<void> {
  if (!sessionId) return;

  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(
        `${KEY_PREFIX}${sessionId}`,
        JSON.stringify(snapshot),
        'EX',
        TTL_SECONDS,
      );
      return;
    } catch (err) {
      logger.warn('编排快照写入 Redis 失败，降级内存', {
        module: 'OrchestratorSnapshotStore',
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  setMemory(sessionId, snapshot);
}

/**
 * 读取会话最近一次编排运行快照；不存在/已过期/解析失败返回 null。
 */
export async function getOrchestrationSnapshot(
  sessionId: string | undefined,
): Promise<OrchestrationSnapshot | null> {
  if (!sessionId) return null;

  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(`${KEY_PREFIX}${sessionId}`);
      if (raw) return JSON.parse(raw) as OrchestrationSnapshot;
    } catch (err) {
      logger.warn('编排快照读取 Redis 失败，尝试内存降级', {
        module: 'OrchestratorSnapshotStore',
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const entry = memoryStore.get(sessionId);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    memoryStore.delete(sessionId);
    return null;
  }
  return entry.snapshot;
}

/** 清空内存降级数据（仅测试用） */
export function clearOrchestrationSnapshotMemory(): void {
  memoryStore.clear();
}
