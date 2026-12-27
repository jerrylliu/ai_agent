/**
 * Doc Tree v1 多层化 — H2/H3 章节摘要节点
 *
 * 在单层版（doc-summary.ts 的文档级摘要）之上扩展两级章节摘要节点，形成
 * 「正文块 → H3 摘要 → H2 摘要 → 文档摘要」的检索树：
 *
 * 1. RAPTOR 归约：先自底向上生成——先逐条生成 H3 小节摘要，再把「H2 标题 +
 *    其下 H3 摘要列表」拼成 H2 的摘要源，由摘要压缩摘要（总长截到
 *    SUMMARY_SOURCE_MAX_CHARS），避免把整节原文再喂一次 LLM，显著省 token
 * 2. 哨兵值：chunk_index=-1 已被文档摘要占用，此处 H2=-2、H3=-3。
 *    章节摘要与文档摘要一样走独立单块写入（addToBM25Index 直写），
 *    不经过 addDocuments 的 source+chunk_index 去重扫描，不会与正文块相撞
 * 3. 预算封顶（企业级做法）：最小章节长度门槛（低于跳过）+ 每文档 H2 上限 +
 *    每 H2 下 H3 上限，超限按字数最长优先保留；被剔除的 H2 连带剔除其 H3
 * 4. 让位链配合：正文块 > 章节摘要 > 文档摘要。检索侧（search-knowledge-base）
 *    按 section_path 做三级让位——同章节有正文命中则章节摘要让位，某 H2 下
 *    无任何正文命中则章节摘要兜底，全文无正文命中则由文档摘要兜底
 * 5. 开关：config.docTreeSectionSummaryEnabled（默认 false），关闭时零行为差异；
 *    整体永不抛出，任何失败只记日志并返回已成功数，绝不阻断文档发布主流程
 */

import { Document } from '@langchain/core/documents';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { eventBus } from '../event-bus.js';
import {
  initializeVectorStore,
  getEmbeddingSemaphore,
  getBM25Index,
  getBM25DocumentStore,
  BATCH_SIZE,
} from './store-state.js';
import {
  initializeBM25Index,
  addToBM25Index,
  saveBM25Index,
  deleteFromBM25Index,
} from './bm25-index.js';
import { computeChunkHash } from './vector-crud.js';
import {
  addDocSummaryChunk,
  generateSummaryText,
  truncateSummarySource,
  SUMMARY_SOURCE_MAX_CHARS,
} from './doc-summary.js';

// ==================== 常量 ====================

/** section_path 层级分隔符（固定 ' > '，检索侧做前缀匹配的契约） */
export const SECTION_PATH_SEPARATOR = ' > ';

const MODULE = 'DocTree';

/** 统一错误信息提取（unknown 收窄，避免 catch err: any 的不安全访问） */
function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ==================== 类型定义 ====================

/**
 * Markdown 章节（H2/H3）
 *
 * text 包含标题行本身；startOffset/endOffset 是相对全文的字符区间，
 * H2 的区间覆盖其下所有 H3（嵌套重叠），定位时优先取更深层级
 */
export interface MarkdownSection {
  level: 2 | 3;
  title: string;
  /** H2 为标题本身；H3 为 `H2标题 > H3标题` */
  path: string;
  text: string;
  charCount: number;
  startOffset: number;
  endOffset: number;
}

/** 预算封顶参数 */
export interface SectionBudgetOptions {
  /** 章节最小长度门槛，低于则剔除 */
  minChars: number;
  /** 每文档 H2 摘要上限 */
  maxH2PerDoc: number;
  /** 每 H2 下 H3 摘要上限 */
  maxH3PerH2: number;
}

/** 行扫描结构（保留原始偏移，便于精确切片） */
interface ScannedLine {
  content: string;
  /** 行起始偏移（不含换行符） */
  start: number;
}

/** 扫描到的标题 */
interface ScannedHeading {
  level: 1 | 2 | 3;
  title: string;
  start: number;
}

// ==================== 纯函数（可单测） ====================

