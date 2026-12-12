/**
 * fundamentals/supervisor/agent-registry.ts
 *
 * 【编排层】AgentCard 注册表 —— Supervisor 的"专员花名册"（方案第④项）。
 *
 * 设计原则（与 MCP Server 的 READONLY_TOOLS 同一声明式筛选模式）：
 *   - AgentCard 是能力声明：id + 擅长领域描述 + 工具白名单 + prompt 附加语 + 可移交目标
 *   - description 是 Supervisor LLM 决策的直接依据（进它的 prompt），必须写清中文边界
 *   - 注册表为空时 Supervisor 直接 direct_answer，行为与关闭开关时一致（验收标准①）
 *
 * 数据来源：初始 6 张卡（含 knowledge-ops）与 router/agent-router.ts 的 AGENTS 同源，
 * 同一份数据两种消费形态：agent-router 供关键词路由，本注册表供 LLM 编排。
 * 后续 Agent（第⑤⑥⑦项：深度研究/评测运维/入库质检）通过 registerAgent() 注册，不动本文件。
 *
 * AgentCard 与 agent-router.AgentConfig 的关系：
 *   AgentCard 是注册态（声明式、静态），AgentConfig 是运行态（FC 循环消费）。
 *   toAgentConfig() 负责转换，保证 FC 执行层无感知。
 */

import type { AgentConfig } from '../router/agent-router.js';

/** AgentCard：注册进 Supervisor 的 Agent 能力声明 */
export interface AgentCard {
  /** 唯一 id（同时是 Supervisor 决策的 next 枚举值） */
  id: string;
  /** 中文名（SSE agent_status 事件直接展示用） */
  name: string;
  /** 擅长领域描述——Supervisor 决策依据，写清边界（做什么/不做什么） */
  description: string;
  /** 工具白名单（未列出的工具不暴露给该 Agent；undefined = 不限制） */
  toolNames?: readonly string[];
  /** Agent 专属 system prompt 附加语 */
  systemPromptSuffix?: string;
  /** 可移交的下游 Agent id（第⑤项多跳 handoff 用，本期单跳仅声明） */
  handoffTo?: readonly string[];
}

// ==================== 注册表存储 ====================

/** 进程内注册表（Map 保证 O(1) 查找与注册顺序稳定） */
const registry = new Map<string, AgentCard>();

/**
 * 注册一个 Agent（重复 id 覆盖旧卡，便于热更新能力描述）
 */
export function registerAgent(card: AgentCard): void {
  if (!card.id || !card.name || !card.description) {
    throw new Error(
      `AgentCard 注册失败：id/name/description 必填（收到 id=${card.id}）`,
    );
  }
  registry.set(card.id, card);
  // console 级日志不需要——模块加载即注册，用 logger 会引入循环依赖风险，保持静默
}

/** 批量注册 */
export function registerAgents(cards: AgentCard[]): void {
  for (const card of cards) registerAgent(card);
}

/** 按 id 查询（不存在返回 undefined——Supervisor 据此走回落） */
export function getAgentCard(id: string): AgentCard | undefined {
  return registry.get(id);
}

/** 全部已注册 Agent（Supervisor prompt 用：展示花名册） */
export function listAgentCards(): AgentCard[] {
  return [...registry.values()];
}

/** 全部已注册 Agent id（Supervisor 决策枚举用） */
export function listAgentIds(): string[] {
  return [...registry.keys()];
}

/** 清空注册表（仅测试用） */
export function clearAgents(): void {
  registry.clear();
}

// ==================== AgentCard → AgentConfig 转换 ====================

/**
 * 把注册态 AgentCard 转为 FC 执行层消费的运行态 AgentConfig。
 * toolWhitelist 复制为数组（AgentConfig.toolWhitelist 是可变数组类型）。
 */
export function toAgentConfig(card: AgentCard): AgentConfig {
  return {
    // AgentConfig.role 现为 string（开放集合）：research/eval-ops 等长任务
    // 子图卡的 id 不在 AgentRole 内，此处如实透传，不再 as 强转。
    role: card.id,
    name: card.name,
    description: card.description,
    toolWhitelist: card.toolNames ? [...card.toolNames] : undefined,
    extraPrompt: card.systemPromptSuffix,
  };
}

// ==================== 初始注册（从 agent-router.AGENTS 迁移） ====================

/**
 * 初始 6 张卡：与 agent-router.ts 的 AGENTS 保持同一能力描述。
 * 关键词路由（agent-router）与 LLM 编排（Supervisor）共用这份边界定义，
 * 后续演进以 AgentCard 为准（关键词路由是它的降级形态）。
 */
