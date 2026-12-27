/**
 * 向量存储 — 检索（纯向量 + 混合搜索）
 *
 * 提供两种检索策略：
 * - searchKnowledgeBase：纯向量相似度检索
 * - hybridSearchKnowledgeBase：向量 + BM25 混合检索（RRF 融合）
 *
 * 检索结果统一过滤：
 * - 相似度阈值过滤
 * - 版本状态过滤（仅返回 active 版本）
 */

import type { Where } from 'chromadb';
import { logger } from '../logger.js';
import { initializeVectorStore } from './store-state.js';
import { initializeBM25Index } from './bm25-index.js';
import { getBM25Engine } from './bm25-engine.js';
import { LRUCache, searchCache } from '../cache.js';
import { cacheFuzzyMatcher, type CacheSlots } from '../cache-fuzzy-matcher.js';
import { cacheAliasLearner } from '../cache-alias-learner.js';
import { chunkIdentityKey } from './chunk-identity.js';

// ==================== 基础设施失败计数（评测熔断判据） ====================

/**
 * 检索基础设施（Chroma 向量库 / BM25 索引）累计失败次数。
 *
 * 检索失败会在下方两个 catch 中被吞掉并返回空结果（生产弹性设计：单路失败不阻断
 * 另一路），但评测场景下静默退化会污染数据——向量路 0 命中 → RRF 退化为纯 BM25
 * 单路，题目不报错但 Document Recall 失真（2026-09-17 HyDE 第 4 轮实测 161 题污染）。
 * 评测 runner 在每题开始前轮询此计数，超阈值即熔断中止（已有结果保留，--resume 续传）。
 */
let searchInfraFailureCount = 0;

/** 读取检索基础设施累计失败次数（评测 runner 熔断判据） */
export function getSearchInfraFailureCount(): number {
  return searchInfraFailureCount;
}

/** 重置计数（评测 runner 启动时归零基线用） */
export function resetSearchInfraFailureCount(): void {
  searchInfraFailureCount = 0;
}

// ==================== 纯向量检索 ====================

/**
 * 搜索知识库（支持元数据过滤）
 *
 * @param query 查询文本
 * @param topK 返回结果数量
 * @param minSimilarity 最小相似度阈值（score越低越相似，建议 cosine: <=1.0, l2: 越小越好）
 * @param filter 元数据过滤条件，例如 { doc_type: "技术文档" } 或 { source: "xxx" }
 */
