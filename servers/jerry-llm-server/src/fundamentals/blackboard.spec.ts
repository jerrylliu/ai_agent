/**
 * blackboard.spec.ts —— 共享工作区协议（P3）单测。
 *
 * 覆盖：
 *   - 进程内降级：追加/读取顺序、过滤、快照、清空、容量上限
 *   - 内容截断与非法入参校验
 *   - Redis 路径：RPUSH/LTRIM/EXPIRE、LRANGE 解析、脏条目丢弃
 *   - prompt 渲染：预算受控、优先保留最新记录
 */

// ==================== Mocks ====================

const state = {
  ready: false,
  lists: new Map<string, string[]>(),
  rpushCalls: [] as Array<{ key: string; value: string }>,
  ltrimCalls: [] as Array<{ key: string; start: number; stop: number }>,
  expireCalls: [] as Array<{ key: string; ttl: number }>,
  delCalls: [] as string[],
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
    return {
      rpush: (key: string, value: string) => {
        state.rpushCalls.push({ key, value });
        const list = state.lists.get(key) ?? [];
        list.push(value);
        state.lists.set(key, list);
        return Promise.resolve(list.length);
      },
      ltrim: (key: string, start: number, stop: number) => {
        state.ltrimCalls.push({ key, start, stop });
        const list = state.lists.get(key) ?? [];
        // 只模拟本模块用到的「保留最新 N 条」场景
        if (start < 0) {
          const keep = Math.abs(start);
          state.lists.set(key, list.slice(Math.max(0, list.length - keep)));
        }
        return Promise.resolve('OK');
      },
      expire: (key: string, ttl: number) => {
        state.expireCalls.push({ key, ttl });
        return Promise.resolve(1);
      },
      lrange: (key: string) => {
        return Promise.resolve([...(state.lists.get(key) ?? [])]);
      },
      del: (key: string) => {
        state.delCalls.push(key);
        state.lists.delete(key);
        return Promise.resolve(1);
      },
    };
  },
}));

import {
  appendBlackboardEntry,
  getBlackboardEntries,
  getBlackboardSnapshot,
  clearBlackboard,
  renderBlackboardForPrompt,
  BlackboardError,
  BLACKBOARD_MAX_CONTENT_CHARS,
  BLACKBOARD_MAX_ENTRIES,
  type BlackboardEntry,
} from './blackboard.js';

