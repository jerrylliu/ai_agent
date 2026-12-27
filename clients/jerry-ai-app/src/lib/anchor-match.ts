/**
 * 引用锚点匹配（RAG 可验证生成 —— 引用定位闭环）
 *
 * 职责：给定文档中各文本块的纯文本与一段引用锚点，找出锚点落在哪个块。
 * 抽成纯函数的原因：
 *   1. 阶梯缩短重试是多分支逻辑，需要单测保护（避免后续调整档位时静默回归）
 *   2. 与 Tiptap 编辑器解耦，调用方只需负责"取出文本块 + 定位 DOM"
 */

/**
 * 锚点匹配长度阶梯：优先用长串精确匹配，失配时逐档缩短重试以提升容错。
 *
 * 为什么需要阶梯：PDF/Word 解析入库的文本与编辑器渲染文本常有细微差异
 * （表格被拍平、页眉页脚被剔除、多余空行被清理）。差异点若落在锚点靠后位置，
 * 长串必然失配，缩短匹配串后仍有机会命中；若差异落在最前面则任何档位都救不了，
 * 此时由调用方降级为普通打开并给出提示。
 */
export const ANCHOR_MATCH_LENGTHS = [60, 40, 25];

/**
 * 滑窗回退参数：前缀阶梯全部失配后，用 40 字窗口按步长 20 滑过锚点全文重试。
 *
 * 为什么需要滑窗（前缀阶梯救不了的两类真实场景）：
 *   1. 锚点前缀跨块：引用片段（检索 chunk）常从标题/短段落附近开始，
 *      其前 60/40/25 字的连续串在编辑器里横跨两个文本块（标题一块、正文一块），
 *      `block.includes(prefix)` 逐块查永远失配——差异不在"锚点尾部"而在"分块边界"，
 *      缩短前缀无济于事（25 字仍可能跨块）。
 *   2. 锚点头部脏字符：chunk 文本带入库管线特有的开头（页码残留、编号符号），
 *      编辑器渲染文本没有这些字符——首字符起就不同，任何长度的前缀都必失配，
 *      但锚点中后段的窗口仍能整段落在某个块内命中。
 * 滑窗命中定位到的是"锚点中部某段"所在的块，与首块命中定位效果一致（同一段落附近）。
 */
export const ANCHOR_WINDOW_LENGTH = 40;
export const ANCHOR_WINDOW_STEP = 20;

/** 未命中的返回值 */
export const ANCHOR_NOT_FOUND = -1;

/**
 * 去除空白字符、HTML 标签与 markdown 语法噪声，用于消除两侧文本形态差异带来的匹配失配。
 *
 * 为什么不只去空白：入库 chunk 可能是 markdown 源码（`| 表格 |`、`# 标题`、
 * `**加粗**`）甚至原始 HTML（`<table><tr><td>层级</td>...`，历史脏数据/AI 生成
 * 未解析的表格源码），而编辑器渲染后的 textContent 没有这些符号——逐字比对必然
 * 失配，表现为"高亮位置完全不相干"或永远匹配不到。
 * 必须先剥整段 HTML 标签再剥 markdown 符号：若只删 `<>`，标签名（table/td 等）
 * 会残留成 "tabletrtd层级..." 的字母噪声，照样失配。
 * 归一化对锚点与文档块**两侧对称**应用，不会产生单侧失衡。
 */