export async function searchKnowledgeBase(
  query: string,
  topK: number = 5,
  // 相似度阈值：ChromaDB cosine 距离下 score 越小越相似，0.55 为经验阈值
  // 与 hybridSearchKnowledgeBase 保持一致，避免不同搜索路径结果差异过大
  minSimilarity: number = 0.55,
  filter?: Record<string, any>,
  /** 缓存 key 覆盖：默认用 query 生成缓存 key，传入此参数则用此值生成 key。
   *  FC 模式下查询会被改写，改写结果每次不同导致缓存永远命中不了，
   *  传入原始查询作为 cacheKeyOverride 可确保同一用户输入命中缓存。 */
  cacheKeyOverride?: string,
): Promise<Array<{ content: string; metadata: any; score: number }>> {
  const store = await initializeVectorStore();

  logger.info('搜索知识库', {
    module: 'VectorStore',
    query: query.substring(0, 100),
    cacheKeyOverride: cacheKeyOverride?.substring(0, 100),
  });
  if (filter) {
    logger.debug('搜索过滤条件', { module: 'VectorStore', filter });
  }

  // 缓存查询：优先用 cacheKeyOverride 生成 key（FC 模式下确保同一用户输入命中缓存）
  const cacheKey = cacheKeyOverride
    ? LRUCache.makeKey(cacheKeyOverride, filter)
    : LRUCache.makeKey(query, filter);
  logger.info('搜索缓存key生成', {
    module: 'VectorStore',
    usedOverride: !!cacheKeyOverride,
    cacheKeySource: cacheKeyOverride
      ? 'cacheKeyOverride(归一化keywords)'
      : 'query(改写查询)',
    actualQueryForHash: (cacheKeyOverride || query).substring(0, 100),
    filterKeys: filter ? Object.keys(filter).sort().join(',') : 'none',
    cacheKey,
  });
  // L1 未命中时继续查 L2(Redis)：进程重启后 L1 全空，冷启动阶段全靠这一层兜住回源
  const cached = await searchCache.getAsync(cacheKey);
  if (cached) {
    logger.info('搜索命中缓存', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      cacheKey,
    });
    return cached;
  }

  try {
    // ==================== G1: Single-Flight 防击穿 ====================
    // 未命中的那一瞬间是最脆弱的：多 Agent 并行拆解子查询时，同一个子查询经常在
    // 几十毫秒内被触发多次，每一次都会原样落成一轮 Embedding 调用 + 一次 ChromaDB 检索。
    // dedupe 让同 key 的并发请求共享同一个 Promise，把 N 次回源压成 1 次。
    // 写缓存必须放在回调内部：只有真正执行检索的那一次才该写，被合并掉的请求不该重复写。
    return await searchCache.dedupe(cacheKey, async () => {
      // 向量检索：不在 where 中过滤 versionStatus，改为结果后过滤（兼容旧数据无 versionStatus 字段）
      const searchFilter = { ...filter };
      delete searchFilter.versionStatus;
      const effectiveFilter =
        Object.keys(searchFilter).length > 0 ? searchFilter : undefined;

      logger.info('执行向量检索', {
        module: 'VectorStore',
        query: query.substring(0, 100),
        topK,
        minSimilarity,
        effectiveFilter,
        requestCount: topK * 3,
      });

      const results = await store.similaritySearchWithScore(
        query,
        topK * 3,
        effectiveFilter,
      );

      logger.info('向量检索原始结果', {
        module: 'VectorStore',
        resultCount: results.length,
        scoreRange:
          results.length > 0
            ? {
                min: Math.min(...results.map((r) => r[1])).toFixed(4),
                max: Math.max(...results.map((r) => r[1])).toFixed(4),
              }
            : 'N/A',
      });

      results.forEach(([doc, score], i) => {
        logger.debug('搜索结果', {
          module: 'VectorStore',
          index: i,
          score: score.toFixed(4),
          docType: doc.metadata?.doc_type,
          versionStatus: doc.metadata?.versionStatus,
        });
      });

      // 后过滤：只保留 active 版本（无 versionStatus 的旧数据视为 active）
      const beforeFilterCount = results.length;
      const filtered = results
        .filter(([doc, score]) => {
          // 相似度过滤
          if (score > minSimilarity) return false;
          // 版本状态过滤：无 versionStatus 或 versionStatus=active
          const vs = doc.metadata?.versionStatus;
          return !vs || vs === 'active';
        })
        .slice(0, topK);

      const similarityFilteredOut =
        beforeFilterCount -
        results.filter(([doc, score]) => score <= minSimilarity).length;
      const versionFilteredOut =
        results.filter(([doc, score]) => score <= minSimilarity).length -
        filtered.length;

      logger.info('搜索结果过滤完成', {
        module: 'VectorStore',
        minSimilarity,
        beforeFilter: beforeFilterCount,
        similarityFilteredOut,
        versionFilteredOut,
        finalCount: filtered.length,
      });

      // Parent-Child 展开：命中 child chunk 时按文档形态分流
      // ==================== C1: 结构瘦身 ====================
      // - 叙述型子块：content 展开为父块全文（LLM 上下文用）；metadata.parent_content
      //   是同字符串第二份拷贝，删掉避免缓存双倍体积；子块原文保留在 _childContent
      //   （引用定位 citations.content 依赖它——命中子块的精确范围才是高亮锚点）
      // - 逐条型条目（entry_index 有值）：不做父块整篇展开 —— 清单的父块=整篇，
      //   命中任一条目都回带整篇既放大 token（N 条结果 × 整篇），又让模型"看得到
      //   25 条、只能引返回的几条"；content 保持条目原文本身，同组邻条另作上下文。
      const finalResults = filtered.map(([doc, score]) => {
        const meta = doc.metadata || {};
        if (meta.chunk_role === 'child') {
          const slimMeta = { ...meta };
          delete slimMeta.parent_content;
          if (meta.entry_index !== undefined && meta.entry_index !== null) {
            return {
              content: doc.pageContent ?? '',
              metadata: slimMeta,
              score,
            };
          }
          if (meta.parent_content) {
            return {
              content: meta.parent_content,
              metadata: { ...slimMeta, _childContent: doc.pageContent },
              score,
            };
          }
          return {
            content: doc.pageContent ?? '',
            metadata: slimMeta,
            score,
          };
        }
        return {
          content: doc.pageContent,
          metadata: doc.metadata,
          score,
        };
      });

      // 写入缓存（L1 + L2 Redis）
      await searchCache.setAsync(cacheKey, finalResults);

      return finalResults;
    });
  } catch (error: any) {
    searchInfraFailureCount++;
    logger.error('搜索失败', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      error: error.message,
      errorStack: error.stack?.substring(0, 300),
      infraFailureCount: searchInfraFailureCount,
    });
    return [];
  }
}

// ==================== 混合搜索 ====================

