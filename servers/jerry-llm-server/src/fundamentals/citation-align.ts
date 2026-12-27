/**
 * 引用片段对齐模块（引用契约升级：句子级定位坐标的服务端产出）
 *
 * 背景：旧链路把"模型回答里角标所在的那句话"交给前端做**全文文本搜索**定位，
 * 有两处根因缺陷——句子是模型复述（可能被改写），搜索又跨越整个文档（模板句
 * 会误命中到别处）。本模块把定位收敛为可验证的坐标：
 *   1. 服务端从回答中切出每个角标（【文档 N】）的**出现序号**与所在句子；
 *   2. 在该角标对应的 chunk 原文内做确定性对齐（不额外调 LLM，零幻觉）：
 *      整句逐字命中优先，否则取归一化后的最长公共子串；
 *   3. 输出 `{ occurrence, quote, start, end }`——quote **必然是 chunk 原文的
 *      子串**（由 chunk 切片产出而非取自回答），坐标与前端角标出现序号一一对应。
 * 对齐长度低于 MIN_QUOTE_CHARS 时不产出 span（由前端降级为 chunk 范围高亮），
 * 宁可不精确也不产出可能误导的短片段。
 *
 * 归一化口径必须与前端 lib/anchor-match.ts 的 normalizeAnchorText 完全一致
 * （剥 HTML 标签 → 剥 markdown 符号 → 去空白），两侧对称应用才能命中。
 */

/** 已验证的原文片段坐标（前端按 occurrence 绑定到对应角标） */
export interface CitationSpan {
  /** 该 ref 在回答中第几次出现（1 起，跳过代码围栏，与前端角标序号同源） */
  occurrence: number;
  /** chunk 原文的子串（由 chunk 切片产出，绝非模型复述） */
  quote: string;
  /** quote 在 chunk 原文中的起始字符偏移（闭） */
  start: number;
  /** quote 在 chunk 原文中的结束字符偏移（开） */
  end: number;
  /** 来源块对应的编辑器 nodeId（plan 5.3：前端按块坐标找块；缺省走文本/块范围兜底） */
  nodeId?: string;
}

/** 回答中单个引用标注的切片（occurrence + 所在句子） */
export interface AnswerCitationSlice {
  ref: number;
  occurrence: number;
  sentence: string;
}

/** 标注扫描正则（与前端 CITATION_TEXT_RE 同口径） */
const MARKER_PATTERN_SOURCE = '【文档\\s*(\\d+)】';
/**
 * 句子边界字符（与前端 SENTENCE_END_RE 同口径：句末标点 + 换行）。
 * 注意不把 `；` 当句界：中文里 `A；B；C【文档 1】` 是同一句里的并列分句，
 * 角标在整句末尾时只切到最后一个分句，会把本该匹配原文整句的角标变成
 * 半截残句（例如“三点职责边界”只剩“跨部门协作以接口人机制对接”）。
 */
const SENTENCE_END_RE = /[。！？!?\n]/;
/** 单句上限（原始字符），与前端 SENTENCE_MAX_CHARS 同口径 */
const SENTENCE_MAX_CHARS = 400;
/** 代码围栏分节：奇数索引为围栏块（围栏内的标注不计入出现序号） */
const CODE_FENCE_SPLIT_RE = /(```[\s\S]*?(?:```|$))/g;
/** 对齐产出的最小归一化长度：低于此值的"公共子串"多为通用词，误命中风险大于价值 */
export const MIN_QUOTE_CHARS = 8;
/** 兜底对齐覆盖率门槛：LCS 长度 / 句子归一化长度 ≥ 此值才产出 span（plan 3.4b）。
 * 导出供 citations.ts 引用同一常量（门槛语义单一来源），测试用例也据此断言。 */
export const ALIGN_COVER_RATIO = 0.6;

