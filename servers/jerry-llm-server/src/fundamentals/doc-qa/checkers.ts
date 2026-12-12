/**
 * fundamentals/doc-qa/checkers.ts
 *
 * 【规则检查器】三个确定性质检器（方案第⑦项，路线图 Send 并行设计）。
 *
 * 纯函数：输入 collector 数据包，输出发现项数组——无 IO、无 LLM、毫秒级完成。
 * 并行由 LangGraph Send 承担；规则的可解释性（code/evidence）供 advisor 与报告引用。
 *
 * 乱码判定说明：不做字符集白名单（中文文档合法字符太多），只检测强特征——
 *   U+FFFD 替换符、控制字符、UTF-8 双重编码特征（â€/Ã©/å­）、ISO-8859-1 高频乱序。
 *   误报由阈值（5% 告警 / 20% 阻断）兜底。
 */

import {
  DUPLICATE_RATIO,
  EMPTY_CHUNK_CHARS,
  GARBLED_CRITICAL_RATIO,
  GARBLED_WARN_RATIO,
  HEADER_RESIDUE_MIN_HITS,
  HEADER_RESIDUE_RATIO,
  HEADING_LEVEL_JUMP,
  TOO_LARGE_CHARS,
  TOO_LARGE_RATIO,
  TOO_SMALL_RATIO,
  TOO_SMALL_CHARS,
  CHUNK_COUNT_MISMATCH_RATIO,
} from './state.js';
import type { DocQaCollected, QaIssue } from './state.js';

// ==================== 工具 ====================

/** 计算"乱码特征字符"占比（按字符数） */
function garbledRatio(text: string): number {
  if (text.length === 0) return 0;
  let bad = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // U+FFFD 替换符 / C0 控制字符（保留 \t\n\r）/ UTF-8 双重编码特征区
    if (
      code === 0xfffd ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
      bad += 1;
    }
  }
  // â€ / Ã© / å­ 等 mojibake 双子序列（UTF-8 被按 Latin-1 解码的典型产物）
  const mojibake = text.match(/[\u00e2\u00c3\u00e5][\u20ac\u0080-\u00ff]/g);
  bad += mojibake ? mojibake.length * 4 : 0; // 每处双子序列按 4 字符计权重
  return bad / text.length;
}

