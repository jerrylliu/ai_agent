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
/**
 * 去掉正文首尾的对话式寒暄。
 *
 * 模型常把文档包在闲聊里：「好的，这是为你整理的报告：」…「希望对你有帮助」。
 * 这些句子落进 PDF 会显得不专业。这里只做**保守**剥离：
 * - 仅处理开头连续 ≤3 行、≤40 字、且命中固定开场句式的短句；
 * - 标题行（#）绝不剥离；
 * - 结尾仅剥离明显的客套收尾（"如需调整请告诉我"等）。
 */
function stripConversationalPadding(body: string): string {
  const lines = body.split('\n');
  while (lines.length > 0 && !lines[0].trim()) lines.shift();

  // 仅当整行以冒号收尾时，才认定为"引出正文"的开场白；
  // 避免把"这是第一部分"这类真实正文误删。
  const OPENING_RE =
    /^(好的|好[，,]|以下是|这是|下面是|已为你|为你生成|根据你的要求|按你的要求|内容如下|整理如下)[^。！？!?]{0,30}[：:]$/;
  // 无冒号的纯寒暄短句（"好的""没问题"）也允许剥离
  const GREETING_ONLY_RE = /^(好的|好|嗯嗯|没问题|收到)[，,。!！]?$/;
  let removed = 0;
  while (lines.length > 1 && removed < 3) {
    const first = lines[0].trim();
    if (/^#{1,6}\s/.test(first) || first.length > 40) break;
    if (!OPENING_RE.test(first) && !GREETING_ONLY_RE.test(first)) break;
    lines.shift();
    removed++;
    while (lines.length > 0 && !lines[0].trim()) lines.shift();
  }

  const CLOSING_RE =
    /^(希望(这|以上|本文|这份)|如需(要)?(调整|修改|补充)|如果你?需要|还需要(我)?|请告诉我|有任何(问题|需要))[^。！？!?]{0,40}[。！？!?]?$/;
  while (lines.length > 1) {
    const last = lines[lines.length - 1].trim();
    if (!last || !CLOSING_RE.test(last) || last.length > 60) break;
    lines.pop();
  }

  return lines.join('\n').trim();
}

export function buildDocumentBody(
  fullResponse: string,
  systemImageUrls: ReadonlySet<string>,
): string {
  const stripped = fullResponse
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
  return stripConversationalPadding(stripped);
}

// ==================== 文档交付契约：格式与标题推导 ====================

/** 用户可能明确要求的文档格式（与 generate_document 的 format 对齐） */
export type RequestedDocumentFormat = 'pdf' | 'docx' | 'html' | 'md' | 'xlsx';

/**
 * 从用户原话里推导其想要的文档格式。
 *
 * 背景：请求决策（create:document）只知道"要文档"，不知道格式；
 * 而延迟落盘需要 format 才能登记导出意图。这里做一次确定性的格式识别，
 * 避免把"生成 PDF"又丢回给模型去猜（模型可能根本不调工具）。
 *
 * @param text 用户本轮原话
 * @returns 识别到的格式；未明确要求时默认 docx（可编辑、最不易让用户失望）
 */
export function detectRequestedDocumentFormat(
  text: string,
): RequestedDocumentFormat {
  const t = (text || '').toLowerCase();
  if (/pdf/.test(t)) return 'pdf';
  if (/word|docx|\.doc\b/.test(t)) return 'docx';
  if (/excel|xlsx|\.xls\b|表格文件/.test(t)) return 'xlsx';
  if (/html|网页文件/.test(t)) return 'html';
  if (/\bmd\b|markdown/.test(t)) return 'md';
  return 'docx';
}

/**
 * 从最终回答正文推导文档标题，作为落盘文件名。
 *
 * 优先取正文里的第一个一/二级标题（模型通常会把文档标题写成 `# xxx`）；
 * 其次取第一行可读文本；再退化为用户原话；最后兜底"未命名文档"。
 *
 * @param answer 本轮最终回答正文
 * @param fallbackText 用户原话（回答没有可用标题时使用）
 * @returns 清洗过的标题（截断 40 字，去掉文件名非法字符）
 */
export function extractDocumentTitle(
  answer: string,
  fallbackText: string,
): string {
  const lines = (answer || '').split(/\r?\n/).map((l) => l.trim());

  let title =
    lines
      .find((l) => /^#{1,2}\s+\S/.test(l))
      ?.replace(/^#{1,2}\s+/, '')
      .trim() || '';

  if (!title) {
    const firstLine =
      lines.find(
        (l) =>
          Boolean(l) &&
          !l.startsWith('```') &&
          !isDocBodyMarkerLine(l) &&
          !/^!\[/.test(l),
      ) || '';
    title = firstLine.replace(/^#+\s*/, '').trim();
  }

  if (!title) title = (fallbackText || '').trim();
  if (!title) title = '未命名文档';

  // 去掉 Markdown 修饰符与文件名非法字符，避免落盘/下载异常
  title = title
    .replace(/[*_`>#]/g, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return (title || '未命名文档').slice(0, 40);
}
