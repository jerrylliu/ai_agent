/**
 * fundamentals/kb-ops/fixers.ts
 *
 * 【修复执行】白名单自动修复（方案第⑧项，用户确认的 3 项低风险动作）。
 *
 * 分层说明：syncSource / enqueueFullReindex 定义在 services 层，fundamentals
 * 不允许反向依赖 services——与 tools 层相同的注入桥模式解决（app.module
 * onModuleInit 注入服务引用，与 setDocQaDataSource / initKnowledgeSourceTools
 * 是同一套既有约定）。cleanOrphanVectors 在 fundamentals/vector-store 内部，
 * 可直接 import。
 *
 * 修复安全性：
 *   - sync_retry：幂等拉取，同步失败不影响现有数据
 *   - orphan_cleanup：只删"Chroma 有但 MySQL 无"的块，物理上碰不到有效数据
 *   - reindex_missing：重建缺失分块，实战已验证（#85 案例）
 * 全部失败可重跑（幂等），不产生不可逆副作用。
 */

import { DataSource } from 'typeorm';
import { DocumentVersion, VersionStatus } from '../../entities/document-version.entity.js';
import { cleanOrphanVectors } from '../vector-store/vector-version.js';
import { logger } from '../logger.js';
import { KbOpsError } from './errors.js';
import type { KbFixResult, KbOpsFinding } from './state.js';

// ==================== 注入桥（services 层能力） ====================

export interface KbOpsFixerServices {
  /** 触发知识源同步（KnowledgeSourceService.syncSource） */
  syncSource(sourceId: number): Promise<unknown>;
  /** 复位 syncing 卡死状态（resetSyncStatus，仅在 SYNCING 时生效，幂等） */
  resetSyncStatus(sourceId: number): Promise<void>;
  /** 全量重建向量索引（DocumentService.enqueueFullReindex，后台异步执行） */
  enqueueFullReindex(): Promise<{ enqueued: number }>;
}

let injectedServices: KbOpsFixerServices | null = null;

/** app.module 启动时注入 services 层能力 */
export function setKbOpsFixerServices(services: KbOpsFixerServices): void {
  injectedServices = services;
}

// ==================== 白名单执行 ====================

/**
 * 执行一条白名单修复。
 * 返回执行结果（success/detail），任何异常都被捕获为失败结果——
 * 修复失败不能炸掉巡检报告，其余修复与报告照常进行。
 */
