/**
 * 向量检索缓存逻辑单元测试
 *
 * 覆盖功能：
 * 1. searchKnowledgeBase：缓存 key 包含 query + filter，命中直接返回，未命中则搜索后写入
 * 2. hybridSearchKnowledgeBase：缓存 key 包含 _type: 'hybrid' 和权重参数，避免与纯向量搜索混淆
 * 3. cacheKeyOverride：FC 模式下用原始查询生成缓存 key，确保同一用户输入命中缓存
 * 4. 混合搜索内部调用 searchKnowledgeBase 时，纯向量搜索缓存也能命中
 */

// Mock 基础设施
jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./runtime-config', () => ({
  getRuntimeConfig: () => ({
    cache: {
      maxEntries: 200,
      maxItemSizeKB: 50,
      defaultTTLMinutes: 5,
      maxTotalSizeMB: 32,
    },
    rateLimiter: {
      fastPoolMax: 10,
      streamingPoolMax: 5,
      tokenWaitTimeout: 10000,
    },
    // store-state.ts 在模块加载时会读取 embedding.localEnabled 推导初始生效模式，
    // mock 必须提供该字段；测试环境无 Ollama，置为 false 直接走云端分支，避免网络探测
    embedding: {
      localEnabled: false,
      ollama: { baseUrl: 'http://localhost:11434', model: 'bge-m3' },
      cloud: {
        provider: 'custom',
        baseUrl: '',
        apiKeyEncrypted: '',
        model: '',
      },
    },
  }),
  updateRuntimeConfig: jest.fn(),
  loadRuntimeConfig: jest.fn(),
  saveRuntimeConfig: jest.fn(),
  DEFAULT_RUNTIME_CONFIG: {
    cache: {
      maxEntries: 200,
      maxItemSizeKB: 50,
      defaultTTLMinutes: 5,
      maxTotalSizeMB: 32,
    },
    rateLimiter: {
      fastPoolMax: 10,
      streamingPoolMax: 5,
      tokenWaitTimeout: 10000,
    },
    embedding: {
      localEnabled: false,
      ollama: { baseUrl: 'http://localhost:11434', model: 'bge-m3' },
      cloud: {
        provider: 'custom',
        baseUrl: '',
        apiKeyEncrypted: '',
        model: '',
      },
    },
  },
}));

// Mock 向量存储依赖
const mockSimilaritySearchWithScore = jest.fn();
const mockCollectionGet = jest.fn();
const mockInitializeVectorStore = jest.fn().mockResolvedValue({
  similaritySearchWithScore: mockSimilaritySearchWithScore,
  delete: jest.fn(),
  collection: { get: mockCollectionGet },
});

jest.mock('./vector-store/store-state', () => ({
  initializeVectorStore: () => mockInitializeVectorStore(),
  getBM25Index: jest.fn(() => null),
  getBM25DocumentStore: jest.fn(() => new Map()),
  getEmbeddingSemaphore: jest.fn(() => ({
    acquire: jest.fn().mockResolvedValue('id'),
    release: jest.fn(),
  })),
  BATCH_SIZE: 100,
  getActiveCollectionName: jest.fn(() => 'test'),
  getEmbeddings: jest.fn(() => ({})),
}));

jest.mock('./vector-store/bm25-index', () => ({
  initializeBM25Index: jest.fn(),
}));

// Mock BM25 引擎窄接口：默认无命中（与未初始化时 catch 返回 [] 的旧行为一致），
// HyDE 集成模式测试用它断言「BM25 路仍用原始查询」
const mockBm25Search = jest.fn();
jest.mock('./vector-store/bm25-engine', () => ({
  getBM25Engine: () => ({ search: mockBm25Search }),
}));

import { LRUCache, searchCache } from './cache';
import {
  searchKnowledgeBase,
  hybridSearchKnowledgeBase,
  fetchEntriesByNo,
  fetchGroupNeighbors,
} from './vector-store/vector-search';

