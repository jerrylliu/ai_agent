/**
 * 引用锚点定位（编辑器侧定位机制收口，plan 5.0 / 7.1）
 *
 * 从 DocumentEditorPage 抽出的纯定位逻辑（无 React / 组件状态依赖）：
 *   - scrollToAnchorInEditor：按引用契约把锚点载荷映射为编辑器位置并高亮；
 *   - findLatestNonTxtVersion / isAnchorVersionStale：版本失效判定（plan 5.1）。
 * 抽出的目的：定位优先级（图片 imageIndex → nodeId 找块 → chunk 内容搜索
 * 阶梯 → span/hint 行内高亮 → 整 chunk 兜底 → miss）是 7.1 的核心验收项，
 * 必须能在真实 Tiptap 编辑器上被自动化测试锁住（见 anchor-locate.test.ts）。
 */

import type { Editor } from '@tiptap/react';
import {
  ANCHOR_NOT_FOUND,
  SENTENCE_CANDIDATE_MIN_CHARS,
  buildSentenceCandidates,
  extractSectionHeadingCandidates,
  findAllOccurrences,
  findAnchorBlockIndex,
  findAnchorBlockRange,
  findAnchorOffsetInText,
  isSourceMetadataSentence,
  normalizeAnchorText,
  normalizeHeadingText,
  normalizeSearchText,
  normalizeSearchWithIndexMap,
  normalizeWithIndexMap,
  searchBigramDice,
  type AnchorBlockRange,
} from '@/lib/anchor-match';
import type {
  CitationAnchorSpan,
  ParsedCitationAnchor,
} from '@/lib/citation-markdown';
import { highlightAnchor } from '@/components/Editor/extensions/AnchorHighlight';

/** 高亮动画总时长（ms），= new.css 中 1s × 5 次，需与 .citation-anchor-highlight 动画时长一致 */
export const ANCHOR_HIGHLIGHT_MS = 5000;

/** 锚点定位结果：hit 成功 / miss 未命中（降级普通打开） / stale 内容未同步（需重试） */
export type AnchorScrollResult = 'hit' | 'miss' | 'stale';

/**
 * 定位精度：用于给用户分层反馈，不再用单一"成功/失败"掩盖体验差异。
 *   - exact：精确到原句/表格行（服务端 span 或编辑器兜底搜索逐字命中）
 *   - section：定位到章节标题（来源说明行等元数据的合理落点）
 *   - paragraph：按语义相似度定位到相关段落
 *   - chunk：命中引用来源块但未精确到原句
 *   - source：出处说明无法匹配章节，仅确认来源文档
 *   - image：图片引用
 */
export type AnchorLocatePrecision =
  | 'exact'
  | 'section'
  | 'paragraph'
  | 'chunk'
  | 'source'
  | 'image';

/** 详细定位结果（DocumentEditorPage 用 precision 生成分层反馈） */
export interface AnchorLocateOutcome {
  status: AnchorScrollResult;
  precision?: AnchorLocatePrecision;
  /** 命中的标题/章节短说明，用于反馈文案（如 "1.1 部门使命与职责边界"） */
  detail?: string;
}

/** 编辑器顶部定位反馈（非阻塞，自动消失） */
export interface AnchorLocateFeedback {
  text: string;
  tone: 'success' | 'info' | 'warning';
}

/** 编辑器兜底搜索的语义命中阈值：宁可少定位，也不能高亮到无关段落 */
const SEARCH_SEMANTIC_THRESHOLD = 0.55;

/**
 * 把定位结果转成用户可读的分层反馈。
 * 用户需要明确知道"到底定位到了哪里"，失败时也必须反馈，不能静默。
 */