/**
 * 混合搜索（向量检索 + BM25 关键词检索）
 * 使用 RRF (Reciprocal Rank Fusion) 融合两种检索结果
 *
 * 三层缓存容错架构：
 * - Level 1（精确匹配）：归一化 cacheKeyOverride SHA256 精确比对，O(1)
 * - Level 2（模糊匹配）：Jaccard 相似度比对 keywords + 槽位兼容性检查，O(N)
 * - Level 3（Alias 自学习）：Level 2 命中时记录 alias 候选，多次命中后稳定
 *
 * @param query 查询文本
 * @param topK 返回结果数量
 * @param vectorWeight 向量检索权重 (0-1)，默认 0.7
 * @param bm25Weight BM25 检索权重 (0-1)，默认 0.3
 * @param filter 元数据过滤条件
 * @param cacheKeyOverride 缓存 key 覆盖
 * @param minSimilarity 向量检索最小相似度阈值（cosine 距离，越小越相似），默认 0.55
 * @param keywords 查询关键词（Level 2 模糊匹配用，来自查询改写的 keywords 字段）
 * @param sessionId 会话 ID（Level 2 模糊匹配按会话维度索引）
 * @param vectorQueryText 向量路独立嵌入文本（HyDE 假想答案，集成模式）：传入时主查询与
 *        该文本各做一次向量检索并 RRF 融合（主查询信号永不丢失，假想答案为增量信号），
 *        BM25 仍用 query（关键词匹配需要真实术语）。语义类查询问题与文档用词不重叠，
 *        用假想答案嵌入与真文档的向量相似度更高。缺省 = 仅主查询单路（行为与改造前一致）。
 */
export async function hybridSearchKnowledgeBase(
  query: string,
  topK: number = 5,
  vectorWeight: number = 0.7,
  bm25Weight: number = 0.3,
  filter?: Record<string, any>,
  /** 缓存 key 覆盖：默认用 query 生成缓存 key，传入此参数则用此值生成 key。
   *  FC 模式下查询会被改写，改写结果每次不同导致缓存永远命中不了，
   *  传入归一化 keywords 指纹作为 cacheKeyOverride 可确保相同语义查询命中缓存。 */
  cacheKeyOverride?: string,
  minSimilarity: number = 0.55,
  /** 查询关键词（Level 2 模糊匹配用）：来自查询改写的 keywords 字段。
   *  Level 1 精确匹配未命中时，用 keywords 做 Jaccard 相似度比对找相似缓存。 */
  keywords?: string[],
  /** 会话 ID（Level 2 模糊匹配按会话维度索引） */
  sessionId?: string,
  /** 向量路独立嵌入文本（HyDE 假想答案，可空）：非空时启用主查询+HyDE 双向量路 RRF 融合 */
  vectorQueryText?: string,
): Promise<
  Array<{
    content: string;
    metadata: any;
    score: number;
    vectorScore?: number;
    sources: string[];
  }>