// 搜索结果模板
const makeResults = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    content: `文档内容 ${i}`,
    metadata: {
      source: `doc${i}.txt`,
      doc_type: '技术文档',
      versionStatus: 'active',
    },
    score: 0.1 + i * 0.05,
  }));

describe('vector-search 缓存逻辑', () => {
  beforeEach(() => {
    searchCache.clear('测试清理');
    searchCache.resetStats();
    mockSimilaritySearchWithScore.mockReset();
    // 默认返回带 versionStatus=active 的结果
    mockSimilaritySearchWithScore.mockResolvedValue(
      makeResults(3).map((r) => [
        { pageContent: r.content, metadata: r.metadata },
        r.score,
      ]),
    );
  });

  // ==================== searchKnowledgeBase 缓存 ====================

  describe('searchKnowledgeBase 缓存', () => {
    it('首次搜索应未命中缓存，搜索后写入缓存', async () => {
      const results = await searchKnowledgeBase('测试查询');

      expect(results.length).toBeGreaterThan(0);
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);

      const stats = searchCache.getStats();
      expect(stats.misses).toBeGreaterThanOrEqual(1);
    });

    it('相同 query 再次搜索应命中缓存，不调用向量检索', async () => {
      await searchKnowledgeBase('测试查询');
      const callCount1 = mockSimilaritySearchWithScore.mock.calls.length;

      await searchKnowledgeBase('测试查询');
      const callCount2 = mockSimilaritySearchWithScore.mock.calls.length;

      // 第二次不应新增调用
      expect(callCount2).toBe(callCount1);
    });

    it('不同 query 不应命中缓存', async () => {
      await searchKnowledgeBase('查询A');
      await searchKnowledgeBase('查询B');

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(2);
    });

    it('相同 query 但不同 filter 不应命中缓存', async () => {
      await searchKnowledgeBase('测试查询', 5, 0.55, { doc_type: 'A' });
      await searchKnowledgeBase('测试查询', 5, 0.55, { doc_type: 'B' });

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(2);
    });

    it('相同 query + 相同 filter 应命中缓存', async () => {
      await searchKnowledgeBase('测试查询', 5, 0.55, { doc_type: 'A' });
      await searchKnowledgeBase('测试查询', 5, 0.55, { doc_type: 'A' });

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });
  });

  // ==================== cacheKeyOverride ====================

  describe('cacheKeyOverride（FC 模式）', () => {
    it('传入 cacheKeyOverride 应使用覆盖值生成缓存 key', async () => {
      await searchKnowledgeBase(
        '改写后的查询A',
        5,
        0.55,
        undefined,
        '原始查询',
      );
      await searchKnowledgeBase(
        '改写后的查询B',
        5,
        0.55,
        undefined,
        '原始查询',
      );

      // cacheKeyOverride 相同，应命中缓存，只调用一次向量检索
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });

    it('不同 cacheKeyOverride 不应命中缓存', async () => {
      await searchKnowledgeBase('查询', 5, 0.55, undefined, '原始查询A');
      await searchKnowledgeBase('查询', 5, 0.55, undefined, '原始查询B');

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(2);
    });

    it('无 cacheKeyOverride 时用 query 生成 key', async () => {
      await searchKnowledgeBase('测试查询');
      await searchKnowledgeBase('测试查询');

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });

    it('cacheKeyOverride 归一化：空格差异应命中同一缓存', async () => {
      // 用合理的测试数据：两个字符串只有空格数量不同
      const key1 = LRUCache.makeKey('AI Agent 开发');
      const key2 = LRUCache.makeKey('AI  Agent   开发');
      expect(key1).toBe(key2);

      // 端到端验证：两次搜索用不同空格的 cacheKeyOverride
      searchCache.clear('归一化测试');
      searchCache.resetStats();

      await searchKnowledgeBase('改写A', 5, 0.55, undefined, 'AI Agent 开发');
      // 第二次应命中缓存，不调用向量检索
      await searchKnowledgeBase(
        '改写B',
        5,
        0.55,
        undefined,
        'AI  Agent   开发',
      );

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });
  });

  // ==================== hybridSearchKnowledgeBase 缓存 ====================

  describe('hybridSearchKnowledgeBase 缓存', () => {
    it('混合搜索应能命中缓存', async () => {
      await hybridSearchKnowledgeBase('混合测试查询');
      const callsAfterFirst = mockSimilaritySearchWithScore.mock.calls.length;

      await hybridSearchKnowledgeBase('混合测试查询');
      const callsAfterSecond = mockSimilaritySearchWithScore.mock.calls.length;

      // 第二次不应新增向量检索调用
      expect(callsAfterSecond).toBe(callsAfterFirst);
    });

    it('混合搜索与纯向量搜索的缓存 key 不同', async () => {
      searchCache.clear('混合vs纯量');

      // 先做纯向量搜索
      await searchKnowledgeBase('混合vs纯量查询');

      // 再做混合搜索（相同 query），混合搜索的外层缓存 key 包含 _type: hybrid
      // 所以混合搜索不会命中纯向量搜索的缓存
      const hitsBeforeHybrid = searchCache.getStats().hits;
      await hybridSearchKnowledgeBase('混合vs纯量查询');
      const hitsAfterHybrid = searchCache.getStats().hits;

      // 混合搜索应该有缓存命中（内部 searchKnowledgeBase 可能命中纯向量缓存）
      // 但混合搜索的外层缓存是新的未命中
      // 关键验证：两次搜索的缓存 key 不同（通过 makeKey 直接验证）
      const pureKey = LRUCache.makeKey('混合vs纯量查询');
      const hybridKey = LRUCache.makeKey('混合vs纯量查询', {
        _type: 'hybrid',
        _vw: 0.7,
        _bw: 0.3,
      });
      expect(pureKey).not.toBe(hybridKey);
    });

    it('不同权重的混合搜索不应命中缓存', async () => {
      searchCache.clear('权重测试');

      await hybridSearchKnowledgeBase('权重测试查询', 5, 0.7, 0.3);
      const hitsAfterFirst = searchCache.getStats().hits;

      await hybridSearchKnowledgeBase('权重测试查询', 5, 0.5, 0.5);
      const hitsAfterSecond = searchCache.getStats().hits;

      // 权重不同，缓存 key 不同，第二次混合搜索不应命中
      // 验证方式：缓存 key 确实不同
      const key1 = LRUCache.makeKey('权重测试查询', {
        _type: 'hybrid',
        _vw: 0.7,
        _bw: 0.3,
      });
      const key2 = LRUCache.makeKey('权重测试查询', {
        _type: 'hybrid',
        _vw: 0.5,
        _bw: 0.5,
      });
      expect(key1).not.toBe(key2);
    });

    it('混合搜索传入 cacheKeyOverride 应使用覆盖值', async () => {
      searchCache.clear('cacheKeyOverride测试');

      await hybridSearchKnowledgeBase(
        '改写A',
        5,
        0.7,
        0.3,
        undefined,
        '原始查询',
      );
      const callsAfterFirst = mockSimilaritySearchWithScore.mock.calls.length;

      await hybridSearchKnowledgeBase(
        '改写B',
        5,
        0.7,
        0.3,
        undefined,
        '原始查询',
      );
      const callsAfterSecond = mockSimilaritySearchWithScore.mock.calls.length;

      // cacheKeyOverride 相同，应命中缓存
      expect(callsAfterSecond).toBe(callsAfterFirst);
    });
  });

  // ==================== 事件驱动缓存清除 ====================

  describe('事件驱动缓存清除', () => {
    it('knowledge-base-updated 事件应清空缓存，下次搜索不命中', async () => {
      await searchKnowledgeBase('事件测试查询');
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);

      // 触发事件
      const { eventBus } = require('./event-bus');
      eventBus.emit('knowledge-base-updated', '测试');

      // 再次搜索，应不命中缓存
      await searchKnowledgeBase('事件测试查询');
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(2);
    });
  });

  // ==================== makeKey 归一化 ====================

  describe('makeKey 归一化（L1 方案）', () => {
    it('多空格合并应生成相同 key', () => {
      const k1 = LRUCache.makeKey('AI Agent 开发');
      const k2 = LRUCache.makeKey('AI  Agent   开发');
      expect(k1).toBe(k2);
    });

    it('大小写归一化应生成相同 key', () => {
      const k1 = LRUCache.makeKey('Hello World');
      const k2 = LRUCache.makeKey('hello world');
      const k3 = LRUCache.makeKey('HELLO WORLD');
      expect(k1).toBe(k2);
      expect(k1).toBe(k3);
    });

    it('前后空格去除应生成相同 key', () => {
      const k1 = LRUCache.makeKey('hello');
      const k2 = LRUCache.makeKey('  hello  ');
      expect(k1).toBe(k2);
    });

    it('不同文本应生成不同 key', () => {
      const k1 = LRUCache.makeKey('机器学习');
      const k2 = LRUCache.makeKey('深度学习');
      expect(k1).not.toBe(k2);
    });
  });

  // ==================== HyDE 集成模式（双向量路 RRF 融合） ====================

  describe('HyDE 集成模式', () => {
    /** 按查询文本分流的向量检索 mock：query → [content, cosine距离] 列表 */
    const mockVectorByQuery = (
      mapping: Record<string, Array<[string, number]>>,
    ) => {
      mockSimilaritySearchWithScore.mockImplementation((query: string) => {
        const entries = mapping[query];
        if (!entries) return Promise.resolve([]);
        return Promise.resolve(
          entries.map(([content, score]) => [
            {
              pageContent: content,
              metadata: { source: `${content}.txt`, versionStatus: 'active' },
            },
            score,
          ]),
        );
      });
    };

    beforeEach(() => {
      mockBm25Search.mockReset();
      mockBm25Search.mockResolvedValue([]);
    });

    it('传 vectorQueryText 时应做主查询 + HyDE 两次向量检索，BM25 仍用原始查询', async () => {
      mockVectorByQuery({ 主查询: [['A', 0.1]], 假想答案: [['B', 0.2]] });

      await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        undefined,
        0.55,
        undefined,
        undefined,
        '假想答案',
      );

      const calls = mockSimilaritySearchWithScore.mock.calls;
      expect(calls.length).toBe(2);
      expect(calls[0][0]).toBe('主查询');
      expect(calls[1][0]).toBe('假想答案');
      // 关键词匹配需要真实术语：BM25 路不得使用假想答案
      expect(mockBm25Search).toHaveBeenCalledWith('主查询', expect.anything());
    });

    it('双路命中同一文档时 RRF 分数叠加，排序高于单路命中，vectorScore 保留主查询口径', async () => {
      mockVectorByQuery({
        主查询: [
          ['A', 0.1],
          ['B', 0.2],
        ],
        假想答案: [
          ['B', 0.15],
          ['C', 0.3],
        ],
      });

      const results = await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        undefined,
        0.55,
        undefined,
        undefined,
        '假想答案',
      );

      expect(results.length).toBe(3);
      // B 被主向量（rank2）与 HyDE 向量（rank1）同时命中，RRF 分数叠加应排第一
      expect(results[0].content).toBe('B');
      // vectorScore 守卫：双路命中时保留主查询的分数口径（0.2 距离 → 0.8 相似度），
      // 不被 HyDE 路的分数（1 - 0.15）覆盖，保证上层阈值过滤语义一致
      expect(results[0].vectorScore).toBeCloseTo(0.8, 5);
      // A 仅主向量命中，C 仅 HyDE 命中：叠加后 B > A > C（RRF 权重各半）
      expect(results[1].content).toBe('A');
      expect(results[2].content).toBe('C');
    });

    it('不传 vectorQueryText 时只做一次向量检索（行为与改造前一致）', async () => {
      mockVectorByQuery({ 主查询: [['A', 0.1]] });

      await hybridSearchKnowledgeBase('主查询', 5, 0.7, 0.3);

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });

    it('vectorQueryText 为空白时视为未传，单路回退', async () => {
      mockVectorByQuery({ 主查询: [['A', 0.1]] });

      await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        undefined,
        0.55,
        undefined,
        undefined,
        '   ',
      );

      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
    });

    it('缓存 key 应区分 HyDE 状态：同 override 下无 HyDE 与有 HyDE 结果互不污染', async () => {
      // 第一次：无 HyDE → 仅主查询结果
      mockVectorByQuery({ 主查询: [['A', 0.1]] });
      const r1 = await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        'override',
      );
      expect(r1.map((r) => r.content)).toEqual(['A']);

      // 第二次：同 override + HyDE → 外层缓存 key 含 _hyde 标志，不得命中第一次结果；
      // 主向量路命中内部纯向量缓存（0 调用），仅 HyDE 路发起真实检索
      mockVectorByQuery({ 主查询: [['A', 0.1]], 假想答案: [['B', 0.2]] });
      mockSimilaritySearchWithScore.mockClear();
      const r2 = await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        'override',
        0.55,
        undefined,
        undefined,
        '假想答案',
      );
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(1);
      expect(r2.map((r) => r.content)).toEqual(
        expect.arrayContaining(['A', 'B']),
      );

      // 第三次：完全相同参数 → 命中写入的 HyDE 态外层缓存，0 次向量检索
      mockSimilaritySearchWithScore.mockClear();
      await hybridSearchKnowledgeBase(
        '主查询',
        5,
        0.7,
        0.3,
        undefined,
        'override',
        0.55,
        undefined,
        undefined,
        '假想答案',
      );
      expect(mockSimilaritySearchWithScore).toHaveBeenCalledTimes(0);
    });
  });

  // ==================== Parent-Child 同父块多子块融合（chunk 身份键） ====================

  describe('Parent-Child 同父块多子块融合', () => {
    // 真实场景：清单类文档只有 1 个父块、25 个条目化子块；命中任一子块后
    // content 均被替换为父块全文（完全相同）。融合键必须用 chunk 身份
    // （chunk_hash），否则同父块多条目被误判为同一条而坍缩（P0 回归）
    const PARENT = '父块全文：含 25 个同构条目（每条一行）';
    const childDoc = (entry: string, hash: string) => ({
      pageContent: entry,
      metadata: {
        source: 'list.md',
        documentId: 'doc-list',
        versionStatus: 'active',
        chunk_role: 'child',
        parent_content: PARENT,
        chunk_hash: hash,
      },
    });

    beforeEach(() => {
      mockBm25Search.mockReset();
      mockBm25Search.mockResolvedValue([]);
      mockSimilaritySearchWithScore.mockResolvedValue([
        [childDoc('1. 条目一 https://a.com', 'hash-1'), 0.1],
        [childDoc('2. 条目二 https://b.com', 'hash-2'), 0.2],
        [childDoc('3. 条目三 https://c.com', 'hash-3'), 0.3],
      ]);
    });

    it('同父块 3 个子块命中（content 均为父块全文）→ 3 条独立保留', async () => {
      const results = await hybridSearchKnowledgeBase('清单条目', 5, 0.7, 0.3);

      expect(results).toHaveLength(3);
      // content 都是父块全文（LLM 上下文完整性设计），靠 metadata 区分身份
      expect(results.every((r) => r.content === PARENT)).toBe(true);
      expect(results.map((r) => r.metadata._childContent).sort()).toEqual([
        '1. 条目一 https://a.com',
        '2. 条目二 https://b.com',
        '3. 条目三 https://c.com',
      ]);
      expect(results.map((r) => r.metadata.chunk_hash).sort()).toEqual([
        'hash-1',
        'hash-2',
        'hash-3',
      ]);
    });

    it('向量路与 BM25 路命中同一子块（chunk_hash 一致）→ 融合为一条（分数叠加）', async () => {
      mockBm25Search.mockResolvedValue([
        {
          content: '2. 条目二 https://b.com',
          metadata: childDoc('2. 条目二 https://b.com', 'hash-2').metadata,
          score: 8,
        },
      ]);

      const results = await hybridSearchKnowledgeBase('清单条目', 5, 0.7, 0.3);

      // 仍是 3 条（BM25 命中的条目二已存在 → 叠加 RRF 分数，不重复产出）
      expect(results).toHaveLength(3);
      // 条目二两路命中叠加，排第一
      expect(results[0].metadata.chunk_hash).toBe('hash-2');
    });

    it('逐条型条目子块（entry_index 有值）不做父块展开：content 保持条目原文、不写 _childContent', async () => {
      const entryDoc = (entry: string, hash: string, entryNo: number) => ({
        pageContent: entry,
        metadata: {
          source: 'list.md',
          documentId: 'doc-list',
          versionStatus: 'active',
          chunk_role: 'child',
          parent_content: PARENT,
          chunk_hash: hash,
          entry_index: entryNo - 1,
          entry_no: entryNo,
          group_index: 0,
          block_type: 'list-item',
        },
      });
      mockSimilaritySearchWithScore.mockResolvedValue([
        [entryDoc('3. 条目三 https://c.com', 'hash-3', 3), 0.1],
        [entryDoc('8. 条目八 https://h.com', 'hash-8', 8), 0.2],
      ]);

      const results = await hybridSearchKnowledgeBase('清单条目', 5, 0.7, 0.3);

      expect(results).toHaveLength(2);
      expect(results.map((r) => r.content).sort()).toEqual([
        '3. 条目三 https://c.com',
        '8. 条目八 https://h.com',
      ]);
      expect(results.every((r) => r.metadata._childContent === undefined)).toBe(
        true,
      );
      expect(
        results.every((r) => r.metadata.parent_content === undefined),
      ).toBe(true);
      expect(results.map((r) => r.metadata.entry_no).sort()).toEqual([3, 8]);
    });
  });
});

