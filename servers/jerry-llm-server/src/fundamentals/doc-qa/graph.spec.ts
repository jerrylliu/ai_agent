/**
 * fundamentals/doc-qa/graph.spec.ts
 *
 * 文档质检图单测（方案第⑦项验收）。
 *
 * 测试策略（与 eval-ops/graph.spec.ts 同模式）：
 *   - mock collector（DB + Chroma 采集层整体替换）+ mock model-provider（advisor LLM）
 *   - checkers 是纯函数，直接喂合成数据断言检出（不 mock）
 *   - 真实 StateGraph 执行（Send 并行 + fan-in）
 *
 * 覆盖：
 *   A. 纯规则 checkers：空块/重复块/乱码/页眉残留/分块计数对账/图片管线未跑/图片失败/兜底
 *   B. 图编排：全链路（collector → Send×3 → scorer → advisor → 报告）/ 文档不存在短路
 *   C. 评分口径：critical -15 / warning -5 / info -1 / 下限 0
 *   D. 开关门控：开关关不注册 / 开关开注册
 */

// ==================== Mock：采集层 / LLM / 日志 / SSE ====================

const mockCollect = jest.fn();
const mockListIds = jest.fn();

jest.mock('../logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./collector.js', () => ({
  collectDocQaData: (...args: unknown[]) => mockCollect(...args),
  listDocIdsForQa: (...args: unknown[]) => mockListIds(...args),
  setDocQaDataSource: jest.fn(),
}));

