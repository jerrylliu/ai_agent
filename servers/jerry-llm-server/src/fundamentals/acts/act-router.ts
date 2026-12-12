/**
 * fundamentals/acts/act-router.ts
 *
 * 【行为识别路由器】
 *
 * 优先用一次小模型结构化输出把用户话语分类成 acts；失败/超时/关闭时回落到
 * 高精度正则规则（保留关键短语识别，但补上了"回顾性引用"判断）。
 *
 * 关键设计（针对 2026-12 的真实事故）：
 *   "把刚刚生成的图片和图表解释一下"
 *   → 旧正则：命中"生成 + 图片/图表" → 误判为 create → 强制调用工具 → 误外发
 *   → 新规则：识别为 explain(previous_turn)，不产生任何 create / send act
 */
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { logger } from '../logger.js';
import { config } from '../config.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../model-provider.js';
import {
  ActClassificationSchema,
  type Act,
  type ActClassificationResult,
  type ActTargetKind,
} from './act-schema.js';

const ROUTER_TIMEOUT_MS = 6000;
const CACHE_MAX_SIZE = 500;
const CACHE_TTL_MS = 10 * 60 * 1000;

const ROUTER_SYSTEM_PROMPT = `你是用户意图分类器。请把用户这句话拆成若干"言语行为"(acts)，只输出结构化结果。

判定规则：
1. 只有用户"现在要求生成/创建"新产物时，才是 create；提到过去已生成的东西（"刚刚生成的图片""刚才的文档""上面的图表""生成的报告"）属于引用已有资产，应判为 explain 或 chat，绝不能判成 create。
2. 只有用户明确要求外发（发到邮箱、发给我、发到飞书、发送、寄给）时才是 send；"把…解释一下""把…总结一下""把…对比一下"不是 send。
3. 询问、解释、总结、对比、点评已有内容 → explain；检索、查询、查资料、查天气 → search；修改已有文档/会话 → modify；打开磁盘分析、执行本机操作 → operate；普通闲聊 → chat。
4. target.kind 取值：image / chart / mindmap / document / asset / email / feishu / disk / data / web / session / other。
5. target.ref：指代过去产物用 previous_turn；本轮新内容用 current；用户明确给出对象用 explicit；无法判断用 unspecified。
6. confidence 为 0~1 的置信度；实在无法判断时把 ambiguity 置为 true。`;

interface CacheEntry {
  value: ActClassificationResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

interface RouterChain {
  modelId: string;
  chain: {
    invoke: (
      messages: Array<SystemMessage | HumanMessage>,
      options?: Record<string, unknown>,
    ) => Promise<unknown>;
  };
}

let cachedChain: RouterChain | null = null;

function getRouterChain(): RouterChain['chain'] {
  const modelId = getCurrentModelId();
  if (cachedChain && cachedChain.modelId === modelId) {
    return cachedChain.chain;
  }
  const llm = createRateLimitedLLM({
    ...buildModelConfig(modelId),
    temperature: 0,
  });
  const chain = llm.withStructuredOutput(ActClassificationSchema, {
    name: 'classify_user_acts',
  }) as unknown as RouterChain['chain'];
  cachedChain = { modelId, chain };
  return chain;
}

function normalize(utterance: string): string {
  return utterance.replace(/\s+/g, ' ').trim();
}

function readCache(key: string): ActClassificationResult | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    cache.delete(key);
    return null;
  }
  // LRU：重新插入到末尾
  cache.delete(key);
  cache.set(key, hit);
  return hit.value;
}

function writeCache(key: string, value: ActClassificationResult): void {
  if (key.length > 300) return; // 超长文本不缓存，避免内存膨胀
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > CACHE_MAX_SIZE) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    cache.delete(oldest);
  }
}

/** 仅用于测试：清空路由器缓存与模型客户端缓存 */
export function __clearActRouterStateForTest(): void {
  cache.clear();
  cachedChain = null;
}

// ==================== 规则兜底 ====================

/** 指代过去已生成产物的表达（"刚刚生成的图片""刚才的文档""生成的报告"） */
const PAST_REFERENCE_PATTERN =
  /(?:刚才|刚刚|之前|上面|前面|上一条|上次|上一轮).{0,12}(?:图片|图表|思维导图|脑图|文档|报告|文件)|(?:生成|做|画|输出|导出|写)(?:了|的)(?:那|这)?(?:张|个|份|些)?.{0,6}(?:图片|图表|思维导图|脑图|文档|报告|文件)/;

/**
 * "仍在进行/即将进行"的创建动词。
 * 关键点：动词后紧跟「了 / 的」说明是已完成或定语用法（"生成的图片""做了两张"），
 * 属于对过去产物的引用，而不是新的创建请求。
 * 相比"帮我/给我 + 动词"这类宽泛标记，这个判定不受"帮我把刚刚生成的图片解释一下"
 * 这类夹带回顾时间的句式干扰（旧写法会把"帮我…生成"误判为新建）。
 */
const NEW_CREATE_VERB =
  /(?:生成|创建|制作|绘制|画|做|输出|导出|保存为|做成|撰写|整理成|写|来一张)(?!了|的)/;

