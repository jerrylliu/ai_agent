/**
 * 向量存储 — 文档 CRUD 操作
 *
 * 提供向量存储的核心写操作：
 * - addDocuments：将文档切分后批量写入 ChromaDB + BM25 索引
 * - deleteDocuments：按元数据过滤条件删除文档
 *
 * 读取/检索操作在 vector-search.ts 中定义。
 */

import { Document } from '@langchain/core/documents';
import { ChromaClient } from 'chromadb';
import crypto from 'crypto';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { eventBus } from '../event-bus.js';
import {
  BATCH_SIZE,
  getActiveCollectionName,
  initializeVectorStore,
  getBM25Index,
  getBM25DocumentStore,
  getEmbeddingSemaphore,
  getEmbeddings,
} from './store-state.js';
import {
  initializeBM25Index,
  addToBM25Index,
  saveBM25Index,
  rebuildBM25Index,
  deleteFromBM25Index,
} from './bm25-index.js';
import {
  getSplitterByFileType,
  isMarkdownContent,
  getAdaptiveChunkingProfile,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CHUNK_OVERLAP,
  parentChildSplit,
  type ParentChildChunk,
  type TableEntryKind,
  matchChildChunkToBlocks,
  DEFAULT_PARENT_CHUNK_SIZE,
  DEFAULT_PARENT_CHUNK_OVERLAP,
  DEFAULT_CHILD_CHUNK_SIZE,
  DEFAULT_CHILD_CHUNK_OVERLAP,
} from './text-splitter.js';
import {
  splitMarkdownSections,
  findSectionPathByOffset,
  type MarkdownSection,
} from './doc-tree.js';

// ==================== 文档添加 ====================

/**
 * 计算文本块内容 SHA-256（内容级幂等去重键）
 *
 * 用途：同一文件重复入库时（legacy 上传路径无版本管理，重复上传同名文件
 * 不会触发 ChromaDB 清理），按内容 hash 识别并删除旧块，实现入库幂等。
 * hash 基于 chunk 原文（切分器确定性：同一文本切出相同块），不做归一化 --
 * 跨格式的内容比对是 documents.contentHash（文件级去重）的职责
 */
export function computeChunkHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
}

/**
 * 文本块内容级幂等去重：删除与本次待入库块内容相同的旧块
 *
 * 作用域（关键设计决策）：versionId + source + chunk_hash
 *   - 必须包含 versionId：发布新版本时旧版本向量仅被标记为 archived 并保留
 *     （供回滚），若按 documentId 作用域去重会删掉旧版本的归档块，
 *     回滚时 updateVersionVectorStatus 匹配不到向量，导致内容从检索中消失
 *   - legacy 路径 versionId 恒为 'legacy'，实际靠 source（文件名）区分不同文件
 *   - 知识源路径无 versionId，退化为 source（页面 URL）+ chunk_hash
 *
 * 失败容忍：任何去重异常只打日志，不阻塞入库主流程（与图片块去重一致）
 */
export async function deduplicateTextChunks(
  store: Awaited<ReturnType<typeof initializeVectorStore>>,
  chunks: Array<{ text: string; metaIndex: number }>,
  metadata: Record<string, any>[],
): Promise<void> {
  const collection = store.collection;
  if (!collection || chunks.length === 0) return;

  // 按 (versionId, source) 分组收集 hash，减少 ChromaDB 查询次数
  const groups = new Map<
    string,
    { versionId?: string; source: string; hashes: Set<string> }
  >();
  for (const chunk of chunks) {
    const meta = metadata[chunk.metaIndex] || {};
    const versionId =
      meta.versionId !== undefined ? String(meta.versionId) : undefined;
    const source = meta.source || 'unknown';
    const key = `${versionId ?? ''}__${source}`;
    let group = groups.get(key);
    if (!group) {
      group = { versionId, source, hashes: new Set<string>() };
      groups.set(key, group);
    }
    group.hashes.add(computeChunkHash(chunk.text));
  }

  // 1. 清理 ChromaDB 中的同内容旧块
  let chromaDeletedCount = 0;
  for (const group of groups.values()) {
    try {
      // 元素类型与 chromadb 的 Where 子句结构兼容（字段等值 / $in 操作符）
      const whereClauses: Array<Record<string, string | { $in: string[] }>> = [
        { source: group.source },
        { chunk_hash: { $in: Array.from(group.hashes) } },
      ];
      // versionId 存在时纳入过滤（版本管理路径）；知识源路径无 versionId，
      // 按 source（页面 URL）+ hash 去重即可
      if (group.versionId !== undefined) {
        whereClauses.push({ versionId: group.versionId });
      }
      const existing = await collection.get({
        where: { $and: whereClauses },
      });
      if (existing.ids.length > 0) {
        await collection.delete({ ids: existing.ids });
        chromaDeletedCount += existing.ids.length;
      }
    } catch (err: any) {
      logger.warn('ChromaDB 文本块去重失败（不影响入库）', {
        module: 'VectorStore',
        source: group.source,
        versionId: group.versionId,
        error: err.message,
      });
    }
  }

  // 2. 清理 BM25 索引中的同内容旧块（与 ChromaDB 保持一致，防止双端数据漂移）
  let bm25DeletedCount = 0;
  try {
    await initializeBM25Index();
    const bm25Index = getBM25Index();
    const bm25DocumentStore = getBM25DocumentStore();

    if (bm25Index) {
      const idsToRemove: string[] = [];
      for (const [id, doc] of bm25DocumentStore.entries()) {
        const meta = doc.metadata;
        if (!meta?.chunk_hash) continue;
        const versionId =
          meta.versionId !== undefined ? String(meta.versionId) : undefined;
        const source = meta.source || 'unknown';
        const group = groups.get(`${versionId ?? ''}__${source}`);
        if (group && group.hashes.has(meta.chunk_hash)) {
          idsToRemove.push(id);
        }
      }

      for (const id of idsToRemove) {
        try {
          // 走引擎删除（同步清理倒排索引 + documentStore，批量不逐条落盘）
          deleteFromBM25Index(id, true);
          bm25DeletedCount++;
        } catch {
          /* 旧条目可能已不存在 */
        }
      }

      if (idsToRemove.length > 0) {
        await saveBM25Index();
      }
    }
  } catch (err: any) {
    logger.warn('BM25 文本块去重失败（不影响入库）', {
      module: 'VectorStore',
      error: err.message,
    });
  }

  if (chromaDeletedCount > 0 || bm25DeletedCount > 0) {
    logger.info('文本块内容级去重清理', {
      module: 'VectorStore',
      chromaDeletedCount,
      bm25DeletedCount,
      groupCount: groups.size,
    });
  }
}

