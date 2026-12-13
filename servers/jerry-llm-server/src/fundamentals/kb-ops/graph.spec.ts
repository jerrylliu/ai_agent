/**
 * fundamentals/kb-ops/graph.spec.ts
 *
 * 知识库运维巡检图单测（方案第⑧项验收）。
 *
 * 测试策略（与 doc-qa/graph.spec.ts 同模式）：
 *   - mock collector（六维采集整体替换）+ mock fixer services（注入桥）
 *     + mock model-provider（reporter LLM）
 *   - assessor 是纯函数，直接喂合成数据断言检出（不 mock）
 *   - 真实 StateGraph 执行（线性流水线）
 *
 * 覆盖：
 *   A. 纯规则 assessor：同步失败/卡死/孤块/重复/KG积压/链接失效/chunks_missing/过期
 *   B. 图编排：全链路（autoFix）/ 只报告模式（不执行修复）/ findings 为空跳过 LLM
 *   C. 修复白名单：sync_retry / orphan_cleanup / reindex_missing 去重
 *   D. 开关门控：开关关不注册 / 开关开注册
 */

// ==================== Mock：采集层 / LLM / 日志 / SSE ====================

const mockCollect = jest.fn();

jest.mock('../logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./collector.js', () => ({
  collectKbOpsData: (...args: unknown[]) => mockCollect(...args),
  setKbOpsDataSource: jest.fn(),
  // fixer 的 orphan_cleanup 会经 ds.getRepository 查有效版本——返回可 mock 的仓库
  getDataSource: jest.fn(async () => ({
    getRepository: () => ({
      find: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]),
    }),
  })),
}));

jest.mock('../model-provider.js', () => ({
  getCurrentModelId: jest.fn().mockReturnValue('deepseek:deepseek-v4-flash'),
  buildModelConfig: jest.fn().mockReturnValue({ provider: 'deepseek', model: 'deepseek-v4-flash' }),
  createRateLimitedLLM: jest.fn(() => ({
    withStructuredOutput: () => ({
      invoke: jest.fn(async () => ({
        raw: { usage_metadata: { input_tokens: 200, output_tokens: 60 } },
        parsed: {
          summary: '存在缺失分块文档与失败知识源，需要处理',
          priorities: [
            { code: 'duplicate_documents', reason: '重复归档需人工判断正本' },
          ],
          healthVerdict: 'degraded',
        },
      })),
    }),
    stream: jest.fn(),
  })),
}));

jest.mock('../sse-writer.js', () => ({
  sendAgentNode: jest.fn(),
  sendTaskPlan: jest.fn(),
  sendContent: jest.fn(),
  sendAgentStatus: jest.fn(),
  startHeartbeat: jest.fn().mockReturnValue(null),
  stopHeartbeat: jest.fn(),
}));

// 孤儿清理走真 vector-version 层会连 Chroma——整体 mock（单测断言清理数）
jest.mock('../vector-store/vector-version.js', () => ({
  cleanOrphanVectors: jest.fn().mockResolvedValue(2),
}));

import { runKbOpsAgent } from './runner.js';
import { buildReportMarkdown } from './graph.js';
import { assessKbOps } from './assessor.js';
import { setKbOpsFixerServices, executeWhitelistedFixes } from './fixers.js';
import { clearAgents, getAgentCard, listAgentIds } from '../supervisor/agent-registry.js';
import type { KbOpsCollected, KbSourceInfo } from './state.js';

const sseMock = jest.requireMock('../sse-writer.js') as {
  sendAgentNode: jest.Mock;
  sendContent: jest.Mock;
};

// ==================== 合成数据工厂 ====================

function makeSource(overrides: Partial<KbSourceInfo> = {}): KbSourceInfo {
  return {
    id: 1,
    name: '测试知识源',
    type: 'web',
    enabled: true,
    lastSyncStatus: 'success',
    lastSyncAt: new Date().toISOString(),
    lastSyncError: null,
    startUrl: 'https://example.com/docs',
    ...overrides,
  };
}

function makeCollected(overrides: Partial<KbOpsCollected> = {}): KbOpsCollected {
  return {
    sources: [makeSource()],
    linkProbes: [{ sourceId: 1, url: 'https://example.com/docs', ok: true, detail: 'HEAD 200', latencyMs: 120 }],
    orphan: { totalVectors: 100, validVersionCount: 5, orphanCount: 0, orphanVersionIds: [] },
    duplicateGroups: [],
    kg: { pending: 0, processing: 0, failed: 0, oldestPendingAgeDays: 0 },
    staleDocs: [],
    vectorMismatches: [],
    chromaReachable: true,
    ...overrides,
  };
}

