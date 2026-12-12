/**
 * fundamentals/kb-ops/collector.ts
 *
 * 【数据采集】知识库运维巡检的 collector 层（方案第⑧项）。
 *
 * 六维数据（全只读，Promise.all 并行）：
 *   1. sync    —— KnowledgeSource 全表（lastSyncStatus / lastSyncError）
 *   2. link    —— web 源 startUrl 探活（HEAD 请求，超时 10s，并发 ≤5）
 *   3. orphan  —— Chroma 全库 versionId 集合 vs MySQL ACTIVE versionId 集合（只计数不删除）
 *   4. duplicate —— documents.contentHash 分组（非空且 count ≥2）
 *   5. kg      —— kg_extract_op 状态计数（pending/processing/failed + 最老滞留天数）
 *   6. stale   —— documents.updatedAt 超龄（只报告）
 *   +. vector  —— ACTIVE 版本声明块数 vs Chroma 实际（chunks_missing，衔接 doc-qa）
 *
 * DataSource 注入策略与 doc-qa 相同：服务进程 onModuleInit 注入 Nest 连接池；
 * CLI 惰性初始化独立 DataSource。Chroma 不可达 = orphan/vector 维度降级跳过。
 */

import { DataSource, LessThanOrEqual } from 'typeorm';
import AppDataSource from '../../typeorm-data-source.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { ChromaClient } from 'chromadb';
import { KnowledgeSource, SourceType, SyncStatus } from '../../entities/knowledge-source.entity.js';
import { Document } from '../../entities/document.entity.js';
import { DocumentVersion, VersionStatus } from '../../entities/document-version.entity.js';
import { KgExtractOp, KgOpStatus } from '../../entities/kg-extract-op.entity.js';
import { getActiveCollectionName } from '../vector-store/store-state.js';
import {
  LINK_MAX_CONCURRENCY,
  LINK_TIMEOUT_MS,
  STALE_DAYS,
  VECTOR_MISMATCH_RATIO,
} from './state.js';
import type {
  KbLinkProbe,
  KbOpsCollected,
  KbSourceInfo,
} from './state.js';

// ==================== DataSource 注入（与 doc-qa 同策略） ====================

let injectedDataSource: DataSource | null = null;

/** 服务进程启动时注入 Nest 管理的 DataSource（app.module 调用） */
export function setKbOpsDataSource(ds: DataSource): void {
  injectedDataSource = ds;
}

/** CLI 场景惰性获取 DataSource（导出供 fixer 修复执行时取连接） */
export async function getDataSource(): Promise<DataSource> {
  if (injectedDataSource) return injectedDataSource;
  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }
  return AppDataSource;
}

// ==================== 各维采集实现 ====================

/** 采集知识源概况（sync 维度主数据 + link 维度的探活目标） */
async function collectSources(ds: DataSource): Promise<KbSourceInfo[]> {
  const repo = ds.getRepository(KnowledgeSource);
  const sources = await repo.find({ order: { id: 'ASC' } });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    type: s.type,
    enabled: s.enabled,
    lastSyncStatus: s.lastSyncStatus,
    lastSyncAt: s.lastSyncAt ? s.lastSyncAt.toISOString() : null,
    lastSyncError: s.lastSyncError,
    // web 源探活目标：config.startUrl 优先，config.url 兜底（与 syncSource 同逻辑）
    startUrl:
      s.type === SourceType.WEB
        ? (s.config?.startUrl || s.config?.url || null)
        : null,
  }));
}

/** 单个 URL 探活：HEAD 优先失败降级 GET（部分站点不支持 HEAD） */
async function probeUrl(url: string): Promise<KbLinkProbe> {
  const startedAt = Date.now();
  const base: Omit<KbLinkProbe, 'ok' | 'detail' | 'latencyMs'> = {
    sourceId: 0,
    url,
  };
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
      redirect: 'follow',
    });
    // 审查修正：429 是限流不是死链——判为"疑似健康"，避免健康源被误报 link_dead
    if (res.status === 429) {
      return { ...base, ok: true, detail: `HEAD 429（限流，疑似健康）`, latencyMs: Date.now() - startedAt };
    }
    if (res.status >= 400) {
      // HEAD 405/501 时降级 GET 再试一次
      const retry = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
        redirect: 'follow',
      });
      return {
        ...base,
        ok: retry.ok,
        detail: `HEAD ${res.status} → GET ${retry.status}`,
        latencyMs: Date.now() - startedAt,
      };
    }
    return { ...base, ok: res.ok, detail: `HEAD ${res.status}`, latencyMs: Date.now() - startedAt };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...base, ok: false, detail: `error: ${msg.slice(0, 80)}`, latencyMs: Date.now() - startedAt };
  }
}