describe('Blackboard 共享工作区', () => {
  beforeEach(() => {
    state.ready = false;
    state.lists.clear();
    state.rpushCalls = [];
    state.ltrimCalls = [];
    state.expireCalls = [];
    state.delCalls = [];
  });

  // ==================== 进程内降级 ====================

  describe('进程内降级模式', () => {
    it('按写入顺序读取，并支持 kind / agentId / limit 过滤', async () => {
      await appendBlackboardEntry('run-order', {
        agentId: 'planner',
        kind: 'decision',
        title: '拆解计划',
        content: '第一步查知识库，第二步联网',
      });
      await appendBlackboardEntry('run-order', {
        agentId: 'kb-ops',
        kind: 'finding',
        title: '知识库结论',
        content: '找到 3 篇相关文档',
      });
      await appendBlackboardEntry('run-order', {
        agentId: 'doc-qa',
        kind: 'finding',
        title: '质检结论',
        content: '文档 A 缺失图片描述',
      });

      const all = await getBlackboardEntries('run-order');
      expect(all.map((e) => e.title)).toEqual([
        '拆解计划',
        '知识库结论',
        '质检结论',
      ]);
      expect(all[0].id).toHaveLength(12);

      const findings = await getBlackboardEntries('run-order', {
        kind: 'finding',
      });
      expect(findings).toHaveLength(2);

      const byAgent = await getBlackboardEntries('run-order', {
        agentId: 'doc-qa',
      });
      expect(byAgent.map((e) => e.title)).toEqual(['质检结论']);

      const latest = await getBlackboardEntries('run-order', { limit: 2 });
      expect(latest.map((e) => e.title)).toEqual(['知识库结论', '质检结论']);
    });

    it('快照返回分类计数与总字符数', async () => {
      await appendBlackboardEntry('run-snapshot', {
        agentId: 'planner',
        kind: 'decision',
        title: 'd1',
        content: 'abc',
      });
      await appendBlackboardEntry('run-snapshot', {
        agentId: 'research',
        kind: 'evidence',
        title: 'e1',
        content: '12345',
      });

      const snap = await getBlackboardSnapshot('run-snapshot');
      expect(snap.runId).toBe('run-snapshot');
      expect(snap.entries).toHaveLength(2);
      expect(snap.countByKind).toEqual({ decision: 1, evidence: 1 });
      expect(snap.totalChars).toBe(8);
    });

    it('清空后读取为空', async () => {
      await appendBlackboardEntry('run-clear', {
        agentId: 'planner',
        kind: 'summary',
        title: 's',
        content: 'x',
      });
      await clearBlackboard('run-clear');
      await expect(getBlackboardEntries('run-clear')).resolves.toEqual([]);
    });

    it(`内容超过 ${BLACKBOARD_MAX_CONTENT_CHARS} 字符自动截断并标记`, async () => {
      const entry = await appendBlackboardEntry('run-truncate', {
        agentId: 'research',
        kind: 'artifact',
        title: '长报告',
        content: 'a'.repeat(BLACKBOARD_MAX_CONTENT_CHARS + 500),
      });
      expect(entry.content.length).toBeLessThanOrEqual(
        BLACKBOARD_MAX_CONTENT_CHARS,
      );
      expect(entry.content.endsWith('（内容超长已截断）')).toBe(true);
    });

    it(`超过 ${BLACKBOARD_MAX_ENTRIES} 条只保留最新记录`, async () => {
      for (let i = 0; i < BLACKBOARD_MAX_ENTRIES + 5; i++) {
        await appendBlackboardEntry('run-cap', {
          agentId: 'kb-ops',
          kind: 'finding',
          title: `t${i}`,
          content: String(i),
        });
      }
      const entries = await getBlackboardEntries('run-cap');
      expect(entries).toHaveLength(BLACKBOARD_MAX_ENTRIES);
      expect(entries[0].title).toBe('t5');
      expect(entries[entries.length - 1].title).toBe(
        `t${BLACKBOARD_MAX_ENTRIES + 4}`,
      );
    });

    it('非法入参抛 BlackboardError（kind 非法 / runId 为空）', async () => {
      await expect(
        appendBlackboardEntry('run-invalid', {
          agentId: 'planner',
          // @ts-expect-error 故意传非法 kind 验证运行时校验
          kind: 'unknown-kind',
          title: 't',
          content: 'c',
        }),
      ).rejects.toBeInstanceOf(BlackboardError);

      await expect(
        appendBlackboardEntry('  ', {
          agentId: 'planner',
          kind: 'decision',
          title: 't',
          content: 'c',
        }),
      ).rejects.toBeInstanceOf(BlackboardError);
    });
  });

  // ==================== Redis 路径 ====================

  describe('Redis 模式', () => {
    beforeEach(() => {
      state.ready = true;
    });

    it('写入走 RPUSH + LTRIM + EXPIRE，读取从 LRANGE 解析', async () => {
      await appendBlackboardEntry('run2', {
        agentId: 'planner',
        kind: 'decision',
        title: '计划',
        content: '先检索再汇总',
      });

      expect(state.rpushCalls).toHaveLength(1);
      expect(state.rpushCalls[0].key).toBe('blackboard:run2');
      expect(state.ltrimCalls[0]).toEqual({
        key: 'blackboard:run2',
        start: -BLACKBOARD_MAX_ENTRIES,
        stop: -1,
      });
      expect(state.expireCalls[0].ttl).toBe(30 * 60);

      const entries = await getBlackboardEntries('run2');
      expect(entries).toHaveLength(1);
      expect(entries[0].title).toBe('计划');
    });

    it('脏 JSON / 结构不合法条目被丢弃，不影响其余记录', async () => {
      await appendBlackboardEntry('run2', {
        agentId: 'planner',
        kind: 'decision',
        title: '合法条目',
        content: 'ok',
      });
      state.lists.set('blackboard:run2', [
        ...(state.lists.get('blackboard:run2') ?? []),
        '{broken-json',
        JSON.stringify({ id: 'x', kind: 'unknown' }),
      ]);

      const entries = await getBlackboardEntries('run2');
      expect(entries).toHaveLength(1);
      expect(entries[0].title).toBe('合法条目');
    });

    it('清空同时删除 Redis key', async () => {
      await appendBlackboardEntry('run2', {
        agentId: 'planner',
        kind: 'summary',
        title: 's',
        content: 'x',
      });
      await clearBlackboard('run2');
      expect(state.delCalls).toEqual(['blackboard:run2']);
    });
  });

  // ==================== Prompt 渲染 ====================

  describe('renderBlackboardForPrompt', () => {
    function entry(index: number, content: string): BlackboardEntry {
      return {
        id: `id${index}`,
        agentId: 'kb-ops',
        kind: 'finding',
        title: `记录${index}`,
        content,
        round: 0,
        createdAt: index,
      };
    }

    it('无记录返回空字符串', () => {
      expect(renderBlackboardForPrompt([])).toBe('');
    });

    it('预算受限时优先保留最新记录，并标注省略数量', () => {
      const entries = [
        entry(1, 'a'.repeat(400)),
        entry(2, 'b'.repeat(400)),
        entry(3, 'c'.repeat(400)),
      ];
      const text = renderBlackboardForPrompt(entries, 600);
      expect(text).toContain('记录3');
      expect(text).not.toContain('记录1');
      expect(text).toContain('已省略较早的');
    });

    it('预算充足时全部渲染且保持从旧到新', () => {
      const entries = [entry(1, 'a'), entry(2, 'b')];
      const text = renderBlackboardForPrompt(entries, 5000);
      expect(text.indexOf('记录1')).toBeLessThan(text.indexOf('记录2'));
      expect(text).not.toContain('已省略');
    });
  });
});