> {
  logger.info('混合搜索知识库', {
    module: 'VectorStore',
    query: query.substring(0, 100),
    vectorWeight,
    bm25Weight,
    cacheKeyOverride: cacheKeyOverride?.substring(0, 100),
    hasKeywords: !!(keywords && keywords.length > 0),
  });

  // ==================== 权重归一化 ====================
  // vectorWeight + bm25Weight 应为 1。RRF 公式对权重和单调，即使不为 1 也不影响单次请求内的排序，
  // 但会让融合分数失去物理意义（跨请求不可比）、缓存 key 与 Level 2 槽位比对失真。
  // 必须在缓存 key 生成之前归一化，否则相同归一化结果的请求会分裂成不同缓存 key。
  const rawWeightSum = vectorWeight + bm25Weight;
  const vw = rawWeightSum <= 0 ? 0.7 : vectorWeight / rawWeightSum;
  const bw = rawWeightSum <= 0 ? 0.3 : bm25Weight / rawWeightSum;
  if (rawWeightSum <= 0 || Math.abs(rawWeightSum - 1) > 0.001) {
    logger.warn('混合检索权重之和偏离 1，已自动归一化', {
      module: 'VectorStore',
      originalVectorWeight: vectorWeight,
      originalBm25Weight: bm25Weight,
      weightSum: rawWeightSum,
      normalizedVectorWeight: vw,
      normalizedBm25Weight: bw,
    });
  }

  // ==================== 缓存 key 生成 ====================
  // HyDE 状态必须参与缓存 key：同一请求第一次改写超时（无 HyDE）、第二次改写成功（有 HyDE）时，
  // 若 key 不区分会命中 L1 缓存返回无 HyDE 的旧结果，增量信号被静默吞掉。
  // 用布尔标志而非假想答案全文哈希——LLM 生成文本每次略有差异，全文哈希会让 FC 缓存几乎永久失效
  const hydeText = vectorQueryText?.trim() || '';
  const cacheKey = cacheKeyOverride
    ? LRUCache.makeKey(cacheKeyOverride, {
        ...filter,
        _type: 'hybrid',
        _vw: vw,
        _bw: bw,
        _hyde: hydeText ? 1 : 0,
      })
    : LRUCache.makeKey(query, {
        ...filter,
        _type: 'hybrid',
        _vw: vw,
        _bw: bw,
        _hyde: hydeText ? 1 : 0,
      });
  logger.info('混合搜索缓存key生成', {
    module: 'VectorStore',
    caller: cacheKeyOverride ? 'FC工具路径' : '非FC路径(子查询/2跳/RAG)',
    usedOverride: !!cacheKeyOverride,
    cacheKeySource: cacheKeyOverride
      ? 'cacheKeyOverride(归一化keywords)'
      : 'query(改写查询)',
    actualQueryForHash: (cacheKeyOverride || query).substring(0, 100),
    filterKeys: filter ? Object.keys(filter).sort().join(',') : 'none',
    cacheKey,
  });

  // ==================== Level 3: Alias 解析（在 Level 1 之前）====================
  // 如果 sourceKey 有稳定 alias，解析到 targetKey 后走 Level 1 精确匹配
  const aliasedKey = cacheAliasLearner.resolve(cacheKey);
  if (aliasedKey !== cacheKey) {
    logger.info('缓存 Alias 解析命中（Level 3）', {
      module: 'VectorStore',
      originalKey: cacheKey,
      aliasedKey,
    });
  }

  // ==================== Level 1: 精确匹配 ====================
  // getAsync：L1 miss 后继续查 L2(Redis)，进程重启后的冷启动阶段全靠这一层兜住回源
  const cached = await searchCache.getAsync(aliasedKey);
  if (cached) {
    logger.info('混合搜索命中缓存', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      cacheKey: aliasedKey,
      level: aliasedKey !== cacheKey ? 'L1+L3(alias)' : 'L1',
    });
    return cached;
  }

  // ==================== Level 2: 模糊匹配（Level 1 miss 时）====================
  // 用 keywords 做 Jaccard 相似度比对 + 槽位兼容性检查
  if (keywords && keywords.length > 0 && sessionId) {
    const slots: CacheSlots = {
      filter,
      vectorWeight: vw,
      bm25Weight: bw,
      type: 'hybrid',
      hyde: !!hydeText,
    };
    const fuzzyMatch = cacheFuzzyMatcher.findFuzzyMatch(
      sessionId,
      keywords,
      slots,
    );
    if (fuzzyMatch.matched && fuzzyMatch.cacheKey) {
      const fuzzyCached = await searchCache.getAsync(fuzzyMatch.cacheKey);
      if (fuzzyCached) {
        logger.info('混合搜索模糊匹配命中缓存（Level 2）', {
          module: 'VectorStore',
          query: query.substring(0, 100),
          cacheKey: fuzzyMatch.cacheKey,
          similarity: fuzzyMatch.similarity.toFixed(3),
          matchedKeywords: fuzzyMatch.matchedKeywords,
        });

        // ==================== Level 3: 行为验证（记录 alias 候选）====================
        // Level 2 命中同一 targetKey 多次后，alias 稳定，下次走 Level 1 直接命中
        const aliasStable = cacheAliasLearner.recordAliasHit(
          cacheKey,
          fuzzyMatch.cacheKey,
        );
        if (aliasStable) {
          logger.info(
            '缓存 Alias 已稳定（Level 3），下次将走 Level 1 直接命中',
            {
              module: 'VectorStore',
              sourceKey: cacheKey,
              targetKey: fuzzyMatch.cacheKey,
            },
          );
        }

        // 将模糊匹配结果也写入当前 cacheKey，下次相同查询走 Level 1 直接命中
        // （无需等 alias 稳定，短期内在 TTL 内直接命中）
        // 这里刻意用同步 set 而不是 setAsync：同一份 payload 已经存在于 L2 的
        // fuzzyMatch.cacheKey 下，再写一份只是白占 Redis 内存；L1 里存一份就够了。
        searchCache.set(cacheKey, fuzzyCached);
        // 同时记录到模糊匹配器索引（Level 2 命中后直接 return 不会走到后面的 record）
        cacheFuzzyMatcher.record(sessionId, cacheKey, keywords, slots);

        return fuzzyCached;
      }
    }
  }

  // ==================== G1: Single-Flight 防击穿 ====================
  // 混合检索的回源成本是三路之和：主向量检索 + HyDE 向量检索 + BM25 全量扫描。
  // 同一个 cacheKey 的并发请求在这里共享一个 Promise，只回源一次。
  // 与内层 searchKnowledgeBase 的 dedupe 不会互相死锁：混合 key 的 filter 里带了
  // _type:'hybrid' / _vw / _bw / _hyde，与内层向量 key 是两个不相交的 key 空间。
  //
  // 先拿到 Promise 再在下方 try 里 await：dedupe 带 30s 超时保险丝，超时会 reject，
  // 而本函数此前整段没有 try/catch —— 不接住就会把 500 直接抛进 SSE 链路。
  const fusionPromise = searchCache.dedupe(cacheKey, async () => {
    // 并行执行主查询向量、HyDE 向量与 BM25 三路检索
    // 向量检索内部也有缓存，主查询传入 cacheKeyOverride 保持一致
    // HyDE 集成模式（S4.2 第三轮迭代）：主查询与假想答案各检索一次、RRF 融合——
    // 主查询信号永不丢失（keyword 题不受损），假想答案作为增量信号（semantic 题受益，
    // 与真文档用词重叠度更高）；BM25 路仍用 query（关键词匹配需要真实术语）
    if (hydeText) {
      logger.info('混合检索启用 HyDE 集成模式（主查询+假想答案双向量路）', {
        module: 'VectorStore',
        hydeTextPreview: hydeText.substring(0, 100),
        hydeTextLength: hydeText.length,
      });
    }
    const [vectorResults, hydeVectorResults, bm25Results] = await Promise.all([
      searchKnowledgeBase(
        query,
        topK * 2,
        minSimilarity,
        filter,
        cacheKeyOverride,
      ),
      hydeText
        ? searchKnowledgeBase(hydeText, topK * 2, minSimilarity, filter)
        : Promise.resolve(
            [] as Array<{ content: string; metadata: any; score: number }>,
          ),
      bm25Search(query, topK * 2, filter),
    ]);

    logger.info('混合搜索多路检索完成', {
      module: 'VectorStore',
      vectorResultCount: vectorResults.length,
      hydeVectorResultCount: hydeVectorResults.length,
      bm25ResultCount: bm25Results.length,
    });

    // RRF (Reciprocal Rank Fusion) 融合
    // 每个文档的融合分数 = 向量权重 / (k + 向量排名) + BM25权重 / (k + BM25排名)
    // k=60 是 RRF 论文中的经验值，防止排名靠前的文档权重过大
    const K = 60;
    // vectorScore 保留原始向量相似度分数，已从 ChromaDB cosine 距离转换为相似度：
    // similarity = 1 - distance（越大越相似），与 RRF 融合分数 score 区分开，供上层调试/重排使用。
    // 统一"越大越相似"方向，避免上层把距离当相似度使用导致排序反转
    const fusedScores = new Map<
      string,
      {
        content: string;
        metadata: any;
        vectorRank?: number;
        bm25Rank?: number;
        score: number;
        vectorScore?: number;
      }
    >();

    // 向量路权重分配（HyDE 集成模式）：有假想答案时主向量路与 HyDE 向量路各占 vw 的一半，
    // 无假想答案时主向量路独占 vw（行为与改造前完全一致）
    const mainVectorWeight = hydeText ? vw * 0.5 : vw;
    const hydeVectorWeight = vw * 0.5;

    // 主查询向量检索结果
    vectorResults.forEach((result, rank) => {
      // 融合键必须用 chunk 身份（chunk_id/chunk_hash），不能用 content：
      // Parent-Child 展开后同父块的多个子块 content 均为父块全文，用 content 作键
      // 会把同一清单的多条目命中坍缩成 1 条（2026-12-25 清单对抗 P0）
      const key = chunkIdentityKey(result);
      const existing = fusedScores.get(key);
      const rrfScore = mainVectorWeight / (K + rank + 1);

      if (existing) {
        existing.vectorRank = rank + 1;
        // result.score 是 searchKnowledgeBase 返回的 cosine 距离，转成相似度后存储
        existing.vectorScore = 1 - result.score;
        existing.score += rrfScore;
      } else {
        fusedScores.set(key, {
          content: result.content,
          metadata: result.metadata,
          vectorRank: rank + 1,
          // result.score 是 searchKnowledgeBase 返回的 cosine 距离，转成相似度后存储
          vectorScore: 1 - result.score,
          score: rrfScore,
        });
      }
    });

    // HyDE 假想答案向量检索结果（增量信号：与主查询命中同一文档时 RRF 分数叠加）
    hydeVectorResults.forEach((result, rank) => {
      const key = chunkIdentityKey(result);
      const existing = fusedScores.get(key);
      const rrfScore = hydeVectorWeight / (K + rank + 1);

      if (existing) {
        // vectorRank/vectorScore 保留主向量路的值（上层阈值过滤以主查询口径为准），
        // 仅当文档未被主查询命中时才采用 HyDE 路的分数
        if (existing.vectorRank === undefined) {
          existing.vectorRank = rank + 1;
          existing.vectorScore = 1 - result.score;
        }
        existing.score += rrfScore;
      } else {
        fusedScores.set(key, {
          content: result.content,
          metadata: result.metadata,
          vectorRank: rank + 1,
          vectorScore: 1 - result.score,
          score: rrfScore,
        });
      }
    });

    // BM25 检索结果
    bm25Results.forEach((result, rank) => {
      const key = chunkIdentityKey(result);
      const existing = fusedScores.get(key);
      const rrfScore = bw / (K + rank + 1);

      if (existing) {
        existing.bm25Rank = rank + 1;
        existing.score += rrfScore;
      } else {
        fusedScores.set(key, {
          content: result.content,
          metadata: result.metadata,
          bm25Rank: rank + 1,
          score: rrfScore,
        });
      }
    });

    // 按融合分数排序，取 topK
    const results = Array.from(fusedScores.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    logger.info('混合搜索完成', {
      module: 'VectorStore',
      vectorResultCount: vectorResults.length,
      hydeVectorResultCount: hydeVectorResults.length,
      bm25ResultCount: bm25Results.length,
      fusedResultCount: results.length,
    });

    results.forEach((result, i) => {
      logger.debug('混合搜索结果', {
        module: 'VectorStore',
        index: i + 1,
        score: result.score.toFixed(6),
        vectorScore: result.vectorScore?.toFixed(4) ?? '-',
        vectorRank: result.vectorRank || '-',
        bm25Rank: result.bm25Rank || '-',
        content: result.content.substring(0, 50),
      });
    });

    const finalResults = results.map((result) => ({
      content: result.content,
      metadata: result.metadata,
      score: result.score,
      // 原始向量相似度分数（cosine 相似度 = 1 - 距离，越大越相似）。
      // undefined 表示该结果未命中向量检索（仅 BM25 命中），上层可据此区分检索来源。
      vectorScore: result.vectorScore,
      // 来源列表（从 metadata.source 提取）
      sources: result.metadata?.source ? [result.metadata.source] : [],
    }));

    // 写入缓存（L1 + L2 Redis）。放在 dedupe 内部：被合并掉的请求不该重复写。
    await searchCache.setAsync(cacheKey, finalResults);

    return finalResults;
  });

  let fusedResults: Awaited<typeof fusionPromise>;
  try {
    fusedResults = await fusionPromise;
  } catch (error) {
    // 与 searchKnowledgeBase 的失败语义保持一致：检索基础设施故障只降级为空结果，
    // 不让异常穿透到 Controller。
    // 这里必须直接 return，**不能继续往下走 Level 2 record** ——
    // 否则会把一个「什么都没有」的 cacheKey 记进模糊匹配索引，
    // 后续相似查询命中 Level 2 后拿到空结果并被当成有效缓存，污染整个会话。
    const err = error as Error;
    searchInfraFailureCount++;
    logger.error('混合检索失败，降级为空结果', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      cacheKey,
      error: err?.message || String(error),
      errorStack: err?.stack?.substring(0, 300),
      infraFailureCount: searchInfraFailureCount,
    });
    return [];
  }

  // ==================== Level 2: 记录到模糊匹配器索引 ====================
  // 为后续查询的 Level 2 模糊匹配建立索引
  if (keywords && keywords.length > 0 && sessionId) {
    const slots: CacheSlots = {
      filter,
      vectorWeight: vw,
      bm25Weight: bw,
      type: 'hybrid',
      hyde: !!hydeText,
    };
    cacheFuzzyMatcher.record(sessionId, cacheKey, keywords, slots);
    logger.debug('缓存模糊匹配索引已记录', {
      module: 'VectorStore',
      sessionId,
      cacheKey,
      keywords,
    });
  }

  return fusedResults;
}