/** web 源链接探活（并发受限，探活目标是源入口而非每个页面——控制巡检时长） */
async function collectLinkProbes(sources: KbSourceInfo[]): Promise<KbLinkProbe[]> {
  const targets = sources.filter((s) => s.enabled && s.startUrl);
  if (targets.length === 0) return [];

  const probes: KbLinkProbe[] = [];
  // 简单滑动窗口并发（不用 p-limit，避免额外依赖）
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < targets.length) {
      const t = targets[cursor++];
      const probe = await probeUrl(t.startUrl!);
      probes.push({ ...probe, sourceId: t.id });
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(LINK_MAX_CONCURRENCY, targets.length) }, () => worker()),
  );
  return probes.sort((a, b) => a.sourceId - b.sourceId);
}

/**
 * 孤儿向量计数（只计数不删除——删除是 fixer 的动作，巡检必须无副作用）。
 * 自实现计数而非复用 cleanOrphanVectors：后者是"清理"语义直接删数据。
 * Chroma 不可达返回降级标记（totalVectors=-1）。
 */
async function collectOrphans(
  ds: DataSource,
): Promise<Pick<KbOpsCollected, 'orphan' | 'chromaReachable'>> {
  const fallback = {
    orphan: { totalVectors: -1, validVersionCount: 0, orphanCount: 0, orphanVersionIds: [] },
    chromaReachable: false,
  };
  try {
    const client = new ChromaClient({ host: config.chromaHost, port: config.chromaPort });
    const collection = await client.getCollection({ name: getActiveCollectionName() });

    // 分页拉取 metadata（调试速查已知坑：无参全量 get 在 10k+ 时超 SQLite 变量上限）
    const allVersionIds = new Set<string>();
    let totalVectors = 0;
    const PAGE = 500;
    for (let offset = 0; ; offset += PAGE) {
      const page = await collection.get({ limit: PAGE, offset, include: ['metadatas'] });
      const ids = page.metadatas ?? [];
      totalVectors += ids.length;
      for (const meta of ids) {
        const vid = (meta as { versionId?: unknown } | null)?.versionId;
        if (typeof vid === 'string' && vid) allVersionIds.add(vid);
      }
      if (ids.length < PAGE) break;
    }

    const versionRepo = ds.getRepository(DocumentVersion);
    const activeVersions = await versionRepo.find({
      where: { status: VersionStatus.ACTIVE },
      select: ['id'],
    });
    const validSet = new Set(activeVersions.map((v) => String(v.id)));

    const orphanVersionIds = [...allVersionIds].filter((vid) => !validSet.has(vid));
    return {
      orphan: {
        totalVectors,
        validVersionCount: validSet.size,
        orphanCount: orphanVersionIds.length,
        orphanVersionIds: orphanVersionIds.slice(0, 10),
      },
      chromaReachable: true,
    };
  } catch (err) {
    logger.warn('孤儿向量采集失败（降级跳过 orphan/vector 维度）', {
      module: 'KbOps',
      err: err instanceof Error ? err.message : String(err),
    });
    return fallback;
  }
}

/** 重复文档组（contentHash 非空且相同 count ≥2） */
async function collectDuplicates(ds: DataSource): Promise<KbOpsCollected['duplicateGroups']> {
  const repo = ds.getRepository(Document);
  // 参数化原生查询做 GROUP BY HAVING；列名 content_hash 是实体显式声明（name: 'content_hash'），
  // 与 TypeORM 默认 camelCase 不同——原生 SQL 必须用物理列名
  const rows: Array<{ content_hash: string; cnt: number }> = await repo.query(
    'SELECT content_hash, COUNT(*) AS cnt FROM documents WHERE content_hash IS NOT NULL AND content_hash != \'\' GROUP BY content_hash HAVING cnt > 1 LIMIT 50',
  );
  if (rows.length === 0) return [];

  const groups: KbOpsCollected['duplicateGroups'] = [];
  for (const row of rows) {
    const docs = await repo.find({
      where: { contentHash: row.content_hash },
      select: ['id'],
    });
    groups.push({
      contentHash: row.content_hash,
      count: row.cnt,
      docIds: docs.map((d) => d.id).slice(0, 20),
    });
  }
  return groups;
}

/** KG 抽取队列统计（审查 P2 修复：聚合下推 DB——COUNT/MIN 只回传标量，不再全表拉内存） */
async function collectKg(ds: DataSource): Promise<KbOpsCollected['kg']> {
  const repo = ds.getRepository(KgExtractOp);
  const [pending, processing, failed, oldestRaw] = await Promise.all([
    repo.count({ where: { status: KgOpStatus.PENDING } }),
    repo.count({ where: { status: KgOpStatus.PROCESSING } }),
    repo.count({ where: { status: KgOpStatus.FAILED } }),
    // 最老一笔未完成抽取的创建时间（决定 oldestPendingAgeDays，无未完成记录时为 null）
    repo
      .createQueryBuilder('op')
      .select('MIN(op.createdAt)', 'oldest')
      .where('op.status IN (:...statuses)', {
        statuses: [KgOpStatus.PENDING, KgOpStatus.PROCESSING],
      })
      .getRawOne<{ oldest: string | null }>(),
  ]);
  const oldest = oldestRaw?.oldest ? new Date(oldestRaw.oldest) : null;
  return {
    pending,
    processing,
    failed,
    oldestPendingAgeDays: oldest
      ? Math.floor((Date.now() - oldest.getTime()) / 86_400_000)
      : 0,
  };
}