// ==================== A. 纯规则 assessor ====================

describe('kb-ops assessor 规则', () => {
  it('同步失败 → warning sync_failed，带 fixAction=sync_retry', () => {
    const findings = assessKbOps(
      makeCollected({
        sources: [makeSource({ lastSyncStatus: 'failed', lastSyncError: 'ECONNRESET' })],
      }),
    );
    const f = findings.find((i) => i.code === 'sync_failed');
    expect(f).toBeDefined();
    expect(f?.severity).toBe('warning');
    expect(f?.fixAction).toBe('sync_retry');
    expect(f?.fixTarget).toBe('1');
  });

  it('同步卡死（syncing 超 48h）→ warning sync_stuck 带 fixAction=sync_reset_retry；刚同步成功不报', () => {
    const stale = new Date(Date.now() - 72 * 3_600_000).toISOString();
    const fresh = new Date().toISOString();
    const findings = assessKbOps(
      makeCollected({
        sources: [
          makeSource({ id: 1, lastSyncStatus: 'syncing', lastSyncAt: stale }),
          makeSource({ id: 2, lastSyncStatus: 'syncing', lastSyncAt: fresh }),
        ],
      }),
    );
    const stuck = findings.filter((i) => i.code === 'sync_stuck');
    expect(stuck).toHaveLength(1);
    expect(stuck[0].evidence).toContain('sourceId=1');
    expect(stuck[0].fixAction).toBe('sync_reset_retry');
    expect(stuck[0].fixTarget).toBe('1');
  });

  it('孤块 >0 → warning orphan_vectors，带 fixAction=orphan_cleanup', () => {
    const findings = assessKbOps(
      makeCollected({
        orphan: { totalVectors: 100, validVersionCount: 5, orphanCount: 3, orphanVersionIds: ['v9', 'v8', 'v7'] },
      }),
    );
    const f = findings.find((i) => i.code === 'orphan_vectors');
    expect(f?.severity).toBe('warning');
    expect(f?.fixAction).toBe('orphan_cleanup');
  });

  it('重复文档组 → warning duplicate_documents（无 fixAction，人工处理）', () => {
    const findings = assessKbOps(
      makeCollected({ duplicateGroups: [{ contentHash: 'abc123def', count: 2, docIds: [10, 11] }] }),
    );
    const f = findings.find((i) => i.code === 'duplicate_documents');
    expect(f).toBeDefined();
    expect(f?.fixAction).toBeUndefined();
    expect(f?.message).toContain('2 篇');
  });

  it('KG 积压 ≥5 → warning kg_backlog；失败 ≥3 → info kg_failed_ops', () => {
    const findings = assessKbOps(
      makeCollected({
        kg: { pending: 6, processing: 1, failed: 4, oldestPendingAgeDays: 2 },
      }),
    );
    expect(findings.find((i) => i.code === 'kg_backlog')).toBeDefined();
    const fail = findings.find((i) => i.code === 'kg_failed_ops');
    expect(fail?.severity).toBe('info');
    expect(findings.find((i) => i.code === 'kg_backlog')?.fixAction).toBeUndefined();
  });

  it('链接探活失败 → warning link_dead；成功不报', () => {
    const findings = assessKbOps(
      makeCollected({
        linkProbes: [
          { sourceId: 1, url: 'https://a.com', ok: false, detail: 'error: timeout', latencyMs: 10000 },
          { sourceId: 2, url: 'https://b.com', ok: true, detail: 'HEAD 200', latencyMs: 50 },
        ],
      }),
    );
    const dead = findings.filter((i) => i.code === 'link_dead');
    expect(dead).toHaveLength(1);
    expect(dead[0].evidence).toContain('sourceId=1');
  });

  it('chunks_missing → critical（全图最高级别），带 fixAction=reindex_missing', () => {
    const findings = assessKbOps(
      makeCollected({
        vectorMismatches: [{ documentId: 85, versionId: 90, documentTitle: '公开课', declared: 93, actual: 0 }],
      }),
    );
    const f = findings.find((i) => i.code === 'chunks_missing');
    expect(f?.severity).toBe('critical');
    expect(f?.fixAction).toBe('reindex_missing');
    // critical 排序在最先
    expect(findings[0].code).toBe('chunks_missing');
  });

  it('向量库不可达 → vector_store_unreachable，且不判孤块/chunks_missing', () => {
    const findings = assessKbOps(
      makeCollected({
        chromaReachable: false,
        vectorMismatches: [{ documentId: 1, versionId: 2, documentTitle: 'x', declared: 5, actual: 0 }],
      }),
    );
    expect(findings.find((i) => i.code === 'vector_store_unreachable')).toBeDefined();
    expect(findings.find((i) => i.code === 'chunks_missing')).toBeUndefined();
    expect(findings.find((i) => i.code === 'orphan_vectors')).toBeUndefined();
  });

  it('过期文档 → info stale_documents；全部健康 → 空数组', () => {
    const findings = assessKbOps(
      makeCollected({ staleDocs: [{ documentId: 5, title: '旧文档', ageDays: 200 }] }),
    );
    const stale = findings.find((i) => i.code === 'stale_documents');
    expect(stale?.severity).toBe('info');
    expect(stale?.message).toContain('200 天');

    expect(assessKbOps(makeCollected())).toHaveLength(0);
  });
});

