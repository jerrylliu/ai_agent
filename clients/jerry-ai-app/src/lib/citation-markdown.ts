/**
 * 聊天引用标注的 markdown 前处理与锚点载荷约定（纯函数，无 React 依赖）
 *
 * 为什么抽到 lib：引用定位闭环的**格式约定**由两侧共用——
 *   - 产生侧（ChatBubble）：把正文里的【文档 X】替换为带出现序号的占位链接
 *     [X](#cite-X-occ)，序号与后端 citation spans 的 occurrence 同源；
 *   - 消费侧（DocumentEditorPage）：解析编辑器窗口收到的锚点载荷（版本化对象：
 *     chunk 全文 + 已验证片段 span（新消息）或句子提示 hint（旧消息兜底））。
 * 纯函数便于单测：同一 refNum 多次出现时的序号分配、句子边界框取、
 * 载荷构建/解析都是分支较多的核心逻辑，必须有测试保护。
 *
 * 定位责任划分（引用契约升级后）：
 *   - 新消息：句子级坐标由**服务端**产出（已验证原文片段 span：quote 是 chunk
 *     子串 + 字符偏移），前端不再"框句子去搜索全文"；
 *   - 旧消息（无 spans）：保留客户端句子提示 hint 作为兼容兜底（非验证）。
 */

import { sanitizeMessageContent } from './utils';

/** 引用标注正则：全角括号可选包裹（模型输出两种形态都存在） */
const CITATION_TEXT_RE = /（?【文档\s*(\d+)】）?/g;

/** 图片引用标注正则（plan 4.5）：与文档标注同一包裹变体；两套编号体系独立 */
const IMAGE_CITATION_TEXT_RE = /（?【图片\s*(\d+)】）?/g;

/** 代码围栏分节：奇数索引为围栏块（引用替换跳过围栏，避免篡改代码示例） */
const CODE_FENCE_SPLIT_RE = /(```[\s\S]*?(?:```|$))/g;

/**
 * 句子边界字符：用于从正文中框出角标所在的句子（中英句读 + 换行）。
 * 不含分号：`补充说明：A；B；C【文档 1】` 里的分号是句内停顿，
 * 当句界会把整句切片缩成最后一个分句，导致句子锚点无法对齐原文。
 */
const SENTENCE_END_RE = /[。！？!?\n]/;

/** 单句锚点上限（原始字符）：无标点的超长"句子"（表格行连读等）截断，防载荷膨胀 */
const SENTENCE_MAX_CHARS = 400;

export interface PreparedChatMarkdown {
  /** 替换后的 markdown：角标变为带出现序号的占位链接 [X](#cite-X-occ) */
  markdown: string;
  /**
   * 句子映射：key = `${refNum}-${occurrence}`（同一 refNum 第 occurrence 次出现），
   * value = 该角标所在的句子（已移除标注本身、折叠空白）。
   * 渲染侧按出现序号查表，把句子作为句子级锚点传给编辑器。
   */
  sentences: Record<string, string>;
}

/**
 * 框出 position 处标注所在的句子：向前/向后扫描到最近的句子边界（含边界字符），
 * 返回时移除标注本身（前后两段拼接，标注及其包裹括号一并消失）。
 */
