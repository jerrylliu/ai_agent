/**
 * Agent Router - 意图路由器
 *
 * 在 FC 循环开始前，根据用户输入快速判断意图，预先决定：
 * 1. 应启用哪个 Agent（决定 system prompt 和工具子集）
 * 2. 是否直接触发某个 Pipeline 模板（跳过 LLM 自行规划）
 *
 * 设计原则：
 * - 规则优先：用关键词匹配快速判断，避免 LLM Router 的延迟和成本
 * - LLM 兜底：规则无法判断时，回落到默认 Agent（不引入额外 LLM 调用）
 * - 透明降级：路由失败时不阻断主流程，仅在日志中标记
 *
 * 复用现有能力：
 * - selectToolsByQuery：基于关键词匹配工具
 * - TOOL_SEMANTIC_DESCRIPTIONS：现成的工具语义关键词
 */

import { logger } from '../logger';
import {
  hasPipelineTemplate,
  listPipelineTemplates,
} from '../workflow/pipeline-templates';
// P0-3 单一真相源：关键词路由的 Agent 配置从 Supervisor 注册表派生，
// 消灭"agent-router.AGENTS 与 DEFAULT_AGENT_CARDS 双轨维护"。
// 说明：agent-registry 仅用 `import type` 反引本文件的类型（编译期擦除），
// 因此这里的运行态 import 不构成循环依赖。
import {
  DEFAULT_AGENT_CARDS,
  toAgentConfig,
} from '../supervisor/agent-registry.js';

// ==================== Agent 定义 ====================

/** Agent 的"专长"标识 */
export type AgentRole =
  | 'general'
  | 'search'
  | 'analysis'
  | 'creative'
  | 'document'
  | 'knowledge-ops';

/** Agent 配置 */
export interface AgentConfig {
  /**
   * Agent 运行态标识 = AgentCard.id（开放集合）。
   * 刻意不声明为 AgentRole：research/eval-ops/doc-qa/kb-ops 等长任务子图
   * Agent 同样经由 toAgentConfig 转换，其 id 不在 AgentRole 内——之前用
   * `as AgentRole` 强转掩盖这一点，导致下游比较 research 时被迫再
   * `as string` 转回来。AgentRole 仅约束"关键词可路由"的子集。
   */
  role: string;
  /** Agent 名称 */
  name: string;
  /** Agent 简介 */
  description: string;
  /** Agent 应使用的工具子集（未列出的工具不暴露给该 Agent） */
  toolWhitelist?: string[];
  /** Agent 专属的额外 system prompt（追加到默认 prompt 之后） */
  extraPrompt?: string;
}

/** 路由结果 */
export interface RoutingResult {
  /** 选定的 Agent */
  agent: AgentConfig;
  /** 推荐预先触发的流水线（可选） */
  suggestedWorkflow?: { templateId: string; reason: string };
  /** 路由命中策略（用于调试）：rule=关键词规则 / fallback=规则未命中兜底 /
   *  llm_supervisor=LangGraph Supervisor LLM 决策 / supervisor_fallback=Supervisor 三层安全网回落 */
  matchedBy: 'rule' | 'fallback' | 'llm_supervisor' | 'supervisor_fallback';
  /** 命中分数（仅 rule 模式有意义） */
  score?: number;
}

// ==================== 预置 Agent（由注册表派生） ====================

/**
 * 关键词路由使用的 6 个基础 Agent 配置（含 knowledge-ops）。
 *
 * 单一真相源：定义在 supervisor/agent-registry.ts 的 DEFAULT_AGENT_CARDS，
 * 本文件只做运行态转换（toAgentConfig），不再重复维护 name/description/
 * toolWhitelist/extraPrompt。这样"关键词路由"与"LLM Supervisor 编排"看到
 * 的是同一份能力边界，改一处即两边同步。
 *
 * 注意：此处只取 DEFAULT_AGENT_CARDS 里的基础卡。research/eval-ops/doc-qa/
 * kb-ops 是长任务子图 Agent，启动后通过 registerAgent() 单独注册，只在
 * Supervisor 决策链路可达，关键词路由不参与（保持原有分工）。
 */
// Object.fromEntries 无法静态证明键对 AgentRole 全覆盖，此处 as 由下方
// 启动一致性校验兜底：缺卡时模块加载即抛错，而非运行时路由到 undefined。
const AGENTS: Record<AgentRole, AgentConfig> = Object.fromEntries(
  DEFAULT_AGENT_CARDS.map((card) => [card.id, toAgentConfig(card)]),
) as Record<AgentRole, AgentConfig>;

// ==================== 路由规则 ====================

/**
 * 关键词路由规则。每个 Agent 配一组高置信度关键词。
 * 命中任意一个关键词即得 1 分，分数最高的 Agent 胜出。
 * 平局时按 AGENT_PRIORITY 顺序选择。
 */