const EXPLAIN_PATTERN =
  /解释|说明一下|讲解|讲讲|什么意思|怎么理解|解读|大白话|总结一下|概括一下|对比一下|分析一下/;

const SEND_PATTERN =
  /发到|发送到|发送给|发给我|发我|寄到|寄给|发邮件|邮件发给|发到邮箱|发到飞书|推送到|帮我发/;

const SEARCH_PATTERN =
  /搜索|搜一下|查一下|查查|查询|最新|最近.{0,8}(?:天气|新闻|消息|进展)|天气|新闻/;

const DISK_PATTERN =
  /打开.{0,8}(?:磁盘|清理)|磁盘分析|清理.{0,6}磁盘|扫描.{0,8}(?:c|d|e)\s*盘|扫描磁盘|(?:c|d|e)\s*盘.{0,8}(?:占用|空间|清理)/i;

const KIND_KEYWORDS: Array<{ kind: ActTargetKind; pattern: RegExp }> = [
  { kind: 'chart', pattern: /图表|柱状图|折线图|饼图|可视化/ },
  { kind: 'mindmap', pattern: /思维导图|脑图/ },
  { kind: 'image', pattern: /图片|照片|插画|壁纸|配图/ },
  { kind: 'document', pattern: /文档|报告|文件|word|pdf|excel|ppt|表格/ },
];

function pushAct(acts: Act[], act: Act): void {
  const duplicated = acts.some(
    (a) => a.type === act.type && a.target?.kind === act.target?.kind,
  );
  if (!duplicated) acts.push(act);
}

/**
 * 纯规则分类：同时用于兜底、影子模式对比和单元测试。
 * 关键修复点：先识别"回顾性引用"，引用型语句不会被当成 create。
 */
export function classifyActsWithRules(
  utterance: string,
): ActClassificationResult {
  const text = normalize(utterance).toLowerCase();
  if (!text) {
    return {
      acts: [{ type: 'chat', confidence: 0.2 }],
      ambiguity: false,
      source: 'rules',
    };
  }

  const isPastReference = PAST_REFERENCE_PATTERN.test(text);
  // 只有"未被 了/的 终结"的创建动词才算新请求；
  // "刚刚生成的图片 / 做的图表" 属于引用已有资产，不会进入 create 分支。
  const canCreate = NEW_CREATE_VERB.test(text);

  const acts: Act[] = [];

  if (canCreate) {
    for (const { kind, pattern } of KIND_KEYWORDS) {
      if (!pattern.test(text)) continue;
      const ref: 'previous_turn' | 'current' = isPastReference
        ? 'previous_turn'
        : 'current';
      pushAct(acts, {
        type: 'create',
        target: { kind, ref },
        confidence: 0.8,
      });
    }
  }

  if (SEARCH_PATTERN.test(text)) {
    pushAct(acts, {
      type: 'search',
      target: { kind: 'data', ref: 'unspecified' },
      confidence: 0.65,
    });
  }

  if (SEND_PATTERN.test(text)) {
    const channel: ActTargetKind = /飞书/.test(text) ? 'feishu' : 'email';
    pushAct(acts, {
      type: 'send',
      target: {
        kind: channel,
        ref: isPastReference ? 'previous_turn' : 'unspecified',
      },
      confidence: 0.9,
    });
  }

  if (DISK_PATTERN.test(text)) {
    pushAct(acts, {
      type: 'operate',
      target: { kind: 'disk', ref: 'unspecified' },
      confidence: 0.85,
    });
  }

  if (EXPLAIN_PATTERN.test(text)) {
    pushAct(acts, {
      type: 'explain',
      target: {
        kind: 'asset',
        ref: isPastReference ? 'previous_turn' : 'current',
      },
      confidence: isPastReference ? 0.85 : 0.7,
    });
  }

  if (acts.length === 0) {
    acts.push({ type: 'chat', confidence: 0.5 });
  }

  return { acts, ambiguity: false, source: 'rules' };
}

/** 纯寒暄/无文字内容不调用模型，直接判 chat */
function isPhatic(text: string): boolean {
  const t = normalize(text);
  if (!t) return true;
  // 纯标点 / 表情 / 纯数字（不含任何文字）没有可执行语义，直接判闲聊。
  // 注意：不能用"长度 ≤ 2"做短路——"画图""生图"这类两字指令会被误判成闲聊。
  if (!/\p{L}/u.test(t)) return true;
  return /^(你好|您好|hi|hello|嗨|在吗|谢谢|多谢|好的|ok|嗯+|哈+|早|晚安)[!！。.~～\s]*$/i.test(
    t,
  );
}

function sameActs(a: Act[], b: Act[]): boolean {
  const key = (acts: Act[]) =>
    acts
      .map((x) => `${x.type}:${x.target?.kind ?? '-'}:${x.target?.ref ?? '-'}`)
      .sort()
      .join('|');
  return key(a) === key(b);
}