// ==================== BM25 检索（内部） ====================

/**
 * BM25 关键词检索
 * 使用 MiniSearch 在 BM25 索引中搜索，按元数据过滤结果
 *
 * @param query 查询文本
 * @param topK 返回结果数量
 * @param filter 元数据过滤条件
 */
async function bm25Search(
  query: string,
  topK: number = 10,
  filter?: Record<string, any>,
): Promise<Array<{ content: string; metadata: any; score: number }>> {
  try {
    await initializeBM25Index();

    logger.debug('BM25 检索开始', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      topK,
    });

    // 经 BM25Engine 窄接口检索，使 MiniSearch / Tantivy 双引擎均可用（红线 #10：进程内单例统一）
    const searchResults = await getBM25Engine().search(query, topK * 2);

    if (searchResults.length === 0) {
      logger.info('BM25 索引无命中，跳过关键词检索', { module: 'VectorStore' });
      return [];
    }

    logger.debug('BM25 检索原始结果', {
      module: 'VectorStore',
      resultCount: searchResults.length,
    });

    let results = searchResults.map((r) => ({
      content: r.content,
      metadata: r.metadata,
      score: r.score,
    }));

    // 元数据过滤
    if (filter) {
      const beforeMetaFilter = results.length;
      results = results.filter((result: any) => {
        for (const [key, value] of Object.entries(filter)) {
          if (key === 'versionStatus') continue; // versionStatus 在后过滤中处理
          if (result.metadata?.[key] !== value) return false;
        }
        return true;
      });
      logger.debug('BM25 元数据过滤', {
        module: 'VectorStore',
        beforeFilter: beforeMetaFilter,
        afterFilter: results.length,
        filter,
      });
    }

    // 版本状态过滤：仅返回 active 版本
    const beforeVersionFilter = results.length;
    results = results.filter((result: any) => {
      const vs = result.metadata?.versionStatus;
      return !vs || vs === 'active';
    });
    if (beforeVersionFilter !== results.length) {
      logger.debug('BM25 版本状态过滤', {
        module: 'VectorStore',
        beforeFilter: beforeVersionFilter,
        afterFilter: results.length,
        versionFilteredOut: beforeVersionFilter - results.length,
      });
    }

    return results.slice(0, topK).map((r: any) => {
      // Parent-Child 展开：与 searchKnowledgeBase 里的逻辑保持一致
      // ==================== C1: 结构瘦身 ====================
      // - 逐条型条目（entry_index 有值）：content 保持条目原文，不做父块整篇展开
      // - 叙述型子块：content 展开为父块全文，子块原文存 _childContent；
      //   parent_content 是重复拷贝，删掉避免 RRF 融合后缓存双倍体积
      if (r.metadata?.chunk_role === 'child') {
        const slimMeta = { ...r.metadata };
        delete slimMeta.parent_content;
        const rawContent = r.content ?? r.pageContent ?? '';
        if (
          r.metadata.entry_index !== undefined &&
          r.metadata.entry_index !== null
        ) {
          return {
            content: rawContent,
            metadata: slimMeta,
            score: r.score,
          };
        }
        if (r.metadata.parent_content) {
          return {
            content: r.metadata.parent_content,
            metadata: { ...slimMeta, _childContent: rawContent },
            score: r.score,
          };
        }
        return { content: rawContent, metadata: slimMeta, score: r.score };
      }
      return r;
    });
  } catch (error: any) {
    searchInfraFailureCount++;
    logger.warn('BM25 搜索失败', {
      module: 'VectorStore',
      query: query.substring(0, 100),
      error: error.message,
      errorStack: error.stack?.substring(0, 300),
      infraFailureCount: searchInfraFailureCount,
    });
    return [];
  }
}

