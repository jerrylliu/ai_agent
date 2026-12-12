/**
 * fundamentals/kb-ops/assessor.ts
 *
 * 【规则判定】六维巡检发现项判定（方案第⑧项）——纯函数零 IO 零 LLM。
 *
 * severity 口径：
 *   critical = 影响检索可用性（chunks_missing：文档不可检索）
 *   warning  = 影响数据质量/新鲜度（同步失败/孤块/重复/链接失效/KG积压）
 *   info     = 提示性（过期文档/KG少量失败）
 */

import {
  KG_BACKLOG_WARN,
  KG_FAILED_WARN,
  STALE_DAYS,
  SYNC_RECENT_HOURS,
} from './state.js';
import type { KbOpsCollected, KbOpsFinding } from './state.js';

// ==================== 各维判定 ====================

function assessSync(c: KbOpsCollected): KbOpsFinding[] {
  const findings: KbOpsFinding[] = [];
  const now = Date.now();
  for (const s of c.sources) {
    if (!s.enabled) continue;
    if (s.lastSyncStatus === 'failed') {
      findings.push({
        dimension: 'sync',
        code: 'sync_failed',
        severity: 'warning',
        message: `知识源《${s.name}》(#${s.id}) 最近一次同步失败：${s.lastSyncError?.slice(0, 120) ?? '未知错误'}`,
        evidence: `sourceId=${s.id},status=failed`,
        // 白名单内：同步是幂等只读上游的拉取操作，自动重试低风险
        fixAction: 'sync_retry',
        fixTarget: String(s.id),
      });
    } else if (
      (s.lastSyncStatus === 'success' || s.lastSyncStatus === 'idle') &&
      s.lastSyncAt &&
      now - new Date(s.lastSyncAt).getTime() > SYNC_RECENT_HOURS * 3_600_000
    ) {
      findings.push({
        dimension: 'sync',
        code: 'sync_stale',
        severity: 'info',
        message: `知识源《${s.name}》(#${s.id}) 已超过 ${SYNC_RECENT_HOURS} 小时未同步（上次 ${s.lastSyncAt}），内容可能已过期`,
        evidence: `sourceId=${s.id},lastSyncAt=${s.lastSyncAt}`,
      });
    }
    // syncing 状态滞留过久 = 调度卡死（本地服务中途关停的后遗症）
    // 白名单：resetSyncStatus 仅在 SYNCING 时复位（幂等安全），复位后再触发同步
    // 审查修正：lastSyncAt 只在同步成功时写入——首次同步就卡死的源为 null，
    // 也必须检出（盲区修复），不能因为缺时间戳就漏报
    if (s.lastSyncStatus === 'syncing') {
      const stuckHours =
        s.lastSyncAt !== null
          ? Math.floor((now - new Date(s.lastSyncAt).getTime()) / 3_600_000)
          : null;
      if (stuckHours === null || stuckHours > SYNC_RECENT_HOURS) {
        findings.push({
          dimension: 'sync',
          code: 'sync_stuck',
          severity: 'warning',
          message:
            stuckHours === null
              ? `知识源《${s.name}》(#${s.id}) 卡在 syncing 状态且无任何成功同步记录（首次同步即中断，或状态残留）`
              : `知识源《${s.name}》(#${s.id}) 卡在 syncing 状态超过 ${SYNC_RECENT_HOURS} 小时（同步进程可能中断）`,
          evidence: `sourceId=${s.id},stuckHours=${stuckHours ?? 'unknown'}`,
          fixAction: 'sync_reset_retry',
          fixTarget: String(s.id),
        });
      }
    }
  }
  return findings;
}

function assessOrphan(c: KbOpsCollected): KbOpsFinding[] {
  if (!c.chromaReachable) return []; // 向量库不可达已在 vector 维度统一说明
  if (c.orphan.orphanCount > 0) {
    return [{
      dimension: 'orphan',
      code: 'orphan_vectors',
      severity: 'warning',
      message: `发现 ${c.orphan.orphanCount} 条孤岛向量（Chroma 有记录但 MySQL 无对应 ACTIVE 版本），检索可能命中脏数据`,
      evidence: `orphanVersionIds=${c.orphan.orphanVersionIds.join(',')}`,
      // 白名单内：只删无主块，不触碰任何有效数据
      fixAction: 'orphan_cleanup',
      fixTarget: c.orphan.orphanVersionIds.join(','),
    }];
  }
  return [];
}

function assessDuplicates(c: KbOpsCollected): KbOpsFinding[] {
  return c.duplicateGroups.map((g) => ({
    dimension: 'duplicate' as const,
    code: 'duplicate_documents',
    severity: 'warning' as const,
    message: `${g.count} 篇文档 contentHash 完全相同（疑似重复上传）：docIds=${g.docIds.join(',')}`,
    evidence: `hash=${g.contentHash.slice(0, 16)},count=${g.count}`,
    // 归档有损（哪篇是"正本"只有人工能判断），只报告
  }));
}