/**
 * 入库嵌入阶段：按 BATCH_SIZE 分批生成向量，返回与 documents 一一对应的向量数组
 *
 * 只做嵌入计算、不写任何存储：任意一批失败立即抛错，此时向量库 / BM25 均未写入，
 * 不存在需要回滚的中间态。嵌入请求自身的重试由嵌入模型实例负责
 * （OpenAIEmbeddings → AsyncCaller 按 maxRetries 重试）。
 */
async function embedDocumentsForIngestion(
  documents: Document[],
  callerPrefix: string,
): Promise<number[][]> {
  const embeddings = getEmbeddings();
  const semaphore = getEmbeddingSemaphore();
  const vectors: number[][] = [];

  for (let i = 0; i < documents.length; i += BATCH_SIZE) {
    const batch = documents.slice(i, i + BATCH_SIZE);
    const callerId = await semaphore.acquire(`${callerPrefix}_batch${i}`);
    try {
      const batchVectors = await embeddings.embedDocuments(
        batch.map((doc) => doc.pageContent),
      );
      if (batchVectors.length !== batch.length) {
        throw new Error(
          `嵌入结果数量不匹配：期望 ${batch.length} 条，实际 ${batchVectors.length} 条`,
        );
      }
      vectors.push(...batchVectors);
      logger.debug('批量嵌入成功', {
        module: 'VectorStore',
        callerId,
        batchStart: i,
        batchSize: batch.length,
        totalEmbedded: vectors.length,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      logger.error('批量嵌入失败，中止入库（尚未写入向量库）', {
        module: 'VectorStore',
        callerId,
        batchStart: i,
        batchSize: batch.length,
        chunkPreview: batch[0]?.pageContent.substring(0, 80),
        error: message,
        errorStack: stack?.substring(0, 300),
      });
      throw new Error(
        `嵌入服务超时或不可用：第 ${i + 1}-${i + batch.length} 个文本块嵌入失败，已中止入库（向量库未写入），请稍后重试发布（原因：${message}）`,
      );
    } finally {
      semaphore.release(callerId);
    }
  }
  return vectors;
}

/**
 * 添加文档到知识库
 *
 * 支持两种切分策略：
 * - flat（默认）：传统单一粒度切分
 * - parent-child：小粒度检索 + 大粒度上下文
 *   子块（child）用于精准匹配，命中后返回父块（parent）的完整内容
 *
 * @param texts 文档文本内容数组
 * @param metadata 每个文档对应的元数据数组
 * @param options 切分选项
 * @returns 成功添加的文本块数量
 */
export async function addDocuments(
  texts: string[],
  metadata: Record<string, any>[],
  options?: {
    /** 切分策略：flat（默认）或 parent-child */
    chunkingStrategy?: 'flat' | 'parent-child';
    /** Parent-Child 参数 */
    parentChild?: {
      parentChunkSize?: number;
      parentChunkOverlap?: number;
      childChunkSize?: number;
      childChunkOverlap?: number;
    };
    /**
     * 编辑器块列表（plan 5.3 nodeId 持久化）：调用方从文档 contentJson
     * （extractBlockNodes）提取后传入，切分子块据此匹配所属块并写入
     * node_id 元数据（引用定位的"找块"首选坐标）。table-row 块带 kind
     * 标记且行文本与 contentText 行文本同一序列化器产出（content-text.ts），
     * 分块侧据此做表格行确定性分段。未提供 / 块无 nodeId
     * （存量文档）时子块不带 node_id，引用定位走内容搜索兜底。
     */
    blockNodes?: Array<{ nodeId: string; text: string; kind?: 'table-row' }>;
  },
): Promise<number> {
  const store = await initializeVectorStore();
  const chunkingStrategy = options?.chunkingStrategy ?? 'flat';

  // 1. 切分文档
  const allChunks: Array<{
    text: string;
    metaIndex: number;
    chunkIndexInDoc: number;
    /** Parent-Child 模式下的额外元数据 */
    parentContent?: string;
    parentId?: string;
    chunkRole?: 'parent' | 'child';
    /** 子块所属章节路径（Doc Tree 让位链前提；无标题文档为空） */
    sectionPath?: string;
    /** 清单条目序号（Phase 2a 结构感知分块；条目化子块有值） */
    entryIndex?: number;
    /** 条目来源类型（plan 4.4）：'table-row' = xlsx sheet CSV 数据行 */
    entryKind?: TableEntryKind;
    /** 条目显式序号（逐条型文档）："第 N 条"确定性召回依据 */
    entryNo?: number;
    /** 上下文分组序号（逐条型文档）：上下文组装按组取邻条 */
    groupIndex?: number;
    /** 是否可检索/作为引用证据（false 的非证据块不入向量库） */
    searchable?: boolean;
    /** 元素类型（逐条型分支产出） */
    blockType?: 'list-item' | 'table-row' | 'heading' | 'quote' | 'paragraph';
    /** 编辑器块 nodeId（plan 5.3）：子块与块列表唯一命中时写入 node_id 元数据 */
    nodeId?: string;
  }> = [];
  // 非证据块（标题/导语等 searchable=false）跳过计数：只入日志，不写向量库
  let skippedNonSearchable = 0;

  // 父块文本 → 章节切分结果缓存：同一父块下的多个子块共用一次切分，避免重复扫描
  const sectionCache = new Map<string, MarkdownSection[]>();
  // 块列表（plan 5.3）：按文档序对齐 texts[i] 与调用方提供的块列表
  const blockNodesPerDoc = options?.blockNodes;

  for (let i = 0; i < texts.length; i++) {
    // HTML 噪声清洗（入库统一漏斗）：历史脏数据/AI 生成可能把原始 HTML 表格源码
    // （<table><tr><td>...）当纯文本写进 contentText，直接索引会让 chunk 全是
    // 标签——检索预览一坨标签、引用锚点与编辑器干净文本必然失配（2026-12-23
    // 用户实测）。剥整段标签（而非只删 <>，否则 table/td 等标签名残留成字母噪声），
    // 并折叠标签剥离后产生的连续空行。所有入库路径（文档/知识源/聊天上传）统一受益。
    const text = texts[i]
      .replace(/<[^>]*>/g, '')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const meta = metadata[i] || {};

    const fileType = meta.fileType || '';
    const mimeType = meta.mimeType || '';
    const adaptiveProfile = getAdaptiveChunkingProfile({
      fileType,
      mimeType,
      content: text,
    });

    if (chunkingStrategy === 'parent-child') {
      // 表格行确定性分段的门控（plan 5.3 根因修复）：
      // - 非 xlsx 文档：把块列表中的 table-row 块传给 parentChildSplit，
      //   按行字节匹配切出表格段（docx 表格行的条目化与 nodeId 通道）；
      // - xlsx 不传：sheet 文本的 Sheet: 协议检测（detectTableRowsStructure）
      //   是已验证的存量路径，行为零变化，且不依赖块文本转义细节。
      const isXlsxSource =
        fileType === 'xlsx' ||
        mimeType.includes('spreadsheet') ||
        mimeType.includes('excel');
      const tableRowBlocks = isXlsxSource
        ? undefined
        : blockNodesPerDoc?.filter((b) => b.kind === 'table-row');
      // Parent-Child 切分
      const pcOptions = options?.parentChild;
      const pcResult = await parentChildSplit(text, {
        parentChunkSize:
          pcOptions?.parentChunkSize ?? adaptiveProfile.parentChunkSize,
        parentChunkOverlap:
          pcOptions?.parentChunkOverlap ?? adaptiveProfile.parentChunkOverlap,
        childChunkSize:
          pcOptions?.childChunkSize ?? adaptiveProfile.childChunkSize,
        childChunkOverlap:
          pcOptions?.childChunkOverlap ?? adaptiveProfile.childChunkOverlap,
        // 传入文档类型和扩展名，让父块切分器按 Markdown 标题 / 代码结构切分
        documentType: adaptiveProfile.documentType,
        fileType,
        tableRowBlocks:
          tableRowBlocks && tableRowBlocks.length > 0
            ? tableRowBlocks
            : undefined,
      });

      logger.info('Parent-Child 切分文档', {
        module: 'VectorStore',
        docIndex: i,
        textLength: text.length,
        documentType: adaptiveProfile.documentType,
        parentChunkSize: adaptiveProfile.parentChunkSize,
        parentChunkOverlap: adaptiveProfile.parentChunkOverlap,
        childChunkSize: adaptiveProfile.childChunkSize,
        childChunkOverlap: adaptiveProfile.childChunkOverlap,
        parentCount: pcResult.length,
        totalChildren: pcResult.reduce(
          (sum, pc) => sum + pc.children.length,
          0,
        ),
        // 结构感知分块观测（plan 4.2）：条目化子块计数进 Loki
        entryIndexedChildren: pcResult.reduce(
          (sum, pc) =>
            sum + pc.children.filter((c) => c.entryIndex !== undefined).length,
          0,
        ),
        parentSizes: pcResult.map((pc) => pc.parent.text.length),
        childSizes: pcResult.flatMap((pc) =>
          pc.children.map((c) => c.text.length),
        ),
      });

      for (const pc of pcResult) {
        const parentId = `parent_${i}_${pc.parent.index}`;

        // 注意：不将父块写入 ChromaDB，原因：
        // 1. 检索靠子块精准匹配：父块（默认 1500 字符）语义覆盖面过宽，
        //    直接向量化会稀释语义焦点、降低相似度区分度
        // 2. 父块内容已存储在子块的 parent_content 元数据中，
        //    命中子块后自动展开返回父块内容，无需单独检索父块
        // 3. 少写一份向量可降低 ChromaDB 存储与嵌入调用开销
        //    （当前默认 bge-m3 支持 8192 tokens，父块长度已不构成上下文限制）

        // 只添加子块（用于精准检索，携带 parentId 和 parent_content 关联到父块）
        for (const child of pc.children) {
          // 非证据块（标题/导语等 searchable=false）不入检索池：它们只作上下文
          // 与章节路径，不参与检索、不作引用来源（避免标题块被检索成"参考来源"）
          if (child.searchable === false) {
            skippedNonSearchable++;
            continue;
          }
          // 轻量扫描父块标题，定位子块所属章节（无标题文档留空，零行为差异）
          let sectionPath = '';
          let sections = sectionCache.get(pc.parent.text);
          if (!sections) {
            sections = splitMarkdownSections(pc.parent.text);
            sectionCache.set(pc.parent.text, sections);
          }
          if (sections.length > 0) {
            sectionPath =
              findSectionPathByOffset(sections, child.offsetInParent) ?? '';
          }

          allChunks.push({
            text: child.text,
            metaIndex: i,
            chunkIndexInDoc: child.index,
            parentContent: pc.parent.text,
            parentId,
            chunkRole: 'child',
            sectionPath: sectionPath || undefined,
            entryIndex: child.entryIndex,
            entryKind: child.entryKind,
            entryNo: child.entryNo,
            groupIndex: child.groupIndex,
            searchable: child.searchable,
            blockType: child.blockType,
            // plan 5.3：子块 → 编辑器块对齐，命中唯一块写入 node_id
            nodeId: blockNodesPerDoc
              ? matchChildChunkToBlocks(child.text, blockNodesPerDoc)
              : undefined,
          });
        }
      }
    } else {
      // 传统 flat 切分
      // isMD 只在 flat 模式下使用，用于让 getSplitterByFileType 优先走 Markdown 切分器
      const isMD = isMarkdownContent(text);
      const splitter = getSplitterByFileType(fileType, isMD, adaptiveProfile);

      logger.info('切分文档', {
        module: 'VectorStore',
        docIndex: i,
        textLength: text.length,
        fileType: fileType || '(无)',
        mimeType: mimeType || '(无)',
        documentType: adaptiveProfile.documentType,
        chunkSize: adaptiveProfile.chunkSize,
        chunkOverlap: adaptiveProfile.chunkOverlap,
        isMarkdown: isMD,
        splitterType: splitter.constructor.name,
      });

      const chunks = await splitter.splitText(text);

      logger.info('文档切分结果', {
        module: 'VectorStore',
        docIndex: i,
        chunkCount: chunks.length,
        chunkSizes: chunks.map((c) => c.length),
      });

      for (let j = 0; j < chunks.length; j++) {
        allChunks.push({
          text: chunks[j],
          metaIndex: i,
          chunkIndexInDoc: j,
          nodeId: blockNodesPerDoc
            ? matchChildChunkToBlocks(chunks[j], blockNodesPerDoc)
            : undefined,
        });
      }
    }
  }

  logger.info('文档切分完成', {
    module: 'VectorStore',
    totalChunks: allChunks.length,
    chunkingStrategy,
    skippedNonSearchable,
    parentChildStats:
      chunkingStrategy === 'parent-child'
        ? {
            children: allChunks.filter((c) => c.chunkRole === 'child').length,
            note: '父块不写入向量库，内容通过子块 parent_content 元数据关联',
          }
        : undefined,
  });

  // 一块都没切出来：说明入参文本为空或解析结果为空（常见于源文件丢失）。
  // 必须在此提前失败，否则 addedCount 恒为 0，会被函数末尾的兜底判断
  // 误报成「ChromaDB 可能未启动或不可用」，把问题引向完全错误的方向。
  if (allChunks.length === 0) {
    logger.error('文档未切分出任何文本块', {
      module: 'VectorStore',
      textCount: texts.length,
      textLengths: texts.map((t) => t.length),
      chunkingStrategy,
    });
    throw new Error(
      '文档未切分出任何文本块：内容为空或解析结果为空，请检查源文件是否存在且可正常解析',
    );
  }

  // 子块元数据统一构造（ChromaDB 与 BM25 双端共用同一份）：引用坐标字段
  // （entry_index / entry_kind / entry_no / group_index / block_type / node_id）
  // 必须双端同源——两处各自手写曾导致 BM25 侧缺 node_id / entry_kind，BM25
  // 单独命中的块在引用坐标上丢失"整行 span + 块定位"，退回不可靠的内容搜索
  const buildChunkMetadata = (
    chunk: (typeof allChunks)[number],
  ): Record<string, any> => {
    const chunkMeta: Record<string, any> = {
      ...metadata[chunk.metaIndex],
      chunk_index: chunk.chunkIndexInDoc,
      source: metadata[chunk.metaIndex]?.source || 'unknown',
      doc_type: metadata[chunk.metaIndex]?.docType || 'general',
      // 内容级去重键（见 computeChunkHash 注释）
      chunk_hash: computeChunkHash(chunk.text),
      // chunk 级稳定 id（rag-service 跨轮编号复用表的 docKey 首选键）：
      // 用内容 hash 而非随机 id——同一子块重传/重建索引后 id 不变，跨轮
      // 编号复用语义（"同一 chunk 两轮一致 → 键一致"）才能成立。与
      // chunk_hash 同值但字段语义不同：hash 供幂等去重，id 供检索侧引用
      chunk_id: computeChunkHash(chunk.text),
    };

    // Parent-Child 模式：添加关联元数据
    if (chunk.chunkRole) {
      chunkMeta.chunk_role = chunk.chunkRole;
      chunkMeta.parent_id = chunk.parentId || '';
      if (chunk.chunkRole === 'child' && chunk.parentContent) {
        chunkMeta.parent_content = chunk.parentContent;
      }
      // 清单条目序号（Phase 2a）：条目化子块写入，检索侧透传到 citation
      // （rag-service 读 entry_index 产出 entryIndex 字段）。普通子块不写
      if (chunk.entryIndex !== undefined) {
        chunkMeta.entry_index = chunk.entryIndex;
      }
      // 条目来源类型（plan 4.4）：表格行子块标记，坐标侧据此强制整行
      // span（INV-4）。清单条目子块不写（undefined → 元数据缺省）
      if (chunk.entryKind !== undefined) {
        chunkMeta.entry_kind = chunk.entryKind;
      }
      // 条目显式序号（逐条型文档）："第 N 条"确定性召回 + 引用展示依据
      if (chunk.entryNo !== undefined) {
        chunkMeta.entry_no = chunk.entryNo;
      }
      // 上下文分组序号（逐条型文档）：上下文组装按同组取邻条
      if (chunk.groupIndex !== undefined) {
        chunkMeta.group_index = chunk.groupIndex;
      }
      // 元素类型（list-item / table-row 等）：引用粒度与前端高亮依据
      if (chunk.blockType !== undefined) {
        chunkMeta.block_type = chunk.blockType;
      }
    }
    // 章节归属（Doc Tree 让位链）：仅子块有值，无标题文档不写字段
    if (chunk.sectionPath) {
      chunkMeta.section_path = chunk.sectionPath;
    }
    // 编辑器块 nodeId（plan 5.3）：引用定位"找块"首选坐标；未命中不写
    // （引用侧走 chunkIndex/内容搜索兜底，存量兼容）
    if (chunk.nodeId) {
      chunkMeta.node_id = chunk.nodeId;
    }
    return chunkMeta;
  };

  // 2. 构造待入库文档（元数据与 BM25 侧共用 buildChunkMetadata，双端同源）
  const documents = allChunks.map(
    (chunk) =>
      new Document({
        pageContent: chunk.text,
        metadata: buildChunkMetadata(chunk),
      }),
  );

  // 3. 两阶段入库 — 阶段一：先完成全部嵌入（纯计算，不写任何存储）
  // 不能用 store.addDocuments 边嵌入边写入：它内部是「embedDocuments → addVectors」，
  // 任意一批嵌入失败（云端超时 / 限流）都会留下部分已写入的块；而发布流程会按
  // 入库成功继续推进（BM25 写全量块、版本置为已发布），造成 ChromaDB 缺块 /
  // 双端漂移且无法感知。拆成两阶段后，嵌入失败时向量库尚未写入任何数据，直接
  // 抛错中止即可，无需事后回滚。
  const vectors = await embedDocumentsForIngestion(documents, 'addDoc');

  // 4. 内容级幂等去重：删除与本次待入库块内容相同的旧块
  // （legacy 路径重复上传的历史遗留 + 重试场景兜底；作用域含 versionId，
  //   不会触碰其他版本的归档向量，回滚功能不受影响，详见函数注释）。
  // 放在嵌入成功之后执行：嵌入失败不会误删旧块
  await deduplicateTextChunks(store, allChunks, metadata);

  // 5. 两阶段入库 — 阶段二：统一写入向量库
  // 向量已就绪，单次 addVectors 提交整篇文档（一次 collection.upsert 请求），
  // 不再触发任何嵌入请求；写入失败直接抛错，不写 BM25 / 不更新缓存事件
  try {
    await store.addVectors(vectors, documents);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.error('向量库写入失败，入库中止', {
      module: 'VectorStore',
      chunkCount: documents.length,
      error: message,
      errorStack: stack?.substring(0, 300),
    });
    throw new Error(
      `向量库写入失败：${documents.length} 个文本块未入库，已中止发布，请检查 ChromaDB 是否可用后重试（原因：${message}）`,
    );
  }

  const addedCount = documents.length;
  logger.info('成功添加文本块到知识库', { module: 'VectorStore', addedCount });

  // 通知缓存：知识库已更新
  eventBus.emit('knowledge-base-updated', '文档添加');

  // 6. 同步写入 BM25 索引（失败不影响主流程）
  try {
    await initializeBM25Index();
    let bm25AddedCount = 0;
    let bm25DedupedCount = 0;

    for (const [i, chunk] of allChunks.entries()) {
      const id = `doc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${i}`;
      // 与 ChromaDB 侧同一构造器：BM25 检索命中子块时也要能展开父块、
      // 透传引用坐标（entry_index/entry_kind/node_id 等），双端不可漂移
      const chunkMetadata = buildChunkMetadata(chunk);

      // 去重：删除 BM25 中同 source + chunk_index 的旧条目，避免重复入库导致索引膨胀
      // 场景：reindex 或知识源增量更新时，同一文档可能被多次入库
      const bm25Index = getBM25Index();
      const bm25DocumentStore = getBM25DocumentStore();
      const sourceValue = chunkMetadata.source;
      const chunkIndexValue = chunkMetadata.chunk_index;
      if (
        sourceValue !== undefined &&
        chunkIndexValue !== undefined &&
        bm25Index
      ) {
        const idsToRemove: string[] = [];
        for (const [existingId, existingDoc] of bm25DocumentStore.entries()) {
          if (
            existingDoc.metadata?.source === sourceValue &&
            existingDoc.metadata?.chunk_index === chunkIndexValue
          ) {
            idsToRemove.push(existingId);
          }
        }
        if (idsToRemove.length > 0) {
          logger.debug('BM25 去重：发现同 source+chunk_index 旧条目', {
            module: 'VectorStore',
            source: sourceValue,
            chunkIndex: chunkIndexValue,
            duplicateCount: idsToRemove.length,
          });
        }
        for (const removeId of idsToRemove) {
          try {
            // 走引擎删除（同步清理倒排索引 + documentStore，批量不逐条落盘）
            deleteFromBM25Index(removeId, true);
            bm25DedupedCount++;
          } catch {
            // 旧条目可能已不存在，忽略
          }
        }
      }

      await addToBM25Index(id, chunk.text, chunkMetadata, true); // 批量操作，跳过单次保存
      bm25AddedCount++;
    }
    await saveBM25Index(); // 批量操作完成后统一保存

    if (bm25DedupedCount > 0) {
      logger.info('BM25 索引去重清理', {
        module: 'VectorStore',
        dedupedCount: bm25DedupedCount,
      });
    }
    logger.info('已添加文档到 BM25 索引', {
      module: 'VectorStore',
      documentCount: bm25AddedCount,
    });
  } catch (bm25Error: any) {
    logger.warn('BM25 索引添加失败，不影响文档存储', {
      module: 'VectorStore',
      error: bm25Error.message,
    });
  }

  return addedCount;
}

// ==================== 文档删除 ====================

/**
 * 从知识库删除文档
 *
 * 处理流程：
 * 1. 从 BM25 索引中按 filter 增量删除匹配的文档
 * 2. 从 ChromaDB 中删除匹配的文档
 *
 * BM25 增量删除失败时降级为全量重建。
 *
 * @param filter 删除文档的过滤条件（基于元数据字段匹配）
 */
export async function deleteDocuments(
  filter: Record<string, any>,
): Promise<void> {
  const store = await initializeVectorStore();

  logger.info('开始删除文档', { module: 'VectorStore', filter });

  // 先从 BM25 索引中按 filter 增量删除匹配的文档，避免全量重建
  // BM25 删除直接按 filter 匹配 bm25DocumentStore，无需依赖 ChromaDB 查询
  try {
    // 确保 BM25 索引已初始化（服务重启后 bm25Index 可能为 null，需要从磁盘加载）
    await initializeBM25Index();
    const bm25Index = getBM25Index();
    const bm25DocumentStore = getBM25DocumentStore();

    if (bm25Index) {
      // 从 BM25 索引中按 filter 匹配删除文档
      let bm25DeletedCount = 0;
      const idsToRemove: string[] = [];
      const totalBM25Docs = bm25DocumentStore.size;

      logger.debug('BM25 增量删除：扫描文档', {
        module: 'VectorStore',
        totalBM25Docs,
        filter,
      });

      for (const [id, doc] of bm25DocumentStore.entries()) {
        const docMeta = doc.metadata;
        let matches = true;

        // 检查 filter 中的每个条件是否匹配
        for (const [key, value] of Object.entries(filter)) {
          if (docMeta?.[key] !== value) {
            matches = false;
            break;
          }
        }

        if (matches) {
          idsToRemove.push(id);
        }
      }

      for (const id of idsToRemove) {
        try {
          // 走引擎删除（同步清理倒排索引 + documentStore，批量不逐条落盘）
          deleteFromBM25Index(id, true);
          bm25DeletedCount++;
        } catch {
          logger.warn('BM25 删除文档失败（可能已不存在）', {
            module: 'VectorStore',
            id,
          });
        }
      }

      if (bm25DeletedCount > 0) {
        await saveBM25Index();
        logger.info('已从 BM25 索引增量删除文档', {
          module: 'VectorStore',
          deletedCount: bm25DeletedCount,
          remainingCount: bm25DocumentStore.size,
        });
      } else {
        logger.info('BM25 索引中未找到匹配文档', {
          module: 'VectorStore',
          filter,
        });
      }
    }
  } catch (bm25Error: any) {
    // BM25 增量删除失败时降级为全量重建
    logger.warn('BM25 增量删除失败，降级为全量重建', {
      module: 'VectorStore',
      error: bm25Error.message,
    });
    await rebuildBM25Index(getAllDocuments);
  }

  // 从 ChromaDB 删除文档
  await store.delete({ filter });
  logger.info('已从知识库删除文档', { module: 'VectorStore' });

  // 通知缓存：知识库已更新
  eventBus.emit('knowledge-base-updated', '文档删除');
}

/**
 * 获取知识库中的所有文档
 * 供 BM25 重建索引使用（也供 vector-version 模块调用）
 *
 * @returns 所有文档的列表
 */
export async function getAllDocuments(): Promise<
  Array<{ content: string; metadata: any }>
> {
  logger.info('获取知识库所有文档', { module: 'VectorStore' });

  try {
    const client = new ChromaClient({
      host: config.chromaHost,
      port: config.chromaPort,
    });
    const collection = await client.getCollection({
      name: getActiveCollectionName(),
    });
    const results = await collection.get();

    const documents = results.documents.map((doc, i) => ({
      content: doc || '',
      metadata: results.metadatas?.[i] || {},
    }));

    logger.info('知识库文档统计', {
      module: 'VectorStore',
      documentCount: documents.length,
    });
    return documents;
  } catch (error) {
    logger.error('获取文档列表失败', {
      module: 'VectorStore',
      error: String(error),
    });
    return [];
  }
}

// ==================== 图片描述块入库 ====================

/**
 * 图片描述块入库输入
 *
 * 每个图片描述块对应一张图片的 VLM 翻译结果，
 * 通过 chunkType='image' 元数据与普通文本块区分。
 */
export interface ImageChunkInput {
  /** 图片描述文本（VLM 生成或元数据兜底） */
  description: string;
  /** 元数据：documentId / versionId / source 等基础字段 */
  baseMetadata: Record<string, any>;
  /** 图片专属元数据 */
  imageMetadata: {
    /** 原图相对路径（相对 IMAGE_STORAGE_DIR） */
    imagePath: string;
    /** 图片内容 hash */
    imageHash: string;
    /** 图注 */
    caption: string | null;
    /** 页码 */
    page: number | null;
    /** 章节 */
    section: string | null;
    /** 文档内索引 */
    imageSourceIndex: number;
    /** 来源类型：embedded / scanned_page */
    sourceType: 'embedded' | 'scanned_page';
    /**
     * 定位锚点文本（plan 4.5 图片引用定位）：图片上方最近的标题/段落文本
     * （≤100 字，来自解析时的文档结构，section → caption → surroundingText
     * 降级取材）。编辑器按 imageIndex 节点查找失败（节点被删）时降级按
     * 本文本定位到周边块；再失配 → 诚实降级。
     */
    anchorSectionText: string;
  };
}

/**
 * 添加图片描述块到知识库
 *
 * 与 addDocuments 不同：
 * - 不走文本切分器（图片描述已是完整语义单元，无需再切）
 * - 直接作为单个 chunk 入库，chunkType='image'
 * - 同时写入 ChromaDB 和 BM25 索引
 *
 * @param chunks 图片描述块数组
 * @returns 成功添加的数量
 */
export async function addImageChunks(
  chunks: ImageChunkInput[],
): Promise<number> {
  if (chunks.length === 0) return 0;

  const store = await initializeVectorStore();

  // 构造 LangChain Document 数组
  const documents = chunks.map((chunk) => {
    const metadata: Record<string, any> = {
      ...chunk.baseMetadata,
      chunk_index: chunk.imageMetadata.imageSourceIndex,
      source: chunk.baseMetadata.source || 'unknown',
      doc_type: 'image',
      // 图片专属元数据
      chunk_type: 'image',
      image_path: chunk.imageMetadata.imagePath,
      image_hash: chunk.imageMetadata.imageHash,
      caption: chunk.imageMetadata.caption ?? '',
      page: chunk.imageMetadata.page ?? -1,
      section: chunk.imageMetadata.section ?? '',
      image_source_index: chunk.imageMetadata.imageSourceIndex,
      image_source_type: chunk.imageMetadata.sourceType,
      // 定位锚点文本（plan 4.5）：随引用推送，编辑器图片节点查找失败时的
      // 文本降级锚点
      anchor_section_text: chunk.imageMetadata.anchorSectionText ?? '',
    };

    return new Document({
      pageContent: chunk.description,
      metadata,
    });
  });

  // 两阶段入库（同 addDocuments）：阶段一先完成全部嵌入，失败则向量库未写入任何数据
  const vectors = await embedDocumentsForIngestion(documents, 'addImage');

  // 去重：放在嵌入成功之后执行，避免嵌入失败时已误删旧图片描述块
  // 场景：
  // 1. 重新发布：removeDocumentVersion 已按 versionId 删除，但跨版本重发时可能残留
  // 2. 异步重试成功：首次 Layer 4 兜底块已入库，重试成功后需删除旧块避免重复
  await deduplicateImageChunks(store, chunks);

  // 阶段二：统一写入向量库（单次 addVectors，不再触发嵌入请求）
  try {
    await store.addVectors(vectors, documents);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('图片描述块向量库写入失败，入库中止', {
      module: 'VectorStore',
      chunkCount: documents.length,
      error: message,
    });
    throw new Error(
      `向量库写入失败：${documents.length} 个图片描述块未入库，已中止发布，请检查 ChromaDB 是否可用后重试（原因：${message}）`,
    );
  }

  const addedCount = documents.length;
  logger.info('图片描述块入库完成', {
    module: 'VectorStore',
    addedCount,
    totalCount: chunks.length,
  });

  // 同步写入 BM25 索引（失败不影响主流程）
  try {
    await initializeBM25Index();

    for (const doc of documents) {
      const id = `img_${Date.now()}_${Math.random().toString(36).substring(2, 9)}_${doc.metadata.image_source_index}`;
      await addToBM25Index(id, doc.pageContent, doc.metadata, true);
    }
    await saveBM25Index();

    logger.info('图片描述块已加入 BM25 索引', {
      module: 'VectorStore',
      bm25AddedCount: documents.length,
    });
  } catch (bm25Error: any) {
    logger.warn('图片描述块 BM25 索引添加失败，不影响主流程', {
      module: 'VectorStore',
      error: bm25Error.message,
    });
  }

  // 通知缓存更新
  eventBus.emit('knowledge-base-updated', '图片描述块添加');

  return addedCount;
}

// ==================== 图片描述块去重 ====================

/**
 * 删除同 documentId + image_hash 的旧图片描述块
 *
 * 在 addImageChunks 入库前调用，确保同一图片不会在向量库中产生重复块。
 * 同时清理 ChromaDB 和 BM25 索引中的旧条目。
 *
 * 去重维度：documentId + image_hash + chunk_type='image'
 * 不用 versionId 做去重，因为重试成功后 versionId 相同但描述不同。
 */
async function deduplicateImageChunks(
  store: Awaited<ReturnType<typeof initializeVectorStore>>,
  chunks: ImageChunkInput[],
): Promise<void> {
  const collection = store.collection;
  if (!collection) return;

  // 收集需要去重的 (documentId, image_hash) 对
  const dedupKeys = new Set<string>();
  for (const chunk of chunks) {
    const docId = chunk.baseMetadata.documentId;
    const hash = chunk.imageMetadata.imageHash;
    if (docId && hash) {
      dedupKeys.add(`${docId}__${hash}`);
    }
  }

  if (dedupKeys.size === 0) return;

  // 1. 清理 ChromaDB 中的旧图片块
  let chromaDeletedCount = 0;
  for (const key of dedupKeys) {
    const [docId, hash] = key.split('__');
    try {
      // ChromaDB where 条件只支持单字段等值，用 $and 组合
      const existing = await collection.get({
        where: {
          $and: [
            { documentId: docId },
            { image_hash: hash },
            { chunk_type: 'image' },
          ],
        },
      });
      if (existing.ids.length > 0) {
        await collection.delete({ ids: existing.ids });
        chromaDeletedCount += existing.ids.length;
      }
    } catch (err: any) {
      logger.warn('ChromaDB 图片块去重失败（不影响入库）', {
        module: 'VectorStore',
        documentId: docId,
        imageHash: hash,
        error: err.message,
      });
    }
  }

  // 2. 清理 BM25 索引中的旧图片块
  let bm25DeletedCount = 0;
  try {
    await initializeBM25Index();
    const bm25Index = getBM25Index();
    const bm25DocumentStore = getBM25DocumentStore();

    if (bm25Index) {
      const idsToRemove: string[] = [];
      for (const [id, doc] of bm25DocumentStore.entries()) {
        const meta = doc.metadata;
        if (
          meta?.chunk_type === 'image' &&
          meta?.documentId &&
          dedupKeys.has(`${meta.documentId}__${meta.image_hash}`)
        ) {
          idsToRemove.push(id);
        }
      }

      for (const id of idsToRemove) {
        try {
          // 走引擎删除（同步清理倒排索引 + documentStore，批量不逐条落盘）
          deleteFromBM25Index(id, true);
          bm25DeletedCount++;
        } catch {
          /* 旧条目可能已不存在 */
        }
      }

      if (idsToRemove.length > 0) {
        await saveBM25Index();
      }
    }
  } catch (err: any) {
    logger.warn('BM25 图片块去重失败（不影响入库）', {
      module: 'VectorStore',
      error: err.message,
    });
  }

  if (chromaDeletedCount > 0 || bm25DeletedCount > 0) {
    logger.info('图片描述块去重清理', {
      module: 'VectorStore',
      chromaDeletedCount,
      bm25DeletedCount,
      dedupKeyCount: dedupKeys.size,
    });
  }
}
