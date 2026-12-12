/**
 * pending-registry.spec.ts —— 研究计划确认的跨副本协作（P1-3）单测。
 *
 * 覆盖：
 *   - 挂起元数据读写/删除（含 TTL、脏 JSON 兜底）
 *   - 确认广播的接收者判定（无人订阅 = 转发失败）
 *   - 订阅通道：合法消息回调、非法消息忽略、停机 quit
 */

// ==================== Mocks ====================

interface FakeSub {
  handlers: Record<string, (...args: unknown[]) => void>;
  subscribeCalls: string[];
  quitCalls: number;
}

const state = {
  ready: true,
  store: new Map<string, string>(),
  setCalls: [] as Array<{ key: string; value: string; ttlMs: number }>,
  delCalls: [] as string[],
  publishCalls: [] as Array<{ channel: string; payload: string }>,
  receivers: 1,
  sub: null as FakeSub | null,
};

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../config', () => ({
  config: { redis: { enabled: true } },
}));

jest.mock('../redis-client', () => ({
  isRedisReady: () => state.ready,
  getRedis: () => {
    if (!state.ready) return null;
    const sub: FakeSub = {
      handlers: {},
      subscribeCalls: [],
      quitCalls: 0,
    };
    state.sub = sub;
    const client = {
      set: (key: string, value: string, _px: string, ttlMs: number) => {
        state.setCalls.push({ key, value, ttlMs });
        state.store.set(key, value);
        return Promise.resolve('OK');
      },
      get: (key: string) => {
        const v = state.store.get(key);
        return Promise.resolve(v === undefined ? null : v);
      },
      del: (key: string) => {
        state.delCalls.push(key);
        return Promise.resolve(state.store.delete(key) ? 1 : 0);
      },
      publish: (channel: string, payload: string) => {
        state.publishCalls.push({ channel, payload });
        return Promise.resolve(state.receivers);
      },
      // 订阅连接（duplicate）：仅在 startConfirmationSubscriber 时创建
      duplicate: () => ({
        on: (event: string, cb: (...args: unknown[]) => void) => {
          sub.handlers[event] = cb;
        },
        subscribe: (channel: string) => {
          sub.subscribeCalls.push(channel);
          return Promise.resolve(1);
        },
        quit: () => {
          sub.quitCalls++;
          return Promise.resolve('OK');
        },
        disconnect: jest.fn(),
      }),
    };
    return client;
  },
}));

import {
  registerPendingConfirmation,
  getPendingConfirmationMeta,
  unregisterPendingConfirmation,
  publishConfirmation,
  startConfirmationSubscriber,
  stopConfirmationSubscriber,
  setConfirmationHandler,
  getReplicaId,
  type PendingConfirmationMeta,
} from './pending-registry.js';

const CONFIRM_CHANNEL = 'jerry:research:confirm';

function buildMeta(
  overrides: Partial<PendingConfirmationMeta> = {},
): PendingConfirmationMeta {
  return {
    threadId: 't1',
    runId: 'r1',
    userId: 'u1',
    question: '调研 X',
    stepCount: 3,
    ownerId: getReplicaId(),
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('ResearchPending 跨副本确认', () => {
  beforeEach(() => {
    state.ready = true;
    state.store.clear();
    state.setCalls = [];
    state.delCalls = [];
    state.publishCalls = [];
    state.receivers = 1;
    state.sub = null;
  });

  afterEach(async () => {
    await stopConfirmationSubscriber();
  });

  it('挂起元数据写入带 11 分钟 TTL，可读回并删除', async () => {
    const meta = buildMeta();
    await registerPendingConfirmation(meta);

    expect(state.setCalls).toHaveLength(1);
    expect(state.setCalls[0].key).toBe('research:pending:t1');
    expect(state.setCalls[0].ttlMs).toBe(11 * 60 * 1000);

    await expect(getPendingConfirmationMeta('t1')).resolves.toEqual(meta);

    await unregisterPendingConfirmation('t1');
    await expect(getPendingConfirmationMeta('t1')).resolves.toBeNull();
  });

  it('脏 JSON / 未知线程返回 null（不抛错）', async () => {
    state.store.set('research:pending:bad', '{not-json');
    await expect(getPendingConfirmationMeta('bad')).resolves.toBeNull();
    await expect(getPendingConfirmationMeta('missing')).resolves.toBeNull();
  });

  it('Redis 未就绪时全部静默降级（不写不读不抛错）', async () => {
    state.ready = false;
    await registerPendingConfirmation(buildMeta());
    expect(state.setCalls).toHaveLength(0);
    await expect(getPendingConfirmationMeta('t1')).resolves.toBeNull();
    await expect(unregisterPendingConfirmation('t1')).resolves.toBeUndefined();
    await expect(publishConfirmation('t1', 'u1', true)).resolves.toBe(false);
  });

  it('广播按订阅者数量判定：有人收到=true，无人=false', async () => {
    await expect(publishConfirmation('t1', 'u1', true)).resolves.toBe(true);
    const payload = JSON.parse(state.publishCalls[0].payload) as {
      threadId: string;
      confirmed: boolean;
    };
    expect(payload.threadId).toBe('t1');
    expect(payload.confirmed).toBe(true);

    state.receivers = 0;
    await expect(publishConfirmation('t1', 'u1', false)).resolves.toBe(false);
  });

  it('订阅到合法确认消息时回调处理器；非法消息被忽略', async () => {
    const received: Array<{ threadId: string; confirmed: boolean }> = [];
    setConfirmationHandler((msg) => {
      received.push({ threadId: msg.threadId, confirmed: msg.confirmed });
    });
    startConfirmationSubscriber();
    expect(state.sub?.subscribeCalls).toEqual([CONFIRM_CHANNEL]);

    const emit = state.sub!.handlers['message'];
    emit(
      CONFIRM_CHANNEL,
      JSON.stringify({
        threadId: 't9',
        userId: 'u1',
        confirmed: true,
        from: 'other',
      }),
    );
    // 等微任务队列里的 Promise.resolve(handler)
    await Promise.resolve();

    emit(CONFIRM_CHANNEL, '{invalid-json');
    emit(
      'other-channel',
      JSON.stringify({
        threadId: 't9',
        userId: 'u1',
        confirmed: true,
        from: 'x',
      }),
    );
    await Promise.resolve();

    expect(received).toEqual([{ threadId: 't9', confirmed: true }]);
  });

  it('停机时 quit 订阅连接（可重复调用）', async () => {
    startConfirmationSubscriber();
    const sub = state.sub!;
    await stopConfirmationSubscriber();
    expect(sub.quitCalls).toBe(1);
    await stopConfirmationSubscriber();
    expect(sub.quitCalls).toBe(1);
  });
});
