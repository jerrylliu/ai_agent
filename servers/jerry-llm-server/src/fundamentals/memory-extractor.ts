/**
 * 用户记忆提取服务
 *
 * 核心功能：从对话中提取用户的关键信息，持久化到用户记忆库
 *
 * 设计决策：
 * - 优先使用 DeepSeek-Flash（线上模型）提取记忆
 *   原因：记忆提取需要理解语义和判断重要性，线上模型效果更好
 * - 当 DeepSeek API Key 未配置时，回退到本地 Ollama 模型
 *   原因：本地模型虽然效果稍弱，但比完全跳过记忆提取更好
 * - 提取结果为结构化的记忆条目（每条独立），而非一大段文本
 *   原因：独立条目便于去重、分类、按重要性排序和增量更新
 * - 支持去重：新提取的记忆与已有记忆比较，合并或跳过重复项
 *
 * 触发策略：
 * - 每次保存 assistant 消息后，异步检查是否需要提取记忆
 * - 只在对话轮次达到阈值时触发，避免频繁调用 API
 * - 每 5 轮对话（10 条消息）提取一次
 */

import { ChatOpenAI } from '@langchain/openai';
import { ChatOllama } from '@langchain/ollama';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { getDeepseekApiKey } from './model-provider';
import { logger } from './logger';
import { config } from './config';
import { z } from 'zod';
import { parseLlmJson } from './llm-json-parser';

// ==================== 配置常量 ====================

/** 每隔多少条消息触发一次记忆提取 */
const MEMORY_EXTRACTION_INTERVAL = 10;

/** Ollama 基础 URL */
const OLLAMA_BASE_URL = config.ollamaBaseUrl;

/** DeepSeek API 基础 URL */
const DEEPSEEK_BASE_URL = config.deepseekBaseUrl;

/** 记忆提取使用的本地模型 */
const LOCAL_EXTRACTOR_MODEL = 'qwen3.5-new';

/**
 * 创建记忆提取用的 LLM 实例
 * 优先使用 DeepSeek（效果好），回退到本地 Ollama 模型
 * 导出供维护脚本（如存量记忆结构化回填）复用同一判定模型
 */
export function createExtractorLLM(): ChatOpenAI | ChatOllama | null {
  const apiKey = getDeepseekApiKey();

  if (apiKey && apiKey.trim() !== '') {
    // 验证 API Key 不包含非 ASCII 字符（会导致 ByteString 错误）
    const nonAsciiMatch = apiKey.match(/[^\x00-\x7F]/g);
    if (nonAsciiMatch) {
      logger.error('DeepSeek API Key 包含非 ASCII 字符，回退到本地模型', {
        module: 'MemoryExtractor',
        nonAsciiChars: nonAsciiMatch.map(
          (c) => `${c}(U+${c.charCodeAt(0).toString(16).padStart(4, '0')})`,
        ),
        apiKeyLength: apiKey.length,
      });
      // 回退到本地模型
    } else {
      return new ChatOpenAI({
        model: 'deepseek-chat',
        temperature: 0.1,
        apiKey,
        configuration: {
          baseURL: DEEPSEEK_BASE_URL,
        },
      });
    }
  }

  // 回退到本地 Ollama 模型
  try {
    const llm = new ChatOllama({
      model: LOCAL_EXTRACTOR_MODEL,
      temperature: 0.1,
      numCtx: 4096,
      baseUrl: OLLAMA_BASE_URL,
      think: false,
    });
    logger.info('DeepSeek API Key 未配置，使用本地模型提取记忆', {
      module: 'MemoryExtractor',
      model: LOCAL_EXTRACTOR_MODEL,
    });
    return llm;
  } catch (error: any) {
    logger.warn('本地模型创建失败，跳过记忆提取', {
      module: 'MemoryExtractor',
      error: error.message,
    });
    return null;
  }
}