function assessKg(c: KbOpsCollected): KbOpsFinding[] {
  const findings: KbOpsFinding[] = [];
  const backlog = c.kg.pending + c.kg.processing;
  if (backlog >= KG_BACKLOG_WARN) {
    findings.push({
      dimension: 'kg',
      code: 'kg_backlog',
      severity: 'warning',
      message: `KG 抽取积压 ${backlog} 条（pending×${c.kg.pending} processing×${c.kg.processing}），最老一条滞留 ${c.kg.oldestPendingAgeDays} 天——抽取是人工触发设计，需在图谱面板手动「全量提取」`,
      evidence: `pending=${c.kg.pending},processing=${c.kg.processing}`,
      // 自动触发会烧 LLM 费用且不可控，不在白名单
    });
  }
  if (c.kg.failed >= KG_FAILED_WARN) {
    findings.push({
      dimension: 'kg',
      code: 'kg_failed_ops',
      severity: 'info',
      message: `KG 抽取失败堆积 ${c.kg.failed} 条（超过重试上限），需人工查看 errorMessage 排查`,
      evidence: `failed=${c.kg.failed}`,
    });
  }
  return findings;
}

function assessLinks(c: KbOpsCollected): KbOpsFinding[] {
  return c.linkProbes
    .filter((p) => !p.ok)
    .map((p) => ({
      dimension: 'link' as const,
      code: 'link_dead',
      severity: 'warning' as const,
      message: `知识源 #${p.sourceId} 入口链接探活失败（${p.detail}，${p.latencyMs}ms）——爬取源可能已失效`,
      evidence: `sourceId=${p.sourceId},url=${p.url.slice(0, 60)}`,
      // 修复 = 换源/下架源，是业务决策不是运维动作，只报告
    }));
}

function assessStale(c: KbOpsCollected): KbOpsFinding[] {
  // 报告口径用精确总数（列表封顶 200 后 list.length 会失真）；旧采集数据无 total 时回退
  const staleCount = c.staleDocsTotal ?? c.staleDocs.length;
  if (staleCount === 0) return [];
  return [{
    dimension: 'stale',
    code: 'stale_documents',
    severity: 'info',
    message: `${staleCount} 篇文档超过 ${STALE_DAYS} 天未更新（最久 ${c.staleDocs[0]?.ageDays} 天）：${c.staleDocs.slice(0, 5).map((d) => `#${d.documentId}`).join(',')}${staleCount > 5 ? ' 等' : ''}`,
    evidence: `count=${staleCount}`,
  }];
}

function assessVector(c: KbOpsCollected): KbOpsFinding[] {
  if (!c.chromaReachable) {
    return [{
      dimension: 'vector',
      code: 'vector_store_unreachable',
      severity: 'warning',
      message: '向量库不可达，orphan/chunks_missing 维度巡检已跳过（本次巡检结果不完整）',
    }];
  }
  return c.vectorMismatches.map((m) => {
    // 审查修正：actual=0 才是"完全不可检索"的 chunks_missing（critical）；
    // 部分缺失（如 100 声明 85 实际）降级为 chunk_count_mismatch warning，与 doc-qa 口径对齐
    if (m.actual === 0) {
      return {
        dimension: 'vector' as const,
        code: 'chunks_missing' as const,
        severity: 'critical' as const,
        message: `文档《${m.documentTitle}》(#${m.documentId}) 声明 ${m.declared} 块但向量库实际 0 块（版本 ${m.versionId}）——文档完全不可检索`,
        evidence: `versionId=${m.versionId},declared=${m.declared},actual=0`,
        // 白名单内：重建缺失分块，实战已验证（第⑦项结项后的 #85 修复）
        fixAction: 'reindex_missing' as const,
        fixTarget: `versionId=${m.versionId}`,
      };
    }
    return {
      dimension: 'vector' as const,
      code: 'chunk_count_mismatch' as const,
      severity: 'warning' as const,
      message: `文档《${m.documentTitle}》(#${m.documentId}) 分块数与声明不符：声明 ${m.declared} 块实际 ${m.actual} 块（版本 ${m.versionId}），部分内容不可检索`,
      evidence: `versionId=${m.versionId},declared=${m.declared},actual=${m.actual}`,
      // 部分缺失也值得重建（白名单内，enqueueFullReindex 自带防重入）
      fixAction: 'reindex_missing' as const,
      fixTarget: `versionId=${m.versionId}`,
    };
  });
}

// ==================== 主入口 ====================

/**
 * 六维规则判定（纯函数，导出供单测直测）。
 * 执行顺序即报告展示顺序：critical 优先（vector），随后 warning/info。
 */
export function assessKbOps(collected: KbOpsCollected): KbOpsFinding[] {
  const findings: KbOpsFinding[] = [
    ...assessVector(collected),
    ...assessSync(collected),
    ...assessOrphan(collected),
    ...assessDuplicates(collected),
    ...assessKg(collected),
    ...assessLinks(collected),
    ...assessStale(collected),
  ];
  // 排序：critical → warning → info，同级按维度
  const order = { critical: 0, warning: 1, info: 2 } as const;
  return findings.sort((a, b) => order[a.severity] - order[b.severity]);
}