function extractCitationSentence(
  content: string,
  matchStart: number,
  matchText: string,
): string {
  let start = 0;
  for (let i = matchStart - 1; i >= 0; i--) {
    if (SENTENCE_END_RE.test(content[i])) {
      start = i + 1;
      break;
    }
  }
  const afterMarker = matchStart + matchText.length;
  let end = content.length;
  for (let i = afterMarker; i < content.length; i++) {
    if (SENTENCE_END_RE.test(content[i])) {
      end = i + 1;
      break;
    }
  }
  // 所有标注都不属于原文内容，拼接后统一剔除（否则 normalize 后残留
  // "文档7" 字样；同句多个标注时，其它标注的残留噪声会让整句必然失配）。
  // 图片标注一并剔除（句内残留 "图片2" 同样是噪声）
  const raw =
    content.slice(start, matchStart) + content.slice(afterMarker, end);
  return raw
    .replace(CITATION_TEXT_RE, '')
    .replace(IMAGE_CITATION_TEXT_RE, '')
    .replace(/（\s*）|\(\s*\)/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .trim()
    .slice(0, SENTENCE_MAX_CHARS);
}

/**
 * 引用协议 v2 refId 令牌（模型正文 `[E3]` / `【E3】`，与【文档 N】同号）。
 *
 * 流式 SSE 推送的是模型原文（服务端在流结束后才由 resolveCitations 归一化
 * 落库），因此展示层必须在分节渲染前先把 refId 归一化为【文档 N】，流式
 * 过程中即可渲染可点击角标；后端 cleanText 负责最终校验（编造令牌剔除）。
 */
const REF_ID_TOKEN_RE = /\[E(\d+)\]|【E(\d+)】/gi;

/**
 * 仅对非代码围栏分节归一化 refId 令牌（代码围栏内原样保留），
 * 必须在 CODE_FENCE_SPLIT_RE 分节之前执行，保证后续 cursor/句子切片
 * 与归一化后的文本坐标一致。
 */
function normalizeRefIdTokensInProse(content: string): string {
  return content
    .split(CODE_FENCE_SPLIT_RE)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(
        REF_ID_TOKEN_RE,
        (_match: string, bracket?: string, corner?: string) =>
          `【文档 ${bracket ?? corner}】`,
      );
    })
    .join('');
}

/**
 * 聊天 markdown 前处理：卫生过滤 + 引用标注替换 + 句子提取。
 *
 * 与旧版（只产出 markdown 字符串）的差异：角标占位链接携带**出现序号**
 * （[X](#cite-X-1)、[X](#cite-X-2)……），同一 refNum 的第 n 次出现可对应
 * 各自不同的句子提示——这是"每次点击高亮各自引用的那句话"的前提。
 * 代码围栏内不替换（奇数分节跳过），序号计数也只在非围栏分节推进，
 * 保证序号与渲染出的 chip 一一对应。
 */
export function prepareChatMarkdown(content: string): PreparedChatMarkdown {
  // 卫生过滤后立即归一化 refId 令牌（仅代码围栏外）；后续分节/游标/句子
  // 提取都基于同一份归一化文本，保证角标出现序号与句子切片坐标一致
  const sanitized = normalizeRefIdTokensInProse(
    sanitizeMessageContent(content),
  );
  const parts = sanitized.split(CODE_FENCE_SPLIT_RE);
  const sentences: Record<string, string> = {};
  const occurrence = new Map<number, number>();
  // 图片角标出现序号（plan 4.5）：与文档角标计数器分离（两套编号体系）
  const imageOccurrence = new Map<number, number>();
  // split 出的分节直连还原原文，游标累加即得各分节在 sanitized 中的起点
  let cursor = 0;
  const markdown = parts
    .map((part, i) => {
      const partStart = cursor;
      cursor += part.length;
      if (i % 2 === 1) return part;
      return part
        .replace(
          CITATION_TEXT_RE,
          (match: string, num: string, offset: number) => {
            const refNum = Number(num);
            const occ = (occurrence.get(refNum) ?? 0) + 1;
            occurrence.set(refNum, occ);
            sentences[`${refNum}-${occ}`] = extractCitationSentence(
              sanitized,
              partStart + offset,
              match,
            );
            return `[${num}](#cite-${num}-${occ})`;
          },
        )
        .replace(
          IMAGE_CITATION_TEXT_RE,
          (_match: string, num: string) => {
            // 图片角标（plan 4.5）：链接锚前缀带 img 命名空间，渲染侧据此
            // 区分两类 chip 并按 kind='image' 查找引用条目；无句子提取
            // （图片引用不走句子提示兜底）
            const refNum = Number(num);
            const occ = (imageOccurrence.get(refNum) ?? 0) + 1;
            imageOccurrence.set(refNum, occ);
            return `[图${num}](#cite-img-${num}-${occ})`;
          },
        );
    })
    .join('');
  return { markdown, sentences };
}