// ==================== 逐条型文档：确定性条目召回与分组邻条 ====================

/** 确定性序号召回结果（与检索结果结构兼容，供工具层并入候选） */
export interface EntryLookupResult {
  content: string;
  metadata: Record<string, any>;
  score: number;
}

/** 同组邻条（上下文背景用，不可引用） */
export interface GroupNeighbor {
  entryIndex: number;
  entryNo?: number;
  text: string;
}

/**
 * 构造 Chroma `where` 条件：单条件直接传对象；多条件必须用 `$and` 包裹。
 * Chroma 校验要求 where 恰好一个操作符，裸多键会报
 * "Expected 'where' to have exactly one operator, but got N"。
 */
function buildChromaWhere(
  conditions: Array<Record<string, string | number>>,
): Where | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0] as Where;
  return { $and: conditions as Where[] };
}

/**
 * "第 N 条"显式序号的确定性召回（逐条型文档）。
 *
 * 为什么不能只靠向量：清单条目高度同构（序号 + 名称 + URL + 一句话），
 * embedding 彼此几乎一致，语义检索对"第 3、8、15、21、25 条"没有分辨力；
 * 显式序号是元数据（entry_no），直接按元数据取是唯一可靠的召回方式。
 *
 * 返回顺序与请求序号顺序一致；多个文档存在同名序号时取覆盖请求序号最多的
 * 那个文档（避免跨文档拼盘），只返回 active 版本；filter 存在（如 documentId）
 * 时自动限定单文档。任何异常降级为 []（不阻断语义检索主链路）。
 */
