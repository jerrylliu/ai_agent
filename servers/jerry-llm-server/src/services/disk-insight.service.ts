/**
 * services/disk-insight.service.ts
 *
 * 磁盘空间 AI 洞察服务：把 Treemap 里的文件/目录元数据交给 LLM，
 * 解释"这是什么/能不能删"。三个能力：
 *   1. interpretItem —— 单块解释（zod 结构化输出 + 进程内缓存）
 *   2. generateReport —— 整体分析报告（清理建议清单）
 *   3. followUp —— 详情面板内的对话框式追问（自由文本回答）
 *
 * 安全边界（方案评审结论）：
 * - 只读分析：后端只接收前端传来的元数据（路径/大小/子项名），绝不接触文件系统本身
 * - 不做任何删除操作，输出仅是"建议"，前端展示免责标注
 * - 缓存 key = 路径 + 大小，同文件不重复烧 token
 */

import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import {
  SystemMessage,
  HumanMessage,
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
  getModelCapabilities,
} from '../fundamentals/model-provider.js';
import { extractJsonText } from '../fundamentals/llm-json-parser.js';
import { createToolCallId } from '../fundamentals/remote-tool-bridge.js';
import { logger } from '../fundamentals/logger.js';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';

const MODULE = 'DiskInsightService';

// ==================== DTO（前端请求体契约，Controller 引用） ====================

/** 单块解释请求 */
export interface DiskInterpretRequest {
  /** 完整路径（如 C:/Users/xxx/AppData） */
  path: string;
  name: string;
  sizeBytes: number;
  isDir: boolean;
  /** 目录时附带直接子项名列表（帮助判断用途） */
  childNames?: string[];
  /**
   * 目录内容类型（客户端确定性分类，详见 disk_profile.rs）。
   * 名称是用户自己起的，不是证据；有它时模型必须以它为准。
   */
  contentType?: DiskContentType;
  /** 内容类型的判定依据（来自目录内容统计，最多 3 条） */
  contentBasis?: string[];
  /** 扫描会话令牌：缓存边界，每次扫描不同（同一次扫描内重复点击才复用） */
  scanToken: string;
}

/** 单块解释结果 */
export interface DiskInterpretResult {
  summary: string;
  purpose: string;
  /** safe=不要动 / caution=可清理需确认 / danger=请勿删除 */
  riskLevel: 'safe' | 'caution' | 'danger';
  advice: string;
}

/** 整体报告请求 */
export interface DiskReportRequest {
  volume: string;
  /** 扫描会话令牌：缓存边界，每次扫描不同 */
  scanToken: string;
  topItems: Array<{
    name: string;
    sizeBytes: number;
    isDir: boolean;
    path: string;
    /** 目录内容类型（客户端确定性分类）；文件不传 */
    contentType?: DiskContentType;
    /** 内容类型的判定依据（最多 3 条） */
    contentBasis?: string[];
  }>;
}

/** 整体报告结果 */
export interface DiskReportResult {
  report: string;
  cleanupSuggestions: Array<{
    name: string;
    path: string;
    sizeBytes: number;
    reason: string;
    riskLevel: 'safe' | 'caution' | 'danger';
  }>;
}

/** 追问请求 */
export interface DiskFollowupRequest {
  context: DiskInterpretRequest;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  question: string;
}

// ==================== Zod Schema ====================

/** 风险等级：safe=不动/无害，caution=可清理但需确认，danger=系统关键请勿删 */
const RiskLevelSchema = z.enum(['safe', 'caution', 'danger']);

/**
 * 文本长度上限只服务两个目的：
 * 1. 作为 LLM 结构化输出的字段描述（引导模型别写太长）；
 * 2. 由归一化层 clamp，保证最终数据落在上限内。
 *
 * 它**不是**校验门槛——模型多写几十个字不该让整份结果作废。
 */
const INTERPRET_TEXT_LIMITS = { summary: 200, purpose: 600, advice: 400 } as const;
const SUGGESTION_TEXT_LIMITS = { name: 200, path: 500, reason: 300 } as const;

/** 单块解释结构（withStructuredOutput 消费） */
const InterpretResultSchema = z.object({
  summary: z.string().max(INTERPRET_TEXT_LIMITS.summary).describe('这是什么，一句话概括（中文）'),
  purpose: z
    .string()
    .max(INTERPRET_TEXT_LIMITS.purpose)
    .describe('详细说明：由谁创建、存放什么内容、为何占这么大空间'),
  riskLevel: RiskLevelSchema.describe(
    '风险等级：safe=系统/用户数据，不要动；caution=缓存/临时文件，可清理但需用户确认；danger=系统关键文件，删除会导致系统故障',
  ),
  advice: z
    .string()
    .max(INTERPRET_TEXT_LIMITS.advice)
    .describe('处理建议：保留/可清理/如何安全清理，以及清理收益'),
});

type InterpretResult = z.infer<typeof InterpretResultSchema>;

/** 单条清理建议（独立导出 schema，便于逐条校验时复用） */
const CleanupSuggestionSchema = z.object({
  name: z.string().max(SUGGESTION_TEXT_LIMITS.name),
  path: z.string().max(SUGGESTION_TEXT_LIMITS.path),
  sizeBytes: z.number().nonnegative(),
  reason: z.string().max(SUGGESTION_TEXT_LIMITS.reason).describe('为什么值得清理'),
  riskLevel: RiskLevelSchema,
});

/** 清理建议条数上限：模型经常给多了，超出的应截断而不是整份报告失败 */
const MAX_CLEANUP_SUGGESTIONS = 12;

/** 整体报告结构 */
const ReportResultSchema = z.object({
  report: z.string().describe(
    '磁盘占用分析报告（markdown），包含：空间大头归类、异常大文件点评、清理优先级建议',
  ),
  cleanupSuggestions: z
    .array(CleanupSuggestionSchema)
    .max(MAX_CLEANUP_SUGGESTIONS)
    .describe('值得清理的项，按收益从大到小排序；没有把握就少提或不提'),
});

type ReportResult = z.infer<typeof ReportResultSchema>;

// ==================== 缓存 ====================

/** 进程内解释缓存：key = `${path}|${sizeBytes}`，TTL 1 小时 */
const CACHE_TTL_MS = 60 * 60 * 1000;
const interpretCache = new Map<string, { result: DiskInterpretResult; ts: number }>();
const reportCache = new Map<string, { result: DiskReportResult; ts: number }>();
/**
 * 节点识别缓存：key = `${用户}:${客户端}|${volume}:${frn}`，值是**识别事实**而非问答文本。
 *
 * 两个设计前提（否则会返回错误结论）：
 * 1. **按机器隔离**：frn 只在同一台机器的同一卷内唯一。服务端多用户共享进程，
 *    只靠 volume+frn 会把 A 机器的结论给到 B 机器，因此作用域必须包含
 *    「用户 + 客户端实例」（客户端首次生成后持久化的 clientId）。
 * 2. **只缓存事实，不复用答案**：缓存里放 title/publisher/platform/evidence，
 *    每次提问仍由模型基于这些事实作答。若缓存上次的答案，用户问"能删吗"
 *    会拿到"这是 GTA5"这种答非所问的结果，靠关键词判断问题类型只是补丁。
 *
 * 只缓存**确认出来**的身份（title 非空）：失败/未识别的负结果不缓存，
 * 否则一次临时故障会把"未能确认"固定住 1 小时。
 */