/**
 * 按行扫描 Markdown 标题，跳过围栏代码块（``` / ~~~）内部的 `#` 行，避免把
 * 代码注释误判为标题；同时保留每行起始偏移，供章节区间切片使用
 */
function scanLines(text: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let offset = 0;
  for (const rawLine of text.split('\n')) {
    // 仅剥离行尾 \r（兼容 CRLF），偏移按原始长度推进
    const content = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    lines.push({ content, start: offset });
    offset += rawLine.length + 1;
  }
  return lines;
}

/**
 * 从行内容解析标题（H1/H2/H3）
 *
 * 规则：行首（允许 ≤3 个空格缩进）连续 1~3 个 `#` + 至少一个空白 + 标题正文
 */
function parseHeading(line: string): ScannedHeading['level'] | null {
  const match = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line.trim());
  if (!match) return null;
  return match[1].length as 1 | 2 | 3;
}

/** 提取标题正文（去掉 # 前缀与行尾闭合 #） */
function extractHeadingTitle(line: string): string {
  return line
    .trim()
    .replace(/^#{1,3}\s+/, '')
    .replace(/\s*#+$/, '')
    .trim();
}

/**
 * 切分 Markdown 章节（H2/H3）
 *
 * - H1 作为文档根，重置 H2 上下文
 * - H2 区间：到下一个 level <= 2 的标题（含其下 H3）
 * - H3 区间：到下一个 level <= 3 的标题
 * - 围栏代码块（``` 或 ~~~）内的 `#` 行不视为标题；支持不同长度的围栏
 * - 无 H2/H3 的纯文本返回空数组（章节摘要自然跳过）
 *
 * @param text 文档全文
 * @returns 按原文顺序排列的章节列表
 */
export function splitMarkdownSections(text: string): MarkdownSection[] {
  if (!text) return [];

  const lines = scanLines(text);

  // 第一遍：扫描全部标题（围栏状态机跳过代码块）
  const headings: Array<{ level: 1 | 2 | 3; title: string; start: number }> =
    [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLength = 0;

  for (const line of lines) {
    const trimmed = line.content.trim();
    // 围栏开/闭：连续 >=3 个同一字符开头（允许尾部语言标识）
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as '`' | '~';
      if (fenceChar === null) {
        fenceChar = char;
        fenceLength = marker.length;
      } else if (char === fenceChar && marker.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const level = parseHeading(line.content);
    if (level !== null) {
      headings.push({
        level,
        title: extractHeadingTitle(line.content),
        start: line.start,
      });
    }
  }

  if (headings.length === 0) return [];

  // 第二遍：构造 H2/H3 章节区间（H1 重置 H2 上下文）
  const sections: MarkdownSection[] = [];
  let currentH2Title: string | null = null;

  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];

    if (heading.level === 1) {
      currentH2Title = null;
      continue;
    }

    // 边界：下一个 level <= 当前级别的标题起点，否则到文末
    let endOffset = text.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= heading.level) {
        endOffset = headings[j].start;
        break;
      }
    }

    const sectionText = text.slice(heading.start, endOffset);

    if (heading.level === 2) {
      currentH2Title = heading.title;
      sections.push({
        level: 2,
        title: heading.title,
        path: heading.title,
        text: sectionText,
        charCount: sectionText.trim().length,
        startOffset: heading.start,
        endOffset,
      });
    } else {
      // H3 path 依赖最近的 H2；未被 H2 覆盖时退化为标题本身
      const path = currentH2Title
        ? `${currentH2Title}${SECTION_PATH_SEPARATOR}${heading.title}`
        : heading.title;
      sections.push({
        level: 3,
        title: heading.title,
        path,
        text: sectionText,
        charCount: sectionText.trim().length,
        startOffset: heading.start,
        endOffset,
      });
    }
  }

  return sections;
}

/**
 * 判断 childPath 是否位于 parentPath 之下（含自身）
 *
 * 用于让位链：H2 摘要的 path 是其所有 H3（以及正文块的 section_path）前缀
 */