jest.mock('../model-provider.js', () => ({
  getCurrentModelId: jest.fn().mockReturnValue('deepseek:deepseek-v4-flash'),
  buildModelConfig: jest.fn().mockReturnValue({ provider: 'deepseek', model: 'deepseek-v4-flash' }),
  createRateLimitedLLM: jest.fn(() => ({
    withStructuredOutput: () => ({
      invoke: jest.fn(async () => ({
        raw: { usage_metadata: { input_tokens: 120, output_tokens: 80 } },
        parsed: {
          summary: '文档存在 2 个空块，主问题是解析器切分异常',
          fixes: [
            { code: 'empty_chunk', action: '删除空块后重新分块入库', risk: 'low' },
            { code: 'garbled_text', action: '检查源文件编码并人工重录', risk: 'manual_only' },
          ],
          verdict: 'block_recommended',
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
  startHeartbeat: jest.fn().mockReturnValue(null),
  stopHeartbeat: jest.fn(),
  sendAgentStatus: jest.fn(),
}));

import { buildDocQaGraph, buildReportMarkdown, scoreIssues } from './graph.js';
import { runDocQaAgent } from './runner.js';
import { DocQaError } from './errors.js';
import { runStructureChecker, runContentChecker, runMediaChecker } from './checkers.js';
import { clearAgents, getAgentCard, listAgentIds } from '../supervisor/agent-registry.js';
import type { DocQaCollected } from './state.js';

const sseMock = jest.requireMock('../sse-writer.js') as {
  sendAgentNode: jest.Mock;
  sendContent: jest.Mock;
  sendAgentStatus: jest.Mock;
};

// ==================== 合成数据工厂 ====================

function makeCollected(overrides: Partial<DocQaCollected> = {}): DocQaCollected {
  return {
    documentId: 1,
    title: '测试文档',
    found: true,
    parsingStatus: 'success',
    declaredChunkCount: 4,
    actualChunkCount: 4,
    chromaReachable: true,
    // 默认块文本必须 ≥30 字符（TOO_SMALL_CHARS 阈值）且互不重复，
    // 否则"干净文档"基线会误触发 chunk_too_small / duplicate_chunk
    chunkTexts: [
      '第一块正文内容，长度超过三十个字符的阈值线，避免触发过小块告警。',
      '第二块正文内容，保持足够的篇幅长度，确保顺利通过质检粒度阈值。',
      '第三块正文内容，与前两块文本互不重复，覆盖不同章节的正文段落。',
      '第四块正文内容，作为文档收尾段落，包含总结性的正文描述文字。',
    ],
    imageStats: {
      total: 3,
      processed: 3,
      failed: 0,
      pendingOrProcessing: 0,
      skipped: 0,
      noDescription: 0,
      fallbackLayer4: 0,
    },
    ...overrides,
  };
}

// ==================== A. 纯规则 checkers ====================

describe('content_checker 规则', () => {
  it('空块 → critical empty_chunk', () => {
    const issues = runContentChecker(
      makeCollected({ chunkTexts: ['正常内容块', '', '   ', '另一块'] }),
    );
    const empty = issues.find((i) => i.code === 'empty_chunk');
    expect(empty).toBeDefined();
    expect(empty?.severity).toBe('critical');
  });

  it('重复块占比超 5% → warning duplicate_chunk', () => {
    const t = '重复内容块文本';
    const issues = runContentChecker(
      makeCollected({ chunkTexts: [t, t, t, '独有块'] }),
    );
    expect(issues.find((i) => i.code === 'duplicate_chunk')).toBeDefined();
  });

  it('U+FFFD 乱码超 20% → critical garbled_text', () => {
    const bad = '数据\uFFFD\uFFFD\uFFFD损坏\uFFFD\uFFFD\uFFFD样本\uFFFD\uFFFD\uFFFD段落\uFFFD\uFFFD\uFFFD重建\uFFFD\uFFFD\uFFFD';
    const issues = runContentChecker(makeCollected({ chunkTexts: [bad] }));
    const g = issues.find((i) => i.code === 'garbled_text');
    expect(g).toBeDefined();
    expect(g?.severity).toBe('critical');
  });

  it('页眉残留（同一短行出现在多数块）→ warning header_residue', () => {
    const texts = Array.from({ length: 5 }, (_, i) => `第 3 页\n正文内容 ${i}，足够长以通过空块检查。`);
    const issues = runContentChecker(makeCollected({ chunkTexts: texts }));
    const h = issues.find((i) => i.code === 'header_residue');
    expect(h).toBeDefined();
    expect(h?.evidence).toContain('第 3 页');
  });

  it('干净文档 → 无发现', () => {
    const issues = runContentChecker(makeCollected());
    expect(issues).toHaveLength(0);
  });
});

describe('structure_checker 规则', () => {
  it('声明 10 块实际 4 块 → warning chunk_count_mismatch', () => {
    const issues = runStructureChecker(
      makeCollected({ declaredChunkCount: 10, actualChunkCount: 4 }),
    );
    const m = issues.find((i) => i.code === 'chunk_count_mismatch');
    expect(m).toBeDefined();
    expect(m?.severity).toBe('warning');
  });

  it('标题层级跳级 → info heading_level_break', () => {
    const issues = runStructureChecker(
      makeCollected({
        chunkTexts: ['# 一级标题\n内容', '### 三级标题\n内容（跳过二级）', '正常块'],
      }),
    );
    expect(issues.find((i) => i.code === 'heading_level_break')).toBeDefined();
  });
});

describe('media_checker 规则', () => {
  it('声明有图但明细表无记录 → critical image_pipeline_not_run', () => {
    const issues = runMediaChecker(
      makeCollected({
        imageStats: { total: 5, processed: 0, failed: 0, pendingOrProcessing: 0, skipped: 0, noDescription: 5, fallbackLayer4: 0 },
      }),
    );
    const p = issues.find((i) => i.code === 'image_pipeline_not_run');
    expect(p).toBeDefined();
    expect(p?.severity).toBe('critical');
  });

  it('部分图片失败 → warning image_failed', () => {
    const issues = runMediaChecker(
      makeCollected({
        imageStats: { total: 10, processed: 8, failed: 1, pendingOrProcessing: 1, skipped: 0, noDescription: 1, fallbackLayer4: 0 },
      }),
    );
    expect(issues.find((i) => i.code === 'image_failed')).toBeDefined();
  });

  it('Layer 4 兜底 → info image_metadata_fallback', () => {
    const issues = runMediaChecker(
      makeCollected({
        imageStats: { total: 4, processed: 4, failed: 0, pendingOrProcessing: 0, skipped: 0, noDescription: 0, fallbackLayer4: 2 },
      }),
    );
    const f = issues.find((i) => i.code === 'image_metadata_fallback');
    expect(f?.severity).toBe('info');
  });
});

// ==================== B. 图编排 ====================

describe('DocQa 图编排', () => {
  beforeEach(() => {
    mockCollect.mockReset();
    mockListIds.mockReset();
    for (const fn of Object.values(sseMock)) fn.mockClear?.();
  });

  it('全链路：采集 → 三 checker 并行 → 评分 → advisor → 报告 + 用量聚合', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        // 报告标题取 collected.documentId（采集结果的 ID 是数据真相源），
        // 所以 fixture 必须带上目标 ID，否则断言 '#42' 会拿到默认的 #1
        documentId: 42,
        chunkTexts: [
          '第一段正文内容完整，长度足够，用于验证质检图的全链路执行流程。',
          '',
          '第二段正文介绍数据采集层的实现方式，包含数据库与向量库的读取。',
          '第三段正文补充说明评分口径与修复建议的生成逻辑，文本长度达标。',
        ],
        imageStats: {
          total: 3, processed: 2, failed: 1, pendingOrProcessing: 0, skipped: 0,
          noDescription: 1, fallbackLayer4: 1,
        },
      }),
    );

    const usageList: Array<{ inputTokens: number; outputTokens: number }> = [];
    const result = await runDocQaAgent({
      documentId: 42,
      trigger: 'spec',
      userId: 'default',
      onUsageComplete: (u) => usageList.push(u),
    });

    const report = String(result.content);
    expect(report).toContain('文档质检报告 · #42');
    expect(report).toContain('empty_chunk');
    expect(report).toContain('image_failed');
    expect(report).toContain('修复建议');
    // advisor mock 用量上抛
    expect(usageList).toHaveLength(1);
    expect(usageList[0].inputTokens).toBe(120);
    expect(usageList[0].outputTokens).toBe(80);
    // collector + 3 checker + scorer + advisor + reporter 的 SSE 节点事件
    expect(sseMock.sendAgentNode.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  it('文档不存在：跳过 checker 短路到 scorer，报告含 critical', async () => {
    mockCollect.mockResolvedValue(makeCollected({ found: false, documentId: 999 }));

    const result = await runDocQaAgent({ documentId: 999, trigger: 'spec' });
    const report = String(result.content);
    expect(report).toContain('document_not_found');
    expect(report).toContain('不存在');
  });

  it('Chroma 可达但 0 块且声明 >0 → critical chunks_missing（分块缺失，区别于环境降级）', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        documentId: 100,
        declaredChunkCount: 93,
        actualChunkCount: 0,
        chromaReachable: true,
        chunkTexts: [],
      }),
    );

    const result = await runDocQaAgent({ documentId: 100, trigger: 'spec' });
    const report = String(result.content);
    expect(report).toContain('chunks_missing');
    expect(report).toContain('不可检索');
    expect(report).toMatch(/评分 85\/100/);
  });

  it('Chroma 不可达 → warning vector_store_unreachable（环境降级，非文档缺陷）', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        documentId: 101,
        declaredChunkCount: 93,
        actualChunkCount: 0,
        chromaReachable: false,
        chunkTexts: [],
      }),
    );

    const result = await runDocQaAgent({ documentId: 101, trigger: 'spec' });
    const report = String(result.content);
    expect(report).toContain('vector_store_unreachable');
    expect(report).not.toContain('chunks_missing');
    expect(report).toMatch(/评分 95\/100/);
  });
});