export async function executeFix(
  finding: KbOpsFinding,
  ds: DataSource,
): Promise<KbFixResult> {
  const target = finding.fixTarget ?? '';
  try {
    switch (finding.fixAction) {
      case 'sync_retry': {
        if (!injectedServices) {
          throw new KbOpsError('修复服务未注入：同步重试/分块重建需在聊天入口（服务进程内）执行，CLI 仅支持孤儿清理');
        }
        const sourceId = Number(target);
        if (!Number.isInteger(sourceId) || sourceId <= 0) {
          throw new KbOpsError(`sync_retry 目标无效: ${target}`);
        }
        // 审查修正：syncSource 是同步全量爬取（可能数分钟），fire-and-forget 触发
        // 防止阻塞巡检图与聊天 SSE；结果以知识源 lastSyncStatus 为准
        void injectedServices.syncSource(sourceId).catch((err: unknown) => {
          logger.warn('sync_retry 后台执行失败', {
            module: 'KbOps',
            sourceId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
        logger.info('白名单修复：知识源同步已触发（fire-and-forget）', { module: 'KbOps', sourceId });
        return {
          fixAction: 'sync_retry',
          target: `sourceId=${sourceId}`,
          success: true,
          detail: '同步已在后台触发，结果以知识源 lastSyncStatus 为准（数分钟后重新巡检可复核）',
        };
      }

      case 'sync_reset_retry': {
        if (!injectedServices) {
          throw new KbOpsError('修复服务未注入：同步重试/分块重建需在聊天入口（服务进程内）执行，CLI 仅支持孤儿清理');
        }
        const sourceId = Number(target);
        if (!Number.isInteger(sourceId) || sourceId <= 0) {
          throw new KbOpsError(`sync_reset_retry 目标无效: ${target}`);
        }
        // 两步：先复位卡死状态（仅在 SYNCING 时生效），再 fire-and-forget 触发同步
        // （syncSource 是同步全量爬取，await 会阻塞巡检图数分钟）
        await injectedServices.resetSyncStatus(sourceId);
        void injectedServices.syncSource(sourceId).catch((err: unknown) => {
          logger.warn('sync_reset_retry 后台同步失败', {
            module: 'KbOps',
            sourceId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
        logger.info('白名单修复：卡死源已复位并触发同步', { module: 'KbOps', sourceId });
        return {
          fixAction: 'sync_reset_retry',
          target: `sourceId=${sourceId}`,
          success: true,
          detail: '卡死状态已复位，同步已在后台触发（结果以知识源 lastSyncStatus 为准，数分钟后重新巡检可复核）',
        };
      }

      case 'orphan_cleanup': {
        // 重查有效 versionId（不用 collected 缓存——修复时刻的数据才是真相）
        const versionRepo = ds.getRepository(DocumentVersion);
        const activeVersions = await versionRepo.find({
          where: { status: VersionStatus.ACTIVE },
          select: ['id'],
        });
        const validIds = activeVersions.map((v) => String(v.id));
        const cleaned = await cleanOrphanVectors(validIds);
        logger.info('白名单修复：孤岛向量清理完成', { module: 'KbOps', cleaned });
        return {
          fixAction: 'orphan_cleanup',
          target: target || 'all',
          success: true,
          detail: `已清理 ${cleaned} 条孤岛向量`,
        };
      }

      case 'reindex_missing': {
        if (!injectedServices) {
          throw new KbOpsError('修复服务未注入：同步重试/分块重建需在聊天入口（服务进程内）执行，CLI 仅支持孤儿清理');
        }
        // enqueueFullReindex 自带防重入：已有重建在跑时返回 enqueued=0——
        // 这是"已在执行中"（视为成功），不是失败
        const { enqueued } = await injectedServices.enqueueFullReindex();
        const alreadyRunning = enqueued === 0;
        logger.info('白名单修复：缺失分块重建', { module: 'KbOps', enqueued, alreadyRunning });
        return {
          fixAction: 'reindex_missing',
          target: target || 'all',
          success: true,
          detail: alreadyRunning
            ? '全量重建已在执行中（防重入生效，本次未重复入队），进度见 GET /embedding/rebuild/status'
            : `全量重建已入队 ${enqueued} 个版本（后台异步执行，进度见 GET /embedding/rebuild/status）`,
        };
      }

      default:
        throw new KbOpsError(`未知的修复动作: ${String(finding.fixAction)}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn('白名单修复执行失败', {
      module: 'KbOps',
      fixAction: finding.fixAction,
      target,
      err: msg,
    });
    return {
      fixAction: finding.fixAction ?? 'orphan_cleanup',
      target,
      success: false,
      detail: `修复失败: ${msg.slice(0, 120)}`,
    };
  }
}

/**
 * 执行全部白名单修复（按 findings 顺序；reindex_missing 去重——
 * 一次全量重建覆盖所有 chunks_missing，不重复入队）。
 */
export async function executeWhitelistedFixes(
  findings: KbOpsFinding[],
  ds: DataSource,
): Promise<KbFixResult[]> {
  const actionable = findings.filter((f) => f.fixAction);
  const results: KbFixResult[] = [];
  let reindexQueued = false;

  for (const f of actionable) {
    // enqueueFullReindex 自带防重入（running 时忽略重复请求），这里再省掉重复条目
    if (f.fixAction === 'reindex_missing') {
      if (reindexQueued) continue;
      reindexQueued = true;
    }
    results.push(await executeFix(f, ds));
  }
  return results;
}