/** 记忆提取的系统提示词 */
const MEMORY_EXTRACTION_PROMPT = `你是一个用户画像分析专家。你的任务是从对话中提取用户希望记住的关键信息。

提取规则：
1. 提取用户明确要求记住的信息，以及关于用户自身的关键信息
2. 当用户说"记住"、"记下"、"别忘了"等指令时，必须提取其要求记住的内容，即使内容不是关于用户本人的（如虚构角色、项目设定等）
3. 每条记忆必须简洁明确，一条只包含一个信息点
4. 区分信息类别：
   - preference: 用户偏好（喜欢/不喜欢什么、习惯、风格偏好）
   - fact: 事实信息（姓名、职业、公司、技术栈、使用的工具、用户要求记住的设定）
   - decision: 重要决策（选择了方案A、决定使用某技术）
   - context: 上下文信息（当前项目背景、工作目标、团队情况、角色设定）
   - skill: 技能水平（对某技术熟悉/不熟悉）
5. 评估重要性（1-5）：
   - 1: 临时性信息（当前心情、临时问题）
   - 2: 次要信息（偶尔提到的细节）
   - 3: 一般信息（用户背景、常用工具）
   - 4: 重要信息（核心偏好、关键决策）
   - 5: 核心信息（身份、职业、主要技术栈、用户明确要求记住的信息）
6. 忽略寒暄、通用问题和一次性查询
7. 如果对话中没有可提取的信息，返回空数组

身份事实抽取规则（记忆结构化）：
当一条记忆是"可精确执行的联系方式"时，额外填写结构化字段：
- kind 取值：my_email（用户本人的邮箱）/ my_phone（用户本人的手机号）/ my_feishu_id（用户本人的飞书 ID）/ contact（第三方的联系方式，配合 owner + label）
- value：从对话中原样提取的精确值（如 2656280677@qq.com），只写地址本身，不带"我的邮箱是"等修饰
- owner：self 表示用户本人；contact 时写第三方名字（如"兆恒"）
- label：仅 kind=contact 时填（如"邮箱""电话""飞书"）；单值身份（my_email/my_phone/my_feishu_id）label 固定为空
- 判定示例：
  * "我的邮箱是 a@qq.com" → kind=my_email, owner=self
  * "我的朋友兆恒的邮箱是 b@qq.com" → kind=contact, owner=兆恒, label=邮箱（注意：这是朋友的邮箱，不是用户的！）
  * "用户喜欢深色主题" → 不填结构化字段（偏好不是联系方式）
- 拿不准是否为联系方式、或 value 不完整（如只有 QQ 号没有 @qq.com）时，不填结构化字段，宁可降级为普通记忆
- 非身份类记忆（偏好/决策/背景/技能）一律不填结构化字段

输出格式（严格 JSON）：
[
  {"content": "用户是前端开发者", "category": "fact", "importance": 5},
  {"content": "用户偏好使用 TypeScript 而非 JavaScript", "category": "preference", "importance": 4},
  {"content": "用户要求记住：v原名张三，25岁雇佣兵，现居夜之城，喜欢蓝色", "category": "fact", "importance": 5},
  {"content": "我的qq邮箱是 2656280677@qq.com", "category": "fact", "importance": 5, "kind": "my_email", "value": "2656280677@qq.com", "owner": "self", "label": null},
  {"content": "我的朋友兆恒的邮箱是 1104299813@qq.com", "category": "fact", "importance": 3, "kind": "contact", "value": "1104299813@qq.com", "owner": "兆恒", "label": "邮箱"}
]

只输出 JSON 数组，不要输出其他内容。如果没有可提取的信息，输出 []`;

/** 记忆去重/合并的系统提示词 */
const MEMORY_MERGE_PROMPT = `你是一个信息去重专家。你的任务是比较新提取的记忆和已有记忆，判断它们之间的关系。

关系类型：
- duplicate: 新记忆与已有记忆表达相同的信息 → 保留已有记忆，跳过新记忆
- update: 新记忆是已有记忆的更新或更精确版本 → 用新记忆替换已有记忆
- new: 新记忆是全新的信息 → 添加新记忆

输出格式（严格 JSON，每个对象都必须包含 existingMemoryIndex 字段；action 为 "new" 时该字段固定为 -1）：
[
  {"newMemory": "用户是全栈开发者", "action": "update", "existingMemoryIndex": 0, "reason": "更精确的描述"},
  {"newMemory": "用户喜欢暗色主题", "action": "new", "existingMemoryIndex": -1, "reason": "全新偏好信息"},
  {"newMemory": "用户是开发者", "action": "duplicate", "existingMemoryIndex": 0, "reason": "与已有记忆重复"}
]

只输出 JSON 数组，不要输出其他内容。`;

