/**
 * AI 文本关键字高亮
 *
 * 目的：AI 解释/建议往往是整段文字，信息密度低、阅读累。
 * 这里把「路径、文件名、体积数字、风险/操作措辞」切成独立片段交给 UI 着色，
 * 让用户一眼扫到重点，而不是逐字读完整段。
 *
 * 只做展示层切分，不改变原文内容（拼回去与原文完全一致）。
 */

export type HighlightKind =
  | "text"
  | "path"
  | "file"
  | "size"
  | "danger"
  | "safe"
  | "clean"
  | "bracket";

export interface HighlightPart {
  text: string;
  kind: HighlightKind;
}

/** 危险措辞（优先匹配，避免被"可清理"等覆盖） */
const DANGER_WORDS = /请勿删除|不能删除|不可删除|切勿删除|勿删|危险|系统关键/;
/** 保留措辞 */
const SAFE_WORDS = /建议保留|请保留|不要动|无需清理|不必清理/;
/** 可清理措辞 */
const CLEAN_WORDS = /可清理|可安全删除|可以删除|建议清理|可删除|回收站/;
/** 常见文件扩展名 */
const FILE_EXT =
  /\.(?:exe|dll|sys|log|tmp|dat|json|zip|iso|vhdx?|mp4|png|jpe?g|msi|bak|ini|cfg|db|bin)$/i;

/**
 * 组合匹配规则（按优先级排列）：
 * 1. 盘符路径  2. 带扩展名的文件名 / 常见依赖目录  3. 体积数字
 * 4. 危险/保留/可清理措辞  5. 【】包裹的操作指引
 */
function createTokenRegExp(): RegExp {
  return /[A-Za-z]:\\[^\s，。；：、"（）()【】]+|\b[\w.\-]+\.(?:exe|dll|sys|log|tmp|dat|json|zip|iso|vhdx?|mp4|png|jpe?g|msi|bak|ini|cfg|db|bin)\b|\bnode_modules\b|\d+(?:\.\d+)?\s?(?:TB|GB|MB|KB|B)\b|请勿删除|不能删除|不可删除|切勿删除|勿删|危险|系统关键|建议保留|请保留|不要动|无需清理|不必清理|可清理|可安全删除|可以删除|建议清理|可删除|回收站|【[^】]{1,30}】/gi;
}

/** 判定片段类型（顺序即优先级） */
function classify(token: string): HighlightKind {
  if (/^[A-Za-z]:\\/.test(token)) return "path";
  if (FILE_EXT.test(token)) return "file";
  if (/^\d/.test(token)) return "size";
  if (token.startsWith("【")) return "bracket";
  if (DANGER_WORDS.test(token)) return "danger";
  if (SAFE_WORDS.test(token)) return "safe";
  if (CLEAN_WORDS.test(token)) return "clean";
  return "text";
}

/**
 * 把文本切成高亮片段；无关键字时返回单个 text 片段
 */
export function highlightParts(text: string): HighlightPart[] {
  if (!text) return [];
  const parts: HighlightPart[] = [];
  const re = createTokenRegExp();
  let last = 0;
  for (const match of text.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) {
      parts.push({ text: text.slice(last, index), kind: "text" });
    }
    parts.push({ text: match[0], kind: classify(match[0]) });
    last = index + match[0].length;
  }
  if (last < text.length) {
    parts.push({ text: text.slice(last), kind: "text" });
  }
  return parts.length > 0 ? parts : [{ text, kind: "text" }];
}
