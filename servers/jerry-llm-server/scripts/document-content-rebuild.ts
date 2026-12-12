/**
 * 文档 contentJson 重建 CLI（一次性修复工具，保留为运维工具）
 *
 * 背景（2026-12-06 用户报告）：文档版本管理编辑器打开内容不完整。
 * 诊断结论（diag-doc-content.js 实证）：contentText 是全文真相源
 * （5856 字含附录），但 contentJson 只有 1550 字——历史版本转换器
 * 把 MinerU 的 <table> HTML 块整体丢弃（且旧实现还有 500 节点静默截断）。
 * 转换器已修复（HTML 表格结构化 + 上限放宽 + 截断告警），存量文档
 * 的 contentJson 需从 contentText 重建。
 *
 * 识别受损文档的方法：contentJson 提取文本 / contentText 长度 < 90% 覆盖度。
 * （不能只看"恰好 500 节点"——历史转换器的丢块形态多样，覆盖度是通用指纹）
 *
 * 排除 Word HTML 路径文档：docx 上传走 htmlToTiptapJson（结构保真更高），
 * 从 contentText（markdown 子集）重建会丢失 Word 结构，不适用本脚本。
 *
 * 用法（servers/jerry-llm-server 下，先 pnpm build 再从 dist 跑——依赖 TypeORM 实体链）：
 *   预览（只报告，不写库）：node dist/scripts/document-content-rebuild.js
 *   执行重建：              node dist/scripts/document-content-rebuild.js --apply
 */

import dotenv from 'dotenv';
dotenv.config();

process.env.SUPERVISOR_ENABLED = 'false';

// 静态 import：typeorm-data-source 动态 import 的 default 导出类型解析有问题（已知坑）
import AppDataSource from '../src/typeorm-data-source.js';
import { Document } from '../src/entities/document.entity.js';
import { DocumentVersion } from '../src/entities/document-version.entity.js';
import { DocumentAuditLog } from '../src/entities/document-audit-log.entity.js';
import { markdownToTiptapJson } from '../src/fundamentals/markdown-to-tiptap.js';
import { Like } from 'typeorm';

/** 覆盖度阈值：contentJson 提取文本 / contentText 低于该值视为受损需重建 */
const COVERAGE_THRESHOLD = 0.9;

/** 真实缺失判定：contentText 有实质内容的行在 JSON 文本中找不到的比例超过该值才重建
 *  （防止把"编辑器网格序列化差异"等无损形态误判为受损——如 xlsx 文档的
 *  contentText 是网格文本序列化，覆盖度天然略低但内容并未丢失） */
const MISSING_LINES_THRESHOLD = 0.1;

/** 从 Tiptap JSONContent 递归提取全部纯文本（与编辑器可见内容同口径） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectJsonText(node: any): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(collectJsonText).join('');
  if (node && typeof node === 'object') {
    if (typeof node.text === 'string') return node.text;
    if (Array.isArray(node.content)) return node.content.map(collectJsonText).join('');
  }
  return '';
}

/** 归一化（去全部空白），消除换行/空格序列化差异 */
function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * 真实缺失率：contentText 中有实质内容（归一化后 ≥12 字）的行，
 * 在归一化后的 JSON 文本中找不到的比例。
 */
