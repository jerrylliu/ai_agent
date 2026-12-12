/**
 * fundamentals/output-review.ts
 *
 * AI 输出自检（方案 C：草稿态显示）的审核模块。
 *
 * 职责：流式输出结束后，用一个快速模型把"抑制后的最终回答"审一遍：
 *   - 通过 → 前端把草稿态"转正"（恢复全亮 + ✓ 徽章）；
 *   - 不通过 → 调用方（prompt.ts）让原对话模型重写修正，前端热替换。
 *
 * 设计决策：
 *   1. fail-open：任何异常（无 Key / 超时 / 解析失败 / 模型抛错）一律放行，
 *      绝不阻塞用户——审核是增益项，不是关卡；
 *   2. 走 parseLlmJson（regex 抽 JSON + zod safeParse）而非 withStructuredOutput，
 *      与 judge.ts 同一模式：兼容不支持 function calling 的审核模型；
 *   3. 模型由 config.outputReview.model 指定（'deepseek:xxx' 格式），
 *      复用 model-provider 的 buildModelConfig + createLLM 构建；
 *   4. 审核要点只盯"硬伤"（协议残留/乱码空话/自相矛盾/编造），不审风格与长度，
 *      且 prompt 明确"拿不准就通过"——宁可漏判，不可误杀。
 *
 * 关联：fundamentals/prompt.ts（调用方，重写热替换）、
 *       fundamentals/eval/judge.ts（模型构建与 JSON 解析模式来源）。
 */

import { z } from 'zod';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { logger } from './logger.js';
import { parseLlmJson } from './llm-json-parser.js';
import { config } from './config.js';
import { buildModelConfig, createLLM } from './model-provider.js';

// ==================== Zod Schema ====================

/** 审核裁决（zod 推导，禁止另写 interface） */
export const ReviewVerdictSchema = z.object({
  /** 是否通过（true = 放行给用户） */
  pass: z.boolean().describe('回答是否通过自检'),
  /** 一句话理由（中文），不通过时说明命中的硬伤，通过时留空 */
  reason: z.string().max(500).describe('判定理由，通过时留空'),
});

export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/** reviewFinalAnswer 的返回结构 */
export interface OutputReviewResult {
  pass: boolean;
  reason: string;
  /** 是否真的执行了模型审核（false = 开关关闭或 fail-open 放行） */
  reviewed: boolean;
  /** 本次审核使用的模型 id（审核未执行时缺省） */
  model?: string;
}

// ==================== Prompt ====================

/** 审核 system prompt：角色、判定口径与输出格式（审核四要点在 user prompt 内，便于单测覆盖） */
const REVIEW_SYSTEM_PROMPT = `你是一个 AI 回答质检员。你只检查回答是否存在"硬伤"，不做任何风格、详略、好坏的主观评价。
判定口径：拿不准就通过——宁可漏判，不可误杀；只有确凿命中硬伤才判不通过。
输出要求：只输出一个 JSON 对象，不要输出任何其他文字、注释或 markdown 围栏。格式：
{"pass": true/false, "reason": "一句话中文理由，通过时留空"}`;

/**
 * 构建审核 user prompt（纯函数，便于测试）。
 *
 * 审核四要点（只盯硬伤）：
 *   ① DSML/工具调用协议残留（`<｜｜DSML｜｜`、`<invoke`、`<tool_call>` 等标记）
 *   ② 乱码/空泛到无意义
 *   ③ 自相矛盾
 *   ④ 若提供检索上下文则核查编造（未提供则跳过该要点）
 *
 * @param question 用户原始问题
 * @param answer 待审核的最终回答文本（调用方负责截断）
 * @param contexts 检索上下文（可选；有值时才启用"编造核查"要点）
 */
