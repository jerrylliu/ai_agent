/**
 * fundamentals/mouth-cannon-guard.ts
 *
 * 【支撑层】防嘴炮·防线 3：三层架构（Layer1 正则预筛 → Layer2 LLM 产物判断 → Layer3 通用 Judge 兜底）。
 *
 * 架构设计：
 *   Layer 1: 正则产物预筛（零成本，毫秒级）——回复中含已知产物标记直接放行
 *   Layer 2: LLM 产物存在性判断（一次 LLM 调用，聚焦事实检查："产物在不在"）
 *   Layer 3: 通用 LLM-as-Judge 兜底（语义级判断"是不是嘴炮"，5 秒超时 fail-open）
 *
 * 关联：fundamentals/fc-loop.ts（调用方）、fundamentals/fc-intent.ts（意图检测结果作为预期产物输入）。
 */

import { z } from 'zod';
import { HumanMessage } from '@langchain/core/messages';
import { logger } from './logger.js';
import { parseLlmJson } from './llm-json-parser.js';
import { createLLM, buildModelConfig, getCurrentModelId } from './model-provider.js';
import type { ToolIntentDetection } from './fc-intent.js';

// ==================== 防嘴炮·防线 3：三层架构 ====================
//
// 架构设计：
//   Layer 1: 正则产物预筛（零成本，毫秒级）
//            -> 检测回复中是否包含已知产物标记（图片URL、文件卡片、图表标记等）
//            -> 有产物 -> 直接放行，不是嘴炮
//            -> 无产物 -> 进入 Layer 2
//
//   Layer 2: LLM 产物存在性判断（一次 LLM 调用，聚焦事实检查）
//            -> 给 LLM 工具上下文 + 预期产物清单
//            -> 问"回复中是否已呈现预期产物"而非模糊的"是不是嘴炮"
//            -> 事实问题比价值判断更稳，输出 has_delivered + missing
//            -> 高置信度 -> 采纳判断结果
//            -> 低置信度 / 超时 / 解析失败 -> 进入 Layer 3
//
//   Layer 3: 通用 LLM-as-Judge 兜底（原有逻辑，语义级判断）
//            -> 处理没有工具上下文的边界 case（如纯文本承诺但无明确工具意图）
//            -> 5 秒超时，fail-open

/**
 * 工具产物标记注册表：每个产出型工具的预期产物在回复中的正则模式。
 * 用于 Layer 1 快速判断"回复里有没有实际交付物"。
 */
const TOOL_ARTIFACT_MARKERS: Record<string, RegExp[]> = {
  // generate_image：Markdown 图片语法、图片 URL
  generate_image: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif)/i,
    /【图片】/,
  ],
  // generate_chart：图表已渲染为图片 URL、图表标记
  generate_chart: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp)/i,
    /【图表】/,
  ],
  // create_mindmap：思维导图图片 URL、mermaid 代码块
  create_mindmap: [
    /!\[.*?\]\(https?:\/\/.*?\)/i,
    /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp)/i,
    /【思维导图】/,
    /```mermaid[\s\S]*?```/i,
  ],
  // generate_document：内部协议 URL、文件卡片、下载链接
  generate_document: [
    /fc:\/\/document\//i,
    /【文件卡片】/,
    /https?:\/\/[^\s)]+\.(?:pdf|docx?|html?|md)/i,
  ],
  // send_notification：发送成功确认
  send_notification: [/已发送|发送成功|邮件已发送|消息已发送/i],
};

/**
 * 通用产物标记（不限工具）：回复中出现这些模式，大概率有实际交付物
 */
const GENERIC_ARTIFACT_PATTERNS: RegExp[] = [
  /!\[.*?\]\(https?:\/\/.*?\)/i, // Markdown 图片
  /https?:\/\/[^\s)]+\.(?:png|jpg|jpeg|webp|gif|pdf|docx?)/i, // 文件 URL
  /fc:\/\/document\//i, // 内部文档协议
  /```mermaid[\s\S]*?```/i, // mermaid 代码块
  /【图片】|【图表】|【思维导图】|【文件卡片】/, // 中文产物标记
];