export const DEFAULT_AGENT_CARDS: AgentCard[] = [
  {
    id: 'search',
    name: '信息检索专家',
    description:
      '专注于知识库搜索、联网搜索、网页抓取。用户想查找资料、查文档、搜网页、了解最新信息时选择。',
    toolNames: [
      'search_knowledge_base',
      'list_knowledge_base',
      'search_web',
      'crawl_webpage',
      'execute_workflow',
      'create_plan',
      'update_plan_step',
      'get_plan',
    ],
    systemPromptSuffix:
      '\n\n你当前是信息检索专家，请优先使用搜索类工具帮助用户查找信息。如果用户的需求是一个多步任务（如搜索后整理为图表/思维导图），请先尝试用 execute_workflow 触发预置流水线。',
    handoffTo: ['analysis', 'document'],
  },
  {
    id: 'analysis',
    name: '数据分析师',
    description:
      '专注于计算、图表生成、数据可视化。用户想算数、做统计、生成柱状图/折线图/饼图时选择。',
    toolNames: [
      'calculate',
      'generate_chart',
      'search_knowledge_base',
      'list_knowledge_base',
      'suggest_disk_cleanup',
      'execute_workflow',
      'create_plan',
      'update_plan_step',
      'get_plan',
    ],
    systemPromptSuffix:
      '\n\n你当前是数据分析师，请优先使用计算和图表工具。生成图表时务必调用 generate_chart 而非用文字描述。',
    handoffTo: ['search'],
  },
  {
    id: 'creative',
    name: '创意助手',
    description:
      '专注于图片生成、思维导图、创意表达。用户想画图、生成图片、做思维导图、文生图时选择。',
    toolNames: [
      'generate_image',
      'create_mindmap',
      'generate_chart',
      'search_knowledge_base',
      'execute_workflow',
      'create_plan',
      'update_plan_step',
      'get_plan',
    ],
    systemPromptSuffix:
      '\n\n你当前是创意助手，请优先使用 generate_image / create_mindmap 等可视化工具。生成图片或思维导图时务必调用对应工具，不要仅用文字描述。',
    handoffTo: ['search'],
  },
  {
    id: 'document',
    name: '文档管理专家',
    description:
      '专注于文档创建、生成可下载文件、更新、摘要、对比。用户想写一篇文档、生成 PDF/Word 等文件、更新/总结/对比知识库文档时选择。',
    toolNames: [
      // generate_document：产出可下载的文件（PDF/Word/Markdown 等）。
      // 之前遗漏导致"生成一个 PDF 文档"会命中文档专家、却因白名单没有该工具而回落 general，
      // 既多绕一层又容易让模型只用文字应付。文档类交付必须由文档专家直接携带该工具。
      'generate_document',
      'create_document',
      'update_document',
      'summarize_document',
      'compare_documents',
      'search_knowledge_base',
      'list_knowledge_base',
      'execute_workflow',
      'create_plan',
      'update_plan_step',
      'get_plan',
    ],
    systemPromptSuffix:
      '\n\n你当前是文档管理专家，请使用文档相关工具帮助用户管理知识库内容。用户要求生成可下载文档（如 PDF、Word、Markdown）时，必须调用 generate_document 真正产出文件，不要只用文字回答。',
    handoffTo: ['search'],
  },
  {
    id: 'knowledge-ops',
    name: '知识库运维专家',
    description:
      '专注于知识源与索引的运维：查看知识库状态、列出/新增/删除知识源、触发同步、重建索引。用户想维护"知识从哪来、是否同步成功、索引是否最新"时选择。不负责文档内容写作，写文档请交给 document。',
    toolNames: [
      'list_knowledge_sources',
      'get_knowledge_status',
      'add_knowledge_source',
      'delete_knowledge_source',
      'sync_knowledge_source',
      'rebuild_knowledge_index',
      'list_knowledge_base',
      'search_knowledge_base',
      'create_plan',
      'update_plan_step',
      'get_plan',
    ],
    systemPromptSuffix:
      '\n\n你当前是知识库运维专家，负责知识源与索引的生命周期管理。删除知识源、重建索引等破坏性操作必须先向用户确认影响范围，确认后再调用工具；不要代替用户编写文档正文。',
    handoffTo: ['document', 'search'],
  },
  {
    id: 'general',
    name: '通用助手',
    description:
      '处理日常对话、知识问答、闲聊等通用任务，享有完整工具能力。不确定该给哪个专家时选择。',
    systemPromptSuffix: '',
  },
];

// 模块加载即完成初始注册（与 agent-router 的静态 AGENTS 等价的启动时序）
registerAgents(DEFAULT_AGENT_CARDS);
