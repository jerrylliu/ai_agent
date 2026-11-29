/**
 * 文档正文边界与整理（延迟落盘路径专用）
 *
 * 背景：模型调用 generate_document 时通常只给 title + format，正文取本轮回复
 * （fcFullResponse）。这条回复同时承载两种语义：
 *   1) 给用户看的聊天内容（含服务端注入的 ```echarts / ```mermaid 资产块、
 *      generate_image 产出的图片 Markdown）；
 *   2) 要写进文件的文档正文。
 * 两者共用一条字符串时，只能"猜"哪段该进文档：早期按语法一刀切（删除所有
 * 独立成行的图片）导致 2026-11-19 PDF 混入春天图与图表 JSON；随后收紧为按 URL
 * 剔除系统资产，又仍属于启发式（名单维护、URL 被改写即失效）。
 *
 * 根治方式：由模型显式声明边界——文档正文包裹在
 *   <!--doc-body-->
 *   ...正文...
 *   <!--/doc-body-->
 * 两行标记之间；标记之外是聊天说明，天然不会进入文件。本模块负责：
 *   - extractDocumentBody：从回复中取出标记区间（跳过代码围栏，避免示例误判）；
 *   - buildDocumentBody：未使用标记时的兜底整理（剥离系统资产图片/围栏块），
 *     同时把标记行本身也剔除，保证任何情况下落盘正文都不含标记。
 *
 * 单独成模块的原因：prompt.ts 依赖过重（LangChain / Puppeteer 等），纯函数抽出来
 * 才能在不加载整条链路的前提下做单测（与 prompt-message-cleaner / dsml-tool-call 同模式）。
 */

// ==================== 文档正文标记 ====================

/** 文档正文起始标记（必须独占一行） */
export const DOC_BODY_BEGIN = '<!--doc-body-->';
/** 文档正文结束标记（必须独占一行） */
export const DOC_BODY_END = '<!--/doc-body-->';

/** 独立成行的图片 Markdown：`![alt](url)`（前后可有空白） */
const STANDALONE_IMAGE_LINE_RE = /^!\[[^\]]*\]\((\S+)\)\s*$/;
/** 图表 / 思维导图围栏块（服务端注入的资产，整体删除） */
const ASSET_FENCE_RE = /```(?:echarts|mermaid)\n[\s\S]*?\n```/g;

/** 是否为文档正文标记行（容忍前后空白） */
function isDocBodyMarkerLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === DOC_BODY_BEGIN || trimmed === DOC_BODY_END;
}

/**
 * 从回复正文中提取显式标注的文档正文
 *
 * 规则：
 *   - 标记必须独占一行（容忍前后空白）；
 *   - 代码围栏（```）内部的标记视为示例，不参与提取；
 *   - 允许出现多组标记，按出现顺序拼接（块间空行分隔）；
 *   - 只有开标记没有闭标记时，取到文本末尾（模型截断的容忍处理）。
 *
 * @param text 本轮最终回复正文
 * @returns 标记内的正文；没有任何标记或标记内为空时返回 null（调用方走兜底）
 */
export function extractDocumentBody(text: string): string | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let inFence = false;
  let collecting = false;
  let found = false;
  let current: string[] = [];

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inFence = !inFence;
    }
    if (!inFence) {
      if (!collecting && line.trim() === DOC_BODY_BEGIN) {
        collecting = true;
        found = true;
        current = [];
        continue;
      }
      if (collecting && line.trim() === DOC_BODY_END) {
        collecting = false;
        blocks.push(current.join('\n'));
        continue;
      }
    }
    if (collecting) current.push(line);
  }
  // 未闭合的最后一个块：按"写到结尾"处理，不丢内容
  if (collecting) blocks.push(current.join('\n'));
  if (!found) return null;
  const body = blocks
    .map((b) => b.trim())
    .filter(Boolean)
    .join('\n\n');
  return body || null;
}

/**
 * 判断某一行是否是"系统资产图片"（URL 命中服务端注入的图片集合）
 * 只做判定不做删除，便于单测覆盖边界
 */
export function isSystemAssetImageLine(
  line: string,
  systemImageUrls: ReadonlySet<string>,
): boolean {
  const match = STANDALONE_IMAGE_LINE_RE.exec(line.trim());
  if (!match) return false;
  return systemImageUrls.has(match[1]);
}

/**
 * 把回复正文整理为可落盘的文档正文（兜底路径 / 标记区间二次清洗共用）
 *
 * 处理规则：
 *   - 删除文档正文标记行（防止标记写进文件）；
 *   - 删除 ```echarts / ```mermaid 围栏块（服务端注入的交互资产）；
 *   - 删除 URL 命中 systemImageUrls 的独立图片行（generate_image 产物）；
 *   - 其余内容原样保留（含用户要求的图片、图注、正文）；
 *   - 连续 3 个以上换行折叠为 2 个（删除资产块后留下的空段），首尾去空白。
 *
 * @param fullResponse 本轮最终回复正文（或已提取的标记区间）
 * @param systemImageUrls 服务端注入/工具产出的图片 URL 集合
 * @returns 可直接落盘的文档正文；全部被剥离时返回空字符串（调用方按失败处理）
 */
export function buildDocumentBody(
  fullResponse: string,
  systemImageUrls: ReadonlySet<string>,
): string {
  return fullResponse
    .replace(ASSET_FENCE_RE, '')
    .split('\n')
    .filter(
      (line) =>
        !isDocBodyMarkerLine(line) &&
        !isSystemAssetImageLine(line, systemImageUrls),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