// ==================== B. 图编排 ====================

describe('KbOps 图编排', () => {
  beforeEach(() => {
    mockCollect.mockReset();
    for (const fn of Object.values(sseMock)) fn.mockClear?.();
    // 默认注入成功的修复服务
    setKbOpsFixerServices({
      syncSource: jest.fn().mockResolvedValue({}),
      resetSyncStatus: jest.fn().mockResolvedValue(undefined),
      enqueueFullReindex: jest.fn().mockResolvedValue({ enqueued: 1 }),
    });
  });

  it('全链路（autoFix=true）：采集 → 判定 → 白名单修复 → LLM 报告 + 用量上抛', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        sources: [makeSource({ lastSyncStatus: 'failed', lastSyncError: 'timeout' })],
        orphan: { totalVectors: 100, validVersionCount: 5, orphanCount: 2, orphanVersionIds: ['v9', 'v8'] },
      }),
    );

    const usageList: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await runKbOpsAgent({
      autoFix: true,
      trigger: 'spec',
      userId: 'default',
      onUsageComplete: (u) => usageList.push(u),
    });

    const report = String(result.content);
    expect(report).toContain('知识库运维巡检报告');
    expect(report).toContain('sync_failed');
    expect(report).toContain('orphan_vectors');
    expect(report).toContain('自动修复执行结果');
    expect(report).toContain('已清理 2 条孤岛向量');
    // LLM 总结段（mock summary 首句 + verdict 中文标签）
    expect(report).toContain('存在缺失分块文档与失败知识源');
    expect(report).toContain('⛔ 存在影响可用性的问题');
    // 用量上抛
    expect(usageList).toHaveLength(1);
    expect(usageList[0].inputTokens).toBe(200);
    // SSE 节点事件（collector/assessor/fixer/reporter 各 start+end）
    expect(sseMock.sendAgentNode.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it('只报告模式（autoFix=false）：不执行修复，报告标注待 --fix', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        orphan: { totalVectors: 100, validVersionCount: 5, orphanCount: 2, orphanVersionIds: ['v9', 'v8'] },
      }),
    );

    const result = await runKbOpsAgent({ autoFix: false, trigger: 'spec' });
    const report = String(result.content);
    expect(report).toContain('orphan_vectors');
    expect(report).toContain('待 --fix');
    expect(report).not.toContain('自动修复执行结果');
  });

  it('findings 为空：跳过 LLM 直接出健康报告（省钱）', async () => {
    mockCollect.mockResolvedValue(makeCollected());

    const usageList: Array<{ inputTokens: number }> = [];
    const result = await runKbOpsAgent({ autoFix: true, trigger: 'spec', onUsageComplete: (u) => usageList.push(u) });
    const report = String(result.content);
    expect(report).toContain('未检出运维异常');
    expect(report).toContain('✅ 健康');
    // findings 为空 → reporter 跳过 LLM → 零用量
    expect(usageList).toHaveLength(1);
    expect(usageList[0].inputTokens).toBe(0);
  });
});

// ==================== C. 修复白名单 ====================