export function buildAnchorLocateFeedback(
  outcome: AnchorLocateOutcome,
  versionMismatch: boolean,
): AnchorLocateFeedback {
  const staleSuffix = versionMismatch
    ? '（该引用来自旧版本，已在当前文档中按内容搜索定位）'
    : '';

  if (outcome.status === 'miss') {
    return {
      text: versionMismatch
        ? '文档已更新至新版本，未能定位到该引用片段，已打开全文，请以来源内容为准'
        : '已打开来源文档，但未能定位到该引用片段，请以来源内容为准',
      tone: 'warning',
    };
  }
  if (outcome.status === 'stale') {
    return {
      text: '文档内容尚未同步完成，未能完成引用定位，请稍后重试',
      tone: 'warning',
    };
  }

  switch (outcome.precision) {
    case 'exact':
      return { text: `已定位到引用原文${staleSuffix}`, tone: 'success' };
    case 'section':
      return {
        text: `${
          outcome.detail ? `已定位到引用章节：${outcome.detail}` : '已定位到引用章节'
        }${staleSuffix}`,
        tone: 'success',
      };
    case 'paragraph':
      return {
        text: `已根据引用内容定位到对应段落${staleSuffix}`,
        tone: 'success',
      };
    case 'chunk':
      return {
        text: `已定位到引用来源段落（未精确到原句）${staleSuffix}`,
        tone: 'info',
      };
    case 'source':
      return {
        text: `已打开来源文档（引用为出处说明，未定位到具体章节）${staleSuffix}`,
        tone: 'info',
      };
    case 'image':
      return { text: `已定位到引用图片${staleSuffix}`, tone: 'success' };
    default:
      return { text: `已打开来源文档${staleSuffix}`, tone: 'info' };
  }
}

/**
 * 把文本块内"原始文本字符偏移"换算为 ProseMirror 文档位置（字符级高亮用）。
 *
 * 只累计文本节点的字符数——与 Node.textContent 口径一致（行内叶子节点如
 * hardBreak 不贡献文本内容）。偏移等于块文本末尾（所有文本节点之后）时映射到
 * 块内容末尾边界。找不到可用落点时返回 -1（调用方降级为块级高亮）。
 */
function rawOffsetToDocPos(
  editor: Editor,
  blockPos: number,
  rawOffset: number,
): number {
  const node = editor.state.doc.nodeAt(blockPos);
  if (!node || !node.isTextblock) return -1;
  let acc = 0;
  let result = -1;
  node.descendants((child, childPos) => {
    if (result >= 0) return false;
    if (!child.isText || !child.text) return true;
    const len = child.text.length;
    if (rawOffset <= acc + len) {
      result = blockPos + 1 + childPos + (rawOffset - acc);
      return false;
    }
    acc += len;
    return true;
  });
  if (result < 0 && rawOffset === acc) {
    // 块文本末尾边界（所有文本之后）
    result = blockPos + 1 + node.content.size;
  }
  return result;
}

/**
 * 计算已验证片段在 chunk 中的期望相对位置（0..1），用于同一片段在 chunk 内
 * 多次出现时按"服务端坐标"就近消歧（没有它就只能永远取第一处）。
 */
function computeSpanRatio(span: CitationAnchorSpan, chunk: string): number {
  const { normalized, rawIndices } = normalizeWithIndexMap(chunk);
  if (normalized.length === 0 || rawIndices.length === 0) return 0;
  const idx = rawIndices.findIndex((ri) => ri >= span.start);
  return (idx < 0 ? 0 : idx) / normalized.length;
}

/**
 * 引用锚点定位（详细结果版）：按引用契约把锚点载荷映射为编辑器位置，
 * 命中后滚动居中并闪烁高亮，同时返回定位精度供 UI 做分层反馈。
 * 高亮走 AnchorHighlight 扩展（ProseMirror Decoration）：class 由编辑器引擎
 * 亲手绘制，重绘不会被抹掉——之前用 classList.add 从外部加 class 会被
 * ProseMirror 的 DOM 观察机制回滚，表现为"定位成功但高亮看不见"。
 *
 * 定位策略（服务端坐标优先，前端兜底搜索作为降级增强）：
 *   0. 图片引用：imageIndex → anchorSectionText → miss；
 *   0b. nodeId：服务端子块与编辑器块一一对齐时直接找块；
 *   0c. 章节标题：无 span 的出处说明/带章节编号的回答句，先按章节标题定位；
 *   1. 已验证 span（服务端产出）：在 chunk 范围内逐字匹配并精确到原句；
 *   2. 回答句 hint：先在 chunk 范围内匹配，再在 chunk 内做语义匹配；
 *   3. chunk 范围兜底：高亮整个来源块（未精确到原句）；
 *   4. chunk 找不到时，打开编辑器后再做隐藏搜索：
 *      章节标题 → 回答句逐字命中 → 段落语义相似度（阈值保守）→ 出处说明仅定位文档；
 *   5. 仍未命中才诚实返回 miss（调用方给出非阻塞提示）。
 *
 * 安全不变量：有 span 时仍优先使用服务端校验结果；全文兜底只在 chunk 失配后
 * 启用，且语义匹配设阈值、要求最小长度，宁可少高亮也不乱高亮。
 */
