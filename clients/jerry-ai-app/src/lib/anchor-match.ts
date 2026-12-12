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
 * 去除全部空白字符，用于消除换行/空格差异带来的匹配噪声。
 * 调用方取出文本块后应先经此归一化，再传入 findAnchorBlockIndex。
 */
export function normalizeAnchorText(text: string): string {
  return text.replace(/\s+/g, '');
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
    for (let start = 0; start + ANCHOR_WINDOW_LENGTH <= fullTarget.length; start += ANCHOR_WINDOW_STEP) {
      const window = fullTarget.slice(start, start + ANCHOR_WINDOW_LENGTH);
      if (tried.has(window)) continue;
      tried.add(window);
      const index = blockTexts.findIndex((text) => text.includes(window));
      // 取首个命中窗（锚点中最早出现、且能整段落在块内的片段）
      if (index >= 0) return index;
    }
  }

  return ANCHOR_NOT_FOUND;
}
