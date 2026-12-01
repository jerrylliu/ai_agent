/**
 * fundamentals/remote-tool-bridge.ts
 *
 * 客户端工具（remote tool）的"挂起—唤醒"桥。
 *
 * 背景：
 *   现有工具的执行器都跑在后端进程内；但"读取用户磁盘文件信息"必须由客户端
 *   （Tauri Rust）执行。于是形成这样的链路：
 *
 *     LLM 要求调用工具
 *       → 后端注册一个等待盒（本文件）
 *       → SSE 把调用请求下发给前端
 *       → 前端 invoke Rust 执行
 *       → 前端 POST /api/disk/tool-result 回传
 *       → 本文件 resolve，后端继续推理
 *
 * 与 human-in-the-loop.ts 的 pendingConfirmations 同构，区别是：
 *   1. 回传的是任意数据（unknown）而不是布尔值
 *   2. 按 userId + sessionId 双校验，防止跨用户 resolve
 *   3. toolCallId 一次性消费，重复提交直接忽略（幂等）
 *
 * 所有失败路径都必须保证：不会留下永远悬挂的 Promise（会导致 SSE 连接不关闭）。
 */

import { logger } from './logger.js';

const MODULE = 'RemoteToolBridge';

/** 单步等待超时：超时后让模型据此降级作答，而不是一直等 */
export const TOOL_TIMEOUT_MS = 20_000;
/** 等待盒最长存活时间（兜底清理，防止 clearTimeout 意外失效） */
const MAX_PENDING_MS = 120_000;
/** 同一会话允许同时挂起的工具调用数上限 */
const MAX_PENDING_PER_SESSION = 4;
/** 兜底清理间隔 */
const SWEEP_INTERVAL_MS = 30_000;

interface PendingToolCall {
  toolCallId: string;
  sessionId: string;
  userId: string;
  toolName: string;
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  createdAt: number;
}

/** toolCallId → 等待盒 */
const pending = new Map<string, PendingToolCall>();
/** sessionId → 该会话挂起中的 toolCallId 集合（断连时批量清理） */
const sessionIndex = new Map<string, Set<string>>();

let sweeper: NodeJS.Timeout | null = null;

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, p] of pending) {
      if (now - p.createdAt > MAX_PENDING_MS) {
        logger.warn('清理超时未回传的工具调用', {
          module: MODULE,
          toolCallId: id,
          toolName: p.toolName,
          sessionId: p.sessionId,
        });
        clearTimeout(p.timer);
        pending.delete(id);
        removeFromSession(p.sessionId, id);
        p.reject(new Error('工具调用等待超时'));
      }
    }
  }, SWEEP_INTERVAL_MS);
  // 不阻止进程退出
  sweeper.unref?.();
}

function removeFromSession(sessionId: string, toolCallId: string): void {
  const set = sessionIndex.get(sessionId);
  if (!set) return;
  set.delete(toolCallId);
  if (set.size === 0) sessionIndex.delete(sessionId);
}

/** 生成一次性工具调用 id */
export function createToolCallId(): string {
  return `tc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface AwaitToolResultOptions {
  toolCallId: string;
  sessionId: string;
  userId: string;
  toolName: string;
  /**
   * 等待盒注册完成后立即调用的通知函数（通常在这里写 SSE 事件）。
   * 先注册再通知，避免前端秒回时后端还没挂起。
   */
  notify: () => void;
  /** 仅测试使用：覆盖默认超时 */
  timeoutMs?: number;
}

/**
 * 挂起等待客户端回传工具结果。
 *
 * 调用方必须保证 `notify()` 内确实把请求发给了前端；若通知抛错
 * （连接已断），会立即清理等待盒并 reject。
 */
export function awaitToolResult<T = unknown>(
  opts: AwaitToolResultOptions,
): Promise<T> {
  ensureSweeper();

  const set = sessionIndex.get(opts.sessionId) ?? new Set<string>();
  if (set.size >= MAX_PENDING_PER_SESSION) {
    return Promise.reject(
      new Error(`同一会话等待中的工具调用过多（上限 ${MAX_PENDING_PER_SESSION}）`),
    );
  }

  const timeoutMs = opts.timeoutMs ?? TOOL_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(opts.toolCallId);
      removeFromSession(opts.sessionId, opts.toolCallId);
      reject(
        new Error(
          `工具 ${opts.toolName} 执行超时（${Math.round(timeoutMs / 1000)}s）`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    pending.set(opts.toolCallId, {
      toolCallId: opts.toolCallId,
      sessionId: opts.sessionId,
      userId: opts.userId,
      toolName: opts.toolName,
      resolve: (data) => resolve(data as T),
      reject,
      timer,
      createdAt: Date.now(),
    });
    set.add(opts.toolCallId);
    sessionIndex.set(opts.sessionId, set);

    try {
      opts.notify();
    } catch (err) {
      clearTimeout(timer);
      pending.delete(opts.toolCallId);
      removeFromSession(opts.sessionId, opts.toolCallId);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface SubmitToolResultOptions {
  toolCallId: string;
  sessionId: string;
  /** 当前请求用户；传入时做归属校验 */
  userId?: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export type SubmitOutcome =
  | { accepted: true }
  | { accepted: false; reason: 'not_found' | 'forbidden' };

/**
 * 提交客户端执行结果，唤醒对应的等待盒。
 *
 * 幂等：等待盒被消费后（或已超时清理），再次提交返回 `not_found`，
 * 调用方据此返回 409/200 均可，但**不得重复执行副作用**。
 */
export function submitToolResult(opts: SubmitToolResultOptions): SubmitOutcome {
  const p = pending.get(opts.toolCallId);
  if (!p) return { accepted: false, reason: 'not_found' };
  // sessionId 不匹配同样按"不存在"处理，避免探测他人会话
  if (p.sessionId !== opts.sessionId) {
    return { accepted: false, reason: 'not_found' };
  }
  if (opts.userId && p.userId !== opts.userId) {
    logger.warn('工具结果归属校验失败', {
      module: MODULE,
      toolCallId: opts.toolCallId,
      expectUser: p.userId,
      actualUser: opts.userId,
    });
    return { accepted: false, reason: 'forbidden' };
  }

  clearTimeout(p.timer);
  pending.delete(opts.toolCallId);
  removeFromSession(p.sessionId, opts.toolCallId);

  if (opts.ok) {
    p.resolve(opts.data);
  } else {
    p.reject(new Error(opts.error || '客户端执行工具失败'));
  }
  return { accepted: true };
}

/**
 * 清理某个会话的所有挂起调用（SSE 连接断开时调用）。
 * @returns 被清理的数量
 */
export function cleanupSession(sessionId: string, reason = '连接已断开'): number {
  const ids = sessionIndex.get(sessionId);
  if (!ids) return 0;
  let count = 0;
  for (const id of ids) {
    const p = pending.get(id);
    if (!p) continue;
    clearTimeout(p.timer);
    pending.delete(id);
    count += 1;
    p.reject(new Error(reason));
  }
  sessionIndex.delete(sessionId);
  if (count > 0) {
    logger.info('清理会话挂起的工具调用', { module: MODULE, sessionId, count });
  }
  return count;
}

/** 当前挂起数量（测试与监控用） */
export function pendingCount(): number {
  return pending.size;
}