export function buildReviewPrompt(
  question: string,
  answer: string,
  contexts?: string[],
): string {
  const contextBlock =
    contexts && contexts.length > 0
      ? contexts.map((c, i) => `--- context ${i + 1} ---\n${c}`).join('\n\n')
      : '';
  const contextSection = contextBlock
    ? `【检索上下文】\n${contextBlock}\n\n`
    : '【检索上下文】（未提供，跳过"编造核查"要点）\n\n';

  return `【审核要点】只检查以下四类硬伤，命中任一确凿项才判不通过：
1. 协议残留：回答中残留工具调用/模型协议的原始文本，如 <｜｜DSML｜｜、<invoke、<tool_call>、function_call 等标记，或成对的协议标签结构、裸露的 JSON 工具参数体；
2. 内容无效：回答是乱码、无意义的重复堆砌，或空泛到完全没有回答问题（例如只有"好的，我来帮你"之类没有实质内容的话）；
3. 自相矛盾：同一回答内对同一事实给出互相冲突的结论，且未做任何解释；
4. 编造（仅当上方提供了检索上下文）：回答与上下文内容明确矛盾，或对问题核心事实凭空捏造出上下文中毫无对应的具体数字/名称/结论。
不要审：写作风格、详略长短、排版格式、主观好坏。
${contextSection}【用户问题】
${question}

【待检回答】
${answer}`;
}

/**
 * 构建重写指令（纯函数，output-review-pipeline 重写轮使用）。
 *
 * 把审核 reason + 原问题带给原对话模型，要求输出完整修正后的回答正文，
 * 并明确禁止协议格式文本（重写流同样过 StreamingDsmlSuppressor，双保险）。
 *
 * 实战教训（2026-12-06 "我重新核实一下"事件）：编造类 reason（如"文档 ID
 * 属凭空捏造"）会让重写模型把任务理解成"需要去核实"——但重写轮是纯文字
 * 流、没有工具可用，模型只能输出一句意图声明（30 字空话），二次审核必然
 * 再挂，用户最终拿到比原答案信息量更少的废稿。因此指令必须显式约束：
 *   1. 禁止意图声明/计划式回复——直接给最终正文；
 *   2. 明确"本次没有工具可用"，断绝"去核实"的念想；
 *   3. 提供检索上下文时，教正确做法：细节无依据就省略或明示"资料未提供"。
 *
 * @param reason 审核不通过的理由（命中硬伤说明）
 * @param hasContexts 首次审核是否带了检索上下文（决定是否给出编造细节的处置指引）
 */
export function buildRewriteInstruction(
  reason: string,
  hasContexts = false,
): string {
  return [
    `你上一条回答未通过质量自检，问题：${reason || '存在硬伤'}。`,
    '请立即输出一份完整修正后的回答正文（覆盖原回答的全部要点，直接输出正文内容）。',
    '硬性要求：禁止输出"我将核实/让我重新查一下/以下是修正思路"等意图声明、计划或过程性说明——那也算没有回答问题。你的第一句话就必须是答案正文本身。',
    '硬性要求：本次重写没有任何工具可用，也无法执行新的检索或核实操作——你只能基于已有信息直接作答，不存在"稍后核实"这个选项。',
    ...(hasContexts
      ? [
          '关于凭空细节的处置：如果检索上下文无法支撑某个具体细节（如编号、标题、日期），要么省略该细节，要么明确写"检索资料中未提供该信息"；绝不允许编造，也不允许声称要去核实。',
        ]
      : []),
    '注意：原回答中的图表（```echarts）、思维导图（```mermaid）与工具生成的图片等可视化内容已由系统单独恢复，你只需要输出文字正文，不要重复输出这些代码块或图片 Markdown（<!--doc-body--> 标记内属于文档正文的图片除外）。',
    '注意：如果原回答包含 <!--doc-body--> 与 <!--/doc-body--> 标记，必须原样保留这两个标记，并完整保留标记之间的文档正文（不得改写、不得删除），否则用户要的文件会生成失败。',
    '注意：绝对不要输出任何工具调用/协议格式的文本（如 <｜｜DSML｜｜、<invoke、<tool_call>、<tool_use> 等标记），只输出自然的回答正文。',
  ].join('\n');
}

// ==================== 协议残留判定（资产补执行触发信号） ====================

/**
 * 判断审核 reason 是否属于"工具调用协议残留"类硬伤（纯函数，便于测试）。
 *
 * 背景：主流的 StreamingDsmlSuppressor 只能拦截已知方言；模型写出未知新变体时
 * 协议文本会漏进 answer，对应的工具调用从未真正执行。审核模型能可靠地发现这类
 * 残留（reason 中带 DSML/invoke/parameter 等字样），据此触发"代码补执行工具"
 * 兜底（prompt.ts 传入的 salvageAssets 回调），产出真实资产而非让重写模型
 * 凭空声称"图表已生成"。
 *
 * 匹配刻意宽松（宁误触发不漏触发）：误触发时 parseDSMLToolCalls 解析不出调用、
 * 返回空串，补执行自然跳过，无副作用；漏触发则用户只会看到假文案。
 *
 * @param reason 审核不通过的理由
 */