export function normalizeAnchorText(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/[|>#*`~[\]()!_-]/g, '')
    .replace(/\s+/g, '');
}

/**
 * 归一化文本并保留"归一化字符下标 → 原文下标"映射（与 normalizeAnchorText
 * 同口径；服务端 fundamentals/citation-align.ts 有对称实现，两边必须同步，
 * 否则服务端产出的偏移坐标在前端换算会错位）。
 *
 * 用途：引用定位升级到**字符区间高亮**后，需要在"归一化文本"上匹配服务端
 * 验证过的原文片段，再把命中区间换算回块原始文本偏移，进而映射为 ProseMirror
 * 文档位置（Decoration.inline 只能按文档位置打标）。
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
    if (/[|>#*`~[\]()!_-]/.test(ch)) continue;
    if (/\s/.test(ch)) continue;
    normalized += ch;
    rawIndices.push(i);
  }
  return { normalized, rawIndices };
}

/**
 * 搜索兜底用归一化：在 normalizeAnchorText 基础上进一步剥离标点、引号与括号。
 *
 * 为什么需要比 normalizeAnchorText 更激进：模型回答里的复述句/来源说明常把
 * `1.1 部门使命与职责边界` 写成 `1.1 节「部门使命与职责边界」`，或把引号、
 * 书名号、冒号换一种写法；块级 chunk 匹配要求更严格（避免误命中），但在
 * chunk 已失配后的编辑器兜底搜索中，这些差异不应成为定位障碍。
 * 注意：该口径只用于兜底搜索，不改变已验证 span/chunk 的原有精确匹配口径。
 */
const SEARCH_NOISE_CHAR_RE =
  /[\s|>#*`~[\]()!_{}\-_，。；：、！？,.;:!?「」『』“”"'‘’《》〈〉【】（）…—·/\\+=]/;

export function normalizeSearchText(text: string): string {
  return normalizeSearchWithIndexMap(text).normalized;
}

/**
 * 与 normalizeSearchText 同口径并保留"归一化字符下标 → 原文下标"映射，
 * 用于兜底搜索命中后换算回块内原始偏移并做行内高亮。
 */
export function normalizeSearchWithIndexMap(text: string): {
  normalized: string;
  rawIndices: number[];
} {
  const skipped = new Uint8Array(text.length);
  const tagRe = /<[^>]*>/g;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(text)) !== null) {
    for (let i = tagMatch.index; i < tagMatch.index + tagMatch[0].length; i++) {
      skipped[i] = 1;
    }
  }
  let normalized = '';
  const rawIndices: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (skipped[i]) continue;
    const ch = text[i];
    if (SEARCH_NOISE_CHAR_RE.test(ch)) continue;
    normalized += ch.toLowerCase();
    rawIndices.push(i);
  }
  return { normalized, rawIndices };
}

/**
 * 章节标题归一化：在搜索口径上再把"节"字去掉。
 *
 * 回答常写 `1.1 节「部门使命与职责边界」`，文档标题是 `1.1 部门使命与职责边界`；
 * 两侧都去掉"节"后就能对齐，同时不影响 `第一章`、`1.1` 等编号信息。
 */
export function normalizeHeadingText(text: string): string {
  return normalizeSearchText(text).replace(/节/g, '');
}

/**
 * 从回答句中提取章节标题候选（归一化后的按钮文本）。
 *
 * 覆盖两类常见写法：
 *   - `第一章「部门定位与组织架构」` / `第一章 部门定位与组织架构`
 *   - `1.1 节「部门使命与职责边界」` / `1.1 部门使命与职责边界`
 * 每处同时产出"带编号完整标题"和"纯标题"两个候选，完整标题优先（更精确），
 * 纯标题用于文档标题未写编号的兜底。
 */
export function extractSectionHeadingCandidates(sentence: string): string[] {
  const candidates: string[] = [];
  const push = (raw: string): void => {
    const normalized = normalizeHeadingText(raw);
    if (normalized.length >= 4) candidates.push(normalized);
  };

  // 章节级：第一章 / 第二节 / 第三篇 / 第四部分
  const chapterRe =
    /第[一二三四五六七八九十百千零〇\d]+[章节篇部分]\s*[「『“"'《]?([^」』”"'》\n，。；：,.;:]{2,50})[」』”"'》]?/g;
  for (const match of sentence.matchAll(chapterRe)) {
    push(match[0]);
    if (match[1]) push(match[1]);
  }

  // 编号级：1.1 / 2.1.3，可选"节"字与引号
  const numberedRe =
    /(\d+(?:\.\d+){1,4})\s*节?\s*[「『“"'《]?([^」』”"'》\n，。；：,.;:]{2,50})[」』”"'》]?/g;
  for (const match of sentence.matchAll(numberedRe)) {
    push(match[0]);
    if (match[2]) push(match[2]);
  }

  return [...new Set(candidates)];
}

/**
 * 判断回答句是否是"来源说明/出处元数据"而非知识论断。
 *
 * 这类句子（如"来源：以上内容均出自《XX手册》第一章 1.1 节"）没有对应的原文
 * 论断句，合理定位目标是章节标题或文档本身，不能按普通句子做语义对齐。
 */