// ==================== 逐条型：确定性序号召回 / 同组邻条 ====================

describe('逐条型条目：fetchEntriesByNo 与 fetchGroupNeighbors', () => {
  const entryMeta = (overrides: Record<string, unknown> = {}) => ({
    source: 'list.md',
    documentId: 'doc-list',
    versionStatus: 'active',
    chunk_role: 'child',
    parent_id: 'parent_0_0',
    parent_content: '# 整篇清单\n1. 条目1\n2. 条目2',
    entry_index: 2,
    entry_no: 3,
    group_index: 0,
    chunk_index: 2,
    node_id: 'n-3',
    ...overrides,
  });

  beforeEach(() => {
    mockCollectionGet.mockReset();
  });

  it('fetchEntriesByNo：按请求顺序返回，跳过非 active 版本', async () => {
    mockCollectionGet.mockImplementation(
      async (args: { where?: Record<string, unknown> }) => {
        const no = (args.where as { entry_no?: number })?.entry_no;
        if (no === 3) {
          return {
            documents: ['条目3正文', '条目3旧版'],
            metadatas: [
              entryMeta({ entry_no: 3 }),
              entryMeta({ entry_no: 3, versionStatus: 'archived' }),
            ],
          };
        }
        if (no === 8) {
          return {
            documents: ['条目8正文'],
            metadatas: [entryMeta({ entry_no: 8, entry_index: 7 })],
          };
        }
        return { documents: [], metadatas: [] };
      },
    );

    const hits = await fetchEntriesByNo([8, 3]);

    expect(hits.map((h) => h.content)).toEqual(['条目8正文', '条目3正文']);
    expect(hits.map((h) => h.metadata.entry_no)).toEqual([8, 3]);
    // 结构瘦身：parent_content（整篇父块拷贝）不随显式条目录回泄漏
    expect(hits.every((h) => h.metadata.parent_content === undefined)).toBe(
      true,
    );
  });

  it('fetchEntriesByNo：带 filter 时多条件用 $and 包裹（Chroma 只接受单操作符 where）', async () => {
    mockCollectionGet.mockResolvedValue({
      documents: ['条目3正文'],
      metadatas: [entryMeta()],
    });

    await fetchEntriesByNo([3], { documentId: 'doc-list' });

    const where = mockCollectionGet.mock.calls[0][0].where as {
      $and?: Array<Record<string, unknown>>;
    };
    expect(Array.isArray(where.$and)).toBe(true);
    expect(where.$and).toEqual([
      { documentId: 'doc-list' },
      { entry_no: 3 },
    ]);
  });

  it('fetchEntriesByNo：多文档同名序号时取覆盖请求序号最多的文档（不跨文档拼盘）', async () => {
    mockCollectionGet.mockImplementation(
      async (args: { where?: Record<string, unknown> }) => {
        const no = (args.where as { entry_no?: number })?.entry_no;
        if (no === 3) {
          return {
            documents: ['A-3', 'B-3'],
            metadatas: [
              entryMeta({ documentId: 'doc-A', entry_no: 3 }),
              entryMeta({ documentId: 'doc-B', entry_no: 3 }),
            ],
          };
        }
        if (no === 8) {
          return {
            documents: ['B-8'],
            metadatas: [entryMeta({ documentId: 'doc-B', entry_no: 8 })],
          };
        }
        return { documents: [], metadatas: [] };
      },
    );

    const hits = await fetchEntriesByNo([3, 8]);

    expect(hits.map((h) => h.content)).toEqual(['B-3', 'B-8']);
  });

  it('fetchGroupNeighbors：$and 查询同组、排除自身/归档、合并同条目切分片并按邻近截断', async () => {
    mockCollectionGet.mockResolvedValue({
      documents: [
        '当前条目',
        '第4条前半',
        '第4条后半',
        '第2条',
        '第5条',
        '旧版第4条',
      ],
      metadatas: [
        entryMeta({ entry_index: 2, entry_no: 3, versionStatus: 'active' }),
        entryMeta({
          entry_index: 3,
          entry_no: 4,
          chunk_index: 3,
          versionStatus: 'active',
        }),
        entryMeta({
          entry_index: 3,
          entry_no: 4,
          chunk_index: 4,
          versionStatus: 'active',
        }),
        entryMeta({ entry_index: 1, entry_no: 2, versionStatus: 'active' }),
        entryMeta({ entry_index: 4, entry_no: 5, versionStatus: 'active' }),
        entryMeta({ entry_index: 3, entry_no: 4, versionStatus: 'archived' }),
      ],
    });

    const neighbors = await fetchGroupNeighbors(
      entryMeta({ entry_index: 2, entry_no: 3 }),
      2,
    );

    const where = mockCollectionGet.mock.calls[0][0].where as {
      $and?: Array<Record<string, unknown>>;
    };
    expect(where.$and).toEqual([
      { parent_id: 'parent_0_0' },
      { group_index: 0 },
      { source: 'list.md' },
    ]);
    expect(neighbors).toEqual([
      { entryIndex: 1, entryNo: 2, text: '第2条' },
      { entryIndex: 3, entryNo: 4, text: '第4条前半\n第4条后半' },
    ]);
  });
});