const identityCache = new Map<string, { result: DiskIdentity; ts: number }>();

function cacheGet<T>(cache: Map<string, { result: T; ts: number }>, key: string): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.result;
}

function cacheSet<T>(cache: Map<string, { result: T; ts: number }>, key: string, result: T): void {
  // 简单防膨胀：超过 500 条清掉最旧的
  if (cache.size >= 500) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  cache.set(key, { result, ts: Date.now() });
}

// ==================== LLM 调用基础设施 ====================

/**
 * "该模型不支持强制结构化输出"的进程级记忆（与 table-ops/rules-suggest 同款）：
 * thinking 模型拒绝 tool_choice——运行时命中后同模型直接走兜底路径。
 */
let structuredOutputUnavailableModelId: string | null = null;

function createLlm(): BaseChatModel {
  const modelId = getCurrentModelId();
  const modelConfig = buildModelConfig(modelId);
  // 解释类任务要求稳定，温度 0 减少发散与幻觉
  modelConfig.temperature = 0;
  return createRateLimitedLLM(modelConfig, 'fast');
}

/** 模型偶尔会用外层包装（result/data/content 等）或数组返回，这里统一拆解 */
function unwrapJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.length > 0 ? unwrapJson(value[0]) : null;
  if (value && typeof value === 'object') {
    for (const key of ['result', 'data', 'content', 'output', 'answer', 'json']) {
      const inner = (value as Record<string, unknown>)[key];
      if (inner !== null && typeof inner === 'object') {
        return unwrapJson(inner);
      }
    }
  }
  return value;
}

/** 中文键名 → schema 键名（模型无视结构提示时兜底救回） */
const INTERPRET_KEY_ALIASES: Record<string, string> = {
  概括: 'summary',
  摘要: 'summary',
  说明: 'purpose',
  用途: 'purpose',
  详细说明: 'purpose',
  风险等级: 'riskLevel',
  风险: 'riskLevel',
  建议: 'advice',
  处理建议: 'advice',
};

type RiskLevel = 'safe' | 'caution' | 'danger';

/**
 * 中文/近义风险值 → 枚举。
 * 无法判断时按 caution：宁可保守（提示用户确认），也不误标成"可删"或"系统关键"。
 */
function toRiskLevel(value: unknown): RiskLevel {
  if (typeof value !== 'string') return 'caution';
  const v = value.trim();
  if (/^(safe|安全|保留|无害)/i.test(v)) return 'safe';
  if (/^(danger|危险|勿删|不可删|禁止)/i.test(v)) return 'danger';
  if (/^(caution|谨慎|注意|可清理)/i.test(v)) return 'caution';
  return 'caution';
}

/** 字节单位换算表 */
const SIZE_FACTORS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 ** 2,
  GB: 1024 ** 3,
  TB: 1024 ** 4,
};

/** "12.5 GB" / "1024" 这类字符串尽量转成数字；转不了返回原值交给 zod 拦截 */
function coerceNumber(value: unknown): unknown {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const plain = Number(value.replace(/,/g, '').trim());
    if (Number.isFinite(plain)) return plain;
    const m = value.match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i);
    if (m) {
      const factor = SIZE_FACTORS[m[2].toUpperCase()] ?? 1;
      return Math.round(Number(m[1]) * factor);
    }
  }
  return value;
}

