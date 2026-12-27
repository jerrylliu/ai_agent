/**
 * 向量存储 — 统一导出
 *
 * 将各子模块的公开 API 统一 re-export，
 * 对外保持与原 vector-store.ts 完全相同的接口，
 * 调用方无需修改 import 路径。
 *
 * 模块结构：
 *   store-state.ts    — 共享状态 + 初始化
 *   text-splitter.ts  — 文本切分器
 *   bm25-index.ts     — BM25 索引管理
 *   vector-crud.ts    — 文档增删
 *   vector-search.ts  — 检索（向量 + 混合）
 *   query-rewriter.ts — 查询改写（LLM 改写查询提升召回）
 *   multi-hop-search.ts — 多跳检索（追问式二次检索）
 *   result-reranker.ts  — 结果重排（LLM/关键词相关性重排）
 *   vector-version.ts — 版本管理 + 维护
 */

// ==================== 初始化与状态 ====================
export {
  initializeVectorStore,
  resetVectorStore,
  isVectorStoreMemoryMode,
  COLLECTION_NAME_PREFIX,
  collectionFingerprint,
  PERSIST_DIR,
  getEmbeddings,
  getEmbeddingMode,
  getLocalFallbackReason,
  getActiveModelName,
  getActiveCollectionName,
  resolveEffectiveMode,
  probeOllamaAvailability,
  clearOllamaProbeCache,
  applyEmbeddingConfigChange,
  getEmbeddingSemaphore,
} from './store-state.js';

export type { OllamaProbeResult } from './store-state.js';

// ==================== 文本切分 ====================
export {
  textSplitter,
  codeSplitter,
  markdownSplitter,
  getSplitterByFileType,
  getAdaptiveChunkingProfile,
  isMarkdownContent,
  parentChildSplit,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CHUNK_OVERLAP,
  DEFAULT_PARENT_CHUNK_SIZE,
  DEFAULT_PARENT_CHUNK_OVERLAP,
  DEFAULT_CHILD_CHUNK_SIZE,
  DEFAULT_CHILD_CHUNK_OVERLAP,
} from './text-splitter.js';

export type {
  ParentChildChunk,
  AdaptiveChunkingProfile,
  AdaptiveDocumentType,
} from './text-splitter.js';

// ==================== BM25 索引 ====================
export {
  initializeBM25Index,
  saveBM25Index,
  addToBM25Index,
  deleteFromBM25Index,
  clearBM25Index,
  rebuildBM25Index,
} from './bm25-index.js';

// ==================== BM25 引擎抽象（永久双引擎） ====================
export { getBM25Engine, resetBM25Engine } from './bm25-engine.js';

export type {
  BM25Engine,
  BM25EngineType,
  BM25SearchResult,
} from './bm25-engine.js';

// ==================== 文档 CRUD ====================
export {
  addDocuments,
  addImageChunks,
  deleteDocuments,
  getAllDocuments,
} from './vector-crud.js';

export type { ImageChunkInput } from './vector-crud.js';

// ==================== Doc Tree：文档级摘要节点 ====================
export {
  addDocSummaryChunk,
  generateSummaryText,
  truncateSummarySource,
  extractiveSummaryFallback,
  buildSummaryChunkMetadata,
} from './doc-summary.js';

// ==================== Doc Tree：H2/H3 章节摘要节点（多层化） ====================
export {
  splitMarkdownSections,
  isSectionPathUnder,
  findSectionPathByOffset,
  applySectionBudget,
  buildSectionChunkMetadata,
  deduplicateSectionSummaryChunks,
  addDocSectionSummaryChunks,
  addDocTreeNodes,
  SECTION_PATH_SEPARATOR,
} from './doc-tree.js';

export type { MarkdownSection, SectionBudgetOptions } from './doc-tree.js';

// ==================== 检索 ====================
export {
  searchKnowledgeBase,
  hybridSearchKnowledgeBase,
  fetchEntriesByNo,
  fetchGroupNeighbors,
} from './vector-search.js';

export type {
  EntryLookupResult,
  GroupNeighbor,
} from './vector-search.js';

// 检索结果 chunk 身份键（跨融合/去重/编号复用统一口径）
export { chunkIdentityKey, type ChunkIdentityInput } from './chunk-identity.js';

// ==================== 检索增强 ====================
export { rewriteQuery, type RewrittenQuery } from './query-rewriter.js';

export { multiHopSearch, type MultiHopResult } from './multi-hop-search.js';

export {
  rerankResults,
  type RerankableResult,
  type RerankedResult,
} from './result-reranker.js';

// ==================== 版本管理与维护 ====================
export {
  getDocumentTypes,
  getKnowledgeBaseStats,
  clearKnowledgeBase,
  previewChunking,
  previewEmbedding,
  debugSearch,
  getAllDocumentsWithDebug,
  removeDocumentVersion,
  updateVersionVectorStatus,
  reindexVersion,
  cleanOrphanVectors,
  fixDraftVectors,
} from './vector-version.js';