/** 提取标题行（markdown # 层级），返回层级序列 */
function headingLevels(text: string): number[] {
  const levels: number[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^(#{1,6})\s+\S/);
    if (m) levels.push(m[1].length);
  }
  return levels;
}

// ==================== structure_checker ====================

/** 结构检查：分块计数对账 / 块粒度 / 标题层级断裂 */
export function runStructureChecker(c: DocQaCollected): QaIssue[] {
  const issues: QaIssue[] = [];
  if (!c.found) return issues;

  // 分块计数对账：声明 vs Chroma 实际（Chroma 不可达时 actual=0 且 texts 为空，跳过）
  if (c.declaredChunkCount > 0 && c.chunkTexts.length > 0) {
    const diff = Math.abs(c.actualChunkCount - c.declaredChunkCount) / c.declaredChunkCount;
    if (diff > CHUNK_COUNT_MISMATCH_RATIO) {
      issues.push({
        checker: 'structure',
        code: 'chunk_count_mismatch',
        severity: 'warning',
        message: `分块计数不一致：版本声明 ${c.declaredChunkCount} 块，向量库实际 ${c.actualChunkCount} 块（偏差 ${Math.round(diff * 100)}%）`,
        evidence: `declared=${c.declaredChunkCount},actual=${c.actualChunkCount}`,
      });
    }
  }

  // 块粒度：过小（信息量不足）/ 过大（检索粒度过粗）
  if (c.chunkTexts.length > 0) {
    // 记录原始块下标（evidence 供人工定位，不能用小列表内的序号冒充块号）
    const smallIdx = c.chunkTexts.flatMap((t, i) =>
      t.trim().length > 0 && t.trim().length < TOO_SMALL_CHARS ? [i] : [],
    );
    const large = c.chunkTexts.filter((t) => t.length > TOO_LARGE_CHARS);
    if (smallIdx.length > 0) {
      issues.push({
        checker: 'structure',
        code: 'chunk_too_small',
        severity: smallIdx.length / c.chunkTexts.length > TOO_SMALL_RATIO ? 'warning' : 'info',
        message: `${smallIdx.length} 个分块不足 ${TOO_SMALL_CHARS} 字符（信息量不足，检索易被噪声淹没）`,
        evidence: `chunks=${smallIdx.slice(0, 5).join(',')}`,
      });
    }
    if (large.length / c.chunkTexts.length > TOO_LARGE_RATIO) {
      issues.push({
        checker: 'structure',
        code: 'chunk_too_large',
        severity: 'warning',
        message: `超过 ${Math.round(TOO_LARGE_RATIO * 100)}% 的分块大于 ${TOO_LARGE_CHARS} 字符（检索粒度过粗，引用定位不准）`,
        evidence: `largeCount=${large.length},total=${c.chunkTexts.length}`,
      });
    }
  }

  // 标题层级断裂（跳级 > 1，如 h1 直接跟 h3）
  const levels = c.chunkTexts.flatMap((t) => headingLevels(t.slice(0, 500)));
  let jumps = 0;
  for (let i = 1; i < levels.length; i++) {
    if (levels[i] - levels[i - 1] > HEADING_LEVEL_JUMP) jumps += 1;
  }
  if (jumps > 0) {
    issues.push({
      checker: 'structure',
      code: 'heading_level_break',
      severity: 'info',
      message: `检测到 ${jumps} 处标题层级跳级（如 h1→h3），目录/Doc Tree 结构可能失真`,
      evidence: `jumps=${jumps}`,
    });
  }

  return issues;
}

// ==================== content_checker ====================

/** 内容检查：空块 / 重复块 / 乱码率 / 页眉页脚残留 */
export function runContentChecker(c: DocQaCollected): QaIssue[] {
  const issues: QaIssue[] = [];
  if (!c.found || c.chunkTexts.length === 0) return issues;
  const total = c.chunkTexts.length;

  // 空块（含纯空白）
  const emptyIdx: number[] = [];
  c.chunkTexts.forEach((t, i) => {
    if (t.trim().length < EMPTY_CHUNK_CHARS) emptyIdx.push(i);
  });
  if (emptyIdx.length > 0) {
    issues.push({
      checker: 'content',
      code: 'empty_chunk',
      severity: 'critical',
      message: `${emptyIdx.length} 个空分块（<${EMPTY_CHUNK_CHARS} 字符）入库，检索会命中无意义内容`,
      evidence: `chunkIndexes=${emptyIdx.slice(0, 10).join(',')}`,
    });
  }

  // 重复块（完全相同文本）
  const seen = new Map<string, number>();
  let dupCount = 0;
  for (const t of c.chunkTexts) {
    const key = t.trim();
    if (key.length === 0) continue;
    const n = seen.get(key) ?? 0;
    if (n === 1) dupCount += 1;
    seen.set(key, n + 1);
  }
  const dupRatio = dupCount / total;
  if (dupRatio > DUPLICATE_RATIO) {
    issues.push({
      checker: 'content',
      code: 'duplicate_chunk',
      severity: 'warning',
      message: `${Math.round(dupRatio * 100)}% 分块完全重复（解析器可能把同一区域切了多次）`,
      evidence: `dupCount=${dupCount},total=${total}`,
    });
  }

  // 乱码率：逐块计算，取整体加权
  const totalChars = c.chunkTexts.reduce((s, t) => s + t.length, 0);
  if (totalChars > 0) {
    const weighted =
      c.chunkTexts.reduce((s, t) => s + garbledRatio(t) * t.length, 0) / totalChars;
    if (weighted >= GARBLED_CRITICAL_RATIO) {
      issues.push({
        checker: 'content',
        code: 'garbled_text',
        severity: 'critical',
        message: `乱码率 ${Math.round(weighted * 100)}%（≥${Math.round(GARBLED_CRITICAL_RATIO * 100)}%），解析编码链路很可能出错`,
        evidence: `ratio=${weighted.toFixed(3)}`,
      });
    } else if (weighted >= GARBLED_WARN_RATIO) {
      issues.push({
        checker: 'content',
        code: 'garbled_text',
        severity: 'warning',
        message: `乱码率 ${Math.round(weighted * 100)}%（≥${Math.round(GARBLED_WARN_RATIO * 100)}% 告警线），抽查确认是否编码问题`,
        evidence: `ratio=${weighted.toFixed(3)}`,
      });
    }
  }

  // 页眉页脚残留：同一短行（≤40 字符）出现在过多块中
  const lineHits = new Map<string, number>();
  for (const t of c.chunkTexts) {
    const lines = new Set(
      t
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.length <= 40),
    );
    for (const l of lines) {
      lineHits.set(l, (lineHits.get(l) ?? 0) + 1);
    }
  }
  const residueThreshold = Math.max(HEADER_RESIDUE_MIN_HITS, Math.ceil(total * HEADER_RESIDUE_RATIO));
  const residues = [...lineHits.entries()]
    .filter(([line, hits]) => hits >= residueThreshold && !/^#{1,6}\s/.test(line))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  if (residues.length > 0) {
    issues.push({
      checker: 'content',
      code: 'header_residue',
      severity: 'warning',
      message: `检测到疑似页眉/页脚残留并重复入库（出现 ≥${residueThreshold} 块）`,
      evidence: residues.map(([line, hits]) => `"${line.slice(0, 20)}"×${hits}`).join('; '),
    });
  }

  return issues;
}