export function isSourceMetadataSentence(sentence: string): boolean {
  const compact = sentence.replace(/[*_`#>\s]/g, '');
  if (/(?:来源|出处|参考资料|参考来源)[:：]/.test(compact)) return true;
  return /(?:以上|上述|本回答|本文|本节|该节).{0,16}(?:内容)?(?:均|都)?(?:出自|来源于|引自|参考)/.test(
    compact,
  );
}

/**
 * 字符二元组 Dice 相似度（标点无关搜索口径）。
 *
 * 用于 chunk 失配后的编辑器兜底搜索：回答句是复述/改写时，整句不会逐字出现，
 * 但共享的实词二元组仍能给出可区分的相似度。长度不足 8 的短串直接返回 0，
 * 避免短标题/单字把无关段落顶成最高分。
 */
export function searchBigramDice(a: string, b: string): number {
  const x = normalizeSearchText(a);
  const y = normalizeSearchText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < SENTENCE_CANDIDATE_MIN_CHARS || y.length < SENTENCE_CANDIDATE_MIN_CHARS) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const gram = x.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const gram = y.slice(i, i + 2);
    const count = counts.get(gram) ?? 0;
    if (count > 0) {
      overlap += 1;
      counts.set(gram, count - 1);
    }
  }
  return (2 * overlap) / (x.length - 1 + (y.length - 1));
}

/**
 * 查找 needle 在 haystack 中的全部出现起点（非重叠）。
 * 用于片段在同一 chunk 内多次出现时，按"服务端坐标换算的期望位置"就近消歧。
 */
export function findAllOccurrences(haystack: string, needle: string): number[] {
  const result: number[] = [];
  if (!needle) return result;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    result.push(idx);
    from = idx + needle.length;
  }
  return result;
}

/**
 * 按长度阶梯查找锚点所在的文本块下标。
 *
 * @param blockTexts 文档中各文本块的纯文本，**必须已归一化**（见 normalizeAnchorText）；
 *                   数组顺序即块在文档中的顺序，返回的下标可直接用于定位 DOM
 * @param anchor 原始锚点文本（内部会归一化，调用方无需预处理）
 * @returns 命中的块下标；全部档位失配或锚点为空时返回 ANCHOR_NOT_FOUND
 */
export function findAnchorBlockIndex(blockTexts: string[], anchor: string): number {
  const fullTarget = normalizeAnchorText(anchor);
  if (!fullTarget) return ANCHOR_NOT_FOUND;

  // 已尝试过的匹配串集合：前缀阶梯与滑窗可能产出相同串（如首窗 = 40 字前缀），
  // 去重避免对同一匹配串重复扫描全部文本块
  const tried = new Set<string>();

  // ---- 第一档：前缀阶梯（锚点开头连续串，长→短） ----
  const prefixLengths = [
    ...new Set(ANCHOR_MATCH_LENGTHS.map((len) => Math.min(len, fullTarget.length))),
  ];
  for (const len of prefixLengths) {
    const target = fullTarget.slice(0, len);
    tried.add(target);
    const index = blockTexts.findIndex((text) => text.includes(target));
    // 长档命中即返回，保证定位到的是最精确的匹配
    if (index >= 0) return index;
  }

  // ---- 第二档：滑窗回退（40 字窗口步进 20，滑过锚点全文） ----
  // 仅当锚点比窗口长时才有增量价值（更短时第一档已试过全文前缀，滑窗只会重复）
  if (fullTarget.length > ANCHOR_WINDOW_LENGTH) {
    for (let start = 0; start < fullTarget.length; start += ANCHOR_WINDOW_STEP) {
      // 尾部残窗允许不足 40 字（此前 start+40<=len 的条件会把尾部窗口整体排除，
      // 差异落在锚点中后段且锚点偏短时无窗可救）；但残窗短于最短前缀档（25 字）
      // 时放弃——过短的匹配串误命中风险高于定位价值
      const window = fullTarget.slice(start, start + ANCHOR_WINDOW_LENGTH);
      const minLen = ANCHOR_MATCH_LENGTHS[ANCHOR_MATCH_LENGTHS.length - 1];
      if (window.length < minLen) continue;
      if (tried.has(window)) continue;
      tried.add(window);
      const index = blockTexts.findIndex((text) => text.includes(window));
      // 取首个命中窗（锚点中最早出现、且能整段落在块内的片段）
      if (index >= 0) return index;
    }
  }

  return ANCHOR_NOT_FOUND;
}

/**
 * 在一段**已归一化**的连续文本中查找锚点首次出现的位置（前缀阶梯 + 滑窗，
 * 与 findAnchorBlockIndex 同一套容错策略，仅返回值从块下标改为字符偏移）。
 *
 * 为什么存在：表格类引用的定位。编辑器把表格拆成逐格文本块（每格一个块），
 * 而检索 chunk 的锚点是 CSV 整行文本（"日期,产品,金额"）——任何单格都装不下
 * 整行，逐块 includes 必失配。调用方把表格按 contentText 同口径拼成"行序贯
 * 连续文本"（行内格用 ',' 连接、行间直连，两侧都归一化）后，用本函数在拼接
 * 串上匹配，命中偏移再换算回行号定位滚动。
 *
 * @param joined 已归一化的连续文本（调用方负责归一化，本函数不再处理）
 * @param anchor 原始锚点文本（内部归一化）
 * @returns 命中起始字符偏移；全部档位失配或锚点为空时返回 ANCHOR_NOT_FOUND
 */
export function findAnchorOffsetInText(joined: string, anchor: string): number {
  const fullTarget = normalizeAnchorText(anchor);
  if (!fullTarget) return ANCHOR_NOT_FOUND;

  // 第一档：前缀阶梯（与 findAnchorBlockIndex 同档位，定位最精确）
  const prefixLengths = [
    ...new Set(ANCHOR_MATCH_LENGTHS.map((len) => Math.min(len, fullTarget.length))),
  ];
  for (const len of prefixLengths) {
    const index = joined.indexOf(fullTarget.slice(0, len));
    if (index >= 0) return index;
  }

  // 第二档：滑窗回退（仅当锚点比窗口长时才有增量价值；尾部残窗处理同上）
  if (fullTarget.length > ANCHOR_WINDOW_LENGTH) {
    for (let start = 0; start < fullTarget.length; start += ANCHOR_WINDOW_STEP) {
      const window = fullTarget.slice(start, start + ANCHOR_WINDOW_LENGTH);
      const minLen = ANCHOR_MATCH_LENGTHS[ANCHOR_MATCH_LENGTHS.length - 1];
      if (window.length < minLen) continue;
      const index = joined.indexOf(window);
      if (index >= 0) return index;
    }
  }

  return ANCHOR_NOT_FOUND;
}

// ==================== chunk 级块区间匹配 ====================

/**
 * 锚点尾部后缀阶梯：起点确定后，用锚点末尾连续串定位终点。
 * 后缀比前缀更需要短档兜底——chunk 尾部与文档差异（截断、编号残留）比头部更常见。
 */
export const ANCHOR_SUFFIX_LENGTHS = [40, 25, 15, 8];

/** 命中的块下标区间（闭区间，first/last 均为 entryTexts 的下标） */
export interface AnchorBlockRange {
  first: number;
  last: number;
}

/**
 * 在按文档顺序排列的**已归一化**块文本序列中，找出锚点（chunk 全文）覆盖的块区间。
 *
 * 与 findAnchorBlockIndex（单块定位）的区别：本函数服务于"引用定位到完整 chunk"——
 * chunk（父块全文）常横跨多个编辑器块（标题 + 段落 + 表格），只高亮首块会漏掉
 * 用户直觉上属于"这一段"的其余内容。算法：
 *   1. 各块文本按序直连拼接为连续文本（两侧已归一化，空白差异不影响）；
 *   2. findAnchorOffsetInText 定位起点（前缀阶梯 + 滑窗）；
 *   3. 锚点尾部后缀阶梯定位终点（chunk 尾部与文档差异比头部常见，档位更短）；
 *   4. [起点, 终点) 字符区间与哪些块有交集 → 块下标区间。
 *
 * 表格的参与方式由调用方决定：把表格按行拼接为单个 entry（行内格 ',' 连接、
 * 行间直连）即可让整个表格作为一个块参与区间，命中时整表高亮。
 *
 * @param entryTexts 文档各块的归一化文本，按文档顺序排列
 * @param anchor 原始锚点文本（chunk 全文或长 snippet，内部归一化）
 * @returns 命中的块下标区间；锚点为空或全部档位失配时返回 null
 */
export function findAnchorBlockRange(
  entryTexts: string[],
  anchor: string,
): AnchorBlockRange | null {
  const fullTarget = normalizeAnchorText(anchor);
  if (!fullTarget || entryTexts.length === 0) return null;

  const joined = entryTexts.join('');
  const start = findAnchorOffsetInText(joined, anchor);
  if (start < 0) return null;

  // 终点：锚点尾部后缀阶梯（长→短），要求命中位置在起点之后（同一次命中区间内）
  let end = -1;
  for (const len of ANCHOR_SUFFIX_LENGTHS) {
    if (len > fullTarget.length) continue;
    const idx = joined.indexOf(fullTarget.slice(fullTarget.length - len), start);
    if (idx >= 0) {
      end = idx + len;
      break;
    }
  }
  // 后缀全部失配（chunk 尾部与文档差异大）→ 保守回退：起点 + 一个窗口，
  // 只覆盖首窗所在块附近，避免把无关块拉进高亮范围
  if (end <= start) {
    end = Math.min(start + ANCHOR_WINDOW_LENGTH, joined.length);
  }

  // 字符区间 → 块下标区间：与 [start, end) 有交集的块全部纳入
  let first = -1;
  let last = -1;
  let offset = 0;
  for (let i = 0; i < entryTexts.length; i++) {
    const entryStart = offset;
    const entryEnd = offset + entryTexts[i].length;
    offset = entryEnd;
    // 零长度块（理论不出现，防御）与起点前的块不参与
    if (entryEnd <= start) continue;
    if (entryStart >= end) break;
    if (first < 0) first = i;
    last = i;
  }
  if (first < 0 || last < first) return null;
  return { first, last };
}

// ==================== 句子级锚点匹配 ====================

/** 句子候选最小归一化长度：低于此值的候选误命中风险大于定位价值 */
export const SENTENCE_CANDIDATE_MIN_CHARS = 8;

/**
 * 从引用句子构建锚点候选序列（句子级引用定位的匹配输入）。
 *
 * 为什么不直接用整句：回答常是"模型改写 + 原文直引"的混合表述——整句的
 * 头部可能含模型自己的措辞（前缀阶梯逐字匹配失败），但句中引号包裹的片段
 * 是从原文摘出的逐字内容，命中率远高于整句。候选顺序：
 *   1. 引号片段（"…" / "…" / 「…」，各 ≥6 原始字符），长的在前——越长约精确；
 *   2. 整句兜底（复述型回答的句子可能整句逐字命中）。
 * 全部候选归一化去重；归一化后短于 SENTENCE_CANDIDATE_MIN_CHARS 的丢弃。
 *
 * 注意：只对**句子提示**扩展引号片段——chunk 全文本身是逐字原文，对其提取
 * 片段反而会把本该"完整范围高亮"的 chunk 缩窄成片段（回归），调用方需区分。
 */
export function buildSentenceCandidates(sentence: string): string[] {
  const candidates: string[] = [];
  // 用码点转义书写弯引号，避免源码编码环节把 “ ” 静默降级成直引号（曾因此失效）
  const quotePatterns = [
    /["\u201c\u201d]([^"\u201c\u201d]{6,})["\u201c\u201d]/g,
    /「([^」]{6,})」/g,
  ];
  for (const pattern of quotePatterns) {
    for (const match of sentence.matchAll(pattern)) {
      const normalized = normalizeAnchorText(match[1]);
      if (normalized.length >= SENTENCE_CANDIDATE_MIN_CHARS) {
        candidates.push(normalized);
      }
    }
  }
  // 长片段优先（更精确）；同串去重
  candidates.sort((a, b) => b.length - a.length);
  const full = normalizeAnchorText(sentence);
  if (full.length >= SENTENCE_CANDIDATE_MIN_CHARS) {
    candidates.push(full);
  }
  return [...new Set(candidates)];
}