// ==================== C. 评分口径 ====================

describe('评分口径（scoreIssues 纯函数 + 图集成）', () => {
  it('critical×1 → 85 分且 verdict=critical_need_fix；同类缺陷聚合计一条', () => {
    const s = scoreIssues([
      { checker: 'content', code: 'empty_chunk', severity: 'critical', message: '8 个空块（聚合为一条）' },
    ]);
    expect(s.score).toBe(85);
    expect(s.verdict).toBe('critical_need_fix');
  });

  it('下限 0：7 条 critical 不出负分', () => {
    const issues = Array.from({ length: 7 }, (_, i) => ({
      checker: 'content' as const,
      code: `defect_${i}`,
      severity: 'critical' as const,
      message: 'x',
    }));
    expect(scoreIssues(issues).score).toBe(0);
  });

  it('干净 → 100 pass；仅 warning → pass_with_warnings', () => {
    expect(scoreIssues([]).verdict).toBe('pass');
    const w = scoreIssues([
      { checker: 'media', code: 'image_failed', severity: 'warning', message: 'x' },
    ]);
    expect(w.score).toBe(95);
    expect(w.verdict).toBe('pass_with_warnings');
  });

  it('图集成：空块 + 图片管线未跑 → 70 分（两条 critical 累计）', async () => {
    mockCollect.mockResolvedValue(
      makeCollected({
        documentId: 7,
        // 非空块必须 ≥30 字符且互不重复：'ok块' 这种短重复文本会额外触发
        // chunk_too_small(-5) + duplicate_chunk(-5)，70 分预期就不成立了
        chunkTexts: [
          '这一块是正常的正文内容，长度足够通过粒度阈值检查的判定标准。',
          '',
          '第二处正文段落，讲述系统架构设计与模块划分，文本长度同样达标。',
          '第三处正文段落，补充了部署流程与运维注意事项的详细描述文字。',
        ],
        imageStats: {
          total: 5, processed: 0, failed: 0, pendingOrProcessing: 0, skipped: 0,
          noDescription: 5, fallbackLayer4: 0,
        },
      }),
    );
    const result = await runDocQaAgent({ documentId: 7, trigger: 'spec' });
    expect(String(result.content)).toMatch(/评分 70\/100/);
  });

  it('图集成：干净文档 → 100 分 pass', async () => {
    mockCollect.mockResolvedValue(makeCollected({ documentId: 8 }));
    const result = await runDocQaAgent({ documentId: 8, trigger: 'spec' });
    const report = String(result.content);
    expect(report).toMatch(/评分 100\/100/);
    expect(report).toContain('未检出质量缺陷');
  });
});