export function locateAnchorInEditor(
  editor: Editor,
  anchor: ParsedCitationAnchor,
): AnchorLocateOutcome {
  try {
    // 编辑器还是空文档：value→setContent 同步可能尚未完成，此时匹配会误报未命中
    if (!editor.state.doc.textContent.trim()) return { status: 'stale' };

    // 单次遍历收集全部块级 entry（节点位置 + 节点长度 + 归一化文本），按文档
    // 顺序排列：文本块与表格混排统一编号，chunk 级区间匹配据此跨块定位
    interface AnchorEntry {
      kind: 'block' | 'table';
      pos: number;
      size: number;
      /** 归一化文本（块=textContent；表格=行序贯 CSV） */
      text: string;
      /**
       * 块原始文本（仅 block 有）：字符级高亮需要把归一化命中区间换算回
       * 原文偏移（normalizeWithIndexMap），再映射为 ProseMirror 文档位置
       */
      rawText?: string;
      /** 是否为标题块（章节标题定位时用于优先选择标题节点） */
      isHeading?: boolean;
    }
    const entries: AnchorEntry[] = [];
    /** 表格行序贯定位数据（降级路径用）：表格位置 + 行 DOM 位置 + 行文本前缀偏移 */
    interface TableRowsInfo {
      pos: number;
      rows: Array<{ pos: number; size: number; prefixStart: number }>;
      /** 全表行文本按 contentText 同口径拼接（行内格 ',' 连接、行间直连，已归一化） */
      joined: string;
    }
    const tables: TableRowsInfo[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'table') {
        // 表格按行组织成序贯文本：检索 chunk（xlsx/csv）的锚点是 CSV 整行，
        // 编辑器逐格文本块装不下整行——逐块匹配必 miss。行内格用 ',' 连接、
        // 行间直连，与 contentText 的 CSV 行结构完全同口径（两侧归一化后相等）
        const rows: TableRowsInfo['rows'] = [];
        let joined = '';
        let childPos = pos + 1;
        node.forEach((child) => {
          if (child.type.name !== 'tableRow') {
            childPos += child.nodeSize;
            return;
          }
          const cells: string[] = [];
          child.forEach((cell) => cells.push(cell.textContent));
          rows.push({
            pos: childPos,
            size: child.nodeSize,
            prefixStart: joined.length,
          });
          joined += normalizeAnchorText(cells.join(','));
          childPos += child.nodeSize;
        });
        if (joined.length > 0) {
          tables.push({ pos, rows, joined });
          // 整张表作为一个 entry 参与区间匹配：命中时整表高亮（白框形态）
          entries.push({ kind: 'table', pos, size: node.nodeSize, text: joined });
        }
        // 行内单元格已按行组织（逐格文本块对 CSV 行锚点无匹配价值），不再深入
        return false;
      }
      // 只收含文本的块级节点（段落/标题/列表项等），空块无匹配价值
      if (node.isTextblock && node.textContent) {
        entries.push({
          kind: 'block',
          pos,
          size: node.nodeSize,
          text: normalizeAnchorText(node.textContent),
          rawText: node.textContent,
          isHeading: node.type.name === 'heading',
        });
      }
      return true;
    });

    // ---- 公共定位原语 ----
    const entryTexts = entries.map((entry) => entry.text);
    const blocks = entries.filter((entry) => entry.kind === 'block');
    const blockTexts = blocks.map((block) => block.text);

    /** 滚动到区间首块并高亮整段块（块级 node decoration，完整来源形态） */
    const highlightBlocks = (
      hitEntries: AnchorEntry[],
      scrollTo: 'first' | 'last' = 'first',
    ): void => {
      if (hitEntries.length === 0) return;
      // 默认滚动到区间首块（标题/段落/表格顶部），章节定位滚动到最具体的末级标题
      const focusEntry =
        scrollTo === 'last' ? hitEntries[hitEntries.length - 1] : hitEntries[0];
      const focusDom = editor.view.nodeDOM(focusEntry.pos);
      if (focusDom instanceof HTMLElement) {
        focusDom.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      highlightAnchor(
        editor.view,
        hitEntries.map((entry) => ({
          from: entry.pos,
          to: entry.pos + entry.size,
        })),
        ANCHOR_HIGHLIGHT_MS,
      );
    };

    /**
     * 表格行序贯匹配：命中偏移换算回行号，滚动高亮整行。
     * 表格 chunk（xlsx/csv）的锚点/片段是 CSV 行文本，逐块文本装不下整行。
     *
     * @param allowedTablePos 片段定位时的允许范围（chunk 命中范围内的表格，
     *                        防止文档中其他表格恰好含相同行文本时高亮到引用
     *                        范围之外）；未提供 = 不限定（chunk 尚未定位时的
     *                        主锚点路径，表格本身就是搜索目标）
     */
    const highlightTableRowByText = (
      candidate: string,
      allowedTablePos?: Set<number>,
    ): boolean => {
      for (const table of tables) {
        if (allowedTablePos && !allowedTablePos.has(table.pos)) continue;
        const offset = findAnchorOffsetInText(table.joined, candidate);
        if (offset < 0) continue;
        // prefixStart <= offset 的最后一行即命中行（行序 ascending，可提前判定）
        let rowIndex = 0;
        for (let i = 0; i < table.rows.length; i++) {
          if (table.rows[i].prefixStart <= offset) rowIndex = i;
          else break;
        }
        const row = table.rows[rowIndex];
        const rowDom = editor.view.nodeDOM(row.pos);
        if (rowDom instanceof HTMLElement) {
          rowDom.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        highlightAnchor(
          editor.view,
          { from: row.pos, to: row.pos + row.size },
          ANCHOR_HIGHLIGHT_MS,
        );
        return true;
      }
      return false;
    };

    /**
     * 在 chunk 命中范围内做字符级行内高亮（引用契约的"精确到那句话"）：
     * 按归一化文本定位片段 → 换算回块原始文本偏移 → 映射为 ProseMirror
     * 文档位置（Decoration.inline）。
     *
     * @param hitEntries chunk 命中块列表（搜索边界：绝不越出 chunk 范围）
     * @param quote 片段文本（span.quote 或旧消息 hint 候选）
     * @param expectedRatio 期望相对位置（0..1），同片段多次出现时就近消歧
     * @returns 是否命中并完成行内高亮（片段跨块/在表格内/找不到返回 false）
     */
    const highlightInlineInRange = (
      hitEntries: AnchorEntry[],
      quote: string,
      expectedRatio?: number,
    ): boolean => {
      const normQuote = normalizeAnchorText(quote);
      if (!normQuote) return false;
      // 期望的累计归一化偏移：chunk 范围总长 × 相对位置
      const total = hitEntries.reduce((sum, e) => sum + e.text.length, 0);
      const target = (expectedRatio ?? 0) * total;
      let best: {
        entry: AnchorEntry;
        index: number;
        rawIndices: number[];
      } | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      let base = 0;
      for (const entry of hitEntries) {
        const entryBase = base;
        base += entry.text.length;
        if (entry.kind !== 'block' || !entry.rawText) continue;
        // 归一化口径与 entry.text 完全一致（normalizeWithIndexMap 与
        // normalizeAnchorText 等价），includes 剪枝避免无谓的索引映射构建
        if (!entry.text.includes(normQuote)) continue;
        const { normalized, rawIndices } = normalizeWithIndexMap(
          entry.rawText,
        );
        for (const idx of findAllOccurrences(normalized, normQuote)) {
          const dist = Math.abs(entryBase + idx - target);
          if (dist < bestDist) {
            bestDist = dist;
            best = { entry, index: idx, rawIndices };
          }
        }
      }
      if (!best) return false;
      // 归一化区间 → 块原始文本偏移 → ProseMirror 文档位置
      const rawStart = best.rawIndices[best.index];
      const rawEnd = best.rawIndices[best.index + normQuote.length - 1] + 1;
      return highlightInlineRaw(best.entry, rawStart, rawEnd);
    };

    /**
     * 按块内原始文本偏移做字符级行内高亮：滚动到所在块并高亮 [rawStart, rawEnd)。
     * 偏移来自两侧对称的归一化映射，保证不会越出块边界。
     */
    function highlightInlineRaw(
      entry: AnchorEntry,
      rawStart: number,
      rawEnd: number,
    ): boolean {
      const from = rawOffsetToDocPos(editor, entry.pos, rawStart);
      const to = rawOffsetToDocPos(editor, entry.pos, rawEnd);
      if (from < 0 || to < 0 || from >= to) return false;
      const dom = editor.view.nodeDOM(entry.pos);
      if (dom instanceof HTMLElement) {
        dom.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      // 高亮动画总长 5s，远覆盖平滑滚动的 ~0.45s，随滚动同步启动即可
      return highlightAnchor(
        editor.view,
        { from, to, inline: true },
        ANCHOR_HIGHLIGHT_MS,
      );
    }

    /** 把回答句拆成搜索兜底候选项（标点无关、去重、过滤过短串） */
    const buildSearchCandidates = (hint: string): string[] => {
      const normalized = buildSentenceCandidates(hint)
        .map((candidate) => normalizeSearchText(candidate))
        .filter((candidate) => candidate.length >= SENTENCE_CANDIDATE_MIN_CHARS);
      return [...new Set(normalized)];
    };

    /**
     * 隐藏搜索第 1 层：在给定块范围内按"标点无关口径"查找候选句的逐字命中。
     * 与 chunk 内精确匹配的区别：允许回答句与原文在引号/标点/空白上存在差异，
     * 命中后仍换算回块内原文偏移做行内高亮。
     */
    const highlightInlineBySearchText = (
      scopeEntries: AnchorEntry[],
      candidate: string,
    ): boolean => {
      const needle = normalizeSearchText(candidate);
      if (needle.length < SENTENCE_CANDIDATE_MIN_CHARS) return false;
      for (const entry of scopeEntries) {
        if (entry.kind !== 'block' || !entry.rawText) continue;
        const { normalized, rawIndices } = normalizeSearchWithIndexMap(
          entry.rawText,
        );
        const idx = normalized.indexOf(needle);
        if (idx < 0) continue;
        const rawStart = rawIndices[idx];
        const rawEnd = rawIndices[idx + needle.length - 1] + 1;
        if (highlightInlineRaw(entry, rawStart, rawEnd)) return true;
      }
      return false;
    };

    /** 把文本块原文按句末标点/换行切成带原始偏移的句子段（分号不断句） */
    const splitRawSentences = (
      text: string,
    ): Array<{ text: string; start: number; end: number }> => {
      const segments: Array<{ text: string; start: number; end: number }> = [];
      let segmentStart = 0;
      const push = (endExclusive: number): void => {
        let start = segmentStart;
        let end = endExclusive;
        while (start < end && /\s/.test(text[start])) start += 1;
        while (end > start && /\s/.test(text[end - 1])) end -= 1;
        if (end > start) {
          segments.push({ text: text.slice(start, end), start, end });
        }
        segmentStart = endExclusive;
      };
      for (let i = 0; i < text.length; i += 1) {
        if ('。！？!?\n'.includes(text[i])) push(i + 1);
      }
      if (segmentStart < text.length) push(text.length);
      return segments;
    };

    /**
     * 隐藏搜索第 2 层：回答句与文档句子做字符二元组语义相似度匹配，
     * 超过保守阈值才高亮最像的那句（宁可不定位，也不高亮无关段落）。
     */
    const highlightBestSentenceSemantically = (
      hint: string,
      scopeEntries: AnchorEntry[],
    ): boolean => {
      const candidates = buildSearchCandidates(hint);
      if (candidates.length === 0) return false;
      let best:
        | { entry: AnchorEntry; start: number; end: number; score: number }
        | null = null;
      for (const entry of scopeEntries) {
        if (entry.kind !== 'block' || !entry.rawText) continue;
        for (const segment of splitRawSentences(entry.rawText)) {
          if (
            normalizeSearchText(segment.text).length <
            SENTENCE_CANDIDATE_MIN_CHARS
          ) {
            continue;
          }
          for (const candidate of candidates) {
            const score = searchBigramDice(candidate, segment.text);
            if (
              score >= SEARCH_SEMANTIC_THRESHOLD &&
              (!best || score > best.score)
            ) {
              best = {
                entry,
                start: segment.start,
                end: segment.end,
                score,
              };
            }
          }
        }
      }
      if (!best) return false;
      if (!highlightInlineRaw(best.entry, best.start, best.end)) {
        highlightBlocks([best.entry]);
      }
      return true;
    };

    /**
     * 章节标题定位：从回答句/出处说明中提取"第一章… / 1.1 节…"候选标题，
     * 在编辑器中匹配章节标题块（优先真正的 heading 节点），命中后高亮标题并滚动
     * 到最具体的末级标题。用于来源说明行这类元数据，以及 chunk 失配后的兜底。
     */
    const tryLocateHeadingByHint = (
      hint: string,
    ): AnchorLocateOutcome | null => {
      const candidates = extractSectionHeadingCandidates(hint);
      if (candidates.length === 0) return null;
      const hits: AnchorEntry[] = [];
      const seen = new Set<AnchorEntry>();
      let detail: string | undefined;
      for (const candidate of candidates) {
        let bestEntry: AnchorEntry | null = null;
        let bestScore = -1;
        for (const entry of blocks) {
          if (!entry.rawText) continue;
          const headingNorm = normalizeHeadingText(entry.rawText);
          if (headingNorm.length < 4) continue;
          let score = -1;
          if (headingNorm === candidate) score = 4;
          else if (entry.isHeading && headingNorm.includes(candidate)) score = 3;
          else if (
            entry.isHeading &&
            candidate.includes(headingNorm) &&
            headingNorm.length >= 6
          ) {
            score = 2;
          } else if (
            headingNorm.includes(candidate) &&
            headingNorm.length <= candidate.length + 6
          ) {
            score = 1;
          }
          if (score > bestScore) {
            bestScore = score;
            bestEntry = entry;
          }
          if (score === 4) break;
        }
        if (bestEntry && !seen.has(bestEntry)) {
          seen.add(bestEntry);
          hits.push(bestEntry);
          detail = bestEntry.rawText?.trim() ?? detail;
        }
      }
      if (hits.length === 0) return null;
      highlightBlocks(hits, 'last');
      return { status: 'hit', precision: 'section', detail };
    };

    /**
     * chunk 找不到时的隐藏搜索总入口（打开编辑器后自动执行）：
     * 章节标题 → 回答句逐字命中（块/表格行）→ 段落语义相似 → 出处说明确认来源文档。
     * 只依赖回答句 hint（前端按角标 occurrence 从当前回答提取，保证与角标同句）。
     */
    const locateByHiddenSearch = (
      currentAnchor: ParsedCitationAnchor,
    ): AnchorLocateOutcome | null => {
      if (!currentAnchor.hint) return null;
      const headingOutcome = tryLocateHeadingByHint(currentAnchor.hint);
      if (headingOutcome) return headingOutcome;

      const isSourceMeta = isSourceMetadataSentence(currentAnchor.hint);
      const rawCandidates = buildSentenceCandidates(currentAnchor.hint);
      for (const candidate of rawCandidates) {
        if (highlightInlineBySearchText(blocks, candidate)) {
          return { status: 'hit', precision: 'exact' };
        }
        if (highlightTableRowByText(candidate)) {
          return { status: 'hit', precision: 'exact' };
        }
      }
      // 出处说明不是知识论断：不做段落语义匹配，避免把"来源：..."误配到正文段落
      if (
        !isSourceMeta &&
        highlightBestSentenceSemantically(currentAnchor.hint, blocks)
      ) {
        return { status: 'hit', precision: 'paragraph' };
      }
      if (isSourceMeta) {
        return { status: 'hit', precision: 'source' };
      }
      return null;
    };

    // ---- 第 0 步：图片引用定位（plan 4.5，先于文本 chunk 定位） ----
    // 图片引用不走字符坐标体系：imageIndex（节点属性）精确查找 →
    // anchorSectionText（图片上方标题/段落）文本降级 → 诚实 miss
    if (anchor.imageIndex !== null) {
      let imageHit: { pos: number; size: number } | null = null;
      editor.state.doc.descendants((node, pos) => {
        if (imageHit) return false;
        // 仅匹配带 imageIndex 属性的图片节点（导入链路写入，与图片描述块
        // image_source_index 同源）；手动插图无此属性，不参与查找
        if (
          node.type.name === 'image' &&
          node.attrs.imageIndex === anchor.imageIndex
        ) {
          imageHit = { pos, size: node.nodeSize };
          return false;
        }
        return true;
      });
      if (imageHit) {
        const hit = imageHit as { pos: number; size: number };
        const dom = editor.view.nodeDOM(hit.pos);
        if (dom instanceof HTMLElement) {
          dom.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        highlightAnchor(
          editor.view,
          { from: hit.pos, to: hit.pos + hit.size },
          ANCHOR_HIGHLIGHT_MS,
        );
        return { status: 'hit', precision: 'image' };
      }
      // 降级：图片节点被删/旧文档无 imageIndex 属性 → 按 anchorSectionText
      // （图片上方标题/段落，≤100 字）定位到周边块。复用 chunk 单块匹配
      // 阶梯（60/40/25 长度阶梯），命中即高亮该块——同样是"限定锚点文本
      // 匹配，不全文乱搜"的安全不变量
      if (anchor.anchorSectionText) {
        const singleIdx = findAnchorBlockIndex(
          blockTexts,
          anchor.anchorSectionText,
        );
        if (singleIdx !== ANCHOR_NOT_FOUND) {
          const entryIdx = entries.indexOf(blocks[singleIdx]);
          if (entryIdx >= 0) {
            highlightBlocks([entries[entryIdx]]);
            return { status: 'hit', precision: 'chunk' };
          }
        }
      }
      console.warn(
        '[anchor-locate] 图片引用锚点未命中（图片节点已被删除或文档为旧版本）',
      );
      return { status: 'miss' };
    }

    // ---- 第 0b 步：nodeId 找块（plan 5.3，文本引用的坐标化找块首选） ----
    // 主路径 span 携带编辑器块 nodeId（服务端入库时子块与 contentJson 块
    // 唯一对齐产出）。按节点 attr 精确找块 → 块内按 quote 匹配行内高亮
    // （span 的 start/end 是 chunk 文本口径，与编辑器块文本可能不同构，
    //  块内精定位仍走归一化 quote 匹配，不依赖偏移换算）；nodeId 找不到
    // （块被删/存量文档）→ 落到下方 chunk 内容搜索阶梯，行为不变
    if (anchor.span?.nodeId) {
      // 命中信息只取定位所需的最小形状（ProseMirror 节点的只读切片），
      // 避免 descendants 回调类型与局部 state 的联合类型纠缠
      let nodeHit: {
        nodeSize: number;
        typeName: string;
        textContent: string;
        pos: number;
      } | null = null;
      editor.state.doc.descendants((node, pos) => {
        if (nodeHit) return false;
        if (node.attrs?.nodeId === anchor.span!.nodeId) {
          nodeHit = {
            nodeSize: node.nodeSize,
            typeName: node.type.name,
            textContent: node.textContent,
            pos,
          };
          return false;
        }
        return true;
      });
      if (nodeHit) {
        const hit = nodeHit as {
          nodeSize: number;
          typeName: string;
          textContent: string;
          pos: number;
        };
        // 表格行节点：走 4.4 行高亮通道（行内字符级坐标在 tableRow 上无意义）
        if (hit.typeName === 'tableRow') {
          const rowDom = editor.view.nodeDOM(hit.pos);
          if (rowDom instanceof HTMLElement) {
            rowDom.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          highlightAnchor(
            editor.view,
            { from: hit.pos, to: hit.pos + hit.nodeSize },
            ANCHOR_HIGHLIGHT_MS,
          );
          return { status: 'hit', precision: 'exact' };
        }
        // 文本块：块内 quote 归一化匹配行内高亮；失配降级整块高亮
        const entry: AnchorEntry = {
          kind: 'block',
          pos: hit.pos,
          size: hit.nodeSize,
          text: normalizeAnchorText(hit.textContent),
          rawText: hit.textContent,
          isHeading: hit.typeName === 'heading',
        };
        const ratio = computeSpanRatio(anchor.span, anchor.chunk);
        if (highlightInlineInRange([entry], anchor.span.quote, ratio)) {
          return { status: 'hit', precision: 'exact' };
        }
        highlightBlocks([entry]);
        return { status: 'hit', precision: 'chunk' };
      }
      console.warn(
        '[anchor-locate] nodeId 未命中（块已被删除或为存量文档），降级内容搜索',
      );
    }

    // ---- 第 0c 步：无 span 的章节引用/出处说明先按章节标题定位 ----
    // 来源说明行（如"以上内容出自…第一章 1.1 节「部门使命与职责边界」"）不是
    // 知识论断，合理落点是章节标题而非某句正文；这一步必须在 chunk 整段高亮前
    // 执行，否则会退化成高亮整个来源块而找不到用户想看的章节。
    if (
      !anchor.span &&
      anchor.hint &&
      extractSectionHeadingCandidates(anchor.hint).length > 0
    ) {
      const headingOutcome = tryLocateHeadingByHint(anchor.hint);
      if (headingOutcome) return headingOutcome;
    }

    // ---- 第 1 步：定位 chunk 范围（主锚点 = 引用来源所在区块范围） ----
    // 阶梯 a：块区间匹配（跨"标题+段落+表格"多块）
    let chunkRange: AnchorBlockRange | null = findAnchorBlockRange(
      entryTexts,
      anchor.chunk,
    );
    // 阶梯 b：单块匹配（短 snippet / 区间阶梯失配时的降级）
    if (!chunkRange) {
      const singleIdx = findAnchorBlockIndex(blockTexts, anchor.chunk);
      if (singleIdx !== ANCHOR_NOT_FOUND) {
        const entryIdx = entries.indexOf(blocks[singleIdx]);
        chunkRange = { first: entryIdx, last: entryIdx };
      }
    }
    // 阶梯 c：表格 chunk（CSV 整行装不进逐格文本，按行序贯兜底）
    if (!chunkRange) {
      if (highlightTableRowByText(anchor.chunk)) {
        return { status: 'hit', precision: 'chunk' };
      }
      // 文档被编辑/版本漂移导致 chunk 失配：不再直接放弃，打开编辑器后按
      // 回答句线索做隐藏搜索（章节标题 → 逐字 → 段落语义 → 出处确认）
      const fallbackOutcome = locateByHiddenSearch(anchor);
      if (fallbackOutcome) return fallbackOutcome;
      console.warn(
        '[anchor-locate] 引用 chunk 锚点未命中，隐藏搜索也未命中（文档可能已被编辑，或为图片描述类引用）',
      );
      return { status: 'miss' };
    }
    const chunkEntries = entries.slice(chunkRange.first, chunkRange.last + 1);

    // ---- 第 2 步：在 chunk 范围内定位片段（坐标优先，匹配不越界） ----
    // 片段定位的表格允许范围：仅 chunk 命中范围内的表格（行文本可能撞车）
    const chunkTablePos = new Set(
      chunkEntries
        .filter((entry) => entry.kind === 'table')
        .map((entry) => entry.pos),
    );
    if (anchor.span) {
      // 新消息：服务端已验证的原文片段（quote 是 chunk 子串），按坐标高亮
      const ratio = computeSpanRatio(anchor.span, anchor.chunk);
      if (highlightInlineInRange(chunkEntries, anchor.span.quote, ratio)) {
        return { status: 'hit', precision: 'exact' };
      }
      // 片段在表格 chunk 内（逐格文本装不下 CSV 行）→ 表格行定位
      if (highlightTableRowByText(anchor.span.quote, chunkTablePos)) {
        return { status: 'hit', precision: 'exact' };
      }
    }
    if (anchor.hint) {
      // chunk 内的回答句兜底：引号原文片段优先于整句；仍限定在 chunk 范围内
      const candidates = buildSentenceCandidates(anchor.hint);
      for (const candidate of candidates) {
        if (highlightInlineInRange(chunkEntries, candidate)) {
          return { status: 'hit', precision: 'exact' };
        }
      }
      for (const candidate of candidates) {
        if (highlightTableRowByText(candidate, chunkTablePos)) {
          return { status: 'hit', precision: 'exact' };
        }
      }
      if (
        !isSourceMetadataSentence(anchor.hint) &&
        highlightBestSentenceSemantically(anchor.hint, chunkEntries)
      ) {
        return { status: 'hit', precision: 'paragraph' };
      }
    }

    // ---- 第 3 步：兜底——高亮整个 chunk 范围（跨块片段/表格 chunk/片段失配） ----
    highlightBlocks(chunkEntries);
    return { status: 'hit', precision: 'chunk' };
  } catch (err) {
    // 定位异常同样降级为普通打开，由调用方给出可观察提示
    console.warn('[anchor-locate] 引用锚点定位失败', err);
    return { status: 'miss' };
  }
}

/**
 * 兼容入口：只返回定位状态（旧调用方/测试使用）。
 * 需要定位精度与反馈文案的调用方请使用 locateAnchorInEditor。
 */
export function scrollToAnchorInEditor(
  editor: Editor,
  anchor: ParsedCitationAnchor,
): AnchorScrollResult {
  return locateAnchorInEditor(editor, anchor).status;
}

/* ==================== 版本失效判定（plan 5.1） ==================== */

/** 版本记录最小形状（与 lib/api.DocumentVersionItem 结构兼容） */
interface VersionLike {
  id: number;
  versionNumber: number;
  fileType: string;
}

/**
 * 取"最新非 txt 版本"（plan 5.1）：编辑器保存会追加 txt 快照版本，原始上传
 * 格式（docx/pdf/md/xlsx）与引用版本比对都按最新非 txt 版本，否则编辑一次
 * 就全员误报"版本已更新"。
 */
export function findLatestNonTxtVersion<T extends VersionLike>(
  versions: T[],
): T | undefined {
  return versions
    .slice()
    .sort((a, b) => b.versionNumber - a.versionNumber)
    .find((v) => v.fileType !== 'txt');
}

/**
 * 引用是否来自旧版本（plan 5.1）：anchor 带版本、当前文档有最新非 txt 版本
 * 记录、且两者不一致才算失效；legacy 数据（无 versionId）或无版本记录不提示。
 */
export function isAnchorVersionStale(
  anchorVersionId: string | null,
  latestNonTxtVersionId: string | null,
): boolean {
  return (
    !!anchorVersionId &&
    !!latestNonTxtVersionId &&
    anchorVersionId !== latestNonTxtVersionId
  );
}