function computeMissingLineRatio(contentText: string, jsonText: string): number {
  const normJson = normalizeForCompare(jsonText);
  const lines = contentText
    .split(/\r?\n/)
    .map((l) => normalizeForCompare(l))
    .filter((l) => l.length >= 12);
  if (lines.length === 0) return 0;
  const missing = lines.filter((l) => !normJson.includes(l)).length;
  return missing / lines.length;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }
  const docRepo = AppDataSource.getRepository(Document);
  const versionRepo = AppDataSource.getRepository(DocumentVersion);
  const auditLogRepo = AppDataSource.getRepository(DocumentAuditLog);

  const docs = await docRepo.find();
  console.log(`[rebuild] 扫描 ${docs.length} 篇文档...`);

  // ---- 全量形态统计（dry-run 可观测：JSON 文本覆盖度 vs contentText）----
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const coverageOf = (doc: Document): number => {
    if (!doc.contentText || !doc.contentJson) return -1;
    try {
      const json = JSON.parse(doc.contentJson) as { content?: unknown[] };
      const jsonText = Array.isArray(json.content)
        ? json.content.map(collectJsonText).join('\n')
        : '';
      return jsonText.length / doc.contentText.length;
    } catch {
      return -1;
    }
  };
  for (const doc of docs) {
    const textLen = doc.contentText?.length ?? 0;
    const cov = coverageOf(doc);
    const covStr = cov >= 0 ? `${(cov * 100).toFixed(0)}%` : '解析失败/空';
    const latestVersion = await versionRepo.findOne({
      where: { documentId: doc.id },
      order: { versionNumber: 'DESC' },
    });
    console.log(
      `  #${doc.id}《${doc.title}》contentText=${textLen} 字 / JSON 覆盖度 ${covStr} / 最新版本 ${latestVersion?.fileType ?? '无'}`,
    );
  }

  // ---- 第一轮：筛出覆盖度低于阈值且存在真实内容缺失的受损文档 ----
  const candidates: Document[] = [];
  for (const doc of docs) {
    if (!doc.contentText || !doc.contentJson) continue;
    const cov = coverageOf(doc);
    if (cov < 0 || cov >= COVERAGE_THRESHOLD) continue;

    let jsonText = '';
    try {
      const json = JSON.parse(doc.contentJson) as { content?: unknown[] };
      jsonText = Array.isArray(json.content)
        ? json.content.map(collectJsonText).join('\n')
        : '';
    } catch {
      /* JSON 异常按全缺失处理 */
    }
    const missingRatio = computeMissingLineRatio(doc.contentText, jsonText);
    if (missingRatio < MISSING_LINES_THRESHOLD) {
      console.log(
        `[rebuild] 跳过 #${doc.id}《${doc.title}》（覆盖度 ${(cov * 100).toFixed(0)}% 但缺失行占比 ${(missingRatio * 100).toFixed(0)}%，属序列化差异而非内容丢失）`,
      );
      continue;
    }

    // 排除 Word HTML 路径：最新版本是 docx 的文档不走 markdown 重建
    const allVersions = await versionRepo.find({ where: { documentId: doc.id } });
    const latestVersion = allVersions.reduce<typeof allVersions[number] | null>(
      (acc, v) => (!acc || v.versionNumber > acc.versionNumber ? v : acc),
      null,
    );
    const fileType = (latestVersion?.fileType ?? '').toLowerCase();
    if (fileType.includes('docx') || fileType.includes('word')) {
      console.log(`[rebuild] 跳过 #${doc.id}《${doc.title}》（Word HTML 路径，不适用 markdown 重建）`);
      continue;
    }
    // 排除编辑器保存过的文档：编辑器保存的审计日志 detail 固定为"编辑器保存 vN"，
    // 其 contentJson 是用户亲手编辑的内容真相源（覆盖度低是网格序列化差异），
    // 文本重建会把用户的表格/网格结构打平——绝不可覆盖
    const editedSaveCount = await auditLogRepo.count({
      where: { documentId: doc.id, detail: Like('%编辑器保存%') },
    });
    if (editedSaveCount > 0) {
      console.log(`[rebuild] 跳过 #${doc.id}《${doc.title}》（存在编辑器保存记录，contentJson 以用户编辑为准）`);
      continue;
    }
    candidates.push(doc);
  }

  console.log(`[rebuild] 命中受损文档 ${candidates.length} 篇：`);
  for (const doc of candidates) {
    const cov = coverageOf(doc);
    console.log(`  #${doc.id}《${doc.title}》覆盖度 ${(cov * 100).toFixed(0)}%`);
  }

  if (!apply) {
    console.log('[rebuild] dry-run 完成（未写库）。确认无误后加 --apply 执行重建。');
    await AppDataSource.destroy();
    return;
  }

  // ---- 第二轮：执行重建（只更新 contentJson 与 contentUpdatedAt；contentText/hash 不动）----
  let rebuilt = 0;
  for (const doc of candidates) {
    const json = markdownToTiptapJson(doc.contentText as string);
    if (!json) {
      console.warn(`[rebuild] #${doc.id} 重建结果为空，跳过写库`);
      continue;
    }
    await docRepo.update(doc.id, {
      contentJson: JSON.stringify(json),
      contentUpdatedAt: new Date(),
    });
    rebuilt++;
    console.log(`[rebuild] #${doc.id}《${doc.title}》已重建`);
  }
  console.log(`[rebuild] 完成：重建 ${rebuilt}/${candidates.length} 篇`);
  await AppDataSource.destroy();
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[rebuild] 重建失败:', msg);
  process.exit(1);
});
