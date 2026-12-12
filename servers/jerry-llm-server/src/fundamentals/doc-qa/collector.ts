/**
 * fundamentals/doc-qa/collector.ts
 *
 * 【数据采集】质检 Agent 的 collector 层（方案第⑦项）。
 *
 * 数据源（全部只读）：
 *   - MySQL：documents 行 / ACTIVE 版本（parsingStatus + chunkCount）/ image_description 聚合
 *   - Chroma：按 metadata.documentId 过滤取分块文本
 *
 * DataSource 注入策略：
 *   - 服务进程内：app 模块启动时调用 setDocQaDataSource() 注入 Nest 管理的连接池（避免双池）
 *   - CLI 脚本：未注入时惰性初始化 typeorm-data-source 的独立 DataSource
 */

import { ChromaClient } from 'chromadb';
import { DataSource } from 'typeorm';
import AppDataSource from '../../typeorm-data-source.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { getActiveCollectionName } from '../vector-store/store-state.js';
import { Document } from '../../entities/document.entity.js';
import { DocumentVersion, VersionStatus, ParsingStatus } from '../../entities/document-version.entity.js';
import { ImageDescription } from '../../entities/image-description.entity.js';
import type { DocQaCollected } from './state.js';

// ==================== DataSource 注入 ====================

let injectedDataSource: DataSource | null = null;

/** 服务进程启动时注入 Nest 管理的 DataSource（app.module 调用） */
export function setDocQaDataSource(ds: DataSource): void {
  injectedDataSource = ds;
}

/** CLI 场景惰性获取 DataSource（独立连接池，脚本进程内单例） */
async function getDataSource(): Promise<DataSource> {
  if (injectedDataSource) return injectedDataSource;
  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }
  return AppDataSource;
}

// ==================== Chroma 分块拉取 ====================

/**
 * 按 documentId 拉取分块文本（Chroma metadata.documentId 过滤）。
 * 与 vector-crud.getAllDocuments 同模式；Chroma 不可用不抛错——返回 null，
 * 质检报告会提示"向量库不可达，分块类检查跳过"（降级而非失败）。
 */
async function fetchChunkTexts(documentId: number): Promise<string[] | null> {
  try {
    const client = new ChromaClient({
      host: config.chromaHost,
      port: config.chromaPort,
    });
    const collection = await client.getCollection({
      name: getActiveCollectionName(),
    });
    const result = await collection.get({
      where: { documentId: String(documentId) },
      include: ['documents'],
    });
    return (result.documents ?? []).map((d) => d ?? '');
  } catch (err) {
    logger.warn('Chroma 分块拉取失败（质检降级：跳过分块检查）', {
      module: 'DocQa',
      documentId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

// ==================== 主入口 ====================

/**
 * 采集一篇文档的质检数据包。
 * 任何单点失败都降级为"缺数据 + 说明"，不阻断整体质检（报告如实呈现）。
 */
export async function collectDocQaData(documentId: number): Promise<DocQaCollected> {
  const ds = await getDataSource();

  const base: DocQaCollected = {
    documentId,
    title: `#${documentId}`,
    found: false,
    declaredChunkCount: 0,
    actualChunkCount: 0,
    chromaReachable: false,
    chunkTexts: [],
    imageStats: {
      total: 0,
      processed: 0,
      failed: 0,
      pendingOrProcessing: 0,
      skipped: 0,
      noDescription: 0,
      fallbackLayer4: 0,
    },
  };

  // ---- MySQL：document 行 ----
  const docRepo = ds.getRepository(Document);
  const doc = await docRepo.findOne({ where: { id: documentId } });
  if (!doc) {
    logger.warn('质检目标文档不存在', { module: 'DocQa', documentId });
    return base;
  }
  base.found = true;
  base.title = doc.title;

  // ---- MySQL：ACTIVE 版本（parsingStatus + 声明分块数） ----
  const versionRepo = ds.getRepository(DocumentVersion);
  const activeVersion = await versionRepo.findOne({
    where: { documentId, status: VersionStatus.ACTIVE },
  });
  if (activeVersion) {
    base.parsingStatus = activeVersion.parsingStatus;
    base.declaredChunkCount = activeVersion.chunkCount;
  }

  // ---- MySQL：image_description 聚合 ----
  const imageRepo = ds.getRepository(ImageDescription);
  const images = await imageRepo.find({
    where: { docId: String(documentId) },
    select: ['status', 'description', 'fallbackLayer'],
  });
  for (const img of images) {
    base.imageStats.total += 1;
    if (img.status === 'completed') base.imageStats.processed += 1;
    else if (img.status === 'failed') base.imageStats.failed += 1;
    else if (img.status === 'pending' || img.status === 'processing') {
      base.imageStats.pendingOrProcessing += 1;
    } else {
      base.imageStats.skipped += 1;
    }
    if (!img.description || img.description.trim().length === 0) {
      base.imageStats.noDescription += 1;
    }
    if (img.fallbackLayer != null && img.fallbackLayer >= 4) {
      base.imageStats.fallbackLayer4 += 1;
    }
  }
  // documents 行的 imageTotal/imageProcessed 是解析阶段统计，与明细表对账
  if (base.imageStats.total === 0 && doc.imageTotal > 0) {
    // 明细表无记录但文档声明有图：图片管线完全没跑（严重）
    base.imageStats.total = doc.imageTotal;
    base.imageStats.noDescription = doc.imageTotal;
  }

  // ---- Chroma：分块文本（原样保留空串——空块本身就是缺陷，采集层不得过滤） ----
  const chunks = await fetchChunkTexts(documentId);
  // 可达性区分两种情形：不可达 = 环境降级（vector_store_unreachable warning）；
  // 可达但 0 块且声明 >0 = 分块缺失（chunks_missing critical，文档不可检索）
  base.chromaReachable = chunks !== null;
  if (chunks !== null) {
    base.chunkTexts = chunks;
    base.actualChunkCount = chunks.length;
  }

  // parsingStatus 枚举校验（防脏数据）
  if (
    base.parsingStatus &&
    !Object.values(ParsingStatus).includes(base.parsingStatus as ParsingStatus)
  ) {
    logger.warn('未知的 parsingStatus 值', { module: 'DocQa', documentId, parsingStatus: base.parsingStatus });
  }

  return base;
}

// ==================== 批量枚举（CLI 用） ====================

/**
 * 枚举待质检文档 ID（CLI 不传 id 时用）：
 * 有 ACTIVE 版本的文档，按更新时间倒序。
 */
export async function listDocIdsForQa(limit: number): Promise<number[]> {
  const ds = await getDataSource();
  const versionRepo = ds.getRepository(DocumentVersion);
  const versions = await versionRepo.find({
    where: { status: VersionStatus.ACTIVE },
    select: ['documentId'],
    order: { createdAt: 'DESC' },
    take: limit,
  });
  return [...new Set(versions.map((v) => v.documentId))];
}