/** 已验证片段坐标（服务端 citation.spans 的元素，字段与服务端契约一致） */
export interface CitationAnchorSpan {
  /** 已验证原文片段（chunk 原文的子串） */
  quote: string;
  /** quote 在 chunk 原文中的起始字符偏移（闭） */
  start: number;
  /** quote 在 chunk 原文中的结束字符偏移（开） */
  end: number;
  /**
   * content 所在编辑器块的稳定 ID（plan 5.3，可选）：编辑器定位第 0 级
   * 按此找块（编辑不漂移）；缺失走内容搜索兜底。
   */
  nodeId?: string;
}

/** 锚点载荷 v2 的构建输入（字段皆可选，至少给 chunk 或 imageIndex） */
export interface CitationAnchorInput {
  /** chunk 全文（定位主范围；历史消息退化为 snippet） */
  chunk: string;
  /** 已验证片段（新消息，服务端产出）：优先于 hint */
  span?: CitationAnchorSpan | null;
  /** 句子提示（旧消息兜底，客户端框取，非验证） */
  hint?: string | null;
  /** 图片在文档内的序号（plan 4.5 图片引用定位主键；kind='image' 时有值） */
  imageIndex?: number | null;
  /** 图片上方标题/段落文本（节点查找失败的降级锚点） */
  anchorSectionText?: string | null;
  /** 引用所属文档版本（plan 5.1 版本失效判定；legacy 数据无此值不提示） */
  versionId?: string | null;
}

/** 解析后的锚点载荷（编辑器定位输入） */
export interface ParsedCitationAnchor {
  /** chunk 全文（定位主范围） */
  chunk: string;
  /** 已验证片段坐标；无则为 null */
  span: CitationAnchorSpan | null;
  /** 旧消息句子提示；无则为 null */
  hint: string | null;
  /** 图片在文档内的序号；非图片引用为 null（plan 4.5） */
  imageIndex: number | null;
  /** 图片上方标题/段落文本（降级锚点）；无则为 null */
  anchorSectionText: string | null;
  /** 引用所属文档版本（plan 5.1 版本失效比对）；无则为 null */
  versionId: string | null;
}

/** 载荷格式版本号：对象载荷必须带此字段，防止任意 JSON 被误认作锚点 */
const ANCHOR_PAYLOAD_VERSION = 2;

/** 单个已有字段的截断校验：span 坐标必须是有限非负整数且区间非空；nodeId
 * 存在时必须是字符串（非法即整条 span 拒收——坐标合法性优先，拒收后前端
 * 落到内容搜索兜底，绝不把脏 nodeId 流向找块比较） */
function isFiniteAnchorSpan(value: unknown): value is CitationAnchorSpan {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  const baseOk =
    typeof s.quote === 'string' &&
    s.quote.length > 0 &&
    typeof s.start === 'number' &&
    Number.isInteger(s.start) &&
    s.start >= 0 &&
    typeof s.end === 'number' &&
    Number.isInteger(s.end) &&
    s.end > s.start;
  if (!baseOk) return false;
  // nodeId 存在时必须是字符串（服务端契约；脏值拒收整条 span，走内容搜索兜底）
  if (
    s.nodeId !== undefined &&
    s.nodeId !== null &&
    typeof s.nodeId !== 'string'
  ) {
    return false;
  }
  return true;
}

