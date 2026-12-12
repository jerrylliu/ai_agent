/**
 * 诊断脚本：文档编辑器内容不完整问题（2026-12-06 用户报告）
 *
 * 验证三件事：
 *   1. 目标文档 contentText 是否包含用户报告的附录内容（"关键检查清单"）
 *   2. 重新解析版本文件得到的文本长度 vs contentText 长度（解析是否一致）
 *   3. knowledge_source_pages 表里是否有该附录内容（向量命中可能来自知识源页面）
 *
 * 用法：node dist/scripts/diag-doc-content.js <documentId>
 */

import dotenv from 'dotenv';
dotenv.config();
process.env.SUPERVISOR_ENABLED = 'false';

import AppDataSource from '../src/typeorm-data-source.js';
import { Document } from '../src/entities/document.entity.js';
import { DocumentVersion } from '../src/entities/document-version.entity.js';
import { KnowledgeSourcePage } from '../src/entities/knowledge-source-page.entity.js';

async function main(): Promise<void> {
  const docId = Number(process.argv[2] ?? 101);

  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }
  const docRepo = AppDataSource.getRepository(Document);
  const versionRepo = AppDataSource.getRepository(DocumentVersion);
  const pageRepo = AppDataSource.getRepository(KnowledgeSourcePage);

  // ---- 1. contentText 检查 ----
  const doc = await docRepo.findOne({ where: { id: docId } });
  if (!doc) {
    console.error(`[diag] 文档 #${docId} 不存在`);
    await AppDataSource.destroy();
    return;
  }
  const text = doc.contentText ?? '';
  console.log(`[diag] #${docId}《${doc.title}》contentText=${text.length} 字`);
  console.log(`[diag] 含"关键检查清单": ${text.includes('关键检查清单')}`);
  console.log(`[diag] 含"检索拒答机制": ${text.includes('检索拒答机制')}`);
  console.log(`[diag] 含"应急降级": ${text.includes('应急降级')}`);
  console.log(`[diag] 尾部 300 字: ${JSON.stringify(text.slice(-300))}`);

  // ---- 1.5 contentJson 提取文本 vs contentText 覆盖度比对 ----
  if (doc.contentJson) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const collectText = (node: any): string => {
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(collectText).join('');
      if (node && typeof node === 'object') {
        if (typeof node.text === 'string') return node.text;
        if (Array.isArray(node.content)) return node.content.map(collectText).join('');
      }
      return '';
    };
    const json = JSON.parse(doc.contentJson) as { content?: unknown[] };
    const jsonText = Array.isArray(json.content) ? json.content.map(collectText).join('\n') : '';
    console.log(`[diag] contentJson=${Array.isArray(json.content) ? json.content.length : -1} 节点，提取文本=${jsonText.length} 字`);
    console.log(`[diag] JSON 文本含"关键检查清单": ${jsonText.includes('关键检查清单')}`);
    console.log(`[diag] JSON 文本含"应急降级": ${jsonText.includes('应急降级')}`);
    console.log(`[diag] JSON 文本尾部 200 字: ${JSON.stringify(jsonText.slice(-200))}`);
  }

  // ---- 1.6 转换器行为分析（只读：不写库，纯函数试跑）----
  if (doc.contentText) {
    const lines = doc.contentText.split(/\r?\n/);
    console.log(`[diag] ---- contentText 结构分析（共 ${lines.length} 行）----`);
    // 表格标签分布：起始/结束标签的行号配对是否完整
    const tableStarts: number[] = [];
    const tableEnds: number[] = [];
    lines.forEach((l, idx) => {
      if (/<table[\s>]/i.test(l)) tableStarts.push(idx + 1);
      if (/<\/table>/i.test(l)) tableEnds.push(idx + 1);
    });
    console.log(`[diag] <table> 起始行: [${tableStarts.join(', ')}] / </table> 结束行: [${tableEnds.join(', ')}]`);
    // 章节标题行分布（用户报告"2.1 之后到附录之间全丢"）
    const headingLines = lines
      .map((l, idx) => ({ line: l.trim(), no: idx + 1 }))
      .filter((x) => /^(#{1,6}\s|\d+(\.\d+)*\s|[一二三四五六七]+、)/.test(x.line) || /章节|^第.+章/.test(x.line))
      .slice(0, 30);
    console.log(`[diag] 疑似标题行（前 30）:`);
    for (const h of headingLines) console.log(`  L${h.no}: ${h.line.slice(0, 50)}`);
    // 用当前转换器试跑全文，对比产出
    const { markdownToTiptapJson } = await import('../src/fundamentals/markdown-to-tiptap.js');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const probe = markdownToTiptapJson(doc.contentText) as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const probeText = (probe?.content ?? []).map((n: any) => {
      const walk = (x: any): string => {
        if (typeof x === 'string') return x;
        if (Array.isArray(x)) return x.map(walk).join('');
        if (x && typeof x === 'object') return typeof x.text === 'string' ? x.text : (x.content ?? []).map(walk).join('');
        return '';
      };
      return walk(n);
    }).join('\n');
    console.log(`[diag] ---- 当前转换器试跑 ----`);
    console.log(`[diag] 试跑产出 ${(probe?.content ?? []).length} 节点 / ${probeText.length} 字`);
    console.log(`[diag] 试跑含"关键检查清单": ${probeText.includes('关键检查清单')}`);
    console.log(`[diag] 试跑含"应急降级": ${probeText.includes('应急降级')}`);
    console.log(`[diag] 试跑含"2.1": ${probeText.includes('2.1')}`);
    // 找到试跑产出里最后一段"保留的表格/段落"与"免责说明"之间的断层
    const gapIdx = probeText.indexOf('免责说明');
    if (gapIdx > 0) {
      console.log(`[diag] 试跑产出中"免责说明"前 120 字: ${JSON.stringify(probeText.slice(Math.max(0, gapIdx - 120), gapIdx))}`);
    }
  }

  // ---- 2. 重新解析版本文件 ----
  const version = await versionRepo.findOne({
    where: { documentId: docId },
    order: { versionNumber: 'DESC' },
  });
  if (version) {
    const fs = await import('fs');
    console.log(`[diag] 最新版本 v${version.versionNumber} file=${version.fileUrl} type=${version.fileType}`);
    if (version.fileUrl && fs.existsSync(version.fileUrl)) {
      try {
        const { parseDocument } = await import(
          '../src/fundamentals/document-parser.js'
        );
        const mime =
          version.fileType === 'pdf'
            ? 'application/pdf'
            : 'text/plain';
        const parsed = await parseDocument(version.fileUrl, mime);
        console.log(`[diag] 重新解析文本=${parsed.text.length} 字（contentText=${text.length} 字）`);
        console.log(
          `[diag] 重新解析含"关键检查清单": ${parsed.text.includes('关键检查清单')}`,
        );
      } catch (e) {
        console.error(`[diag] 重新解析失败: ${e instanceof Error ? e.message : e}`);
      }
    } else {
      console.log('[diag] 版本文件不存在于磁盘，跳过重新解析');
    }
  }

  // ---- 3. 知识源页面检查 ----
  const pages = await pageRepo.find();
  console.log(`[diag] 知识源页面共 ${pages.length} 页（pageKey 为内容指纹，正文存向量库不存本表）`);
  for (const p of pages.slice(0, 15)) {
    console.log(`  page #${p.id} sourceId=${p.sourceId} key=${p.pageKey.slice(0, 60)}`);
  }

  await AppDataSource.destroy();
}

main().catch((e: unknown) => {
  console.error('[diag] 失败:', e instanceof Error ? e.message : e);
  process.exit(1);
});