// ==================== D. 开关门控 ====================

describe('DocQa AgentCard 开关门控', () => {
  beforeEach(() => {
    jest.resetModules();
    clearAgents();
  });

  it('开关关闭（默认）→ doc-qa 不注册', () => {
    jest.doMock('../config.js', () => ({
      config: {
        docQaAgentEnabled: false,
        evalOpsAgentEnabled: false,
        researchAgentEnabled: false,
        supervisorEnabled: false,
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const card = require('./card.js') as { DOC_QA_AGENT_CARD: { id: string } };
    expect(card.DOC_QA_AGENT_CARD.id).toBe('doc-qa');
    expect(listAgentIds()).not.toContain('doc-qa');
    expect(getAgentCard('doc-qa')).toBeUndefined();
  });

  it('开关开启 → doc-qa 注册且入 Supervisor 枚举', () => {
    jest.doMock('../config.js', () => ({
      config: {
        docQaAgentEnabled: true,
        evalOpsAgentEnabled: false,
        researchAgentEnabled: false,
        supervisorEnabled: false,
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { listAgentIds, getAgentCard } = require('../supervisor/agent-registry.js') as typeof import('../supervisor/agent-registry.js');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('./card.js');
    expect(listAgentIds()).toContain('doc-qa');
    expect(getAgentCard('doc-qa')?.toolNames).toContain('document_ops');
  });
});

// 保留 import 避免 noUnusedLocals（buildDocQaGraph 在图编排用例内经 runDocQaAgent 间接覆盖）
void buildDocQaGraph;
void DocQaError;