export function isProtocolResidueReason(reason: string): boolean {
  return /DSML|协议|invoke|tool_call|function_call|parameter/i.test(
    reason || '',
  );
}

/**
 * 判断审核 reason 是否属于"内容无效/空泛"类硬伤（纯函数，二次审核兜底用）。
 *
 * 用途：重写后的文本若反而更空（如重写模型只输出一句"我重新核实一下…"
 * 的意图声明），二次审核会以"内容无效"类 reason 失败——此时重写稿比
 * 原答案信息量更少，管线应回退恢复原答案（原答案虽有硬伤但内容完整，
 * 前端亮"仅供参考"徽章），而不是把 30 字废稿交给用户。
 * 匹配与审核要点第 2 条（内容无效）的关键词对齐。
 */
export function isContentInvalidReason(reason: string): boolean {
  return /内容无效|空泛|乱码|无意义|没有回答|未给出任何实质/.test(
    reason || '',
  );
}

// ==================== 重写轮资产保全 ====================

/**
 * 从原回答中提取需要跨重写轮保留的可视化资产块（纯函数，便于测试）。
 *
 * 为什么由服务端保全而不是指望重写模型复述：
 *   图表（```echarts）/ 思维导图（```mermaid）/ 图片 Markdown 都是工具
 *   （generate_chart / create_mindmap / generate_image）产出或服务端注入的
 *   真实数据，重写模型既不会原样复述大段 JSON，也不允许它篡改数据——
 *   而 content_reset 会把前端已渲染的资产一并清空，必须在重写前原样重发。
 *
 * @param answer 原最终回答文本
 * @returns 按原文顺序拼接的资产块文本（块间空行分隔，末尾带空行），无资产时返回空字符串
 */
export function extractPreservedAssetBlocks(answer: string): string {
  // 代码围栏块：```echarts / ```mermaid 开头，到最近的闭合 ```（非贪婪）；
  // 闭合前换行可选（容忍空内容围栏与同行闭合的畸形块）
  const fenceRe = /```(?:echarts|mermaid)\r?\n[\s\S]*?(?:\r?\n)?```/g;
  // 图片 Markdown：![alt](url)，url 不跨行
  const imageRe = /!\[[^\]\n]*\]\([^)\n]+\)/g;

  const fences: Array<{ start: number; end: number; text: string }> = [];
  for (const m of answer.matchAll(fenceRe)) {
    const start = m.index ?? 0;
    fences.push({ start, end: start + m[0].length, text: m[0] });
  }
  // 图片块按原文位置与围栏块合并排序；落在围栏内部的图片（如 JSON 字符串里
  // 恰好出现 ![x](y) 字样）不重复提取，以围栏块整体保留为准
  const entries: Array<{ start: number; end: number; text: string }> = [
    ...fences,
  ];
  for (const m of answer.matchAll(imageRe)) {
    const start = m.index ?? 0;
    const insideFence = fences.some((f) => start >= f.start && start < f.end);
    if (!insideFence) {
      entries.push({ start, end: start + m[0].length, text: m[0] });
    }
  }
  entries.sort((a, b) => a.start - b.start);
  if (entries.length === 0) return '';
  return entries.map((e) => e.text).join('\n\n') + '\n\n';
}

// ==================== 补执行资产内容级去重 ====================

/**
 * 递归键排序的 canonical JSON 序列化（内部辅助）：同数据但键序/缩进不同的
 * 两个 echarts option 归一化为相同字符串。工具产出与模型复述块的键序可能
 * 不一致，仅 parse+stringify 不足以识别"同数据"。
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/**
 * 收集一段文本内全部资产块的"内容签名"（内部辅助，供去重比对）。
 *
 * 签名口径：
 *   - echarts：JSON.parse 后 canonicalize（键序+空白归一）再 stringify；
 *     解析失败的块退化为 trim 后原文比对；
 *   - mermaid：围栏体 trim 后原文比对；
 *   - 图片：URL（alt 文本可不同，URL 相同即同一张图）。
 */