/**
 * 过期文档（updatedAt 超龄，只报告）。
 * 审查 P2 修复：SQL 侧超龄过滤 + 精确总数 + 展示列表封顶 200——
 * 旧实现全表拉回 JS 过滤（无界查询，文档量上涨后巡检变慢/占内存）；
 * 报告口径用精确总数（staleDocsTotal），列表只取最旧的 200 篇供 assessor 摘录。
 */
async function collectStaleDocs(
  ds: DataSource,
): Promise<{ docs: KbOpsCollected['staleDocs']; total: number }> {
  const repo = ds.getRepository(Document);
  const cutoff = new Date(Date.now() - STALE_DAYS * 86_400_000);
  const [docs, total] = await Promise.all([
    repo.find({
      where: { updatedAt: LessThanOrEqual(cutoff) },
      select: ['id', 'title', 'updatedAt'],
      order: { updatedAt: 'ASC' },
      take: 200,
    }),
    repo.count({ where: { updatedAt: LessThanOrEqual(cutoff) } }),
  ]);
  const now = Date.now();
  return {
    docs: docs.map((d) => ({
      documentId: d.id,
      title: d.title,
      ageDays: Math.floor((now - d.updatedAt.getTime()) / 86_400_000),
    })),
    total,
  };
}

/**
 * 版本分块计数失配（chunks_missing，衔接 doc-qa 第⑦项）：
 * ACTIVE 版本声明 chunkCount >0 但 Chroma 里该 versionId 实际块数为 0 或偏差超阈值。
 * 依赖 Chroma 可达（不可达时由调用方跳过）。
 */
async function collectVectorMismatches(ds: DataSource): Promise<KbOpsCollected['vectorMismatches']> {
  try {
    const client = new ChromaClient({ host: config.chromaHost, port: config.chromaPort });
    const collection = await client.getCollection({ name: getActiveCollectionName() });

    const versionRepo = ds.getRepository(DocumentVersion);
    const docRepo = ds.getRepository(Document);
    const versions = await versionRepo.find({
      where: { status: VersionStatus.ACTIVE },
      select: ['id', 'documentId', 'chunkCount'],
    });

    // 一次分页拉全量 versionId 计数，避免逐版本查询（N+1）
    const actualCounts = new Map<string, number>();
    const PAGE = 500;
    for (let offset = 0; ; offset += PAGE) {
      const page = await collection.get({ limit: PAGE, offset, include: ['metadatas'] });
      const metas = page.metadatas ?? [];
      for (const meta of metas) {
        const vid = (meta as { versionId?: unknown } | null)?.versionId;
        if (typeof vid === 'string' && vid) {
          actualCounts.set(vid, (actualCounts.get(vid) ?? 0) + 1);
        }
      }
      if (metas.length < PAGE) break;
    }

    const mismatches: KbOpsCollected['vectorMismatches'] = [];
    for (const v of versions) {
      if (v.chunkCount <= 0) continue; // 无声明不判
      const actual = actualCounts.get(String(v.id)) ?? 0;
      const diff = Math.abs(actual - v.chunkCount) / v.chunkCount;
      if (diff > VECTOR_MISMATCH_RATIO) {
        const doc = await docRepo.findOne({ where: { id: v.documentId }, select: ['title'] });
        mismatches.push({
          documentId: v.documentId,
          versionId: v.id,
          documentTitle: doc?.title ?? `#${v.documentId}`,
          declared: v.chunkCount,
          actual,
        });
      }
    }
    return mismatches;
  } catch (err) {
    logger.warn('版本分块计数采集失败（降级跳过 vector 维度）', {
      module: 'KbOps',
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

// ==================== 主入口 ====================

/**
 * 采集知识库六维巡检数据包。
 * 各维独立降级：任何单点失败只影响对应维度（报告如实注明），不阻断整体巡检。
 */
export async function collectKbOpsData(): Promise<KbOpsCollected> {
  const ds = await getDataSource();

  // sync 维度先行（link 探活依赖 sources 列表）
  const sources = await collectSources(ds);
  const orphanResult = await collectOrphans(ds);

  // 其余维度并行（探活最慢，放同一批）
  const [linkProbes, duplicateGroups, kg, staleCollection, vectorMismatches] = await Promise.all([
    collectLinkProbes(sources),
    collectDuplicates(ds),
    collectKg(ds),
    collectStaleDocs(ds),
    // Chroma 不可达时跳过 vector 维度（orphan 采集已探明可达性）
    orphanResult.chromaReachable ? collectVectorMismatches(ds) : Promise.resolve([]),
  ]);

  return {
    sources,
    linkProbes,
    orphan: orphanResult.orphan,
    duplicateGroups,
    kg,
    staleDocs: staleCollection.docs,
    staleDocsTotal: staleCollection.total,
    vectorMismatches,
    chromaReachable: orphanResult.chromaReachable,
  };
}