/** 归一化时被剥除的 markdown 符号（与前端 normalizeAnchorText 同集合） */
const MARKDOWN_NOISE_RE = /[|>#*`~[\]()!_-]/;

/**
 * 归一化文本并保留"归一化字符 → 原文下标"的映射。
 *
 * 逐字符判定与前端 normalizeAnchorText 的三段 replace 完全等价：
 *   1. 剥整段 HTML 标签（`<...>`；未闭合的 `<` 不算标签保留原字符）；
 *   2. 剥 markdown 符号；
 *   3. 去全部空白。
 * 映射用于把归一化命中区间换算回 chunk 原文偏移（前端据此切片 quote 与定位）。
 */
export function normalizeWithIndexMap(text: string): {
  normalized: string;
  rawIndices: number[];
} {
  // 第一步：标记 HTML 标签覆盖的原始下标（与 /<[^>]*>/g 同语义）
  const skipped = new Uint8Array(text.length);
  const tagRe = /<[^>]*>/g;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(text)) !== null) {
    for (let i = tagMatch.index; i < tagMatch.index + tagMatch[0].length; i++) {
      skipped[i] = 1;
    }
  }
  // 第二步 + 第三步：逐字符保留有效字符并记录原文下标
  let normalized = '';
  const rawIndices: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (skipped[i]) continue;
    const ch = text[i];
    if (MARKDOWN_NOISE_RE.test(ch)) continue;
    if (/\s/.test(ch)) continue;
    normalized += ch;
    rawIndices.push(i);
  }
  return { normalized, rawIndices };
}

/** 判断切片文本是否含有可参与语义匹配的实质字符（排除纯标点/闭合符号） */
function hasSubstantiveCitationText(raw: string): boolean {
  return normalizeWithIndexMap(raw).normalized.replace(
    /[。！？；!?;：:，,、.」』”’）)\]】》〉"'\-—…·]/g,
    '',
  ).length > 0;
}

/** 闭合引号/括号/空白：标注紧跟整句引用时，向后切片只会剩下这些字符 */
const TRAILING_CLOSER_RE = /[\s」』”’）)\]】》〉"'-—…·]/;

/**
 * 框出 position 处标注所在句子（向前/向后扫到句子边界，含边界字符），
 * 并剥除句子内的**全部**引用标注（同句多角标时不残留"文档2"噪声）。
 *
 * 特例（整句引用后的角标）：模型常写成 `> 原文：「……。」[E1]`，角标落在
 * 句末标点与闭合引号之后。按普通句界回扫得到的切片只有 `」`，既无法参与
 * v3 摘录与角标的语义匹配，也无法做句级对齐兜底。此时向前越过闭合符号与
 * 句末标点，把被引用的那一句纳入切片（角标主张的正是这句原文）。
 */
function extractSentenceAround(
  content: string,
  matchStart: number,
  matchLen: number,
): string {
  let start = 0;
  for (let i = matchStart - 1; i >= 0; i--) {
    if (SENTENCE_END_RE.test(content[i])) {
      start = i + 1;
      break;
    }
  }
  const afterMarker = matchStart + matchLen;
  let end = content.length;
  for (let i = afterMarker; i < content.length; i++) {
    if (SENTENCE_END_RE.test(content[i])) {
      end = i + 1;
      break;
    }
  }
  const buildRaw = (sliceStart: number): string =>
    (content.slice(sliceStart, matchStart) + content.slice(afterMarker, end))
      .replace(new RegExp(`（?${MARKER_PATTERN_SOURCE}）?`, 'g'), '')
      .replace(/（\s*）|\(\s*\)/g, '')
      .replace(/[^\S\n]+/g, ' ')
      .trim()
      .slice(0, SENTENCE_MAX_CHARS);

  let raw = buildRaw(start);
  if (!hasSubstantiveCitationText(raw)) {
    // 逐层向前补句，直到切片出现实质内容（最多 4 层，防病态输入死循环）
    let cursor = start - 1;
    for (let guard = 0; guard < 4; guard++) {
      // 跳过紧邻的闭合符号/空白与句末标点
      while (cursor >= 0 && TRAILING_CLOSER_RE.test(content[cursor])) cursor--;
      while (cursor >= 0 && SENTENCE_END_RE.test(content[cursor])) cursor--;
      if (cursor < 0) {
        start = 0;
        raw = buildRaw(0);
        break;
      }
      let newStart = 0;
      for (let i = cursor; i >= 0; i--) {
        if (SENTENCE_END_RE.test(content[i])) {
          newStart = i + 1;
          break;
        }
      }
      start = newStart;
      raw = buildRaw(start);
      if (hasSubstantiveCitationText(raw)) break;
      cursor = start - 1;
    }
  }
  return raw;
}