function collectAssetSignatures(text: string): {
  echartsJson: Set<string>;
  mermaidBodies: Set<string>;
  imageUrls: Set<string>;
} {
  const sigs = {
    echartsJson: new Set<string>(),
    mermaidBodies: new Set<string>(),
    imageUrls: new Set<string>(),
  };
  const fenceRe = /```(echarts|mermaid)\r?\n([\s\S]*?)(?:\r?\n)?```/g;
  for (const m of text.matchAll(fenceRe)) {
    const lang = m[1];
    const body = m[2] ?? '';
    if (lang === 'echarts') {
      try {
        sigs.echartsJson.add(JSON.stringify(canonicalize(JSON.parse(body))));
      } catch {
        sigs.echartsJson.add(body.trim());
      }
    } else {
      sigs.mermaidBodies.add(body.trim());
    }
  }
  const imageRe = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;
  for (const m of text.matchAll(imageRe)) {
    sigs.imageUrls.add(m[1] ?? '');
  }
  return sigs;
}

/**
 * 对补执行产出的资产块做内容级去重（纯函数，便于测试）。
 *
 * 为什么需要：补执行的调用若与主流已执行调用参数措辞不同（精确/语义去重都拦不住），
 * 会再产出一份图表；若原回答文本中恰好有模型复述的同数据 echarts 块
 * （extractPreservedAssetBlocks 已提取保全），前端会看到两份相同的图。
 * 此处按内容签名（归一化 JSON / mermaid 原文 / 图片 URL）剔除与已有资产重复的块，
 * 只保留真正的新增内容。
 *
 * @param existing 已确定的保全资产文本（extract 提取结果 + 之前已并入的补执行块）
 * @param salvaged 本次补执行新产出的资产块文本
 * @returns 剔除重复后的新增块文本（格式与 extract 一致，块间空行、末尾带空行），全重复时返回空串
 */
export function dedupeSalvagedAssetBlocks(
  existing: string,
  salvaged: string,
): string {
  if (!salvaged) return '';
  const sigs = collectAssetSignatures(existing);

  // 与 extractPreservedAssetBlocks 相同的拆块逻辑：围栏块 + 围栏外图片，按位置排序
  const fenceRe = /```(?:echarts|mermaid)\r?\n[\s\S]*?(?:\r?\n)?```/g;
  const imageRe = /!\[[^\]\n]*\]\([^)\n]+\)/g;
  const entries: Array<{ start: number; text: string }> = [];
  for (const m of salvaged.matchAll(fenceRe)) {
    entries.push({ start: m.index ?? 0, text: m[0] });
  }
  for (const m of salvaged.matchAll(imageRe)) {
    const start = m.index ?? 0;
    const insideFence = entries.some(
      (e) =>
        e.text.startsWith('```') &&
        start > e.start &&
        start < e.start + e.text.length,
    );
    if (!insideFence) entries.push({ start, text: m[0] });
  }
  entries.sort((a, b) => a.start - b.start);

  const kept: string[] = [];
  for (const { text } of entries) {
    if (text.startsWith('```')) {
      const bodyMatch = text.match(
        /^```(echarts|mermaid)\r?\n([\s\S]*?)(?:\r?\n)?```$/,
      );
      const lang = bodyMatch?.[1];
      const body = bodyMatch?.[2] ?? '';
      if (lang === 'echarts') {
        let normalized: string;
        try {
          normalized = JSON.stringify(canonicalize(JSON.parse(body)));
        } catch {
          normalized = body.trim();
        }
        // 已有同数据图表丢弃（含本批次先前已保留的块：签名随保留回写，
        // 补执行同批解析出的两份相同图表只留一份）
        if (sigs.echartsJson.has(normalized)) continue;
        sigs.echartsJson.add(normalized);
      } else {
        const mermaidSig = body.trim();
        if (sigs.mermaidBodies.has(mermaidSig)) continue;
        sigs.mermaidBodies.add(mermaidSig);
      }
    } else {
      const url = text.match(/\(([^)\n]+)\)$/)?.[1] ?? '';
      if (url && sigs.imageUrls.has(url)) continue; // 已有同 URL 图片，丢弃
      if (url) sigs.imageUrls.add(url);
    }
    kept.push(text);
  }
  return kept.length > 0 ? kept.join('\n\n') + '\n\n' : '';
}

