/**
 * agent-mutex.spec.ts —— Agent 单飞锁单测（审查 P2 遗留修复 / P1-2 Redis 迁移配套）。
 *
 * 覆盖：
 *   - 进程内降级模式（Redis 未启用）的互斥 / 释放 / 重入 / 键构造
 *   - Redis 模式的 SET NX 互斥、owner 校验释放、心跳续期
 *   - 异会话 / 异 Agent 不互斥
 */

// ==================== Mocks ====================

interface FakeRedisState {
  ready: boolean;
  /** set 抛错开关：模拟 Redis 在 isRedisReady 之后断开 */
  setError: boolean;
  /** 存的是含 jerry: 前缀的完整 key（忠实复刻 ioredis keyPrefix 语义） */
  store: Map<string, string>;
  setCalls: number;
  delCalls: string[];
  pexpireCalls: Array<{ key: string; ttlMs: number }>;
}

const state: FakeRedisState = {
  ready: false,
  setError: false,
  store: new Map(),
  setCalls: 0,
  delCalls: [],
  pexpireCalls: [],
};

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./redis-client', () => ({
  isRedisReady: () => state.ready,
  getRedis: () => {
    if (!state.ready) return null;
    const prefix = 'jerry:';
    const withPrefix = (key: string): string => `${prefix}${key}`;
    return {
      set: (key: string, value: string, ...args: string[]) => {
        state.setCalls++;
        if (state.setError) {
          return Promise.reject(new Error('redis connection lost'));
        }
        const full = withPrefix(key);
        // 只实现本模块用到的 PX ttl NX 组合
        if (args.includes('NX') && state.store.has(full)) {
          return Promise.resolve(null);
        }
        state.store.set(full, value);
        return Promise.resolve('OK');
      },
      get: (key: string) => {
        const v = state.store.get(withPrefix(key));
        return Promise.resolve(v === undefined ? null : v);
      },
      del: (key: string) => {
        state.delCalls.push(key);
        return Promise.resolve(state.store.delete(withPrefix(key)) ? 1 : 0);
      },
      pexpire: (key: string, ttlMs: number) => {
        state.pexpireCalls.push({ key, ttlMs });
        return Promise.resolve(state.store.has(withPrefix(key)) ? 1 : 0);
      },
    };
  },
}));

import {
  tryAcquireAgentLock,
  releaseAgentLock,
  buildAgentLockKey,
  resetAgentLocksForTest,
} from './agent-mutex.js';

const LOCK_TTL_MS = 90_000;
const RENEW_INTERVAL_MS = 30_000;