export async function fetchEntriesByNo(
  entryNos: number[],
  filter?: Record<string, any>,
): Promise<EntryLookupResult[]> {
  if (entryNos.length === 0) return [];
  try {
    const store = await initializeVectorStore();
    const collection = store.collection;
    if (!collection) return [];
    const uniqueNos = Array.from(new Set(entryNos));
    const baseFilter = { ...(filter ?? {}) };
    delete baseFilter.versionStatus; // 版本状态统一后过滤（与向量检索同口径）
    const hitsByNo = new Map<number, EntryLookupResult[]>();
    for (const no of uniqueNos) {
      const conditions: Array<Record<string, string | number>> = [];
      for (const [key, value] of Object.entries(baseFilter)) {
        if (value === undefined || value === null) continue;
        conditions.push({ [key]: value as string | number });
      }
      conditions.push({ entry_no: no });
      const got = await collection.get({
        where: buildChromaWhere(conditions),
      });
      const docs = got.documents ?? [];
      const metas = (got.metadatas ?? []) as Array<Record<string, any> | null>;
      const hits: EntryLookupResult[] = [];
      for (let i = 0; i < docs.length; i++) {
        const meta = metas[i] ?? {};
        const vs = meta.versionStatus;
        if (vs && vs !== 'active') continue;
        const content = String(docs[i] ?? '');
        if (!content.trim()) continue;
        // 结构瘦身（与语义检索 C1 同口径）：parent_content 是整篇父块拷贝，
        // 逐条型条目不做父块展开时必须删掉——否则显式条目录回会把整篇清单
        // 塞进工具结果（N 条 × 整篇），既放大 token 又让模型看到可引条目之外的内容
        const slimMeta = { ...meta };
        delete slimMeta.parent_content;
        hits.push({ content, metadata: slimMeta, score: 1 });
      }
      hitsByNo.set(no, hits);
    }

    // 多文档同名序号消歧：选覆盖请求序号最多的文档（并列取先出现）
    const docCoverage = new Map<
      string,
      { nos: Set<number>; firstSeen: number }
    >();
    let seq = 0;
    for (const no of uniqueNos) {
      for (const hit of hitsByNo.get(no) ?? []) {
        const docKey = String(
          hit.metadata.documentId || hit.metadata.source || '',
        );
        let entry = docCoverage.get(docKey);
        if (!entry) {
          entry = { nos: new Set<number>(), firstSeen: seq++ };
          docCoverage.set(docKey, entry);
        }
        entry.nos.add(no);
      }
    }
    if (docCoverage.size === 0) return [];
    let bestDoc = '';
    let bestCoverage = -1;
    let bestFirstSeen = Number.POSITIVE_INFINITY;
    for (const [docKey, info] of docCoverage) {
      if (
        info.nos.size > bestCoverage ||
        (info.nos.size === bestCoverage && info.firstSeen < bestFirstSeen)
      ) {
        bestDoc = docKey;
        bestCoverage = info.nos.size;
        bestFirstSeen = info.firstSeen;
      }
    }

    const output: EntryLookupResult[] = [];
    for (const no of entryNos) {
      const hit = (hitsByNo.get(no) ?? []).find(
        (h) =>
          String(h.metadata.documentId || h.metadata.source || '') === bestDoc,
      );
      if (hit) output.push(hit);
    }
    return output;
  } catch (err: any) {
    logger.warn('显式条目序号召回失败（降级为语义检索）', {
      module: 'VectorStore',
      entryNos,
      error: err.message,
    });
    return [];
  }
}