export function isSectionPathUnder(
  childPath: string,
  parentPath: string,
): boolean {
  if (!childPath || !parentPath) return false;
  return (
    childPath === parentPath ||
    childPath.startsWith(`${parentPath}${SECTION_PATH_SEPARATOR}`)
  );
}

/**
 * 按字符偏移定位所在章节的 section_path
 *
 * H2 区间覆盖其下 H3（区间重叠），因此优先返回层级更深（H3）的命中；
 * 未命中任何章节返回 undefined
 */
export function findSectionPathByOffset(
  sections: MarkdownSection[],
  offset: number,
): string | undefined {
  let best: MarkdownSection | undefined;
  for (const section of sections) {
    if (offset < section.startOffset || offset >= section.endOffset) continue;
    if (!best || section.level > best.level) best = section;
  }
  return best?.path;
}

/**
 * 预算封顶：门槛过滤 + 超限最长优先保留
 *
 * - charCount < minChars 的章节剔除
 * - 被剔除的 H2 连带剔除其下 H3
 * - 每文档 H2 超限时按 charCount 降序保留前 N；每个 H2 下 H3 同理
 * - 输出保持原文顺序（预算只决定去留，不重排）
 */
export function applySectionBudget(
  sections: MarkdownSection[],
  opts: SectionBudgetOptions,
): MarkdownSection[] {
  const { minChars, maxH2PerDoc, maxH3PerH2 } = opts;

  const h2s = sections.filter((s) => s.level === 2);
  const h3s = sections.filter((s) => s.level === 3);

  // H2：门槛过滤 → 超限按字数最长优先保留（Set 保序由最终遍历原文顺序保证）
  const eligibleH2 = h2s.filter((s) => s.charCount >= minChars);
  const keptH2 = new Set<MarkdownSection>(eligibleH2);
  if (eligibleH2.length > maxH2PerDoc) {
    const top = [...eligibleH2]
      .sort((a, b) => b.charCount - a.charCount)
      .slice(0, maxH2PerDoc);
    keptH2.clear();
    for (const s of top) keptH2.add(s);
  }

  // H3 按所属 H2 分组（path 前缀匹配），未匹配到 H2 的为孤立小节
  const h3ByH2 = new Map<MarkdownSection, MarkdownSection[]>();
  const orphanH3: MarkdownSection[] = [];
  for (const h3 of h3s) {
    const parent = h2s.find((h2) => isSectionPathUnder(h3.path, h2.path));
    if (parent) {
      const list = h3ByH2.get(parent);
      if (list) list.push(h3);
      else h3ByH2.set(parent, [h3]);
    } else {
      orphanH3.push(h3);
    }
  }

  const keptH3 = new Set<MarkdownSection>();
  for (const [parentH2, children] of h3ByH2.entries()) {
    // 被剔除的 H2 连带剔除其 H3
    if (!keptH2.has(parentH2)) continue;
    const eligible = children.filter((s) => s.charCount >= minChars);
    if (eligible.length <= maxH3PerH2) {
      for (const s of eligible) keptH3.add(s);
    } else {
      const top = [...eligible]
        .sort((a, b) => b.charCount - a.charCount)
        .slice(0, maxH3PerH2);
      for (const s of top) keptH3.add(s);
    }
  }
  // 孤立 H3（无对应 H2）只做门槛过滤，不受每 H2 上限约束
  for (const h3 of orphanH3) {
    if (h3.charCount >= minChars) keptH3.add(h3);
  }

  // 输出保持原文顺序
  return sections.filter((s) =>
    s.level === 2 ? keptH2.has(s) : keptH3.has(s),
  );
}

/**
 * 构造章节摘要块元数据
 *
 * chunk_index 哨兵：H2=-2、H3=-3（-1 已被文档摘要占用），隔离于正文块的
 * source+chunk_index 去重维度；同时继承 baseMetadata（版本过滤/删除联动自动生效）
 */