// ==================== 类别治理（memory-vector-retrieval-plan.md §4.5） ====================

/**
 * 内置类别（与前端记忆模块展示一致）
 *
 * 提取 LLM 可在 5 类都不合适时提议新类别（如 hobby/relationship），
 * 由 guardCategory 做归一化守护，防止"分类法污染"（偏好/preference/preference2 并存）
 */
export const BUILTIN_MEMORY_CATEGORIES = [
  'preference',
  'fact',
  'decision',
  'context',
  'skill',
] as const;

/** 同义词归并表：中文/变体 → 内置类别（trim + lowerCase 后精确匹配） */
const CATEGORY_SYNONYMS: Record<string, string> = {
  偏好: 'preference',
  事实: 'fact',
  决策: 'decision',
  上下文: 'context',
  背景: 'context',
  技能: 'skill',
  能力: 'skill',
  喜好: 'preference',
  habit: 'preference',
  profile: 'fact',
  info: 'fact',
  information: 'fact',
};

/**
 * 类别守护：trim → 小写 → 同义词归并 → 内置类别直通 → 未知值按 slug 规则接受
 *
 * 返回 null 表示入参无效（空/超长），调用方应回退到 'fact'
 *
 * 设计取舍：
 * - 内置类别（任何大小写/空白变体）直接归并，杜绝 "Fact"/" FACT " 这类漂移
 * - 未知新类别不否决——按 slug 规则（≤24 字符、字母数字下划线连字符中文）规范化后
 *   接受，新类别的"该不该建"由它是否真的出现来判断，服务端只挡格式污染
 */