/**
 * Layer 1：正则产物预筛
 *
 * 检查 AI 回复中是否包含已知产物标记。
 * 如果检测到明确交付物，直接判定"不是嘴炮"，避免不必要的 LLM 调用。
 *
 * @param aiResponse AI 回复文本
 * @param expectedTools 预期应该产出哪些工具的产物（来自意图检测）
 * @returns true=有产物标记（放行），false=无产物标记（进入 Layer 2）
 */
function hasArtifactMarkers(
  aiResponse: string,
  expectedTools?: string[],
): boolean {
  // 1. 检查通用产物标记（不限工具）
  if (GENERIC_ARTIFACT_PATTERNS.some((p) => p.test(aiResponse))) {
    return true;
  }
  // 2. 检查预期工具的专属产物标记
  if (expectedTools && expectedTools.length > 0) {
    for (const toolName of expectedTools) {
      const markers = TOOL_ARTIFACT_MARKERS[toolName];
      if (markers && markers.some((p) => p.test(aiResponse))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 压缩文本用于 LLM 判断：取头部 + 尾部，保留"承诺"和"交付物"两端的信号
 * 比直接截断前 N 字更好：嘴炮承诺通常在开头，交付物通常在末尾
 */
function compressForJudge(text: string, maxLen = 400): string {
  if (text.length <= maxLen) return text;
  const half = Math.floor(maxLen / 2);
  return text.slice(0, half) + '\n...(中间省略)...\n' + text.slice(-half);
}

/**
 * Layer 2：LLM 产物存在性判断
 *
 * 给 LLM 工具上下文 + 预期产物清单，判断回复中是否已呈现预期产物。
 * 比 Layer 3 的通用嘴炮判断更聚焦：从"是不是嘴炮"（语义判断）
 * 升级为"产物在不在"（事实检查），准确率更高。
 *
 * @returns hasDelivered=true 表示有产物（放行），false 表示缺产物（嘴炮）
 *          confidence='low' 时应回退到 Layer 3
 */
async function llmArtifactJudge(
  userMessage: string,
  aiResponse: string,
  expectedTools: string[],
  abortController?: AbortController,
): Promise<{
  hasDelivered: boolean;
  confidence: 'high' | 'low';
  reason: string;
}> {
  // 构建预期产物描述（先过滤出有产物标记的工具，避免 filter 后索引错位）
  const descMap: Record<string, string> = {
    generate_image: '图片URL、Markdown图片语法 ![](url)、【图片】标记',
    generate_chart: '图表图片URL、【图表】标记',
    create_mindmap: '思维导图图片URL、【思维导图】标记、mermaid代码块',
    generate_document:
      'fc://document/ 协议链接、【文件卡片】标记、文件下载链接',
    send_notification: '"已发送""发送成功"等确认信息',
  };
  const artifactDescriptions = expectedTools
    .filter((t) => TOOL_ARTIFACT_MARKERS[t])
    .map((toolName) => `${toolName}: ${descMap[toolName] || '该工具的产物'}`);

  if (artifactDescriptions.length === 0) {
    // 没有已知的产物型工具，Layer 2 无法判断，回退到 Layer 3
    return {
      hasDelivered: false,
      confidence: 'low',
      reason: '无已知的产物型工具',
    };
  }

  const compressedUser = compressForJudge(userMessage, 200);
  const compressedAi = compressForJudge(aiResponse, 400);

  const judgePrompt = `你是一个产物验收员。请判断下面的"AI回复"中是否已经包含了用户要求的实际产物。

用户请求：
"""${compressedUser}"""

AI 回复：
"""${compressedAi}"""

用户预期获得的工具产物：
${artifactDescriptions.map((d, i) => `  ${i + 1}. ${d}`).join('\n')}

判断标准：
- 如果 AI 回复中已经包含了上述产物（如图片URL、文件链接、发送确认等），则 has_delivered=true
- 如果 AI 回复只是说"我来生成""正在创建"等承诺，但没有给出实际产物，则 has_delivered=false
- 如果 AI 回复是反问用户更多信息（如"请提供邮箱"），不算嘴炮，has_delivered=true

请严格按以下 JSON 格式输出，不要有任何额外文字：
{"has_delivered": true/false, "confidence": "high"/"low", "reason": "一句话理由"}`;

  try {
    const llm = createLLM(
      buildModelConfig(getCurrentModelId(), { isFCMode: false }),
    );
    const judgePromise = llm.invoke([new HumanMessage(judgePrompt)], {
      signal: abortController?.signal,
    });
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('LLM-ArtifactJudge timeout')), 5000),
    );
    const judgeResp = await Promise.race([judgePromise, timeoutPromise]);
    const judgeText =
      typeof (judgeResp as any).content === 'string'
        ? (judgeResp as any).content
        : JSON.stringify((judgeResp as any).content);

    const judgeSchema = z.object({
      has_delivered: z.boolean(),
      confidence: z.enum(['high', 'low']).optional().default('high'),
      reason: z.string().optional(),
    });
    const parsed = parseLlmJson(judgeText, judgeSchema, {
      module: 'PromptService:ArtifactJudge',
    });
    if (!parsed.success) {
      return {
        hasDelivered: false,
        confidence: 'low',
        reason: `产物判断器输出无法解析: ${parsed.reason}`,
      };
    }
    return {
      hasDelivered: parsed.data.has_delivered,
      confidence: parsed.data.confidence || 'high',
      reason: parsed.data.reason || '未提供理由',
    };
  } catch (err: any) {
    logger.warn('LLM-ArtifactJudge：调用失败，回退到 Layer 3', {
      module: 'PromptService',
      error: err.message,
    });
    return { hasDelivered: false, confidence: 'low', reason: '产物判断器异常' };
  }
}

/**
 * 防线 3 三层架构入口：编排 Layer 1 -> Layer 2 -> Layer 3
 *
 * @param userMessage 用户原始消息
 * @param aiResponse AI 回复文本
 * @param intentDetection 用户意图检测（含 matchedTools，用于确定预期产物）
 * @param abortController 取消控制器
 * @returns isMouthCannon=true 表示判定为嘴炮
 */
export async function detectMouthCannonLayer3(
  userMessage: string,
  aiResponse: string,
  intentDetection: ToolIntentDetection | null,
  abortController?: AbortController,
): Promise<{ isMouthCannon: boolean; reason: string }> {
  // 预期工具用"全部命中意图"：多意图时只看 specificTool 会漏判/误判
  const expectedTools: string[] = intentDetection?.matchedTools ?? [];

  // ==================== Layer 1：正则产物预筛 ====================
  if (hasArtifactMarkers(aiResponse, expectedTools)) {
    logger.debug('防线3-Layer1：检测到产物标记，放行', {
      module: 'PromptService',
      expectedTools,
    });
    return { isMouthCannon: false, reason: 'Layer1 正则检测到产物标记' };
  }

  // ==================== Layer 2：LLM 产物存在性判断 ====================
  if (expectedTools.length > 0) {
    const artifactResult = await llmArtifactJudge(
      userMessage,
      aiResponse,
      expectedTools,
      abortController,
    );
    if (artifactResult.confidence === 'high') {
      logger.info('防线3-Layer2：产物存在性判断完成', {
        module: 'PromptService',
        hasDelivered: artifactResult.hasDelivered,
        reason: artifactResult.reason,
      });
      return {
        isMouthCannon: !artifactResult.hasDelivered,
        reason: artifactResult.reason,
      };
    }
    // confidence='low' -> 回退到 Layer 3
    logger.debug('防线3-Layer2：置信度低，回退到 Layer 3', {
      module: 'PromptService',
      reason: artifactResult.reason,
    });
  }

  // ==================== Layer 3：通用 LLM-as-Judge 兜底 ====================
  return llmAsToolIntentJudge(userMessage, aiResponse, abortController);
}

/**
 * LLM-as-Judge（Layer 3 兜底）：用一个轻量 LLM 调用判断 AI 输出是否是"嘴炮"
 * （即口头答应了工具调用但没真的调用）
 *
 * 业内主流做法（参考 Microsoft Semantic Kernel / LangChain ReflectionAgent）：
 * - 把 user 原始请求 + AI 文本回复，作为输入交给一个轻量 LLM
 * - 让其判断"这个 AI 回复到底是真的回答完了，还是嘴炮"
 * - 输出严格 JSON 结构（is_mouth_cannon + reason）
 *
 * 设计取舍：
 * - 复用主 LLM 客户端（带 rate limit），不引入新依赖
 * - 短超时（5 秒），失败时 fail-open（不重试，保留原回复）
 * - 仅在前两道正则防线都没命中时调用，所以总开销很低
 */
async function llmAsToolIntentJudge(
  userMessage: string,
  aiResponse: string,
  abortController?: AbortController,
): Promise<{ isMouthCannon: boolean; reason: string }> {
  // 截断输入，避免长上下文影响 judge LLM 的判断
  const truncatedUser =
    userMessage.length > 400 ? userMessage.slice(0, 400) + '...' : userMessage;
  const truncatedAi =
    aiResponse.length > 400 ? aiResponse.slice(0, 400) + '...' : aiResponse;

  const judgePrompt = `你是一个对话质量审核员。请判断下面的"AI回复"是否属于"嘴炮"。

判断标准：
- AI 回复中明确说要"做某事"（如生成图片、画图表、发邮件等需要实际操作才能完成的事），但回复中并没有给出实际成果（图片URL/数据/结果），只是文字承诺，那就是嘴炮。
- AI 回复只是询问用户更多信息（如"请提供邮箱"）、纯文本回答问题、或者已经给出了结果（如分析结论、代码、文字描述），那就不是嘴炮。

用户请求：
"""${truncatedUser}"""

AI 回复：
"""${truncatedAi}"""

请严格按以下 JSON 格式输出，不要有任何额外文字：
{"is_mouth_cannon": true/false, "reason": "一句话理由"}`;

  try {
    // 复用主 LLM（无 tools 绑定，纯文本判断）
    // 不用 isFCMode=true，避免 tools schema 干扰；temperature 留默认值
    const llm = createLLM(
      buildModelConfig(getCurrentModelId(), { isFCMode: false }),
    );
    const judgePromise = llm.invoke([new HumanMessage(judgePrompt)], {
      signal: abortController?.signal,
    });
    // 5 秒超时：avoid 阻塞主流程
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('LLM-as-Judge timeout')), 5000),
    );
    const judgeResp = await Promise.race([judgePromise, timeoutPromise]);
    const judgeText =
      typeof (judgeResp as any).content === 'string'
        ? (judgeResp as any).content
        : JSON.stringify((judgeResp as any).content);

    // zod schema 校验 LLM 输出，替代裸 JSON.parse
    const judgeSchema = z.object({
      is_mouth_cannon: z.boolean(),
      reason: z.string().optional(),
    });
    const parsed = parseLlmJson(judgeText, judgeSchema, {
      module: 'PromptService:MouthCannonJudge',
    });
    if (!parsed.success) {
      // fail-open：判断失败不阻塞主回复
      return {
        isMouthCannon: false,
        reason: `判断器输出无法解析: ${parsed.reason}`,
      };
    }
    return {
      isMouthCannon: parsed.data.is_mouth_cannon === true,
      reason: parsed.data.reason || '未提供理由',
    };
  } catch (err: any) {
    // 失败时 fail-open，让原回复正常返回（避免误杀）
    logger.warn('LLM-as-Judge：调用失败，fail-open', {
      module: 'PromptService',
      error: err.message,
    });
    return { isMouthCannon: false, reason: '判断器异常' };
  }
}