/**
 * 从回答全文切出全部引用标注的出现切片（按回答中出现的先后顺序）。
 *
 * 出现序号按 ref 独立计数、跳过代码围栏区域——与前端 prepareChatMarkdown
 * 的 `#cite-X-occ` 序号分配必须完全一致，否则前端按 occurrence 查 span 会错位。
 */
export function extractAnswerCitationSlices(
  text: string,
): AnswerCitationSlice[] {
  const slices: AnswerCitationSlice[] = [];
  const occurrence = new Map<number, number>();
  const parts = text.split(CODE_FENCE_SPLIT_RE);
  const markerRe = new RegExp(MARKER_PATTERN_SOURCE, 'g');
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const partStart = cursor;
    cursor += part.length;
    if (i % 2 === 1) continue; // 围栏块：不计数不切片
    markerRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = markerRe.exec(part)) !== null) {
      const ref = Number.parseInt(m[1], 10);
      const occ = (occurrence.get(ref) ?? 0) + 1;
      occurrence.set(ref, occ);
      slices.push({
        ref,
        occurrence: occ,
        sentence: extractSentenceAround(text, partStart + m.index, m[0].length),
      });
    }
  }
  return slices;
}

/**
 * 求 a、b 的最长公共子串（返回在 b 中的起始偏移与长度）。
 * DP 滚动数组实现；相同长度取 b 中首次出现的位置。
 */