export function buildSectionChunkMetadata(
  baseMetadata: Record<string, unknown>,
  summaryText: string,
  section: MarkdownSection,
  /** 摘要生成方式：true=LLM 生成，false=抽取式兜底。缺省不写入（兼容旧数据），
   *  写入后可供评测定向重试 / 生产死信补偿按 metadata 定位降级摘要 */
  byLLM?: boolean,
): Record<string, unknown> {
  return {
    ...baseMetadata,
    chunk_index: section.level === 2 ? -2 : -3,
    doc_type: 'summary',
    chunk_role: 'section_summary',
    section_level: section.level,
    section_title: section.title,
    section_path: section.path,
    chunk_hash: computeChunkHash(summaryText),
    ...(byLLM === undefined ? {} : { summary_by_llm: byLLM }),
  };
}

// ==================== 幂等去重 ====================

/**
 * 删除该文档已有的旧章节摘要块（幂等去重）
 *
 * 去重维度：documentId + chunk_role='section_summary'（与文档摘要同理，
 * 不用 versionId——跨版本重发/重试场景下旧版本章节摘要可能残留）。
 * 同时清理 ChromaDB 与 BM25；单侧失败不影响另一侧
 */
export async function deduplicateSectionSummaryChunks(
  store: Awaited<ReturnType<typeof initializeVectorStore>>,
  documentId: string,
): Promise<void> {
  // 1. ChromaDB：查询并删除旧章节摘要块
  try {
    const collection = store.collection;
    if (collection) {
      const existing = await collection.get({
        where: { $and: [{ documentId }, { chunk_role: 'section_summary' }] },
      });
      if (existing.ids.length > 0) {
        await collection.delete({ ids: existing.ids });
        logger.debug('已删除旧章节摘要块（ChromaDB）', {
          module: MODULE,
          documentId,
          deleted: existing.ids.length,
        });
      }
    }
  } catch (err) {
    logger.warn('ChromaDB 旧章节摘要块清理失败（不影响本次入库）', {
      module: MODULE,
      documentId,
      error: errMsg(err),
    });
  }

  // 2. BM25：按元数据匹配删除
  try {
    await initializeBM25Index();
    const bm25Index = getBM25Index() as { remove: (id: string) => void } | null;
    const bm25DocumentStore = getBM25DocumentStore();
    if (bm25Index) {
      const idsToRemove: string[] = [];
      for (const [id, doc] of bm25DocumentStore.entries()) {
        const meta = doc?.metadata as
          | { chunk_role?: unknown; documentId?: unknown }
          | undefined;
        if (
          meta?.chunk_role === 'section_summary' &&
          meta?.documentId === documentId
        ) {
          idsToRemove.push(id);
        }
      }
      for (const id of idsToRemove) {
        try {
          // 走引擎删除（同步清理倒排索引 + documentStore，批量不逐条落盘）
          deleteFromBM25Index(id, true);
        } catch {
          // 旧条目可能已不存在，忽略
        }
      }
      if (idsToRemove.length > 0) {
        await saveBM25Index();
        logger.debug('已删除旧章节摘要块（BM25）', {
          module: MODULE,
          documentId,
          deleted: idsToRemove.length,
        });
      }
    }
  } catch (err) {
    logger.warn('BM25 旧章节摘要块清理失败（不影响本次入库）', {
      module: MODULE,
      documentId,
      error: errMsg(err),
    });
  }
}

// ==================== 章节摘要写入 ====================

/**
 * 为文档生成并入库 H2/H3 章节摘要块（Doc Tree 多层化入库侧入口）
 *
 * 调用时机：publishToVectorStore 正文入库成功后（与文档摘要同级）。
 * 整体永不抛出：任何失败只记日志并返回已成功写入的块数；
 * 单次 LLM 失败由 generateSummaryText 内部降级为抽取式兜底。
 *
 * @param baseMetadata 入库基础元数据（与正文块同源，继承版本过滤与删除联动）
 * @param title 文档标题（补全章节摘要的全局语义）
 * @param docText 文档全文（与入库切块同源）
 * @returns 成功写入的章节摘要块数量（开关关闭/无章节/全部失败均为 0）
 */