const ROUTING_KEYWORDS: Record<AgentRole, string[]> = {
  general: [],
  search: [
    '搜索',
    '搜',
    '查找',
    '查一下',
    '查询',
    '检索',
    '联网',
    '资料',
    '知识库',
    '文档里',
    '上传过',
    '最新',
    '新闻',
    '实时',
    '网页',
  ],
  analysis: [
    '计算',
    '算一下',
    '运算',
    '图表',
    '可视化',
    '柱状图',
    '折线图',
    '饼图',
    '雷达图',
    '数据',
    '统计',
    '分析',
  ],
  creative: [
    '画',
    '画图',
    '画一',
    '生成图',
    '生成图片',
    '文生图',
    '思维导图',
    '脑图',
    '导图',
  ],
  document: [
    '创建文档',
    '新建文档',
    '写一篇',
    '更新文档',
    '摘要',
    '对比文档',
    '总结文档',
    '文档版本',
  ],
  // 刻意不使用"知识库"作为关键词：它已属于 search 的高频词，重复会让
  // "搜索知识库资料"这类检索请求同时命中两个专家而回落 general。
  // 这里只保留"知识源/索引"这类运维动作词。
  'knowledge-ops': ['知识源', '索引', '重建索引'],
};

/**
 * 平局裁决优先级（前者优先）
 * 一般来说"具体能力 Agent" > "通用 Agent"
 */
const AGENT_PRIORITY: AgentRole[] = [
  'creative',
  'analysis',
  'document',
  'knowledge-ops',
  'search',
  'general',
];

// ==================== 启动一致性校验（fail-fast） ====================

/**
 * 关键词可路由的角色全集，从 ROUTING_KEYWORDS 派生（单一来源）。
 * 新增角色只需改 AgentRole 联合类型 + ROUTING_KEYWORDS + AGENT_PRIORITY，
 * 分数初始化/专家判定/卡片覆盖由下方校验和派生自动跟上，不再手工同步。
 */
const ALL_ROLES = Object.keys(ROUTING_KEYWORDS) as AgentRole[];

/**
 * 防止"加卡忘改类型/规则"的漂移再次发生（knowledge-ops 案例）：
 * 1. 每个 AgentRole 都必须有对应 DEFAULT_AGENT_CARDS 卡片；
 * 2. 每个非 general 角色都必须出现在 AGENT_PRIORITY 中。
 * 任一不满足直接在模块加载时抛错，而不是运行时静默路由异常。
 */
const missingCards = ALL_ROLES.filter(
  (role) => !DEFAULT_AGENT_CARDS.some((card) => card.id === role),
);
const missingPriority = ALL_ROLES.filter(
  (role) => role !== 'general' && !AGENT_PRIORITY.includes(role),
);
if (missingCards.length > 0 || missingPriority.length > 0) {
  throw new Error(
    `AgentRouter 一致性校验失败：缺 AgentCard [${missingCards.join(', ')}]，缺 AGENT_PRIORITY [${missingPriority.join(', ')}]——请在 agent-registry.DEFAULT_AGENT_CARDS / AGENT_PRIORITY 中补齐`,
  );
}

/**
 * Pipeline 模板触发关键词
 * 命中即提示"建议用此模板"，由 LLM 决定是否真正触发
 */
const PIPELINE_TRIGGERS: Array<{ templateId: string; keywords: string[][] }> = [
  {
    templateId: 'search_kb_and_mindmap',
    // 二维数组：每个内层数组都需要至少命中一个（AND-of-OR）
    keywords: [
      ['知识库', '资料', '文档里', '上传过'], // 知识库相关
      ['思维导图', '脑图', '导图'],
    ],
  },
  {
    templateId: 'web_search_and_mindmap',
    keywords: [
      ['联网', '最新', '实时', '新闻'], // 联网搜索相关
      ['思维导图', '脑图', '导图'],
    ],
  },
  {
    templateId: 'search_kb_and_chart',
    keywords: [
      ['知识库', '资料', '文档里', '上传过'],
      ['图表', '可视化', '柱状', '折线', '饼图', '雷达图', '数据图'],
    ],
  },
  {
    templateId: 'web_search_and_document',
    keywords: [
      ['联网', '最新', '实时', '新闻'],
      ['文档', '整理', '记录', '保存'],
    ],
  },
];

// ==================== 路由实现 ====================

/**
 * 主路由函数：根据用户输入决定使用哪个 Agent
 *
 * @param userInput 用户输入文本
 * @returns 路由结果（包含选定的 Agent 配置）
 */