describe('Agent 单飞锁', () => {
  beforeEach(() => {
    resetAgentLocksForTest();
    state.ready = false;
    state.setError = false;
    state.store.clear();
    state.setCalls = 0;
    state.delCalls = [];
    state.pexpireCalls = [];
  });

  afterEach(() => {
    resetAgentLocksForTest();
    jest.useRealTimers();
  });

  // ==================== 进程内降级模式（Redis 未启用） ====================

  describe('进程内降级模式', () => {
    it('首次获取成功，重复获取被拒（原子 check-and-set）', async () => {
      const key = buildAgentLockKey('research', 'u1', 's1');
      await expect(tryAcquireAgentLock(key)).resolves.toBe(true);
      await expect(tryAcquireAgentLock(key)).resolves.toBe(false);
      // 降级模式不访问 Redis
      expect(state.setCalls).toBe(0);
    });

    it('释放后可重新获取（幂等释放不抛错）', async () => {
      const key = buildAgentLockKey('kb-ops', 'u1', 's1');
      await tryAcquireAgentLock(key);
      await releaseAgentLock(key);
      await releaseAgentLock(key); // 幂等
      await expect(tryAcquireAgentLock(key)).resolves.toBe(true);
    });
  });

  // ==================== Redis 模式 ====================

  describe('Redis 模式', () => {
    beforeEach(() => {
      state.ready = true;
    });

    it('用 SET NX 获取锁；同进程重复获取不再访问 Redis', async () => {
      const key = buildAgentLockKey('research', 'u1', 's1');
      await expect(tryAcquireAgentLock(key)).resolves.toBe(true);
      expect(state.setCalls).toBe(1);
      expect(state.store.size).toBe(1);

      await expect(tryAcquireAgentLock(key)).resolves.toBe(false);
      // 本地占位直接拒绝，第二次没有打 Redis
      expect(state.setCalls).toBe(1);
    });

    it('Redis 侧已被占用时获取失败', async () => {
      const key = buildAgentLockKey('research', 'u1', 's1');
      // 模拟其它副本先持有
      state.store.set(`jerry:lock:agent:${key}`, 'other-replica-token');
      await expect(tryAcquireAgentLock(key)).resolves.toBe(false);
      expect(state.delCalls).toHaveLength(0);
    });

    it('释放时校验 owner：token 不匹配绝不误删他人锁', async () => {
      const key = buildAgentLockKey('research', 'u1', 's1');
      await tryAcquireAgentLock(key);

      // 模拟 TTL 到期后被其它副本接管
      state.store.set(`jerry:lock:agent:${key}`, 'other-replica-token');
      await releaseAgentLock(key);

      expect(state.delCalls).toHaveLength(0);
      expect(state.store.get(`jerry:lock:agent:${key}`)).toBe(
        'other-replica-token',
      );
    });

    it('释放时 token 匹配才删除，并允许重入', async () => {
      const key = buildAgentLockKey('doc-qa', 'u1', 's1');
      await tryAcquireAgentLock(key);
      await releaseAgentLock(key);
      expect(state.delCalls).toHaveLength(1);
      expect(state.store.size).toBe(0);
      await expect(tryAcquireAgentLock(key)).resolves.toBe(true);
    });

    it('心跳按 ttl/3 周期性续期（GET 校验 token → PEXPIRE）', async () => {
      jest.useFakeTimers();
      const key = buildAgentLockKey('eval-ops', 'u1', 's1');
      await tryAcquireAgentLock(key);

      await jest.advanceTimersByTimeAsync(RENEW_INTERVAL_MS);
      expect(state.pexpireCalls).toHaveLength(1);
      expect(state.pexpireCalls[0].ttlMs).toBe(LOCK_TTL_MS);
      // 锁仍在（续期成功）
      expect(state.store.size).toBe(1);

      await releaseAgentLock(key);
      // 释放后心跳停止
      await jest.advanceTimersByTimeAsync(RENEW_INTERVAL_MS);
      expect(state.pexpireCalls).toHaveLength(1);
    });

    it('Redis 获取异常时降级为进程内锁', async () => {
      const key = buildAgentLockKey('research', 'u1', 's1');
      state.setError = true;

      await expect(tryAcquireAgentLock(key)).resolves.toBe(true);
      expect(state.setCalls).toBe(1);
      // 降级锁不落 Redis，但进程内互斥仍生效
      expect(state.store.size).toBe(0);
      await expect(tryAcquireAgentLock(key)).resolves.toBe(false);
    });
  });

  // ==================== 键构造与隔离性 ====================

  it('不同会话互不互斥', async () => {
    const k1 = buildAgentLockKey('research', 'u1', 's1');
    const k2 = buildAgentLockKey('research', 'u1', 's2');
    await expect(tryAcquireAgentLock(k1)).resolves.toBe(true);
    await expect(tryAcquireAgentLock(k2)).resolves.toBe(true);
  });

  it('同一会话不同 Agent 互不互斥', async () => {
    const k1 = buildAgentLockKey('doc-qa', 'u1', 's1');
    const k2 = buildAgentLockKey('kb-ops', 'u1', 's1');
    await expect(tryAcquireAgentLock(k1)).resolves.toBe(true);
    await expect(tryAcquireAgentLock(k2)).resolves.toBe(true);
  });

  it('键构造：无 sessionId 回退 userId，都无回退 default', () => {
    expect(buildAgentLockKey('eval-ops', 'bench', 'sess-x')).toBe(
      'eval-ops:sess-x',
    );
    expect(buildAgentLockKey('eval-ops', 'bench')).toBe('eval-ops:bench');
    expect(buildAgentLockKey('eval-ops')).toBe('eval-ops:default');
  });
});