// ==================== 重写流视觉围栏抑制 ====================

/** 视觉围栏抑制器（有状态，逐 push；供重写流逐 chunk 过滤） */
export interface VisualFenceSuppressor {
  /** 送入一段文本，返回可安全输出的部分（视觉围栏块被整块吞掉） */
  push(text: string): string;
  /** 流结束时取残留缓冲（视觉块内的残留直接丢弃，其余原样返回） */
  flush(): string;
}

/**
 * 创建重写流视觉围栏抑制器。
 *
 * 为什么需要：重写指令已明确禁止模型输出 echarts/mermaid 围栏与图片 Markdown，
 * 但模型可能无视指令复述原回答的图表块 → 前端出现"服务端恢复的资产 +
 * 模型复述块"双份图表。此处对重写流做硬抑制兜底：```echarts / ```mermaid
 * 围栏整块丢弃（含未闭合时的尾部残留），其他代码块（```python 等）原样放行。
 *
 * 状态机三态：normal（正常输出）→ fenceOpen（已见 ``` 缓冲到行尾判语言）→
 * inVisual（视觉块内，丢弃直到闭合 ```）。设计要点：
 *   - fenceOpen 判定窗口有上限（语言行超长按普通文本放行），防缓冲无限膨胀；
 *   - inVisual 丢弃型状态只保留尾部少量字符，防闭合标记被 chunk 切散后漏判；
 *   - normal 态末尾 1~2 个反引号暂扣不发（可能是被切散的 ``` 开头），
 *     flush 时归还，绝不丢字。
 */
