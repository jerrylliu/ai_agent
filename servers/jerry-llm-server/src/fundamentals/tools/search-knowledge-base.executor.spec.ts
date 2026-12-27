/**
 * fundamentals/tools/search-knowledge-base.executor.spec.ts
 *
 * 二段式检索（S4.1）行为测试：
 *   1. 召回阶段按 max(top_k, config.rerankCandidatePool) 宽取（传给 multiHop / hybrid 的 topK）
 *   2. 精排后按 LLM 请求的 top_k 收口截断 —— 最终返回条数不因宽召回膨胀
 *   3. 重排关闭时同样收口（原始 score 排序取前 top_k）
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// config 整体 mock：避免 zod fail-fast 依赖完整环境变量
jest.mock('../config', () => ({
  config: { rerankCandidatePool: 30 },
}));

jest.mock('../vector-store', () => {
  const actualIdentity = jest.requireActual(
    '../vector-store/chunk-identity',
  ) as { chunkIdentityKey: (r: unknown) => string };
  return {
    hybridSearchKnowledgeBase: jest.fn(),
    fetchEntriesByNo: jest.fn().mockResolvedValue([]),
    fetchGroupNeighbors: jest.fn().mockResolvedValue([]),
    chunkIdentityKey: actualIdentity.chunkIdentityKey,
  };
});
jest.mock('../vector-store/query-rewriter', () => ({
  rewriteQuery: jest.fn(),
}));
jest.mock('../vector-store/multi-hop-search', () => ({
  multiHopSearch: jest.fn(),
}));
jest.mock('../vector-store/result-reranker', () => ({
  rerankResults: jest.fn(),
}));
// rag-service 是重型模块（拉起 TypeORM 等依赖），executor 只用到图片补查与父块去重两个函数
jest.mock('../rag-service', () => ({
  PARENT_QUOTA: 3,
  enrichWithImageDescriptions: jest.fn().mockResolvedValue(undefined),
  // 去重逻辑与 rag-service.ts 中实现保持一致（内联真实实现，行为测试才有意义）
  dedupeByNormalizedContent: (results: Array<{ content: string }>) => {
    const seen = new Set<string>();
    return results.filter((r) => {
      const key = r.content.replace(/\s+/g, ' ').trim();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  },
}));

// KG 图补充位不在本测试关注范围：mock 掉避免拉起 kg-core/kg-index（模块加载期读 config.kg）与模型层。
// 返回空补充 = kgEnabled 关闭时的等价行为，检索链路与纯基线一致。
jest.mock('../kg/kg-link', () => ({
  collectBaselineDocIds: jest.fn().mockReturnValue([]),
  resolveGraphSupplements: jest.fn().mockResolvedValue([]),
  fuseGraphSupplements: jest.fn((baseline: unknown[]) => baseline),
}));

import {
  executeSearchKnowledgeBase,
  parseRequestedEntryNos,
} from './search-knowledge-base';
import { multiHopSearch } from '../vector-store/multi-hop-search';
import {
  hybridSearchKnowledgeBase,
  fetchEntriesByNo,
  fetchGroupNeighbors,
} from '../vector-store';
import { rerankResults } from '../vector-store/result-reranker';
import { rewriteQuery } from '../vector-store/query-rewriter';

const mockedMultiHop = multiHopSearch as jest.Mock;
const mockedHybrid = hybridSearchKnowledgeBase as jest.Mock;
const mockedRerank = rerankResults as jest.Mock;
const mockedRewrite = rewriteQuery as jest.Mock;
const mockedFetchEntriesByNo = fetchEntriesByNo as jest.Mock;
const mockedFetchGroupNeighbors = fetchGroupNeighbors as jest.Mock;

/** 构造 n 条递减分数的检索结果（模拟宽召回池） */
function makeWidePool(n: number): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => ({
    content: `chunk-${i}`,
    score: (n - i) / n, // 1.0 → 递减
    metadata: { documentId: `doc-${i}` },
  }));
}