export function routeRequest(userInput: string | undefined): RoutingResult {
  if (!userInput || userInput.trim().length === 0) {
    return {
      agent: AGENTS.general,
      matchedBy: 'fallback',
    };
  }

  const text = userInput.toLowerCase();

  // 计算每个 Agent 的关键词命中分数
  // 分数表从 ALL_ROLES 派生（不再手工罗列角色——那正是 knowledge-ops
  // 接入时漏改导致测试失败的同款漂移点）
  const scores = Object.fromEntries(
    ALL_ROLES.map((role) => [role, 0]),
  ) as Record<AgentRole, number>;

  for (const role of ALL_ROLES) {
    for (const kw of ROUTING_KEYWORDS[role]) {
      if (text.includes(kw.toLowerCase())) {
        scores[role] += 1;
      }
    }
  }

  // 找出最高分
  let maxScore = 0;
  for (const role of AGENT_PRIORITY) {
    if (scores[role] > maxScore) maxScore = scores[role];
  }

  // 复合意图检测：≥2 个专家 Agent 同时得分，说明任务横跨多个领域
  // （如"查天气→画图表→生成PDF→发邮件"）。单一专家的人格提示会压制跨域
  // 工具的使用倾向，此时回落到 general（完整能力兜底），人格与工具完整性二选一时保工具。
  const hitSpecialists = ALL_ROLES.filter(
    (role) => role !== 'general' && scores[role] > 0,
  );
  const isComposite = hitSpecialists.length >= 2;

  let selectedRole: AgentRole;
  if (maxScore === 0 || isComposite) {
    selectedRole = 'general';
  } else {
    // 平局按优先级裁决
    selectedRole =
      AGENT_PRIORITY.find((role) => scores[role] === maxScore) || 'general';
  }

  // 检查是否匹配某个 Pipeline 模板
  const suggestedWorkflow = matchPipelineTemplate(text);

  const result: RoutingResult = {
    agent: AGENTS[selectedRole],
    matchedBy: maxScore > 0 ? 'rule' : 'fallback',
    score: maxScore,
    suggestedWorkflow,
  };

  logger.info('Agent Router：路由决策', {
    module: 'AgentRouter',
    userInput: userInput.substring(0, 100),
    selectedAgent: selectedRole,
    matchedBy: result.matchedBy,
    score: maxScore,
    allScores: scores,
    hitSpecialists: hitSpecialists.join(', '),
    isComposite,
    suggestedWorkflow: suggestedWorkflow?.templateId,
  });

  return result;
}

/**
 * 匹配 Pipeline 模板
 * 规则：每组 keywords 数组都需要至少命中一个关键词（AND-of-OR）
 */
function matchPipelineTemplate(
  text: string,
): { templateId: string; reason: string } | undefined {
  for (const trigger of PIPELINE_TRIGGERS) {
    const allGroupsMatched = trigger.keywords.every((group) =>
      group.some((kw) => text.includes(kw.toLowerCase())),
    );
    if (allGroupsMatched && hasPipelineTemplate(trigger.templateId)) {
      const matchedKws = trigger.keywords
        .map((group) => group.find((kw) => text.includes(kw.toLowerCase())))
        .filter(Boolean)
        .join('+');
      return {
        templateId: trigger.templateId,
        reason: `命中关键词组合：${matchedKws}`,
      };
    }
  }
  return undefined;
}

/**
 * 获取所有 Agent 列表（供调试或前端展示）
 */
export function listAgents(): AgentConfig[] {
  return Object.values(AGENTS);
}

/**
 * 根据 role 获取 Agent 配置
 */
export function getAgent(role: AgentRole): AgentConfig {
  return AGENTS[role];
}

/**
 * 按 Agent 白名单对工具 schema 排序：白名单工具排到最前，其余工具保留但排后
 *
 * 设计变更（生产案例 2026-10-12 15:35）：原实现把白名单之外的工具"硬过滤"掉，
 * 导致复合任务（如"查天气→画图表→生成PDF→发邮件"）在专家 Agent 下看不到
 * 跨域工具，模型如实报告"工具未挂载"。现改为"优先级排序"：白名单工具排前
 * 获得模型注意力（保留专家聚焦的设计意图），但绝不隐藏任何已注册工具——
 * 工具可见性统一由注册门控 + 模型裁剪 + 动态工具选择三层管理。
 *
 * 当 Agent 未配置 toolWhitelist 时返回原列表（顺序不变）。
 */
export function applyAgentToolPriority(
  schemas: any[],
  agent: AgentConfig,
): any[] {
  if (!agent.toolWhitelist || agent.toolWhitelist.length === 0) {
    return schemas;
  }
  // 非白名单工具统一排到 MAX_SAFE_INTEGER 档：两两相减为 0（保持原相对顺序），
  // 与白名单档相减为极正值（排后）。不能用 Infinity——Infinity-Infinity=NaN 会让排序不可预测
  const NON_PRIORITY = Number.MAX_SAFE_INTEGER;
  const rank = new Map<string, number>(
    agent.toolWhitelist.map((name, index) => [name, index]),
  );
  const priorityOf = (schema: any): number => {
    const name = schema?.function?.name;
    return typeof name === 'string'
      ? (rank.get(name) ?? NON_PRIORITY)
      : NON_PRIORITY;
  };
  // Array.prototype.sort 为稳定排序（ES2019+）：同档工具保持原相对顺序
  const ordered = [...schemas].sort((a, b) => priorityOf(a) - priorityOf(b));
  logger.info('Agent Router：已应用工具白名单优先级（不再硬过滤）', {
    module: 'AgentRouter',
    agentRole: agent.role,
    totalCount: ordered.length,
    priorityTools: agent.toolWhitelist.join(', '),
  });
  return ordered;
}