export function createVisualFenceSuppressor(): VisualFenceSuppressor {
  let mode: 'normal' | 'fenceOpen' | 'inVisual' = 'normal';
  let buf = '';
  // fenceOpen 判定窗口：``` 之后到行尾通常极短，超限视为普通文本
  const FENCE_LANG_MAX = 32;
  // inVisual 模式下无闭合标记时的尾部保留长度（防 ``` 跨 chunk）
  const IN_VISUAL_TAIL = 16;

  const isVisualLang = (s: string): boolean =>
    /^(echarts|mermaid)(\s|$)/.test(s);

  return {
    push(text: string): string {
      let out = '';
      buf += text;
      for (;;) {
        if (mode === 'inVisual') {
          const close = buf.indexOf('```');
          if (close === -1) {
            // 仍在视觉块内：整体丢弃，只留尾部防闭合标记切散漏判
            if (buf.length > IN_VISUAL_TAIL) buf = buf.slice(-IN_VISUAL_TAIL);
            return out;
          }
          buf = buf.slice(close + 3);
          mode = 'normal';
          continue;
        }
        if (mode === 'fenceOpen') {
          const nl = buf.indexOf('\n');
          if (nl === -1) {
            if (buf.length > FENCE_LANG_MAX) {
              // 语言行超长：不是合法围栏开头，原样放行
              out += buf;
              buf = '';
              mode = 'normal';
            }
            return out; // 语言行未完整，等更多字符
          }
          const langLine = buf.slice(3, nl).trim(); // 此时 buf 必以 ``` 开头
          buf = buf.slice(nl + 1);
          mode = 'normal';
          if (isVisualLang(langLine)) {
            mode = 'inVisual';
            continue;
          }
          // 非视觉围栏：开头行原样放行
          out += '```' + langLine + '\n';
          continue;
        }
        // normal：找下一个围栏起点
        const open = buf.indexOf('```');
        if (open === -1) {
          // 末尾 1~2 个反引号可能是被切散的 ```，暂扣不发
          const m = buf.match(/`{1,2}$/);
          const keep = m ? m[0].length : 0;
          out += buf.slice(0, buf.length - keep);
          buf = keep > 0 ? buf.slice(buf.length - keep) : '';
          return out;
        }
        out += buf.slice(0, open);
        buf = buf.slice(open);
        mode = 'fenceOpen';
      }
    },
    flush(): string {
      // fenceOpen 残留按普通文本放行（流中断的残围栏原样归还，绝不丢字）；
      // inVisual 残留属于未闭合的视觉块，丢弃
      const rest = mode === 'inVisual' ? '' : buf;
      buf = '';
      mode = 'normal';
      return rest;
    },
  };
}

// ==================== 截断 ====================

/**
 * 审核输入截断：超长时保留 80% 头 + 20% 尾，中间用省略标记衔接。
 *
 * 为什么头多尾少：协议残留/编造通常出现在正文前中段，结论性内容在尾部，
 * 头部信息对判定的信息密度更高（与 judge 生态的窗口口径一致）。
 *
 * @param text 原始文本
 * @param maxChars 最大字符数
 */
export function truncateForReview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.8);
  const tailLen = maxChars - headLen;
  return (
    text.slice(0, headLen) +
    '\n……（中间内容省略）……\n' +
    text.slice(text.length - tailLen)
  );
}

// ==================== 审核入口 ====================

/** 审核输入截断上限：answer 6000 / question 2000 / contexts 每条 2400、最多 12 条 */
const ANSWER_MAX_CHARS = 6000;
const QUESTION_MAX_CHARS = 2000;
const CONTEXT_MAX_CHARS = 2400;
const CONTEXT_MAX_COUNT = 12;

/**
 * 对最终回答执行一次审核。
 *
 * fail-open 契约：开关关闭 / 无 Key / 构建模型抛错 / 调用超时 / 输出解析失败 /
 * 模型抛错，一律返回 `{ pass: true, reviewed: false }` 放行，绝不向上抛异常。
 *
 * @param params.question 用户原始问题（内部截断到 2000 字符）
 * @param params.answer 待审核的最终回答（内部截断到 6000 字符）
 * @param params.contexts 检索上下文（可选；最多 12 条、每条截断 2400 字符）
 */
export async function reviewFinalAnswer(params: {
  question: string;
  answer: string;
  contexts?: string[];
}): Promise<OutputReviewResult> {
  const { enabled, model, timeoutMs } = config.outputReview;
  // 开关关闭：不调模型，直接放行（不发任何模型请求，成本为零）
  if (!enabled) {
    return { pass: true, reason: '', reviewed: false };
  }
  try {
    // 模型构建复用 judge 生态的模式：'provider:model' id → buildModelConfig → createLLM。
    // 无 Key / 未知模型会在这里抛错，被下方 catch 捕获走 fail-open。
    const llm = createLLM(buildModelConfig(model, { isFCMode: false }));
    const userText = buildReviewPrompt(
      truncateForReview(params.question, QUESTION_MAX_CHARS),
      truncateForReview(params.answer, ANSWER_MAX_CHARS),
      (params.contexts ?? [])
        .slice(0, CONTEXT_MAX_COUNT)
        .map((c) => truncateForReview(c, CONTEXT_MAX_CHARS)),
    );
    // AbortSignal.timeout 真取消：审核模型挂起时到点中断，绝不拖住聊天主流程
    const response = await llm.invoke(
      [new SystemMessage(REVIEW_SYSTEM_PROMPT), new HumanMessage(userText)],
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    const raw =
      typeof response.content === 'string'
        ? response.content
        : JSON.stringify(response.content);
    const parsed = parseLlmJson<ReviewVerdict>(raw, ReviewVerdictSchema, {
      module: 'OutputReview',
    });
    if (!parsed.success) {
      logger.warn('输出自检：审核结果解析失败，fail-open 放行', {
        module: 'OutputReview',
        reason: parsed.reason,
      });
      return { pass: true, reason: '', reviewed: false, model };
    }
    logger.info('输出自检：审核完成', {
      module: 'OutputReview',
      model,
      pass: parsed.data.pass,
      reason: parsed.data.reason,
      answerLength: params.answer.length,
    });
    return {
      pass: parsed.data.pass,
      reason: parsed.data.reason,
      reviewed: true,
      model,
    };
  } catch (e) {
    // 无 Key / 超时 / 模型抛错等一切异常：放行 + 留痕，绝不阻塞用户
    logger.warn('输出自检：审核调用失败，fail-open 放行', {
      module: 'OutputReview',
      model,
      error: (e as Error).message,
    });
    return { pass: true, reason: '', reviewed: false };
  }
}