/**
 * 构建编辑器锚点载荷（ChatBubble 点击角标/查看原文的唯一出口）。
 *
 * 格式约定：
 *   - 图片引用（imageIndex 有值，plan 4.5）：带版本号对象
 *     `{ v: 2, chunk, imageIndex, anchorSectionText? }`——编辑器按图片节点
 *     属性精确定位，anchorSectionText 为节点查不到时的降级锚点；
 *   - 无 span/hint/imageIndex（"查看原文"入口）：直接返回 chunk 纯字符串，载荷最小；
 *   - 否则返回带版本号的对象 `{ v: 2, chunk, span?, hint? }`。
 * 为什么用对象+版本而不是旧的 JSON 数组：数组靠"parse 成功与否"反推语义，
 * 旧消息的 chunk 原文恰好是 JSON 数组字符串时会被误判为组合载荷，导致拿很短的
 * 元素去全文搜索、几乎必然误命中；显式版本字段让解析无歧义。
 * 打包成单串透传：锚点经 URL query / Tauri 命令传递，Rust 侧当不透明字符串，
 * 无需为多字段改命令签名。
 */
export function buildCitationAnchorPayload(input: CitationAnchorInput): string {
  const span = input.span ?? null;
  const hint = input.hint?.trim() || null;
  const imageIndex =
    typeof input.imageIndex === 'number' && input.imageIndex >= 0
      ? input.imageIndex
      : null;
  const anchorSectionText = input.anchorSectionText?.trim() || null;
  if (!span && !hint && imageIndex === null) return input.chunk;
  const payload: Record<string, unknown> = {
    v: ANCHOR_PAYLOAD_VERSION,
    chunk: input.chunk,
  };
  if (span) payload.span = span;
  if (hint) payload.hint = hint;
  if (imageIndex !== null) payload.imageIndex = imageIndex;
  if (anchorSectionText) payload.anchorSectionText = anchorSectionText;
  if (input.versionId) payload.versionId = input.versionId;
  return JSON.stringify(payload);
}

/**
 * 解析编辑器窗口收到的锚点载荷（消费点统一调用）。
 *
 * 兼容策略：
 *   - 版本化对象载荷（新消息/旧消息带句子提示）→ 拆出 chunk / span / hint；
 *   - 其他任意字符串（旧消息纯 chunk 锚点、查看原文入口）→ 整体作为 chunk，
 *     不做句子匹配（chunk 本身是逐字原文，不需要也不应该缩窄范围）。
 * 解析失败（坏 JSON/版本不符）同样按"纯 chunk 串"处理，绝不抛错阻断定位。
 */
export function parseCitationAnchorPayload(raw: string): ParsedCitationAnchor {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as Record<string, unknown>).v === ANCHOR_PAYLOAD_VERSION &&
        typeof (parsed as Record<string, unknown>).chunk === 'string'
      ) {
        const obj = parsed as Record<string, unknown>;
        return {
          chunk: obj.chunk as string,
          span: isFiniteAnchorSpan(obj.span) ? obj.span : null,
          hint:
            typeof obj.hint === 'string' && obj.hint.trim()
              ? obj.hint.trim()
              : null,
          // 图片引用字段（plan 4.5）：非法/缺失一律 null，由编辑器侧降级
          imageIndex:
            typeof obj.imageIndex === 'number' &&
            Number.isInteger(obj.imageIndex) &&
            obj.imageIndex >= 0
              ? obj.imageIndex
              : null,
          anchorSectionText:
            typeof obj.anchorSectionText === 'string' &&
            obj.anchorSectionText.trim()
              ? obj.anchorSectionText.trim()
              : null,
          // 引用所属版本（plan 5.1 版本失效比对；legacy 无此值不提示）
          versionId:
            typeof obj.versionId === 'string' && obj.versionId
              ? obj.versionId
              : null,
        };
      }
    } catch {
      // 非对象载荷（旧消息 chunk 原文恰好以 { 开头），按原始串处理
    }
  }
  return {
    chunk: raw,
    span: null,
    hint: null,
    imageIndex: null,
    anchorSectionText: null,
    versionId: null,
  };
}