/** rerank 透传 mock：打乱顺序返回（模拟精排重排序），并补 rerankScore 字段 */
function passthroughRerankShuffled(): void {
  mockedRerank.mockImplementation(
    async (_query: string, results: Array<Record<string, unknown>>) =>
      [...results]
        .reverse()
        .map((r) => ({ ...r, originalScore: r.score, rerankScore: r.score })),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedRewrite.mockResolvedValue({
    mainQuery: '',
    subQueries: [],
    keywords: [],
    wasRewritten: false,
    queryType: 'keyword',
    hypotheticalAnswer: '',
  });
});

describe('二段式检索：宽召回', () => {
  it('multi-hop 路径：应以候选池宽度（30）而非 LLM top_k 调用 multiHopSearch', async () => {
    mockedMultiHop.mockResolvedValue({
      results: makeWidePool(30),
      hopsExecuted: 1,
      hopDetails: [],
    });
    passthroughRerankShuffled();

    await executeSearchKnowledgeBase({ query: '测试查询', top_k: 3 });

    expect(mockedMultiHop).toHaveBeenCalledTimes(1);
    expect(mockedMultiHop.mock.calls[0][2]).toBe(30);
  });

  it('单跳路径：应以候选池宽度（30）调用 hybridSearchKnowledgeBase', async () => {
    mockedHybrid.mockResolvedValue(makeWidePool(30));
    passthroughRerankShuffled();

    await executeSearchKnowledgeBase({
      query: '测试查询',
      top_k: 3,
      _options: { enableMultiHop: false },
    });

    expect(mockedHybrid).toHaveBeenCalledTimes(1);
    expect(mockedHybrid.mock.calls[0][1]).toBe(30);
  });

  it('LLM 显式要更多结果（top_k > 候选池）时以 LLM 为准', async () => {
    mockedMultiHop.mockResolvedValue({
      results: makeWidePool(30),
      hopsExecuted: 1,
      hopDetails: [],
    });
    passthroughRerankShuffled();

    await executeSearchKnowledgeBase({ query: '测试查询', top_k: 50 });

    expect(mockedMultiHop.mock.calls[0][2]).toBe(50);
  });
});

describe('二段式检索：收口截断', () => {
  it('精排后按 top_k 截断：30 条候选只返回 3 条且按分数降序', async () => {
    mockedMultiHop.mockResolvedValue({
      results: makeWidePool(30),
      hopsExecuted: 1,
      hopDetails: [],
    });
    passthroughRerankShuffled();

    const result = await executeSearchKnowledgeBase({
      query: '测试查询',
      top_k: 3,
    });

    expect(result.results).toHaveLength(3);
    expect(result.results.map((r) => r.score)).toEqual([
      1, 0.9666666666666667, 0.9333333333333333,
    ]);
    expect(result.results[0].content).toBe('chunk-0');
  });

  it('重排关闭时同样按原始分数收口到 top_k', async () => {
    mockedMultiHop.mockResolvedValue({
      results: makeWidePool(30),
      hopsExecuted: 1,
      hopDetails: [],
    });

    const result = await executeSearchKnowledgeBase({
      query: '测试查询',
      top_k: 3,
      _options: { enableRerank: false },
    });

    expect(mockedRerank).not.toHaveBeenCalled();
    expect(result.results).toHaveLength(3);
    expect(result.results[0].content).toBe('chunk-0');
  });
});

describe('二段式检索：父块去重', () => {
  it('精排池出现同父块重复文本（含空白差异）时，去重让唯一块补位', async () => {
    const pool = [
      { content: 'parent-A', score: 1.0, metadata: { documentId: 'd1' } },
      { content: 'parent-A  ', score: 0.95, metadata: { documentId: 'd1' } },
      { content: 'parent-B', score: 0.9, metadata: { documentId: 'd2' } },
    ];
    mockedMultiHop.mockResolvedValue({
      results: pool,
      hopsExecuted: 1,
      hopDetails: [],
    });
    mockedRerank.mockImplementation(
      async (_query: string, results: Array<Record<string, unknown>>) =>
        results.map((r) => ({
          ...r,
          originalScore: r.score,
          rerankScore: r.score,
        })),
    );

    const result = await executeSearchKnowledgeBase({
      query: '测试查询',
      top_k: 3,
    });

    expect(result.results.map((r) => r.content)).toEqual([
      'parent-A',
      'parent-B',
    ]);
  });
});