/**
 * 同组邻条查询（逐条型上下文背景）。
 *
 * 命中条目后按同 parent_id + group_index 取同组其他条目原文，作为上下文背景
 * 注入（不可引用、不占来源名额）——替代"父块整篇重复注入"：邻条给模型足够
 * 语境（同类别相邻工具），又不把整篇 25 条塞进每条结果。
 * 取距离当前条目最近的 maxNeighbors 条；失败返回 []。
 */
export async function fetchGroupNeighbors(
  meta: Record<string, any> | undefined,
  maxNeighbors: number = 4,
): Promise<GroupNeighbor[]> {
  if (
    !meta ||
    meta.entry_index === undefined ||
    meta.entry_index === null ||
    meta.group_index === undefined ||
    meta.group_index === null ||
    !meta.parent_id ||
    !meta.source
  ) {
    return [];
  }
  try {
    const store = await initializeVectorStore();
    const collection = store.collection;
    if (!collection) return [];
    const got = await collection.get({
      where: buildChromaWhere([
        { parent_id: String(meta.parent_id) },
        { group_index: meta.group_index },
        { source: String(meta.source) },
      ]),
    });
    const docs = got.documents ?? [];
    const metas = (got.metadatas ?? []) as Array<Record<string, any> | null>;
    const currentIdx = Number(meta.entry_index);
    const currentVersion =
      meta.versionId !== undefined && meta.versionId !== null
        ? String(meta.versionId)
        : undefined;
    // 同一条目可能被超长切分成多个 chunk（共享 entry_index）→ 按 chunk_index 合并拼回
    const entries = new Map<
      number,
      {
        entryNo?: number;
        pieces: Array<{ chunkIndex: number; order: number; text: string }>;
      }
    >();
    for (let i = 0; i < docs.length; i++) {
      const m = metas[i] ?? {};
      // 版本对齐：同 source 可能并存 active/archived 版本（版本管理保留归档向量）
      const vs = m.versionStatus;
      if (vs && vs !== 'active') continue;
      if (
        currentVersion !== undefined &&
        m.versionId !== undefined &&
        m.versionId !== null &&
        String(m.versionId) !== currentVersion
      ) {
        continue;
      }
      if (m.entry_index === undefined || m.entry_index === null) continue;
      const idx = Number(m.entry_index);
      if (idx === currentIdx) continue;
      const text = String(docs[i] ?? '').trim();
      if (!text) continue;
      const rawNo = Number(m.entry_no);
      const entryNo =
        m.entry_no !== undefined &&
        m.entry_no !== null &&
        Number.isInteger(rawNo)
          ? rawNo
          : undefined;
      const rawChunkIndex = Number(m.chunk_index);
      const record = entries.get(idx) ?? { entryNo, pieces: [] };
      if (record.entryNo === undefined && entryNo !== undefined) {
        record.entryNo = entryNo;
      }
      record.pieces.push({
        chunkIndex: Number.isInteger(rawChunkIndex) ? rawChunkIndex : i,
        order: i,
        text,
      });
      entries.set(idx, record);
    }
    const candidates: Array<GroupNeighbor & { dist: number }> = [];
    for (const [idx, record] of entries) {
      record.pieces.sort(
        (a, b) => a.chunkIndex - b.chunkIndex || a.order - b.order,
      );
      candidates.push({
        entryIndex: idx,
        entryNo: record.entryNo,
        text: record.pieces.map((p) => p.text).join('\n'),
        dist: Math.abs(idx - currentIdx),
      });
    }
    // 取最邻近的 N 条后按条目顺序（entryIndex 升序）呈现，便于模型按顺序阅读
    candidates.sort((a, b) => a.dist - b.dist || a.entryIndex - b.entryIndex);
    return candidates
      .slice(0, maxNeighbors)
      .sort((a, b) => a.entryIndex - b.entryIndex)
      .map(({ dist: _dist, ...rest }) => rest);
  } catch (err: any) {
    logger.warn('同组邻条查询失败（不影响主检索）', {
      module: 'VectorStore',
      error: err.message,
    });
    return [];
  }
}