// ==================== media_checker ====================

/** 媒体检查：图片处理失败 / 未描述图片 / 兜底层级 / 管线未跑 */
export function runMediaChecker(c: DocQaCollected): QaIssue[] {
  const issues: QaIssue[] = [];
  if (!c.found) return issues;
  const s = c.imageStats;

  // 明细表无记录但文档声明有图：图片管线完全没跑（collector 已把 noDescription=total）
  if (s.total > 0 && s.processed === 0 && s.failed === 0 && s.noDescription === s.total) {
    issues.push({
      checker: 'media',
      code: 'image_pipeline_not_run',
      severity: 'critical',
      message: `文档声明 ${s.total} 张图片但 image_description 无任何处理记录（图片管线未执行）`,
      evidence: `imageTotal=${s.total}`,
    });
    return issues;
  }

  if (s.failed > 0) {
    issues.push({
      checker: 'media',
      code: 'image_failed',
      severity: s.failed / Math.max(s.total, 1) > 0.2 ? 'critical' : 'warning',
      message: `${s.failed}/${s.total} 张图片处理失败（VLM 主模型与降级链路均未成功）`,
      evidence: `failed=${s.failed}`,
    });
  }

  if (s.pendingOrProcessing > 0) {
    issues.push({
      checker: 'media',
      code: 'image_stuck',
      severity: 'warning',
      message: `${s.pendingOrProcessing} 张图片停留在 pending/processing 状态（管线中断或调度卡住）`,
      evidence: `stuck=${s.pendingOrProcessing}`,
    });
  }

  if (s.noDescription > s.failed && s.noDescription > 0) {
    issues.push({
      checker: 'media',
      code: 'image_no_description',
      severity: 'warning',
      message: `${s.noDescription} 张图片没有可用描述（检索无法命中图片内容）`,
      evidence: `noDescription=${s.noDescription},failed=${s.failed}`,
    });
  }

  if (s.fallbackLayer4 > 0) {
    issues.push({
      checker: 'media',
      code: 'image_metadata_fallback',
      severity: 'info',
      message: `${s.fallbackLayer4} 张图片走了 Layer 4 元数据兜底（仅有图注/周边文本，无 VLM 视觉理解）`,
      evidence: `fallbackLayer4=${s.fallbackLayer4}`,
    });
  }

  return issues;
}