/** 把模型给的任意值压成受长度约束的字符串：超出上限截断，而不是判"格式非法" */
function clampText(value: unknown, max: number): string {
  if (typeof value === 'string') {
    const v = value.trim();
    return v.length > max ? v.slice(0, max) : v;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** 非负字节数：能解析就用解析值，不能解析按 0（不因单个字段的写法差异作废整条数据） */
function toSizeBytes(value: unknown): number {
  const n = coerceNumber(value);
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

interface NormalizedSuggestion {
  name: string;
  path: string;
  sizeBytes: number;
  reason: string;
  riskLevel: RiskLevel;
}

/** 单条清理建议归一化；连名字和路径都取不到时返回 null，由调用方剔除 */
function normalizeSuggestion(item: unknown): NormalizedSuggestion | null {
  if (!item || typeof item !== 'object') return null;
  const rec = item as Record<string, unknown>;
  const name = clampText(rec.name ?? rec.名称 ?? rec.目录 ?? rec.文件, SUGGESTION_TEXT_LIMITS.name);
  const path = clampText(rec.path ?? rec.路径, SUGGESTION_TEXT_LIMITS.path);
  if (!name || !path) return null;
  return {
    name,
    path,
    sizeBytes: toSizeBytes(rec.sizeBytes ?? rec.size ?? rec.大小 ?? rec.占用),
    reason: clampText(rec.reason ?? rec.原因 ?? rec.理由 ?? rec.说明, SUGGESTION_TEXT_LIMITS.reason),
    riskLevel: toRiskLevel(rec.riskLevel ?? rec.风险等级 ?? rec.风险),
  };
}

/**
 * 把模型自由发挥的输出归一化成**必定合法**的结构：
 * 解包装 → 键名映射 → 枚举/数字纠正 → 文本截断 → 数组剔除+截断。
 *
 * 这是根因级处理：长度、条数、枚举这类"展示约束"在归一化层收敛，
 * 校验 schema 只作为最后一道防线，不再承担"限制取值范围"的职责，
 * 因此模型多给 3 条建议、多写 20 个字都不会让整份结果作废。
 */
function normalizeStructured(parsed: unknown, kind: 'interpret' | 'report'): unknown {
  const unwrapped = unwrapJson(parsed);
  if (!unwrapped || typeof unwrapped !== 'object') return unwrapped;
  const obj = { ...(unwrapped as Record<string, unknown>) };

  if (kind === 'interpret') {
    for (const [alias, canonical] of Object.entries(INTERPRET_KEY_ALIASES)) {
      if (obj[canonical] === undefined && alias in obj) {
        obj[canonical] = obj[alias];
      }
    }
    return {
      summary: clampText(obj.summary, INTERPRET_TEXT_LIMITS.summary),
      purpose: clampText(obj.purpose, INTERPRET_TEXT_LIMITS.purpose),
      riskLevel: toRiskLevel(obj.riskLevel),
      advice: clampText(obj.advice, INTERPRET_TEXT_LIMITS.advice),
    };
  }

  const rawList = Array.isArray(obj.cleanupSuggestions)
    ? obj.cleanupSuggestions
    : Array.isArray(obj.建议)
      ? obj.建议
      : [];
  const suggestions = rawList
    .map(normalizeSuggestion)
    .filter((s): s is NormalizedSuggestion => s !== null)
    .slice(0, MAX_CLEANUP_SUGGESTIONS);

  return {
    report: typeof obj.report === 'string' ? obj.report : String(obj.报告 ?? ''),
    cleanupSuggestions: suggestions,
  };
}

/**
 * 语义级有效性判定：结构合法但内容为空（模型什么都没说）不算成功，
 * 交给调用方报"请重试"，而不是把空结果写进缓存/展示给用户。
 */
function isMeaningfulResult(result: unknown, kind: 'interpret' | 'report'): boolean {
  if (kind === 'interpret') {
    const r = result as InterpretResult;
    return Boolean(r.summary || r.purpose || r.advice);
  }
  const r = result as ReportResult;
  return Boolean(r.report.trim() || r.cleanupSuggestions.length > 0);
}

/** 兜底路径的 JSON 提取 + zod 校验（与 rules-suggest 同款双路径兜底） */
async function invokeWithFallback<T extends Record<string, any>>(
  llm: BaseChatModel,
  schema: z.ZodSchema<T>,
  messages: BaseMessage[],
  moduleName: string,
  fallback: { kind: 'interpret' | 'report'; schemaHint: string },
): Promise<T> {
  const modelId = getCurrentModelId();
  // 主路径：function calling 结构化输出（不支持 tool_choice 的模型直接跳过）
  if (
    structuredOutputUnavailableModelId !== modelId &&
    getModelCapabilities(modelId).supportsToolChoice
  ) {
    // 只把"拿到结构"放进 try：内容校验（finalizeStructuredResult）抛出的
    // 是模型内容问题，降级重试也不会更好，必须在 try 外直接上抛
    let direct: T | null = null;
    try {
      // 显式指定 RunOutput=T：LangChain 的 ZodV4Like 接口对泛型 schema 推导不出精确类型
      const structured = llm.withStructuredOutput<T>(schema, { method: 'functionCalling' });
      direct = await structured.invoke(messages);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/response_format|tool_choice|Thinking mode/i.test(msg)) {
        structuredOutputUnavailableModelId = modelId;
        logger.warn('当前模型不支持强制结构化输出，后续直接走提示词抽取路径', {
          module: moduleName,
          modelId,
          error: msg,
        });
      } else {
        logger.warn('withStructuredOutput 失败，降级为提示词抽取路径', {
          module: moduleName,
          error: msg,
        });
      }
    }
    // 主路径结果与兜底路径走同一个出口（归一化 + safeParse + 有效性判定）：
    // withStructuredOutput 只负责"拿到结构"，不保证内容收敛——不过同一道闸，
    // 主路径可以产出超长/为空的结果而兜底路径被 clamp，两条路径行为漂移
    if (direct !== null) {
      return finalizeStructuredResult(direct, schema, fallback, moduleName);
    }
  }

  // 兜底路径：普通调用 + extractJsonText + zod safeParse
  // 关键：必须把字段结构写进提示词，否则模型会自由发挥（例如用中文键），zod 必然失败
  const fallbackMessages: BaseMessage[] = [
    ...messages,
    new HumanMessage(
      '请严格只输出一个 JSON 对象，不要任何解释、markdown 围栏或多余文字。\n' +
        '必须严格使用以下结构，键名必须与示例完全一致（不要翻译成中文键）：\n' +
        fallback.schemaHint,
    ),
  ];
  const raw = await llm.invoke(fallbackMessages);
  const rawContent: unknown = raw.content;
  const rawText =
    typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent
            .map((block) =>
              typeof block === 'object' && block !== null && 'text' in block
                ? String((block as { text: unknown }).text ?? '')
                : '',
            )
            .join('')
        : String(rawContent ?? '');

  const jsonText = extractJsonText(rawText);
  if (!jsonText) {
    throw new Error('AI 未能生成有效结果，请重试');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    logger.error('兜底路径 JSON.parse 失败', { module: moduleName, rawLength: rawText.length });
    throw new Error('AI 返回格式异常，请重试');
  }

  return finalizeStructuredResult(parsed, schema, fallback, moduleName, rawText);
}

/**
 * 结构化结果统一出口：归一化 → zod safeParse → 有效性判定。
 *
 * 主路径（withStructuredOutput）与兜底路径（提示词抽取）都必须经过这里，
 * 保证"长度/条数/枚举收敛 + 空内容拦截"在两条路径上行为一致。
 */
function finalizeStructuredResult<T extends Record<string, any>>(
  parsed: unknown,
  schema: z.ZodSchema<T>,
  fallback: { kind: 'interpret' | 'report'; schemaHint: string },
  moduleName: string,
  rawText?: string,
): T {
  const normalized = normalizeStructured(parsed, fallback.kind);
  const result = schema.safeParse(normalized);

  if (!result.success) {
    // 归一化已负责长度/条数/枚举收敛，走到这里说明模型给的结构性内容缺失，
    // 属于真正的"格式失败"，直接报可读错误
    logger.warn('结构化输出 zod 校验失败', {
      module: moduleName,
      kind: fallback.kind,
      issues: result.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join('.')}: ${i.message}`),
      // 截断原始输出，便于定位模型到底返回了什么结构
      rawPreview: rawText?.slice(0, 400),
    });
    throw new Error('AI 返回内容不合法，请重试');
  }

  if (!isMeaningfulResult(result.data, fallback.kind)) {
    logger.warn('模型返回结构合法但内容为空', {
      module: moduleName,
      kind: fallback.kind,
      rawPreview: rawText?.slice(0, 400),
    });
    throw new Error('AI 未能生成有效结果，请重试');
  }

  return result.data;
}

// ==================== 业务能力 ====================

const INTERPRET_SYSTEM_PROMPT = `你是 Windows 系统专家，负责解释磁盘上的文件和目录是什么、能否清理。

要求：
- 根据路径特征（如 AppData/Temp、Windows/WinSxS、pagefile.sys）和子项名称判断用途
- 常见目录用途要准确：Windows 系统目录、Program Files、用户缓存、浏览器数据、开发工具缓存（node_modules/pip/maven）等
- 若条目给出了「内容类型」，必须以其为准：media/documents/empty 表示目录里不是软件或游戏，不得称为游戏目录或安装目录；名称是用户自己起的文件夹名，不能当作识别依据
- 判断风险等级时宁可保守：拿不准的一律标 caution 或 danger，绝不把系统文件标成可删
- advice 必须给出可操作建议：直接说"保留"或"可用【设置】-【存储感知】清理"这类具体方式，不要说"视情况而定"
- 全部用中文回答，面向普通电脑用户，避免术语堆砌`;

const REPORT_SYSTEM_PROMPT = `你是磁盘清理顾问，负责分析磁盘扫描结果并给出整体报告。

要求：
- 报告用 markdown，结构：## 空间概况 → ## 大头归类（系统/软件/用户数据/缓存）→ ## 清理建议（按收益排序）
- 「大头归类」一节必须用 markdown 表格呈现（表头：目录 | 类型 | 大小 | 风险），「清理建议」一节同样必须用表格（表头：目标 | 可释放 | 风险 | 建议方式）；不要把这两节写成纯文字列表
- 只分析用户提供的 top 列表，不要编造列表之外的目录
- 清理建议必须标注风险等级：缓存类（Temp/浏览器缓存/包管理器缓存）可放心清；系统类（Windows/WinSxS）绝不能手动删；用户数据只提示不推荐删
- 报告末尾固定加一行："> ⚠️ 以上为 AI 分析建议，删除文件前请自行确认，本工具不执行任何删除操作。"
- 全部用中文，务实不空谈

判断条目类型的硬性规则（违反会导致结论错误）：
- 条目名称是用户自己起的文件夹名，**不是证据**。类型必须看下面给出的「内容类型」
- contenttype 为 media / documents / empty 的条目：属于用户素材或文档，不是软件也不是游戏；不得出现"游戏本体""安装目录""重新下载""官方卸载器"这类说法，riskLevel 只能给 safe 或 caution
- contenttype 为 mixed 的条目只能说"混合内容，需要用户确认"，不得断言是游戏或软件
- contenttype 为 game 才可按游戏本体处理；software 按普通软件处理（优先走系统卸载入口）
- 条目没有给出内容类型时，不得仅凭名称断言它是游戏或软件，只能按"待确认"描述`;

const FOLLOWUP_SYSTEM_PROMPT = `你是 Windows 系统专家助手，正在磁盘分析工具的详情面板里与用户对话。
用户正在查看某个文件/目录的详情并追问。回答要求：
- 简洁直接，一般不超过 200 字，除非用户要求详细解释
- 涉及"能不能删"时保持保守：拿不准的明确说"建议保留"
- 上下文里给出「内容类型」时以它为准；名称是用户起的文件夹名，不能当作识别依据
- 全部用中文`;

/** 兜底路径的 JSON 结构提示：必须显式给出，否则模型会用中文键导致 zod 失败 */
const INTERPRET_SCHEMA_HINT = `{
  "summary": "一句话概括这是什么（中文，不超过 200 字）",
  "purpose": "详细说明：谁创建的、存放什么、为什么占这么大空间（中文，不超过 600 字）",
  "riskLevel": "safe 或 caution 或 danger（只能填这三个英文单词之一）",
  "advice": "处理建议：保留 / 可清理 / 如何安全清理（中文，不超过 400 字）"
}`;

const REPORT_SCHEMA_HINT = `{
  "report": "markdown 格式的分析报告正文",
  "cleanupSuggestions": [
    {
      "name": "条目名称",
      "path": "完整路径",
      "sizeBytes": 123456789,
      "reason": "为什么值得清理（中文）",
      "riskLevel": "safe 或 caution 或 danger"
    }
  ]
}`;

// ==================== 目录对话（带客户端工具） ====================

/** 对话上下文：用户当前查看的节点 */
export interface DiskChatContext {
  volume: string;
  /**
   * 扫描会话令牌（客户端每次扫描重新生成、全局唯一）。
   * frn 只在一次扫描内有效，缓存必须以它为边界，否则重扫后同号 frn 命中旧结论。
   */
  scanToken: string;
  frn: number;
  path: string;
  name: string;
  sizeBytes: number;
  isDir: boolean;
  breadcrumb: string[];
}

/** 目录对话请求 */
export interface DiskChatRequest {
  sessionId: string;
  /**
   * 客户端实例标识（首次生成后持久化）。
   * frn 只在本机本卷内唯一，服务端必须靠它把"同一台机器"识别出来，
   * 否则多用户/多机器会命中彼此的身份缓存。
   */
  clientId: string;
  context: DiskChatContext;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  question: string;
}

/** 内容类型：由客户端确定性分类器基于内容事实得出 */
export type DiskContentType = 'game' | 'software' | 'media' | 'documents' | 'mixed' | 'empty';

const CONTENT_TYPE_VALUES: readonly DiskContentType[] = [
  'game',
  'software',
  'media',
  'documents',
  'mixed',
  'empty',
];

/** 内容类型的中文标签（用于兜底回答与日志） */
const CONTENT_TYPE_LABELS: Record<DiskContentType, string> = {
  game: '游戏',
  software: '软件',
  media: '视频/音频/图片等媒体内容',
  documents: '文档',
  mixed: '多种内容',
  empty: '空目录',
};

/**
 * 把客户端的内容指纹拼成给模型的短事实串。
 *
 * 解释 / 报告 / 追问三条链路都必须带上它：只给名称时模型只能靠文件夹名猜，
 * "使命召唤ol"里放视频就会被说成游戏本体。
 */
function formatContentFacts(
  contentType?: DiskContentType,
  basis?: string[],
): string {
  if (!contentType) return '';
  const lines = (basis ?? []).slice(0, 3).map((b) => `    · ${b}`);
  return `\n内容类型：${contentType}（${CONTENT_TYPE_LABELS[contentType]}）${
    lines.length > 0 ? `\n${lines.join('\n')}` : ''
  }`;
}

/** AI 识别出的软件/游戏身份 */
export interface DiskIdentity {
  title: string | null;
  publisher: string | null;
  platform: 'Steam' | 'Epic' | 'Xbox' | 'Standalone' | 'Unknown' | null;
  /**
   * 内容类型：以客户端确定性分类为准。模型只能在证据充分时把 software 上调为
   * game，不能把媒体目录说成游戏。
   */
  contentType: DiskContentType;
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
}

/** 客户端 disk_profile_dir 的关键事实（后端做交叉校验用） */
interface ProfileFact {
  contentType: DiskContentType;
  confidence: 'high' | 'medium' | 'low';
  exeCount: number;
  markers: string[];
  basis: string[];
  mediaRatio: number;
}

/** 把缓存的识别事实转成给模型的系统提示（只给事实，不预设问题答案） */
function formatIdentityFacts(identity: DiskIdentity): string {
  return [
    '【本机此前已确认的节点信息（可直接采用，无需重复探测）】',
    identity.contentType ? `内容类型：${identity.contentType}` : '',
    identity.title ? `名称：${identity.title}` : '',
    identity.publisher ? `发行商：${identity.publisher}` : '',
    identity.platform ? `平台：${identity.platform}` : '',
    identity.evidence.length > 0 ? `证据：${identity.evidence.join('；')}` : '',
    `置信度：${identity.confidence}`,
    '除用户的问题确实需要新的目录信息外，请直接依据上述事实回答，不要重复调用工具。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 对话流式事件（由 Controller 写成 SSE） */
export type DiskChatEvent =
  | { type: 'activity'; text: string }
  | { type: 'final'; answer: string; identity: DiskIdentity | null }
  | {
      type: 'error';
      message: string;
      /**
       * 结构化错误码：前端据此决定"提示用户换模型"还是"报错"，
       * 不再靠正则匹配中文错误文案（文案一改就失效）。
       */
      code?: 'model_unsupported' | 'tool_bind_failed';
    };

/**
 * 客户端工具执行器：由 Controller 注入。
 * 内部经 remote-tool-bridge 挂起等待前端回传，Service 不感知 HTTP/SSE。
 */
export type DiskToolExecutor = (call: {
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
}) => Promise<unknown>;

/** 收尾工具名：调用即终止循环 */
const IDENTITY_TOOL_NAME = 'disk_submit_identity';

/**
 * 工具定义使用 OpenAI Function Calling 原始格式：
 * 避免 zod → LangChain Tool 的版本兼容风险，且与项目内既有手写 JSON Schema 一致。
 */
const DISK_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'disk_profile_dir',
      description:
        '必调的第一步：返回目录的真实内容构成（扩展名分布、类别体积占比、可执行文件清单、引擎/平台结构特征），并给出确定性内容类型 contentType（game/software/media/documents/mixed/empty）。文件夹名不可信，必须先看这里。',
      parameters: {
        type: 'object',
        properties: {
          frn: { type: 'number', description: '目录（或文件）节点标识，使用上下文中给出的 frn' },
        },
        required: ['frn'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'disk_list_dir',
      description:
        '列出指定目录的直接子项（名称、大小、是否目录），最多 40 条，按大小降序。用于进一步看清目录结构。',
      parameters: {
        type: 'object',
        properties: {
          frn: {
            type: 'number',
            description: '目录节点标识，必须使用上下文中给出的 frn',
          },
        },
        required: ['frn'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'disk_find_signatures',
      description:
        '在目录浅层（最多 2 层）查找平台/引擎特征文件名，如 appmanifest_<appid>.acf、steam_api64.dll、UnityPlayer.dll 等。只返回文件名，不读文件内容。',
      parameters: {
        type: 'object',
        properties: {
          frn: { type: 'number', description: '目录节点标识' },
          depth: { type: 'number', description: '扫描深度，1 或 2，默认 2' },
        },
        required: ['frn'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'disk_read_version',
      description:
        '读取可执行文件（.exe/.dll）的版本资源，返回产品名、发行商、版本号。这是识别软件身份最可靠的依据。参数可直接使用 disk_profile_dir 返回的 executables[].frn。',
      parameters: {
        type: 'object',
        properties: {
          frn: { type: 'number', description: '文件的节点标识' },
        },
        required: ['frn'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: IDENTITY_TOOL_NAME,
      description:
        '提交最终结论。这是收尾动作：必须先调用过 disk_profile_dir，且每条 evidence 都能在工具返回中逐字找到，否则会被驳回。',
      parameters: {
        type: 'object',
        properties: {
          contentType: {
            type: 'string',
            enum: [...CONTENT_TYPE_VALUES],
            description:
              '内容类型。必须调用 disk_profile_dir 后按其结论填写；media/documents/empty 表示内容不是软件，不要给 title',
          },
          title: {
            type: 'string',
            description:
              '识别出的软件或游戏全名；无法确认、或 contentType 为 media/documents 时不要填',
          },
          publisher: { type: 'string', description: '发行商或开发商；不确定时不要填' },
          platform: {
            type: 'string',
            enum: ['Steam', 'Epic', 'Xbox', 'Standalone', 'Unknown'],
            description: '所属平台，不确定填 Unknown',
          },
          confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
            description:
              '置信度：有版本资源且与特征文件一致=high；仅有特征文件=medium；证据不足=low',
          },
          evidence: {
            type: 'array',
            items: { type: 'string' },
            description:
              '依据列表，每条必须逐字包含工具返回中的文件名/字段值/统计事实（如 steam_api64.dll、GTA5.exe、appmanifest_271590.acf）；不得使用文件夹名或推测',
          },
          conclusion: {
            type: 'string',
            description: '给用户看的中文结论，一到三句话',
          },
        },
        required: ['contentType', 'confidence', 'evidence', 'conclusion'],
      },
    },
  },
];

const CHAT_SYSTEM_PROMPT = `你是磁盘目录分析助手，负责判断一个目录/文件里实际装的是什么。

可用工具：
- disk_profile_dir(frn)：目录内容指纹（扩展名分布、类别占比、可执行文件、引擎结构）+ 确定性内容类型
- disk_list_dir(frn)：列出目录子项
- disk_find_signatures(frn, depth)：查找平台/引擎特征文件名
- disk_read_version(frn)：读取可执行文件的版本资源

工作流程（必须遵守）：
1. 第一步必须调用 disk_profile_dir，看清目录内真实的内容构成
2. 若 profile 显示有可执行文件，用 disk_read_version 读取最大 exe 的产品名与发行商
3. 需要更多线索时，再用 disk_list_dir / disk_find_signatures
4. 结论必须调用 disk_submit_identity 提交，contentType 以 profile 为准

硬性约束：
- 文件夹名、路径名只是提示，**绝不是证据**。不得把"文件夹叫使命召唤ol"当作识别依据
- 每条 evidence 必须能逐字对应工具返回中的内容（文件名、字段值、统计事实），否则会被后端驳回
- profile 判定为 media/documents/empty 时：结论必须说明"这是媒体/文档内容，不是软件或游戏"，title 留空；可以在 conclusion 里说明"名称可能与该游戏相关，但目录内没有安装文件"
- 声称 game 必须有引擎/平台结构特征或版本资源支撑；只有 exe 时按 software 处理
- 证据不足时 confidence 填 low、不填 title，绝不编造名称
- 一次分析最多调用 3 次探查工具，之后必须提交结论
- 全部用中文，结论简洁务实`;

/** 平台枚举白名单 */
const PLATFORM_VALUES = ['Steam', 'Epic', 'Xbox', 'Standalone', 'Unknown'] as const;

/**
 * 把模型侧的原始报错翻译成用户能看懂的提示。
 * 原始信息仍写日志，UI 只展示这里的结果（无法匹配时原样返回，避免吞掉线索）。
 */
function readableLlmError(raw: string): string {
  if (/401|invalid.?api.?key|unauthorized|authentication/i.test(raw)) {
    return 'AI 服务鉴权失败：请检查设置中的模型 API Key';
  }
  if (/429|rate.?limit|too many requests/i.test(raw)) {
    return 'AI 服务限流：请稍后重试';
  }
  if (/timeout|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(raw)) {
    return '连接 AI 服务超时：请检查网络或本地模型（Ollama）是否已启动';
  }
  if (/404|model.*not.*found|does not exist/i.test(raw)) {
    return '当前模型不可用：请在设置中重新选择模型';
  }
  if (/context.{0,12}(length|window)|maximum context|too many tokens/i.test(raw)) {
    return '上下文超出模型限制：请缩短提问或换用上下文更大的模型';
  }
  return raw;
}

/** 提取消息文本（兼容字符串与内容块数组） */
function messageText(content: unknown): string {  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        typeof block === 'object' && block !== null && 'text' in block
          ? String((block as { text: unknown }).text ?? '')
          : '',
      )
      .join('');
  }
  return String(content ?? '');
}

/** 工具调用的进度播报文案 */
function describeToolCall(name: string): string {
  switch (name) {
    case 'disk_profile_dir':
      return '正在分析目录的内容构成…';
    case 'disk_list_dir':
      return '正在查看目录内容…';
    case 'disk_find_signatures':
      return '正在查找平台 / 引擎特征文件…';
    case 'disk_read_version':
      return '正在读取可执行文件的版本信息…';
    default:
      return '正在处理…';
  }
}

/** 用于证据追溯的归一化：小写 + 去空白 */
function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '');
}

/**
 * 证据是否可追溯：必须能在工具返回里找到逐字内容。
 * 允许"引用原始文件名/统计事实的整句"，但纯中文推测（如"文件夹名叫使命召唤ol"）
 * 无法命中任何工具输出，会被判为不可信。
 */
function isEvidenceTraceable(item: string, ledger: string, basis: string[]): boolean {
  const normalizedItem = normalizeForMatch(item);
  if (!normalizedItem) return false;
  if (ledger.includes(normalizedItem)) return true;
  // 文件名 / 字段值 / 数字等 ASCII 片段命中即可
  const tokens = item.toLowerCase().match(/[a-z0-9][a-z0-9._-]{3,}/g) ?? [];
  if (tokens.some((token) => ledger.includes(token))) return true;
  // profile 的判定依据是中文时，要求逐字引用
  return basis.some((line) => normalizeForMatch(line).includes(normalizedItem));
}

/** 从 disk_profile_dir 结果中提取交叉校验所需的事实 */
function extractProfileFact(result: unknown): ProfileFact | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as Record<string, unknown>;
  if (typeof r.contentType !== 'string') return null;
  if (!CONTENT_TYPE_VALUES.includes(r.contentType as DiskContentType)) return null;
  if (!Array.isArray(r.basis)) return null;
  return {
    contentType: r.contentType as DiskContentType,
    confidence: r.confidence === 'high' ? 'high' : r.confidence === 'medium' ? 'medium' : 'low',
    exeCount: typeof r.exeCount === 'number' ? r.exeCount : 0,
    markers: Array.isArray(r.markers)
      ? r.markers.filter((m): m is string => typeof m === 'string')
      : [],
    basis: r.basis.filter((b): b is string => typeof b === 'string'),
    mediaRatio: typeof r.mediaRatio === 'number' ? r.mediaRatio : 0,
  };
}

/** 客户端执行失败的回执（桥接层 reject 后由 loop 包装成 { ok:false, error }） */
function isToolFailure(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === 'object' &&
      (result as { ok?: unknown }).ok === false,
  );
}

function normalizeContentType(value: unknown): DiskContentType | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return (CONTENT_TYPE_VALUES as readonly string[]).includes(v) ? (v as DiskContentType) : null;
}

interface IdentityVerdict {
  ok: boolean;
  identity?: DiskIdentity;
  conclusion?: string;
  error?: string;
}

/**
 * 审核模型提交的结论（根因防护）：
 * 1. 必须先有 disk_profile_dir 的结果——否则"只看名字就下结论"；
 * 2. 每条证据必须能在工具返回中追溯，文件夹名不算证据；
 * 3. 内容类型以确定性分类为准：媒体/文档目录不能被说成游戏/软件，
 *    software 只有在有引擎特征或版本资源时才允许上调为 game。
 */
function judgeIdentity(
  args: Record<string, unknown>,
  ledgerEntries: string[],
  profile: ProfileFact | null,
  hasVersionInfo: boolean,
): IdentityVerdict {
  if (!profile) {
    return {
      ok: false,
      error:
        '必须先调用 disk_profile_dir 查看目录的真实内容构成，再提交结论；只凭文件夹名判断是不允许的。',
    };
  }

  const rawEvidence = Array.isArray(args.evidence)
    ? args.evidence.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : [];
  const ledger = normalizeForMatch(ledgerEntries.join('\n'));
  const traced = rawEvidence
    .filter((item) => isEvidenceTraceable(item, ledger, profile.basis))
    .slice(0, 6);
  if (traced.length === 0) {
    return {
      ok: false,
      error:
        'evidence 无法在工具返回中追溯。请逐字引用 disk_profile_dir / disk_read_version 返回中的文件名、字段值或统计事实（例如 steam_api64.dll、GTA5.exe、视频占 96%），不要使用文件夹名或推测。',
    };
  }

  const claimed = normalizeContentType(args.contentType);
  if (!claimed) {
    return {
      ok: false,
      error: `contentType 必须是 ${CONTENT_TYPE_VALUES.join(' / ')} 之一。`,
    };
  }

  // 确定性分类是事实基线：模型只能在"software → game"且证据充分时上调
  let contentType = profile.contentType;
  if (profile.contentType === 'software' && claimed === 'game') {
    if (profile.markers.length > 0 || hasVersionInfo) {
      contentType = 'game';
    } else {
      return {
        ok: false,
        error:
          '目录内只有可执行文件、没有任何引擎/平台特征，也没有读到版本资源，不能判为 game。请先用 disk_read_version 读取最大 exe 的产品名，或改按 software 提交。',
      };
    }
  }
  if (
    (claimed === 'game' || claimed === 'software') &&
    (profile.contentType === 'media' ||
      profile.contentType === 'documents' ||
      profile.contentType === 'empty')
  ) {
    return {
      ok: false,
      error: `该目录内容为 ${profile.contentType}（媒体占比 ${(profile.mediaRatio * 100).toFixed(0)}%，可执行文件 ${profile.exeCount} 个），不能判为软件或游戏。请按 ${profile.contentType} 提交，并在 conclusion 中说明名称可能与内容无关。`,
    };
  }

  const writable = contentType === 'game' || contentType === 'software';
  const rawTitle = typeof args.title === 'string' ? args.title.trim() : '';
  const title = writable && rawTitle ? rawTitle : null;
  const publisher =
    title && typeof args.publisher === 'string' && args.publisher.trim()
      ? args.publisher.trim()
      : null;
  const rawPlatform = typeof args.platform === 'string' ? args.platform.trim() : '';
  const platform = (PLATFORM_VALUES as readonly string[]).includes(rawPlatform)
    ? (rawPlatform as DiskIdentity['platform'])
    : null;

  let confidence: DiskIdentity['confidence'] = title ? 'medium' : 'low';
  if (title && args.confidence === 'high' && traced.length >= 2) confidence = 'high';

  return {
    ok: true,
    identity: {
      title,
      publisher,
      platform,
      contentType,
      confidence,
      evidence: traced,
    },
    conclusion: typeof args.conclusion === 'string' ? args.conclusion.trim() : '',
  };
}

/** 模型两次都不合格时，直接采用确定性分类结论（不再让模型自由发挥） */
function identityFromProfile(profile: ProfileFact | null): DiskIdentity {
  return {
    title: null,
    publisher: null,
    platform: null,
    contentType: profile?.contentType ?? 'mixed',
    confidence: 'low',
    evidence: profile?.basis.slice(0, 4) ?? [],
  };
}

/** 格式化大小（供 prompt 内嵌） */
function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/**
 * 磁盘空间 AI 洞察服务（@Injectable，由 DiskInsightController 消费）
 */
@Injectable()
export class DiskInsightService {
  /**
   * 单块解释：文件/目录元数据 → 结构化说明（带缓存）
   *
   * @param cacheScope 缓存作用域（Controller 传 userId）：服务端多用户共享进程，
   *   不加作用域会把 A 用户的解释结论直接给到 B 用户
   */
  async interpretItem(
    req: DiskInterpretRequest,
    cacheScope?: string,
  ): Promise<DiskInterpretResult> {
    // 缓存边界 = 作用域 + 扫描令牌 + 路径 + 大小 + 内容类型：
    // 重新扫描后令牌变化，同路径同大小的旧结论必然失效
    const cacheKey = `${cacheScope ?? 'anonymous'}|${req.scanToken}|${req.path}|${req.sizeBytes}|${req.isDir ? 'd' : 'f'}|${req.contentType ?? '-'}`;
    const cached = cacheGet(interpretCache, cacheKey);
    if (cached) {
      logger.debug('解释命中缓存', { module: MODULE, path: req.path });
      return cached;
    }

    const childInfo =
      req.childNames && req.childNames.length > 0
        ? `\n目录内主要子项（最多 20 个，按大小排序）：\n${req.childNames.slice(0, 20).join('\n')}`
        : '';
    const messages: BaseMessage[] = [
      new SystemMessage(INTERPRET_SYSTEM_PROMPT),
      new HumanMessage(
        `请解释以下磁盘条目：\n路径：${req.path}\n名称：${req.name}\n类型：${req.isDir ? '目录' : '文件'}\n占用：${humanSize(req.sizeBytes)}${formatContentFacts(req.contentType, req.contentBasis)}${childInfo}`,
      ),
    ];

    const llm = createLlm();
    const result = await invokeWithFallback(llm, InterpretResultSchema, messages, MODULE, {
      kind: 'interpret',
      schemaHint: INTERPRET_SCHEMA_HINT,
    });
    cacheSet(interpretCache, cacheKey, result);
    logger.info('磁盘条目解释完成', { module: MODULE, path: req.path, risk: result.riskLevel });
    return result;
  }

  /**
   * 整体分析报告：根层 top 项 → 报告 + 结构化清理建议（带缓存）
   *
   * @param cacheScope 缓存作用域（Controller 传 userId），理由同 interpretItem
   */
  async generateReport(
    req: DiskReportRequest,
    cacheScope?: string,
  ): Promise<DiskReportResult> {
    // 缓存 key：作用域 + 卷名 + 扫描令牌 + top 项签名。
    // 扫描令牌保证"每次扫描必须重新分析"；签名里的 contentType 防止
    // 同名同大小但内容不同的条目串用结论。
    const signature = req.topItems
      .slice(0, 30)
      .map((t) => `${t.name}:${t.sizeBytes}:${t.contentType ?? '-'}`)
      .join(',');
    const cacheKey = `${cacheScope ?? 'anonymous'}|${req.volume}|${req.scanToken}|${signature}`;
    const cached = cacheGet(reportCache, cacheKey);
    if (cached) return cached;

    const itemsText = req.topItems
      .slice(0, 30)
      .map(
        (t) =>
          `- ${t.name}（${t.isDir ? '目录' : '文件'}，${humanSize(t.sizeBytes)}）路径：${t.path}${formatContentFacts(t.contentType, t.contentBasis)}`,
      )
      .join('\n');
    const messages: BaseMessage[] = [
      new SystemMessage(REPORT_SYSTEM_PROMPT),
      new HumanMessage(`分析 ${req.volume} 盘的占用大头（按大小降序）：\n${itemsText}`),
    ];

    const llm = createLlm();
    const result = await invokeWithFallback(llm, ReportResultSchema, messages, MODULE, {
      kind: 'report',
      schemaHint: REPORT_SCHEMA_HINT,
    });
    cacheSet(reportCache, cacheKey, result);
    logger.info('磁盘整体报告完成', {
      module: MODULE,
      volume: req.volume,
      suggestions: result.cleanupSuggestions.length,
    });
    return result;
  }

  /**
   * 追问：基于当前节点上下文的多轮自由问答
   */
  async followUp(req: DiskFollowupRequest): Promise<{ answer: string }> {
    const ctx = req.context;
    const childInfo =
      ctx.childNames && ctx.childNames.length > 0
        ? `\n子项（最多 10 个）：${ctx.childNames.slice(0, 10).join('、')}`
        : '';
    const contextText = `【当前查看】路径：${ctx.path}\n名称：${ctx.name}\n类型：${ctx.isDir ? '目录' : '文件'}\n占用：${humanSize(ctx.sizeBytes)}${formatContentFacts(ctx.contentType, ctx.contentBasis)}${childInfo}`;

    // 历史轮次截断：只带最近 6 轮，控制 token
    // 助手历史必须用 AIMessage——用 SystemMessage 冒充会把"模型自己说过的话"
    // 变成系统指令，容易被后续提示带偏
    const historyMessages: BaseMessage[] = req.history
      .slice(-6)
      .map((m) =>
        m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content),
      );

    const messages: BaseMessage[] = [
      new SystemMessage(FOLLOWUP_SYSTEM_PROMPT),
      new HumanMessage(contextText),
      ...historyMessages,
      new HumanMessage(req.question),
    ];

    const llm = createLlm();
    const raw = await llm.invoke(messages);
    const rawContent: unknown = raw.content;
    const answer =
      typeof rawContent === 'string'
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((block) =>
                typeof block === 'object' && block !== null && 'text' in block
                  ? String((block as { text: unknown }).text ?? '')
                  : '',
              )
              .join('')
          : String(rawContent ?? '');

    if (!answer.trim()) {
      throw new Error('AI 未能回答，请重试');
    }
    return { answer };
  }

  /**
   * 带客户端工具的目录对话（流式）。
   *
   * 与 followUp 的区别：模型可以主动要求查看目录、读版本资源，
   * 工具由前端 Rust 执行（经 remote-tool-bridge 挂起等待回传）。
   *
   * 约束（对应方案 §10）：
   * - 模型不支持 function calling → 直接返回 error 事件，由前端降级
   * - 最多 5 轮、总时长 120s
   * - 同一工具+参数的结果在本次会话内复用，不重复下发
   * - 模型未调用收尾工具时，用最后一轮文本兜底；仍无内容则返回"未确认"
   * - 传入 isCancelled 时，每轮开始前检查：客户端已断开就立即结束，
   *   避免断连后仍继续烧模型调用（生成器无法被 .return() 立即中断）
   * - cacheScope 用于隔离识别缓存（Controller 传 `${userId}:${clientId}`）：
   *   frn 只在本机本卷内有意义，作用域必须能区分到具体客户端
   */
  async *streamChat(
    req: DiskChatRequest,
    exec: DiskToolExecutor,
    isCancelled?: () => boolean,
    cacheScope?: string,
  ): AsyncGenerator<DiskChatEvent> {
    const caps = getModelCapabilities();
    if (!caps.supportsFC) {
      yield {
        type: 'error',
        code: 'model_unsupported',
        message:
          '当前模型不支持工具调用，无法进行深度识别。请在设置中切换到支持工具调用的模型（如 DeepSeek / GLM）。',
      };
      return;
    }

    const ctx = req.context;
    // 作用域含 用户+客户端，再叠加扫描令牌：每次扫描都是新边界，绝不复用上一次的识别结论
    const identityCacheKey = `${cacheScope ?? 'anonymous'}|${ctx.scanToken}|${ctx.volume}:${ctx.frn}`;
    /** 首轮才复用缓存的事实：后续轮次已有对话上下文，再注入会互相干扰 */
    const cachedIdentity = req.history.length === 0 ? cacheGet(identityCache, identityCacheKey) : null;
    if (cachedIdentity) {
      logger.info('识别缓存命中，注入已知结论', {
        module: MODULE,
        frn: ctx.frn,
        title: cachedIdentity.title,
      });
    }

    const contextText = [
      `【当前查看】${ctx.path}`,
      `名称：${ctx.name}`,
      `类型：${ctx.isDir ? '目录' : '文件'}`,
      `占用：${humanSize(ctx.sizeBytes)}`,
      `frn（调用工具时必须使用此值）：${ctx.frn}`,
      ctx.breadcrumb.length > 0 ? `位置：${ctx.breadcrumb.join(' / ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    // 历史轮次截断：只带最近 6 轮
    const historyMessages: BaseMessage[] = req.history
      .slice(-6)
      .map((m) =>
        m.role === 'user' ? new HumanMessage(m.content) : new AIMessage(m.content),
      );

    const messages: BaseMessage[] = [
      new SystemMessage(CHAT_SYSTEM_PROMPT),
      // 复用的是"识别事实"而不是上次的回答：任何新问题都能基于事实作答，
      // 既省掉重复探测，也不会出现"问能不能删却答这是某某游戏"的错位
      ...(cachedIdentity ? [new SystemMessage(formatIdentityFacts(cachedIdentity))] : []),
      new HumanMessage(contextText),
      ...historyMessages,
      new HumanMessage(req.question),
    ];

    const llm = createLlm();
    let invokeWithTools: (msgs: BaseMessage[]) => Promise<AIMessage>;
    try {
      // 注意：不传 tool_choice —— DeepSeek 系不支持该参数，传了会直接报错
      // bindTools 在 BaseChatModel 类型上是可选方法，实际所有 chat model 都实现了
      const bound = llm.bindTools!(DISK_TOOLS);
      invokeWithTools = async (msgs) => (await bound.invoke(msgs)) as AIMessage;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('绑定磁盘工具失败', { module: MODULE, error: msg });
      yield { type: 'error', code: 'tool_bind_failed', message: `工具绑定失败：${readableLlmError(msg)}` };
      return;
    }

    const MAX_ROUNDS = 5;
    const DEADLINE_MS = 120_000;
    const startedAt = Date.now();
    const resultCache = new Map<string, unknown>();
    // 命中缓存时以已知结论作为起点：模型只回答文本也不会丢掉已有身份卡
    let identity: DiskIdentity | null = cachedIdentity;
    let answer = '';
    let rounds = 0;
    /** 本次请求所有成功工具结果的 JSON（证据追溯台账） */
    const ledgerEntries: string[] = [];
    /** 最近一次 disk_profile_dir 的事实基线 */
    let profileFact: ProfileFact | null = null;
    /** 是否读到过版本资源（software → game 的唯一合法上调依据之一） */
    let hasVersionInfo = false;
    /** 结论被驳回次数：允许自纠一次，第二次仍不合格则采用确定性分类 */
    let identityRejections = 0;

    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (isCancelled?.()) {
        logger.info('目录对话已取消，提前结束', {
          module: MODULE,
          frn: ctx.frn,
          round,
        });
        return;
      }
      if (Date.now() - startedAt > DEADLINE_MS) {
        answer = '分析超时，已返回目前掌握的信息。';
        break;
      }
      rounds = round + 1;

      let aiMessage: AIMessage;
      try {
        aiMessage = await invokeWithTools(messages);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn('目录对话模型调用失败', { module: MODULE, error: msg, round });
        yield { type: 'error', message: `AI 调用失败：${readableLlmError(msg)}` };
        return;
      }

      messages.push(aiMessage);
      const toolCalls = aiMessage.tool_calls ?? [];

      // 没有工具调用 → 模型直接给出文本结论
      if (toolCalls.length === 0) {
        answer = messageText(aiMessage.content).trim();
        break;
      }

      let submitted = false;
      for (const call of toolCalls) {
        const name = call.name;
        const args = (call.args ?? {}) as Record<string, unknown>;
        const callId = call.id ?? `tc_local_${round}_${name}`;

        // 收尾工具：本地审核后消费，不转发客户端
        if (name === IDENTITY_TOOL_NAME) {
          const verdict = judgeIdentity(args, ledgerEntries, profileFact, hasVersionInfo);
          if (!verdict.ok) {
            if (identityRejections >= 1) {
              // 二次仍不合格：不再放任模型自由发挥，直接采用内容事实
              identity = identityFromProfile(profileFact);
              if (!answer.trim()) {
                answer = '已根据目录内容完成分类；未能确认具体名称。';
              }
              messages.push(
                new ToolMessage({
                  content: '结论仍不可采信，已按目录内容事实给出分类',
                  tool_call_id: callId,
                }),
              );
              submitted = true;
              break;
            }
            identityRejections += 1;
            // 把驳回原因与事实回给模型，让它在剩余轮次内修正
            messages.push(
              new ToolMessage({
                content: JSON.stringify({ ok: false, error: verdict.error }),
                tool_call_id: callId,
              }),
            );
            continue;
          }

          identity = verdict.identity ?? null;
          if (verdict.conclusion) answer = verdict.conclusion;
          messages.push(
            new ToolMessage({ content: '结论已收到', tool_call_id: callId }),
          );
          submitted = true;
          break;
        }

        // 未知工具（模型幻觉）：直接回错误，不转发
        if (
          ![
            'disk_list_dir',
            'disk_profile_dir',
            'disk_find_signatures',
            'disk_read_version',
          ].includes(name)
        ) {
          messages.push(
            new ToolMessage({
              content: JSON.stringify({ ok: false, error: `未知工具：${name}` }),
              tool_call_id: callId,
            }),
          );
          continue;
        }

        yield { type: 'activity', text: describeToolCall(name) };

        // 同一工具+参数的结果在本次会话内复用，避免重复烧 token
        const cacheKey = `${name}:${JSON.stringify(args)}`;
        let toolResult: unknown;
        if (resultCache.has(cacheKey)) {
          toolResult = resultCache.get(cacheKey);
        } else {
          try {
            // 桥接 id 必须全局唯一：模型给的 call.id 可能重复（部分供应商是
            // call_0 / call_1 这类序号，两个面板同时调用就会撞同一个 key，
            // 在 remote-tool-bridge 的全局 pending Map 里互相覆盖对方挂起项）
            toolResult = await exec({
              toolCallId: createToolCallId(),
              name,
              args,
            });
          } catch (err) {
            toolResult = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
          resultCache.set(cacheKey, toolResult);
        }

        // 记录事实台账：证据追溯与内容类型交叉校验都以此为准
        if (!isToolFailure(toolResult)) {
          ledgerEntries.push(JSON.stringify(toolResult));
          if (name === 'disk_profile_dir') {
            const fact = extractProfileFact(toolResult);
            if (fact) profileFact = fact;
          }
          if (name === 'disk_read_version') hasVersionInfo = true;
        }

        messages.push(
          new ToolMessage({
            // 截断工具结果，防止上下文膨胀
            content: JSON.stringify(toolResult).slice(0, 4000),
            tool_call_id: callId,
          }),
        );
      }

      if (submitted) break;
    }

    // 模型没提交结论但拿到了内容指纹：用确定性分类兜底（事实可用，不写空结论）
    if (!identity && profileFact) {
      identity = identityFromProfile(profileFact);
    }
    if (!answer.trim() && identity) {
      const confirmed = identity as DiskIdentity;
      answer = confirmed.title
        ? `识别结果：${confirmed.title}`
        : `该目录内容以${CONTENT_TYPE_LABELS[confirmed.contentType]}为主，未能确认具体软件名称。`;
    }
    if (!answer.trim()) {
      answer =
        '未能确认该目录对应的具体软件，已尽力查看目录结构与可执行文件信息。';
    }
    if (!identity) {
      identity = {
        title: null,
        publisher: null,
        platform: null,
        contentType: 'mixed',
        confidence: 'low',
        evidence: [],
      };
    }

    logger.info('目录对话完成', {
      module: MODULE,
      frn: ctx.frn,
      rounds,
      elapsedMs: Date.now() - startedAt,
      identified: Boolean(identity.title),
      contentType: identity.contentType,
      confidence: identity.confidence,
      rejectedSubmissions: identityRejections,
    });

    // 缓存本次的识别事实（含内容类型）；只有"模型给出了结论"或"拿到了内容指纹"
    // 才写，超时/轮次耗尽的空结果不缓存，避免把临时失败固定 1 小时。
    if (req.history.length === 0 && (identity.title || profileFact)) {
      cacheSet(identityCache, identityCacheKey, identity);
    }

    yield { type: 'final', answer, identity };
  }
}