export function guardCategory(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 24) return null;
  if ((BUILTIN_MEMORY_CATEGORIES as readonly string[]).includes(trimmed)) {
    return trimmed;
  }
  if (CATEGORY_SYNONYMS[trimmed]) {
    return CATEGORY_SYNONYMS[trimmed];
  }
  // slug 规则：字母/数字/下划线/连字符/中文，不允许空格与符号（挡 "偏好 2!" 这类）
  if (!/^[a-z0-9_\-\u4e00-\u9fa5]+$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * 批量守护提取结果：类别无效回退 'fact'；结构化身份字段格式校验失败整体置空
 *
 * 守护原则（与记忆结构化方案一致）：
 * - 内容比分类重要：分类异常不丢弃记忆
 * - 身份字段宁缺勿错：kind/value/owner/label 任一校验失败 → 整组置空降级为普通记忆，
 *   绝不落半截脏数据（后续 normalizeStructuredFields 会二次兜底，这里是第一道防线）
 */
export function guardExtractedMemories(
  memories: Array<{
    content: string;
    category: string;
    importance: number;
    kind?: string | null;
    value?: string | null;
    owner?: string | null;
    label?: string | null;
  }>,
): Array<{
  content: string;
  category: string;
  importance: number;
  kind?: string | null;
  value?: string | null;
  owner?: string | null;
  label?: string | null;
}> {
  return memories.map((m) => {
    const category = guardCategory(m.category) ?? 'fact';

    // 结构化字段：有 kind 才校验整组；normalizeStructuredFields 与
    // MemoryService 的写入守护同口径（import 自身循环依赖，这里内联同款规则）
    if (m.kind == null) {
      return { ...m, category, kind: null, value: null, owner: null, label: null };
    }
    const kind = m.kind.trim().toLowerCase();
    const value = m.value?.trim();
    const owner = m.owner?.trim();
    const label = m.label?.trim();

    const isValid =
      (kind === 'my_email' &&
        !!value &&
        EMAIL_GUARD_RE.test(value)) ||
      (kind === 'my_phone' && !!value && PHONE_GUARD_RE.test(value)) ||
      (kind === 'my_feishu_id' && !!value && FEISHU_GUARD_RE.test(value)) ||
      (kind === 'contact' &&
        !!value &&
        (EMAIL_GUARD_RE.test(value) || FEISHU_GUARD_RE.test(value)) &&
        !!owner &&
        !!label);

    if (!isValid) {
      return { ...m, category, kind: null, value: null, owner: null, label: null };
    }
    // 单值身份 owner 强制 self（与 normalizeStructuredFields 一致）
    return kind === 'contact'
      ? { ...m, category, kind, value, owner, label }
      : { ...m, category, kind, value, owner: 'self', label: null };
  });
}

/** 与 memory.service validateStructuredValue 同口径的格式正则（守护理由见函数注释） */
const EMAIL_GUARD_RE =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PHONE_GUARD_RE = /^(?:\+?86)?1[3-9]\d{9}$/;
const FEISHU_GUARD_RE = /^(?:ou|oc)_[A-Za-z0-9]{16,}$/;

// ==================== 类型定义 ====================

/**
 * 提取出的单条记忆（含可选结构化身份字段）
 *
 * 结构化字段按 zod 守护 + value 格式校验后使用：
 * 校验失败的字段组整体丢弃（保留 content 降级为普通记忆），不丢弃整条记忆
 */
export interface ExtractedMemory {
  content: string;
  category: string;
  importance: number;
  kind?: string | null;
  value?: string | null;
  owner?: string | null;
  label?: string | null;
}

interface MergeAction {
  newMemory: string;
  action: 'duplicate' | 'update' | 'new';
  existingMemoryIndex: number;
  reason: string;
  /** 结构化身份字段（guardExtractedMemories 校验通过的条目才有；merge 按内容回查注入） */
  structured?: {
    kind: string | null;
    value: string | null;
    owner: string | null;
    label: string | null;
  };
}

// ==================== zod schema ====================

const ExtractedMemorySchema = z.object({
  content: z.string(),
  category: z.string(),
  importance: z.number(),
  // 结构化身份字段（可选，LLM 按提取规则填写）：
  // 这里只做形态校验（类型/长度），格式校验（邮箱/手机/飞书 ID 语法）在
  // normalizeStructuredFields 统一执行——校验失败的字段组整体置空（降级普通记忆）
  kind: z.string().max(32).nullish(),
  value: z.string().max(255).nullish(),
  owner: z.string().max(64).nullish(),
  label: z.string().max(64).nullish(),
});

const ExtractedMemoryArraySchema = z.array(ExtractedMemorySchema);

const MergeActionSchema = z.object({
  newMemory: z.string(),
  action: z.enum(['duplicate', 'update', 'new']),
  // LLM 偶尔会在 action="new" 时省略该字段，这里宽松处理：缺失/非法时降级为 -1
  existingMemoryIndex: z.number().optional().default(-1),
  reason: z.string(),
});

const MergeActionArraySchema = z.array(MergeActionSchema);

// ==================== 核心函数 ====================

/**
 * 判断是否需要提取记忆
 * @param lastExtractionCount 上次提取时的消息总数
 * @param currentMessageCount 当前消息总数
 * @returns 是否需要提取
 */
export function shouldExtractMemory(
  lastExtractionCount: number,
  currentMessageCount: number,
): boolean {
  if (currentMessageCount < MEMORY_EXTRACTION_INTERVAL) {
    return false;
  }
  return (
    currentMessageCount - lastExtractionCount >= MEMORY_EXTRACTION_INTERVAL
  );
}

/**
 * 从对话中提取用户记忆
 *
 * @param messages 对话消息列表
 * @returns 提取出的记忆条目数组
 */
export async function extractMemories(
  messages: Array<{ role: string; content: string }>,
): Promise<ExtractedMemory[]> {
  const llm = createExtractorLLM();
  if (!llm) {
    return [];
  }

  try {
    const conversationText = messages
      .map((msg) => `${msg.role === 'user' ? '用户' : '助手'}: ${msg.content}`)
      .join('\n');

    logger.info('开始提取用户记忆', {
      module: 'MemoryExtractor',
      messageCount: messages.length,
    });

    const result = await llm.invoke([
      new SystemMessage(MEMORY_EXTRACTION_PROMPT),
      new HumanMessage(
        `请从以下对话中提取关于用户的关键信息：\n${conversationText}`,
      ),
    ]);

    const content =
      typeof result.content === 'string'
        ? result.content
        : JSON.stringify(result.content);

    // 解析 JSON 结果（zod 校验，失败降级为空数组）；类别过守护（§4.5）
    const parsed = parseLlmJson(content, ExtractedMemoryArraySchema, {
      module: 'MemoryExtractor:Extract',
    });
    const memories = parsed.success ? guardExtractedMemories(parsed.data) : [];

    logger.info('提取到用户记忆', {
      module: 'MemoryExtractor',
      memoryCount: memories.length,
    });
    return memories;
  } catch (error: any) {
    logger.error('记忆提取失败', {
      module: 'MemoryExtractor',
      error: error.message,
    });
    return [];
  }
}

/**
 * 将新提取的记忆与已有记忆去重/合并
 *
 * @param newMemories 新提取的记忆
 * @param existingMemories 已有的记忆（content 字段数组）
 * @returns 合并后的操作列表；结构化字段按 newMemory 内容回查注入
 *          （merge LLM 只处理文本，结构化字段原样跟随其所属条目）
 */
export async function mergeMemories(
  newMemories: ExtractedMemory[],
  existingMemories: string[],
): Promise<MergeAction[]> {
  if (newMemories.length === 0) {
    return [];
  }

  const structuredByContent = new Map(
    newMemories.map((m) => [m.content, m] as const),
  );
  const withStructured = (
    newMemory: string,
    base: Omit<MergeAction, 'structured'>,
  ): MergeAction => {
    const src = structuredByContent.get(newMemory);
    return {
      ...base,
      ...(src?.kind
        ? {
            structured: {
              kind: src.kind ?? null,
              value: src.value ?? null,
              owner: src.owner ?? null,
              label: src.label ?? null,
            },
          }
        : {}),
    };
  };

  if (existingMemories.length === 0) {
    // 没有已有记忆，全部作为新记忆
    return newMemories.map((m) =>
      withStructured(m.content, {
        newMemory: m.content,
        action: 'new' as const,
        existingMemoryIndex: -1,
        reason: '无已有记忆',
      }),
    );
  }

  const llm = createExtractorLLM();

  if (!llm) {
    // 无可用 LLM 时，简单去重：跳过与已有记忆完全相同的
    return newMemories
      .filter((m) => !existingMemories.some((e) => e === m.content))
      .map((m) =>
        withStructured(m.content, {
          newMemory: m.content,
          action: 'new' as const,
          existingMemoryIndex: -1,
          reason: '简单去重',
        }),
      );
  }

  try {
    const existingList = existingMemories
      .map((m, i) => `[${i}] ${m}`)
      .join('\n');

    const newList = newMemories.map((m) => m.content).join('\n');

    const result = await llm.invoke([
      new SystemMessage(MEMORY_MERGE_PROMPT),
      new HumanMessage(
        `已有记忆：\n${existingList}\n\n新提取的记忆：\n${newList}`,
      ),
    ]);

    const content =
      typeof result.content === 'string'
        ? result.content
        : JSON.stringify(result.content);

    const mergeParsed = parseLlmJson(content, MergeActionArraySchema, {
      module: 'MemoryExtractor:Merge',
    });
    if (!mergeParsed.success) return [];
    // 结构化字段回注：merge LLM 只裁决文本关系，字段按 newMemory 内容回查
    return mergeParsed.data.map((a) => withStructured(a.newMemory, a));
  } catch (error: any) {
    logger.error('记忆合并失败，降级为简单去重', {
      module: 'MemoryExtractor',
      error: error.message,
    });
    return newMemories
      .filter((m) => !existingMemories.some((e) => e === m.content))
      .map((m) =>
        withStructured(m.content, {
          newMemory: m.content,
          action: 'new' as const,
          existingMemoryIndex: -1,
          reason: '降级简单去重',
        }),
      );
  }
}

// ==================== 工具函数 ====================
//
// 历史的 parseJsonResponse(...) 已被 ../llm-json-parser.ts 的 parseLlmJson 取代，
// 不再需要本文件级 helper。

// 导出常量
export { MEMORY_EXTRACTION_INTERVAL };