function longestCommonSubstring(
  a: string,
  b: string,
): { start: number; length: number } {
  let bestLen = 0;
  let bestEndInB = -1;
  let prev = new Uint16Array(b.length + 1);
  let curr = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      if (ac === b.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1;
        curr[j] = v;
        if (v > bestLen) {
          bestLen = v;
          bestEndInB = j;
        }
      } else {
        curr[j] = 0;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  if (bestLen === 0) return { start: -1, length: 0 };
  return { start: bestEndInB - bestLen, length: bestLen };
}

/**
 * 把回答句子对齐到 chunk 原文，返回 chunk 内偏移区间（原文坐标，半开区间）。
 *
 * 两档策略：
 *   1. 快速路径：整句归一化后是 chunk 的子串（模型逐字引用原文的常见情况）→ 直接取整句；
 *   2. 改写容错：归一化后求最长公共子串，长度 ≥ MIN_QUOTE_CHARS 才接受。
 * 命中区间通过归一化映射换算回 chunk 原文下标——`chunk.slice(start, end)` 即
 * 验证过的 quote，保证"quote 是 chunk 子串"这一契约由构造保证。
 *
 * @returns 命中区间；句子过短 / 无法对齐时返回 null
 */
export function alignSentenceToChunk(
  sentence: string,
  chunk: string,
): { start: number; end: number } | null {
  const result = alignSentenceToChunkWithCover(sentence, chunk);
  return result ? { start: result.start, end: result.end } : null;
}

/**
 * alignSentenceToChunk 的覆盖率版本（plan 3.4b 兜底门槛用）：
 * 返回值额外携带 lcsCoverage = LCS 长度 / 句子归一化长度（逐字命中时 = 1）。
 * 调用方（citations.ts 兜底路径）据此实施 ≥0.6 的覆盖率门槛，把清单文档
 * "半截域名"类错误对齐（覆盖率通常 <20%）直接拒绝 → unlocatable。
 *
 * @returns 命中区间 + 覆盖率；句子过短 / 无法对齐时返回 null
 */
export function alignSentenceToChunkWithCover(
  sentence: string,
  chunk: string,
): { start: number; end: number; lcsCoverage: number } | null {
  const { normalized: sentenceNorm } = normalizeWithIndexMap(sentence);
  if (sentenceNorm.length < MIN_QUOTE_CHARS) return null;

  const { normalized: chunkNorm, rawIndices } = normalizeWithIndexMap(chunk);
  if (chunkNorm.length < MIN_QUOTE_CHARS) return null;

  let normStart = chunkNorm.indexOf(sentenceNorm);
  let normLen = sentenceNorm.length;
  let lcsCoverage = 1;
  if (normStart < 0) {
    const lcs = longestCommonSubstring(sentenceNorm, chunkNorm);
    if (lcs.length < MIN_QUOTE_CHARS) return null;
    normStart = lcs.start;
    normLen = lcs.length;
    lcsCoverage = lcs.length / sentenceNorm.length;
  }
  const start = rawIndices[normStart];
  const end = rawIndices[normStart + normLen - 1] + 1;
  return { start, end, lcsCoverage };
}

/** 语义匹配用归一化：剥 markdown/空白/中英文标点并转小写，削弱改写与标点差异 */
export function normalizeForCitationMatch(text: string): string {
  return normalizeWithIndexMap(text)
    .normalized.toLowerCase()
    .replace(/[，。；：、！？,.;:!?（）「」『』“”"'《》〈〉【】…—\-·]/g, '');
}

/** 朴素二元组 Dice（不含包含判定）：衡量两边整体重合度 */
function diceBigramCore(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const gram = a.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const gram = b.slice(i, i + 2);
    const c = counts.get(gram) ?? 0;
    if (c > 0) {
      overlap++;
      counts.set(gram, c - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

/**
 * 字符二元组 Dice 相似度（含"一方完整包含另一方即满分"）：
 * 用于摘录↔回答句配对 —— 摘录本身就该是回答句的子串。
 * 单字符先判相等再判包含，避免 `」` 被任何含引号的摘录判成 1 分。
 */
export function diceBigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  if (a.includes(b) || b.includes(a)) return 1;
  return diceBigramCore(a, b);
}

/**
 * 语义兜底最低相似度：与 LCS 覆盖率门槛（0.6）保持同一严格度。
 * 实测：模型复述/合并句对原文句通常 ≥0.65，而清单“半截域名”类错误对齐
 * 约 0.5、含无关词的弱句约 0.58 —— 0.6 既能兜住改写句，又不会乱高亮。
 */
const MIN_SEMANTIC_ALIGN_SIMILARITY = 0.6;
/** 相邻短结构行（标题/表头）合并上限：让“第一章 + 1.1 节”这类标题坐标完整 */
const MAX_MERGED_FRAGMENT_CHARS = 20;
const MAX_MERGED_SEGMENT_CHARS = 40;

interface SourceSegment {
  start: number;
  end: number;
  /** normalizeForCitationMatch 后的文本（空串已过滤） */
  normalized: string;
  endsSentence: boolean;
}

/**
 * 把 chunk 原文切成“可整段高亮的候选句”：
 * - 边界：句末标点 `。！？!?`（含边界）或换行；
 * - 相邻的无句末标点短行（如章节标题、表头）合并成一个候选段，
 *   避免角标指向“第一章 1.1 节”时只能命中半截标题。
 */
function buildSourceSegments(chunk: string): SourceSegment[] {
  const raw: SourceSegment[] = [];
  const pushRaw = (start: number, end: number): void => {
    let a = start;
    let b = end;
    while (a < b && /\s/.test(chunk[a])) a++;
    while (b > a && /\s/.test(chunk[b - 1])) b--;
    if (b <= a) return;
    const text = chunk.slice(a, b);
    const normalized = normalizeForCitationMatch(text);
    if (!normalized) return;
    raw.push({
      start: a,
      end: b,
      normalized,
      endsSentence: /[。！？!?]$/.test(text),
    });
  };
  let segmentStart = 0;
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (/[。！？!?]/.test(ch)) {
      pushRaw(segmentStart, i + 1);
      segmentStart = i + 1;
    } else if (ch === '\n') {
      pushRaw(segmentStart, i);
      segmentStart = i + 1;
    }
  }
  pushRaw(segmentStart, chunk.length);

  const merged: SourceSegment[] = [];
  for (const seg of raw) {
    const last = merged[merged.length - 1];
    if (
      last &&
      !last.endsSentence &&
      !seg.endsSentence &&
      last.normalized.length <= MAX_MERGED_FRAGMENT_CHARS &&
      seg.normalized.length <= MAX_MERGED_FRAGMENT_CHARS &&
      last.normalized.length + seg.normalized.length <= MAX_MERGED_SEGMENT_CHARS
    ) {
      last.end = seg.end;
      last.normalized += seg.normalized;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/**
 * 改写句的语义兜底对齐：回答角标句不逐字出现在原文时（模型复述/概括、
 * 来源说明行、多句合并），在 chunk 内选最相似的整句/整组标题作为高亮 span。
 * 返回的区间直接是原文整句（不是 LCS 残片），保证前端高亮的是可读原句。
 */
export function alignSentenceToChunkSemantic(
  sentence: string,
  chunk: string,
): { start: number; end: number; similarity: number } | null {
  const sentenceNorm = normalizeForCitationMatch(sentence);
  if (sentenceNorm.length < MIN_QUOTE_CHARS) return null;
  const segments = buildSourceSegments(chunk);
  let best: { start: number; end: number; similarity: number; len: number } | null =
    null;
  for (const seg of segments) {
    if (seg.normalized.length < MIN_QUOTE_CHARS) continue;
    // 用朴素 Dice 衡量整体重合，不用"包含即满分"：否则回答句顺口提到某个
    // 章节标题时，短标题会被判 1 分而盖过真正对应的正文原句。
    const similarity = diceBigramCore(sentenceNorm, seg.normalized);
    if (similarity < MIN_SEMANTIC_ALIGN_SIMILARITY) continue;
    if (
      !best ||
      similarity > best.similarity ||
      (similarity === best.similarity && seg.normalized.length > best.len)
    ) {
      best = {
        start: seg.start,
        end: seg.end,
        similarity,
        len: seg.normalized.length,
      };
    }
  }
  if (best) {
    return { start: best.start, end: best.end, similarity: best.similarity };
  }
  // 二次兜底：来源说明行会整段引用章节标题（如「来源：…第一章 1.1 节」），
  // 说明文字把整体 Dice 稀释到门槛以下，但标题原句确实完整出现在句中。
  // 仅在正文句整体相似度都不达标时启用，且取最长的完整包含段。
  let contained: { start: number; end: number; len: number } | null = null;
  for (const seg of segments) {
    if (seg.normalized.length < MIN_QUOTE_CHARS) continue;
    if (!sentenceNorm.includes(seg.normalized)) continue;
    if (!contained || seg.normalized.length > contained.len) {
      contained = {
        start: seg.start,
        end: seg.end,
        len: seg.normalized.length,
      };
    }
  }
  return contained
    ? { start: contained.start, end: contained.end, similarity: 1 }
    : null;
}

/**
 * 为单个引用编号产出全部已验证 span（按 occurrence 升序，失配的出现不产出）。
 * 三档对齐（优先级从高到低）：
 *   1. 逐字命中：整句归一化后是 chunk 子串 → 精确取该句；
 *   2. 改写语义：整句最相似的原文整句/整组标题（≥0.6），让复述/合并句
 *      也高亮完整原句，而不是被截成半截 LCS 片段；
 *   3. 高覆盖 LCS：语义不足但最长公共子串覆盖率 ≥0.6 时，保留原片段对齐。
 *
 * @param slices extractAnswerCitationSlices 的结果（调用方按回答复用一次）
 * @param ref 引用编号
 * @param chunk 该引用对应的 chunk 原文（与 citation.content 同一字符串）
 */
export function buildCitationSpans(
  slices: AnswerCitationSlice[],
  ref: number,
  chunk: string,
): CitationSpan[] {
  const spans: CitationSpan[] = [];
  for (const slice of slices) {
    if (slice.ref !== ref) continue;
    const aligned = alignSentenceToChunkWithCover(slice.sentence, chunk);
    if (aligned && aligned.lcsCoverage >= 1) {
      spans.push({
        occurrence: slice.occurrence,
        quote: chunk.slice(aligned.start, aligned.end),
        start: aligned.start,
        end: aligned.end,
      });
      continue;
    }
    const semantic = alignSentenceToChunkSemantic(slice.sentence, chunk);
    if (semantic) {
      spans.push({
        occurrence: slice.occurrence,
        quote: chunk.slice(semantic.start, semantic.end),
        start: semantic.start,
        end: semantic.end,
      });
      continue;
    }
    if (aligned && aligned.lcsCoverage >= ALIGN_COVER_RATIO) {
      spans.push({
        occurrence: slice.occurrence,
        quote: chunk.slice(aligned.start, aligned.end),
        start: aligned.start,
        end: aligned.end,
      });
    }
  }
  return spans;
}