describe('parseRequestedEntryNos', () => {
  it('解析"第 3、8、15、21、25 条工具的完整信息"', () => {
    expect(
      parseRequestedEntryNos('请列出清单中第 3、8、15、21、25 条工具的完整信息，标注来源'),
    ).toEqual([3, 8, 15, 21, 25]);
  });

  it('支持单个条目与"和/与"连接、去重保序', () => {
    expect(parseRequestedEntryNos('看看第5条')).toEqual([5]);
    expect(parseRequestedEntryNos('第 2 条和第 4 条，以及第 2 条')).toEqual([
      2, 4,
    ]);
  });

  it('兜底解析无"第"字的枚举："3、8、15 条"', () => {
    expect(parseRequestedEntryNos('3、8、15 条分别是什么')).toEqual([3, 8, 15]);
  });

  it('无条目序号语义的文本返回空数组（不误伤年份等数字）', () => {
    expect(parseRequestedEntryNos('2024 年有哪些变化')).toEqual([]);
    expect(parseRequestedEntryNos(undefined)).toEqual([]);
  });
});

describe('逐条型：显式条目序号命中优先合并', () => {
  const entryHit = (no: number) => ({
    content: `条目${no}内容`,
    score: 1,
    metadata: {
      documentId: 'doc-list',
      source: 'list.md',
      entry_index: no - 1,
      entry_no: no,
      chunk_id: `entry-${no}`,
    },
  });

  it('精确序号召回排前（按请求顺序），语义结果补位且按身份键去重', async () => {
    mockedFetchEntriesByNo.mockResolvedValue([entryHit(3), entryHit(8)]);
    mockedMultiHop.mockResolvedValue({
      results: [
        { content: '条目3内容', score: 0.9, metadata: { documentId: 'doc-list', chunk_id: 'entry-3' } },
        { content: '语义块A', score: 0.8, metadata: { documentId: 'doc-a', chunk_id: 'sem-a' } },
        { content: '语义块B', score: 0.7, metadata: { documentId: 'doc-b', chunk_id: 'sem-b' } },
      ],
      hopsExecuted: 1,
      hopDetails: [],
    });
    passthroughRerankShuffled();

    const result = await executeSearchKnowledgeBase({
      query: '请列出第 3、8 条',
      top_k: 3,
    });

    expect(mockedFetchEntriesByNo).toHaveBeenCalledWith(
      [3, 8],
      undefined,
    );
    // 精确命中的两条排前（按请求序号 3、8 顺序），语义补位 1 条
    expect(result.results.slice(0, 2).map((r) => r.content)).toEqual([
      '条目3内容',
      '条目8内容',
    ]);
    expect(result.results).toHaveLength(3);
    // 语义池里的"条目3内容"已按身份键去重，不重复占位
    expect(result.results.filter((r) => r.content === '条目3内容')).toHaveLength(1);
  });

  it('优先用 originalQuery 解析序号（改写会洗掉序号）', async () => {
    mockedFetchEntriesByNo.mockResolvedValue([entryHit(5)]);
    mockedHybrid.mockResolvedValue([
      { content: '语义块', score: 0.5, metadata: { documentId: 'doc-a' } },
    ]);

    await executeSearchKnowledgeBase(
      { query: '查询改写后的句子', top_k: 3, _options: { enableMultiHop: false, enableRerank: false } },
      { originalQuery: '请列出清单第 5 条' },
    );

    expect(mockedFetchEntriesByNo).toHaveBeenCalledWith([5], undefined);
  });

  it('条目结果附带同组邻条（_groupNeighbors）供上下文背景渲染', async () => {
    mockedFetchEntriesByNo.mockResolvedValue([entryHit(3)]);
    mockedFetchGroupNeighbors.mockResolvedValue([
      { entryIndex: 3, entryNo: 4, text: '条目4内容' },
    ]);
    mockedHybrid.mockResolvedValue([
      { content: '语义块', score: 0.5, metadata: { documentId: 'doc-a' } },
    ]);

    const result = await executeSearchKnowledgeBase(
      { query: '请列出第 3 条', top_k: 2, _options: { enableMultiHop: false, enableRerank: false } },
    );

    expect(mockedFetchGroupNeighbors).toHaveBeenCalled();
    expect(result.results[0]?.metadata?._groupNeighbors).toEqual([
      { entryIndex: 3, entryNo: 4, text: '条目4内容' },
    ]);
  });
});