describe('修复白名单执行', () => {
  beforeEach(() => {
    mockCollect.mockReset();
  });

  it('sync_reset_retry 两步执行：先复位再同步', async () => {
    const resetSpy = jest.fn().mockResolvedValue(undefined);
    const syncSpy = jest.fn().mockResolvedValue({});
    setKbOpsFixerServices({ syncSource: syncSpy, resetSyncStatus: resetSpy, enqueueFullReindex: jest.fn() });

    const findings = [
      { dimension: 'sync' as const, code: 'sync_stuck', severity: 'warning' as const, message: 'x', fixAction: 'sync_reset_retry' as const, fixTarget: '45' },
    ];
    const results = await executeWhitelistedFixes(findings, {} as never);
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].detail).toContain('复位');
    // 顺序：复位先于同步
    expect(resetSpy).toHaveBeenCalledWith(45);
    expect(syncSpy).toHaveBeenCalledWith(45);
  });

  it('reindex_missing 多条只入队一次（去重）', async () => {
    const enqueueSpy = jest.fn().mockResolvedValue({ enqueued: 2 });
    setKbOpsFixerServices({ syncSource: jest.fn().mockResolvedValue({}), resetSyncStatus: jest.fn().mockResolvedValue(undefined), enqueueFullReindex: enqueueSpy });

    const findings = [
      { dimension: 'vector' as const, code: 'chunks_missing', severity: 'critical' as const, message: 'a', fixAction: 'reindex_missing' as const, fixTarget: 'versionId=1' },
      { dimension: 'vector' as const, code: 'chunks_missing', severity: 'critical' as const, message: 'b', fixAction: 'reindex_missing' as const, fixTarget: 'versionId=2' },
      { dimension: 'sync' as const, code: 'sync_failed', severity: 'warning' as const, message: 'c', fixAction: 'sync_retry' as const, fixTarget: '1' },
    ];
    const results = await executeWhitelistedFixes(findings, {} as never);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2); // reindex 1 条 + sync_retry 1 条
    expect(results.every((r) => r.success)).toBe(true);
  });

  it('reindex_missing 防重入（enqueued=0）→ 视为已在执行中（success=true）', async () => {
    const enqueueSpy = jest.fn().mockResolvedValue({ enqueued: 0 });
    setKbOpsFixerServices({ syncSource: jest.fn().mockResolvedValue({}), resetSyncStatus: jest.fn().mockResolvedValue(undefined), enqueueFullReindex: enqueueSpy });

    const findings = [
      { dimension: 'vector' as const, code: 'chunks_missing', severity: 'critical' as const, message: 'x', fixAction: 'reindex_missing' as const, fixTarget: 'versionId=1' },
    ];
    const results = await executeWhitelistedFixes(findings, {} as never);
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].detail).toContain('已在执行中');
  });

  it('修复服务未注入 → 失败结果不炸巡检', async () => {
    setKbOpsFixerServices(null as unknown as Parameters<typeof setKbOpsFixerServices>[0]);

    const findings = [
      { dimension: 'sync' as const, code: 'sync_stuck', severity: 'warning' as const, message: 'x', fixAction: 'sync_reset_retry' as const, fixTarget: '1' },
    ];
    const results = await executeWhitelistedFixes(findings, {} as never);
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(false);
    expect(results[0].detail).toContain('修复服务未注入');
  });
});

// ==================== D. 开关门控 ====================

describe('KbOps AgentCard 开关门控', () => {
  beforeEach(() => {
    jest.resetModules();
    clearAgents();
  });

  it('开关关闭（默认）→ kb-ops 不注册', () => {
    jest.doMock('../config.js', () => ({
      config: {
        kbOpsAgentEnabled: false,
        docQaAgentEnabled: false,
        evalOpsAgentEnabled: false,
        researchAgentEnabled: false,
        supervisorEnabled: false,
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const card = require('./card.js') as { KB_OPS_AGENT_CARD: { id: string } };
    expect(card.KB_OPS_AGENT_CARD.id).toBe('kb-ops');
    expect(listAgentIds()).not.toContain('kb-ops');
    expect(getAgentCard('kb-ops')).toBeUndefined();
  });

  it('开关开启 → kb-ops 注册且入 Supervisor 枚举', () => {
    jest.doMock('../config.js', () => ({
      config: {
        kbOpsAgentEnabled: true,
        docQaAgentEnabled: false,
        evalOpsAgentEnabled: false,
        researchAgentEnabled: false,
        supervisorEnabled: false,
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('./card.js');
    expect(listAgentIds()).toContain('kb-ops');
    expect(getAgentCard('kb-ops')?.toolNames).toContain('knowledge_source_ops');
  });
});