export async function addDocSectionSummaryChunks(
  baseMetadata: Record<string, unknown>,
  title: string,
  docText: string,
): Promise<number> {
  // 开关关闭：直接跳过（零行为差异）
  if (!config.docTreeSectionSummaryEnabled) return 0;

  const documentId =
    typeof baseMetadata?.documentId === 'string' ? baseMetadata.documentId : '';
  if (!documentId) {
    logger.warn('章节摘要入库跳过：baseMetadata 缺少 documentId', {
      module: MODULE,
    });
    return 0;
  }

  // 切分 → 预算封顶：无 H2/H3 的纯文本文档自然返回空
  const rawSections = splitMarkdownSections(docText ?? '');
  const sections = applySectionBudget(rawSections, {
    minChars: config.docTreeMinSectionChars,
    maxH2PerDoc: config.docTreeMaxH2PerDoc,
    maxH3PerH2: config.docTreeMaxH3PerH2,
  });
  if (sections.length === 0) {
    logger.debug('章节摘要入库跳过：无可摘要章节', {
      module: MODULE,
      documentId,
      rawSectionCount: rawSections.length,
    });
    return 0;
  }

  try {
    const h2s = sections.filter((s) => s.level === 2);
    const h3s = sections.filter((s) => s.level === 3);

    // H3 按所属 H2 分组（path 前缀匹配）
    const h3ByH2 = new Map<MarkdownSection, MarkdownSection[]>();
    const orphanH3: MarkdownSection[] = [];
    for (const h3 of h3s) {
      const parent = h2s.find((h2) => isSectionPathUnder(h3.path, h2.path));
      if (parent) {
        const list = h3ByH2.get(parent);
        if (list) list.push(h3);
        else h3ByH2.set(parent, [h3]);
      } else {
        orphanH3.push(h3);
      }
    }

    /** 待写入的摘要块 */
    const pending: Array<{
      text: string;
      section: MarkdownSection;
      byLLM: boolean;
    }> = [];

    // 摘要标题带上文档标题，补全上下文（章节标题在孤立文档中可能语义不足）
    const withDocTitle = (sectionTitle: string): string =>
      title ? `${title} - ${sectionTitle}` : sectionTitle;

    // 自底向上：先 H3 摘要，再用其列表归约出 H2 摘要（RAPTOR）
    for (const h2 of h2s) {
      const children = h3ByH2.get(h2) ?? [];
      const childSummaries: Array<{ title: string; summary: string }> = [];
      for (const h3 of children) {
        const { summary, byLLM } = await generateSummaryText(
          withDocTitle(h3.title),
          h3.text,
        );
        if (summary.trim()) {
          childSummaries.push({ title: h3.title, summary });
          pending.push({ text: summary, section: h3, byLLM });
        }
      }

      // H2 摘要源：有子节摘要时用「H2 标题 + 子节摘要列表」归约；
      // 无子节时退回自身正文；归约源为空则兜底用自身正文
      let h2Source = h2.text;
      if (childSummaries.length > 0) {
        const combined = [
          h2.title,
          ...childSummaries.map((c) => `- ${c.title}：${c.summary}`),
        ].join('\n');
        const reduced = truncateSummarySource(
          combined,
          SUMMARY_SOURCE_MAX_CHARS,
        );
        h2Source = reduced.trim() ? reduced : h2.text;
      }
      const { summary: h2Summary, byLLM: h2ByLLM } = await generateSummaryText(
        withDocTitle(h2.title),
        h2Source,
      );
      if (h2Summary.trim()) {
        pending.push({ text: h2Summary, section: h2, byLLM: h2ByLLM });
      }
    }

    // 孤立 H3（无 H2 覆盖）单独生成
    for (const h3 of orphanH3) {
      const { summary, byLLM } = await generateSummaryText(
        withDocTitle(h3.title),
        h3.text,
      );
      if (summary.trim()) {
        pending.push({ text: summary, section: h3, byLLM });
      }
    }

    if (pending.length === 0) {
      logger.warn('章节摘要文本全部为空（含兜底），跳过入库', {
        module: MODULE,
        documentId,
      });
      return 0;
    }

    const store = await initializeVectorStore();

    // 幂等去重：清理旧章节摘要块（重发/重试场景）
    await deduplicateSectionSummaryChunks(store, documentId);

    // 批量写入 ChromaDB（信号量保护，与 addDocuments 一致）
    const semaphore = getEmbeddingSemaphore();
    let added = 0;
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batchDocs = pending
        .slice(i, i + BATCH_SIZE)
        .map(
          (item) =>
            new Document({
              pageContent: item.text,
              metadata: buildSectionChunkMetadata(
                baseMetadata,
                item.text,
                item.section,
                item.byLLM,
              ),
            }),
        );
      const callerId = await semaphore.acquire('addDocSectionSummary');
      try {
        await store.addDocuments(batchDocs);
        added += batchDocs.length;
      } catch (err) {
        logger.warn('章节摘要块批量写入失败（跳过该批）', {
          module: MODULE,
          documentId,
          batchStart: i,
          batchSize: batchDocs.length,
          error: errMsg(err),
        });
      } finally {
        semaphore.release(callerId);
      }
    }

    // 写入 BM25 索引（逐块直写，id 全局唯一；失败不影响 ChromaDB 已入库事实）
    try {
      await initializeBM25Index();
      const now = Date.now();
      let bm25IndexSeq = 0;
      for (const item of pending) {
        const metadata = buildSectionChunkMetadata(
          baseMetadata,
          item.text,
          item.section,
          item.byLLM,
        );
        const id = `section_${now}_${Math.random().toString(36).substring(2, 9)}_${documentId}_${item.section.level}_${bm25IndexSeq++}`;
        await addToBM25Index(id, item.text, metadata, true);
      }
      await saveBM25Index();
    } catch (bm25Error) {
      logger.warn('章节摘要块 BM25 索引添加失败，不影响主流程', {
        module: MODULE,
        documentId,
        error: errMsg(bm25Error),
      });
    }

    // 通知缓存：知识库已更新
    if (added > 0) {
      eventBus.emit('knowledge-base-updated', '文档章节摘要节点添加');
    }

    logger.info('文档章节摘要节点入库完成', {
      module: MODULE,
      documentId,
      versionId: baseMetadata?.versionId,
      sectionCount: sections.length,
      h2Count: h2s.length,
      h3Count: h3s.length,
      added,
    });

    return added;
  } catch (error) {
    logger.warn('章节摘要节点入库失败（不影响文档发布主流程）', {
      module: MODULE,
      documentId,
      error: errMsg(error),
      errorStack:
        error instanceof Error ? error.stack?.substring(0, 300) : undefined,
    });
    return 0;
  }
}

/**
 * Doc Tree 一站式入口 = 文档级摘要 + 章节摘要
 *
 * 发布侧只调这一个函数；两个子步骤各自内部判断开关（互不影响）且永不抛出。
 *
 * @returns summary 文档摘要是否入库；sections 章节摘要成功写入数
 */
export async function addDocTreeNodes(
  baseMetadata: Record<string, unknown>,
  title: string,
  docText: string,
): Promise<{ summary: boolean; sections: number }> {
  let summary = false;
  try {
    summary = await addDocSummaryChunk(baseMetadata, title, docText);
  } catch (error) {
    // addDocSummaryChunk 内部已兜底，此处仅防御未来改动
    logger.warn('文档摘要节点异常（不影响章节摘要）', {
      module: MODULE,
      error: errMsg(error),
    });
  }

  let sections = 0;
  try {
    sections = await addDocSectionSummaryChunks(baseMetadata, title, docText);
  } catch (error) {
    logger.warn('章节摘要节点异常（不影响文档发布主流程）', {
      module: MODULE,
      error: errMsg(error),
    });
  }

  return { summary, sections };
}