/**
 * 交付物召回保护：LLM 是主判据，但可能漏掉用户明确的"新建产物"诉求
 * （例如把"生成一份 PDF"判成单纯搜索/闲聊），导致该产出的文件被静默丢弃。
 * 规则侧的 create 判定已被"了/的"守卫收紧，误报率很低，因此这里只做"补漏"：
 * 把规则命中、但 LLM 未给出的 create 行为合并进来，绝不删除或改写 LLM 的判断。
 *
 * @returns additions 为实际补入的 create 行为（空数组表示无需补漏）
 */
export function mergeRulesCreateActs(
  primary: ActClassificationResult,
  rules: ActClassificationResult,
): { result: ActClassificationResult; additions: Act[] } {
  const exists = (acts: Act[], act: Act): boolean =>
    acts.some(
      (a) => a.type === act.type && a.target?.kind === act.target?.kind,
    );
  const additions = rules.acts.filter(
    (a) => a.type === 'create' && !exists(primary.acts, a),
  );
  if (additions.length === 0) {
    return { result: primary, additions };
  }
  return {
    result: { ...primary, acts: [...primary.acts, ...additions] },
    additions,
  };
}

/**
 * 分类用户话语。永不抛错：任何异常都会回落到规则分类。
 */
export async function classifyActs(
  utterance: string,
  options: { hasImages?: boolean } = {},
): Promise<ActClassificationResult> {
  const text = normalize(utterance ?? '');
  if (!text) {
    return {
      acts: [{ type: 'chat', confidence: 0.2 }],
      ambiguity: false,
      source: 'rules',
    };
  }
  if (isPhatic(text) && !options.hasImages) {
    return {
      acts: [{ type: 'chat', confidence: 0.9 }],
      ambiguity: false,
      source: 'rules',
    };
  }

  const cacheKey = text;
  const cached = readCache(cacheKey);
  if (cached) {
    logger.debug('行为识别：命中缓存', {
      module: 'ActRouter',
      source: cached.source,
      acts: cached.acts.map((a) => a.type),
    });
    return cached;
  }

  const rulesResult = classifyActsWithRules(text);
  const startedAt = Date.now();

  // 影子模式：新路由器只观测、不改决策。便于灰度期对比两套口径。
  if (config.actRouterShadow) {
    let llmResult: ActClassificationResult | null = null;
    if (config.actRouterEnabled) {
      llmResult = await invokeRouter(text);
    }
    logger.info('行为识别（影子模式）', {
      module: 'ActRouter',
      shadow: true,
      utterance: text.substring(0, 120),
      rulesActs: rulesResult.acts.map((a) => `${a.type}:${a.target?.kind ?? '-'}`),
      llmActs: llmResult?.acts.map((a) => `${a.type}:${a.target?.kind ?? '-'}`) ?? null,
      disagreement: llmResult ? !sameActs(rulesResult.acts, llmResult.acts) : null,
      latencyMs: Date.now() - startedAt,
    });
    const shadowed: ActClassificationResult = {
      ...rulesResult,
      source: 'shadow-rules',
    };
    writeCache(cacheKey, shadowed);
    return shadowed;
  }

  if (config.actRouterEnabled) {
    const llmResult = await invokeRouter(text);
    if (llmResult) {
      // 交付物召回保护：LLM 漏掉的 create 由规则补入（只增不减）
      const { result: mergedResult, additions } = mergeRulesCreateActs(
        llmResult,
        rulesResult,
      );
      writeCache(cacheKey, mergedResult);
      logger.info('行为识别：LLM 分类完成', {
        module: 'ActRouter',
        source: 'llm',
        acts: mergedResult.acts.map(
          (a) => `${a.type}:${a.target?.kind ?? '-'}:${a.confidence}`,
        ),
        ambiguity: mergedResult.ambiguity,
        mergedFromRules: additions.map(
          (a) => `${a.type}:${a.target?.kind ?? '-'}`,
        ),
        latencyMs: Date.now() - startedAt,
        utterance: text.substring(0, 80),
      });
      return mergedResult;
    }
  }

  writeCache(cacheKey, rulesResult);
  logger.info('行为识别：规则兜底', {
    module: 'ActRouter',
    source: 'rules',
    acts: rulesResult.acts.map((a) => `${a.type}:${a.target?.kind ?? '-'}`),
    latencyMs: Date.now() - startedAt,
    utterance: text.substring(0, 80),
  });
  return rulesResult;
}

async function invokeRouter(
  text: string,
): Promise<ActClassificationResult | null> {
  try {
    const chain = getRouterChain();
    const invokePromise = chain.invoke(
      [new SystemMessage(ROUTER_SYSTEM_PROMPT), new HumanMessage(text)],
      {},
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`act router timeout ${ROUTER_TIMEOUT_MS}ms`)),
        ROUTER_TIMEOUT_MS,
      ).unref?.();
    });
    const raw = await Promise.race([invokePromise, timeoutPromise]);
    const parsed = ActClassificationSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn('行为识别：LLM 返回不符合 schema，回落规则', {
        module: 'ActRouter',
        issues: parsed.error.issues?.map((i) => i.message).slice(0, 3),
      });
      return null;
    }
    return { ...parsed.data, source: 'llm' };
  } catch (err) {
    logger.warn('行为识别：LLM 分类失败，回落规则', {
      module: 'ActRouter',
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
