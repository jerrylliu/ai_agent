/**
 * fundamentals/fc-intent.ts
 *
 * 【支撑层】防嘴炮·工具意图检测 + 纯寒暄/实质问题判定（纯函数，无 IO）。
 *
 * 设计哲学（参考 OpenAI Cookbook / Anthropic Tool Use Guide）：
 * - 不试图覆盖所有 NLU 场景，而是用"高置信度白名单"覆盖最常见的
 *   多媒体生成场景，因为这类场景模型最容易"嘴炮"（输出文字而不调工具）。
 * - 查询类（搜索/天气/计算）保留 auto，让模型自己决定。
 * - 无法判断时返回 shouldForce=false，由 LLM 自行决定。
 *
 * 关联：fundamentals/fc-loop.ts（防线 1/2 调用方）、fundamentals/mouth-cannon-guard.ts（防线 3）。
 */

import { matchesDiskIntent } from './disk-intent.js';

// ==================== 防嘴炮·工具意图检测 ====================
/**
 * 用户意图检测结果
 */
export interface ToolIntentDetection {
  /** 是否需要强制 LLM 必须调用工具（true 时 tool_choice 不能用 auto） */
  shouldForce: boolean;
  /** 仅在"恰好命中一个意图"时给出；多意图时为 undefined，避免互相遮蔽 */
  specificTool?: string;
  /** 本轮命中的全部工具意图（规则表顺序，天然去重） */
  matchedTools: string[];
  /** 命中的判断依据（用于日志和调试） */
  reason: string;
}

/**
 * 允许首轮硬锁 tool_choice 的工具白名单。
 *
 * 只放"无副作用、可重复执行"的工具：锁错最多多生成一张图 / 多弹一张卡片，用户可忽略。
 * send_notification / delete_* / manage_session 等有副作用的工具**永不硬锁**：
 * 命中时只降级为 tool_choice='required'，由模型自行选择 + HITL 确认兜底。
 */
export const SAFE_LOCKABLE_TOOLS: ReadonlySet<string> = new Set([
  'generate_image',
  'create_mindmap',
  'generate_chart',
  'generate_document',
  'suggest_disk_cleanup',
]);

/**
 * 只能由工具产出的交付物。
 *
 * 这些产物无法靠纯文本 LLM 生成，而多 Agent 编排的节点没有工具绑定，
 * 因此这类请求必须交给 FC 单 Agent 工具循环（一轮可连续调多个工具），
 * 不能进编排——否则会空跑多轮 LLM 却产不出图，既慢又答不对。
 */
export const TOOL_ONLY_DELIVERABLES: ReadonlySet<string> = new Set([
  'generate_image',
  'generate_chart',
  'create_mindmap',
  // 文档（PDF/Word/Excel/HTML）只能由工具产出，编排节点无工具绑定
  'generate_document',
]);

/** 请求是否包含只能由工具产出的交付物（用于编排准入拦截） */
export function hasToolOnlyDeliverable(userMessage: string): boolean {
  return detectToolIntent(userMessage).matchedTools.some((tool) =>
    TOOL_ONLY_DELIVERABLES.has(tool),
  );
}

// ---- 动词集合：表示"创造、产出某物"的所有常见说法 ----
// 中英文混合，覆盖正式/口语/敬语/祈使
const CREATE_VERBS =
  '生成|创建|制作|做(?:一|个|出)?|画|绘制|帮我.{0,5}(?:做|画|生成|搞|弄|来)|给我.{0,5}(?:做|画|生成|来)|来.{0,3}个|来.{0,3}张|输出|产出|create|generate|make|draw|build|design';

// ---- generate_image：图片/图像/照片/海报/封面/插画 ----
// 兼容 "XX图"（风景图、星空图、海报图等任意 N 字定语 + 图）
const IMAGE_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:图片|图像|照片|海报|封面|插画|插图|画作|画|壁纸|头像|logo|图$|图[，。、；！？\\s]|image|photo|picture|poster|illustration|wallpaper|avatar)`,
  'i',
);

// ---- create_mindmap：思维导图/脑图/知识图谱（结构化） ----
const MINDMAP_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:思维导图|脑图|知识图谱|结构图|大纲图|mindmap|mind map)`,
  'i',
);

// ---- generate_chart：图表/折线图/柱状图/饼图/雷达图/趋势图 ----
const CHART_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}).{0,20}(?:图表|折线图|柱状图|条形图|饼图|雷达图|散点图|趋势图|分布图|占比图|chart|line chart|bar chart|pie chart|radar chart)`,
  'i',
);

// ---- generate_document：文档/报告/Word/PDF/Excel（明确导出动作 + 文档实体） ----
// 与图片/图表同理：文档只能由工具产出，不能让编排空跑
const DOCUMENT_INTENT_PATTERN = new RegExp(
  `(?:${CREATE_VERBS}|导出|输出|保存为|写成|整理成|汇总成|做成).{0,20}(?:文档|报告|word|pdf|excel|pptx?|表格|附件)`,
  'i',
);

// ---- send_notification：发邮件/发送到邮箱（明确动作 + 邮箱实体） ----
// 仅当同时出现"发/发送"和"邮箱/邮件/email"才触发，避免误判"我邮箱是 xxx"
const SEND_EMAIL_INTENT_PATTERN =
  /(?:发送?|寄|email).{0,30}(?:邮箱|邮件|email|@)/i;

// ---- suggest_disk_cleanup：清理/扫描磁盘（需同时命中"对象 + 诉求"） ----
// 规则本体在 fundamentals/disk-intent.ts 中共享（工具执行守卫也用同一份，避免两处漂移）

// ---- 兜底：用户明确说"调用工具"等元描述（罕见但存在） ----
const META_TOOL_INTENT_PATTERN = /调用.{0,5}工具|use.{0,5}tool|call.{0,5}function/i;

/**
 * 单条意图规则（数据驱动）
 *
 * 旧实现是 if-return 链，命中第一条就返回，导致"扫描C盘并发邮箱"只识别出邮件。
 * 改为规则表后：全部规则都会被检查，多意图全部收集，顺序不再决定谁遮蔽谁。
 */
interface IntentRule {
  tool: string;
  reason: string;
  match: (text: string) => boolean;
}

const INTENT_RULES: readonly IntentRule[] = [
  {
    tool: 'generate_image',
    reason: '匹配图片生成关键词',
    match: (text) => IMAGE_INTENT_PATTERN.test(text),
  },
  {
    tool: 'create_mindmap',
    reason: '匹配思维导图关键词',
    match: (text) => MINDMAP_INTENT_PATTERN.test(text),
  },
  {
    tool: 'generate_chart',
    reason: '匹配图表生成关键词',
    match: (text) => CHART_INTENT_PATTERN.test(text),
  },
  {
    tool: 'generate_document',
    reason: '匹配文档生成关键词',
    match: (text) => DOCUMENT_INTENT_PATTERN.test(text),
  },
  {
    tool: 'send_notification',
    reason: '匹配邮件发送关键词',
    match: (text) => SEND_EMAIL_INTENT_PATTERN.test(text),
  },
  {
    tool: 'suggest_disk_cleanup',
    reason: '匹配磁盘清理意图',
    match: (text) => matchesDiskIntent(text),
  },
];

/**
 * 根据用户消息检测是否表达了"必须调用工具"的意图。
 *
 * 设计哲学（参考 OpenAI Cookbook / Anthropic Tool Use Guide）：
 * - 不试图覆盖所有 NLU 场景，而是用"高置信度白名单"覆盖最常见的
 *   多媒体生成场景，因为这类场景模型最容易"嘴炮"（输出文字而不调工具）。
 * - 查询类（搜索/天气/计算）保留 auto，让模型自己决定（这些工具不调
 *   也能用知识回答，强制反而可能影响体验）。
 * - 无法判断时返回 shouldForce=false，由 LLM 自行决定。
 *
 * 命中示例：
 *   "生成一张星空图片"      → specificTool='generate_image'
 *   "画一个西安天气图表"    → specificTool='generate_chart'
 *   "做一个前端学习思维导图" → specificTool='create_mindmap'
 *   "扫描C盘并发到邮箱"     → matchedTools=['send_notification','suggest_disk_cleanup']（多意图不锁单一工具）
 *   "帮我做点什么"           → shouldForce=false（太模糊）
 */
export function detectToolIntent(userMessage: string): ToolIntentDetection {
  if (!userMessage || userMessage.trim().length === 0) {
    return { shouldForce: false, matchedTools: [], reason: '空消息' };
  }
  const text = userMessage.toLowerCase();

  // 收集全部命中意图（不再"首个命中就返回"）：多意图时谁也不会遮蔽谁
  const matched = INTENT_RULES.filter((rule) => rule.match(text));
  if (matched.length > 0) {
    return {
      shouldForce: true,
      // 只有恰好一个意图才给出 specificTool，多意图交给模型/DM 自选
      specificTool: matched.length === 1 ? matched[0].tool : undefined,
      matchedTools: matched.map((rule) => rule.tool),
      reason: matched.map((rule) => rule.reason).join('；'),
    };
  }

  if (META_TOOL_INTENT_PATTERN.test(text)) {
    return {
      shouldForce: true,
      matchedTools: [],
      reason: '用户明确要求调用工具',
    };
  }

  return { shouldForce: false, matchedTools: [], reason: '未识别强烈工具意图' };
}

/**
 * 判断用户消息是否是"实质性问题"（需要查询知识库的候选）。
 *
 * 用于决定是否强制调用 search_knowledge_base：
 * - 问候/闲聊（"你好""谢谢"）→ 不强制，直接回答
 * - 纯指令（"生成图片""画图表"）→ 不强制，已有 detectToolIntent 处理
 * - 实质性问题（"武器室规范是什么""怎么申请""3.2.4条说了什么"）→ 强制查知识库
 *
 * 判断标准：消息长度足够（>=4字）且不是纯问候/感谢/确认。
 */
/**
 * 判断用户消息是否是"纯问候/感谢/确认/告别"等寒暄客套。
 *
 * 这类消息按定义不需要任何工具——既不查知识库，也不生成多媒体。
 * 用于在 FC 首轮把 tool_choice 确定性设为 'none'，根治 auto 模式下
 * 模型"手痒"乱调 list_knowledge_base 等无参工具的问题（不依赖模型遵守提示词）。
 */
const GREETING_PATTERNS: RegExp[] = [
  /^(你好|您好|hi|hello|hey|嗨|哈喽|哈啰|早上好|中午好|下午好|晚上好|早安|晚安)[\s!！.。?？呀啊哦~]*$/i,
  /^(谢谢|感谢|多谢|thx|thanks|thank you|3q)[\s!！.。你您~]*$/i,
  /^(好的|明白|了解|收到|ok|okay|好|嗯|哦|嗯嗯|行|可以)[\s!！.。~]*$/i,
  /^(再见|拜拜|bye|goodbye|88)[\s!！.。~]*$/i,
  /^(在吗|在么|在不在)[\s!！.。?？~]*$/i,
];

export function isPureGreeting(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return GREETING_PATTERNS.some((p) => p.test(trimmed));
}

export function isSubstantiveQuery(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;

  // 纯问候/感谢/确认/闲聊 → 不需要查知识库
  if (isPureGreeting(trimmed)) return false;

  return true;
}
