import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { TaskNode, TaskPlan } from './schema.js';

/**
 * 任务计划编译器（规则化，不调用 LLM）
 *
 * 职责：把「行为识别结果 + Supervisor 建议 + 用户话语」编译成一张 TaskPlan。
 * 设计取舍：
 *   - 规则化而非 LLM 规划：单步请求零额外调用；多步请求也能确定性复现，
 *     代价是拆分粒度较粗（按显式目标和工具需求拆），复杂语义拆分留给后续 planner。
 *   - 单节点计划返回 mode='single'，由调用方交回原链路（FC），延迟与现状一致。
 *   - 工具型交付物当前只接入文档生成：图片/图表/导图有各自的专用执行器，
 *     任务图出现这类交付物时整单交回 FC，不产出"名为图片实为文档"的错误产物。
 *   - 外部副作用（发邮件/磁盘操作）不在任务图内编排：需要人工审批，
 *     由 FC 单 Agent 工具循环的 HITL 承担，避免造一个假的"审批节点"。
 */

export interface CompileTaskPlanInput {
  question: string;
  routingRole?: string;
  /** 行为识别给出的工具型交付物（generate_document / generate_chart …） */
  deliverableTools: string[];
  /** 行为识别是否判定为检索类请求 */
  hasSearchAct: boolean;
  /** 行为识别是否判定为外部副作用（发邮件/写外部库） */
  hasSideEffect: boolean;
}

/**
 * 任务图能真正执行的工具型交付物（key）及产物格式
 *
 * 只有这里的工具会被编译成节点。图片/图表/导图有各自的专用执行器，
 * 任务图尚未接入，出现这类交付物时整单交回 FC，由 FC 的工具循环处理。
 */
const DELIVERABLE_META: Record<string, { format: string }> = {
  generate_document: { format: 'docx' },
};

/** 检索节点上限：为"分析 + 工具 + 汇总"各预留一个位置，总数不超过 6 */
const MAX_RETRIEVE_NODES = 3;

/** 分句用的连接词：用户描述多步任务时最常用的顺序标记 */
const CLAUSE_SPLIT =
  /[，,。；;：:\n]?\s*(?:首先|其次|然后|接着|最后|再|第一|第二|第三)\s*/;

/** 以这些动词开头的分句是"产出动作"，不是检索目标 */
const DELIVERABLE_CLAUSE = /^(生成|输出|整理成|写成|做成|导出|汇总|总结|形成)/;

/**
 * 抽取用户话语中的显式目标（最多 3 个）
 *
 * 优先级：
 *   1. 引号内容：用户明确点名的主题或文档标题，最可靠
 *   2. 顺序连接词分句：覆盖"先查 A，再查 B，最后生成文档"这类没有引号的说法，
 *      只保留有实质内容的分句，并剔除"生成/输出…"这类产出动作分句
 *   3. 都没有则返回空，由调用方用整句作为单一目标
 */
function extractTargets(question: string): string[] {
  const quoted = Array.from(
    question.matchAll(/[“"「『']([^”"」』']{2,60})[”"」』']/g),
  )
    .map((match) => match[1].trim())
    .filter(Boolean);
  if (quoted.length > 0) {
    return Array.from(new Set(quoted)).slice(0, MAX_RETRIEVE_NODES);
  }

  const clauses = question
    .split(CLAUSE_SPLIT)
    .map((clause) =>
      clause
        // 去掉"先/再/查/搜索/整理"这类动作词与句末语气词，只留主题。
        // 顺序词"先"不在分句正则里（它常出现在句首而非句间），这里一并剥掉。
        .replace(
          /^(帮我|请|麻烦|我想|需要)?\s*(?:先|再|接着)?\s*(查一下|查一查|查询|查找|查|搜索|检索|调研|对比|比较|看看|了解)\s*/,
          '',
        )
        .replace(/(这个|这份|这些)?(资料|文档|内容|信息|材料)$/, '')
        .replace(/[的了吗呢吧呀]+$/, '')
        .trim(),
    )
    .filter((clause) => clause.length >= 2 && clause.length <= 60)
    .filter((clause) => !DELIVERABLE_CLAUSE.test(clause));

  return Array.from(new Set(clauses)).slice(0, MAX_RETRIEVE_NODES);
}

function looksLikeRetrieval(question: string): boolean {
  return /查|搜索|检索|资料|新闻|进展|最新|调研/.test(question);
}

function looksLikeCompare(question: string): boolean {
  return /对比|比较|差异|区别|异同|\bvs\b/i.test(question);
}

function buildNode(
  nodeId: string,
  kind: TaskNode['kind'],
  title: string,
  instruction: string,
  capability: string,
  dependsOn: string[],
  extra?: Partial<TaskNode>,
): TaskNode {
  return {
    nodeId,
    kind,
    title,
    instruction,
    capability,
    dependsOn,
    optional: false,
    ...extra,
  };
}

/**
 * 编译任务计划
 *
 * 关键规则：
 *   1. 有检索意图 → 每个显式目标一个 retrieve 节点（没有显式目标则整句一个）
 *   2. 有对比意图，或"检索 + 文档" → 追加一个分析节点
 *   3. 有任务图可执行的工具型交付物 → 追加一个 tool 节点（依赖分析/素材节点）
 *   4. 末尾追加汇总节点；只有 1 个节点时不追加，整单交回 FC
 *
 * 编译只看用户话语本身：调用方不要把附件正文拼进 question，
 * 否则附件里的引号词会被当成检索目标。
 */
export function compileTaskPlan(input: CompileTaskPlanInput): TaskPlan {
  const runId = randomUUID();
  const question = input.question.trim();
  const targets = extractTargets(question);
  const retrieval = input.hasSearchAct || looksLikeRetrieval(question);
  const compare = looksLikeCompare(question);
  const requested = input.deliverableTools.filter(
    (tool, index, all) => all.indexOf(tool) === index,
  );
  const deliverables = requested.filter((tool) => tool in DELIVERABLE_META);
  const unsupported = requested.filter((tool) => !(tool in DELIVERABLE_META));

  const single = (source: TaskPlan['source']): TaskPlan => ({
    runId,
    mode: 'single',
    nodes: [
      buildNode(
        's1',
        'reason',
        '直接回答',
        question.slice(0, 2000) || '回答用户问题',
        'llm.reason',
        [],
      ),
    ],
    budget: {
      maxRounds: 1,
      deadlineMs: config.taskGraphDeadlineMs,
    },
    source,
  });

  // 外部副作用走 FC（HITL 在工具内部），任务图不接管
  if (input.hasSideEffect) {
    logger.info('任务图：请求含外部副作用，交由 FC 工具循环（内置人工确认）', {
      module: 'TaskGraphCompiler',
      runId,
      routingRole: input.routingRole,
    });
    return single('degraded');
  }

  // 含任务图执行不了的交付物（图片/图表/导图）：整单交回 FC，避免只完成一半
  if (unsupported.length > 0) {
    logger.info('任务图：请求含任务图未接入的交付物，交由 FC 工具循环', {
      module: 'TaskGraphCompiler',
      runId,
      routingRole: input.routingRole,
      tools: unsupported,
    });
    return single('degraded');
  }

  // 无检索、无对比、无交付物 → 单节点快路径
  if (!retrieval && !compare && deliverables.length === 0) {
    return single('fast_path');
  }

  const nodes: TaskNode[] = [];
  const retrieveIds: string[] = [];

  if (retrieval) {
    const queries =
      targets.length > 0
        ? targets
        : [question.replace(/先|再|然后|最后|帮我|请/g, '').slice(0, 80)];
    queries.slice(0, MAX_RETRIEVE_NODES).forEach((query) => {
      const nodeId = `s${nodes.length + 1}`;
      retrieveIds.push(nodeId);
      nodes.push(
        buildNode(
          nodeId,
          'retrieve',
          `检索：${query.slice(0, 18)}`,
          `检索并整理以下主题的关键信息：${query}`,
          'retrieve.mixed',
          [],
        ),
      );
    });
  }

  let lastTextNodeId: string | undefined =
    retrieveIds.length > 0 ? retrieveIds[retrieveIds.length - 1] : undefined;

  if (compare || (deliverables.length > 0 && retrieveIds.length > 0)) {
    const nodeId = `s${nodes.length + 1}`;
    nodes.push(
      buildNode(
        nodeId,
        'reason',
        compare ? '对比分析' : '整理素材',
        compare
          ? `基于工作区已检索的材料，逐维度对比分析：${question.slice(0, 120)}`
          : `基于工作区已检索的材料，整理成结构化正文：${question.slice(0, 120)}`,
        'llm.reason',
        [...retrieveIds],
      ),
    );
    lastTextNodeId = nodeId;
  }

  for (const tool of deliverables) {
    const meta = DELIVERABLE_META[tool];
    const nodeId = `s${nodes.length + 1}`;
    nodes.push(
      buildNode(
        nodeId,
        'tool',
        '生成文档',
        `把上游分析结果整理成文档正文：${question.slice(0, 80)}`,
        `tool.${tool}`,
        lastTextNodeId ? [lastTextNodeId] : [],
        { format: meta.format },
      ),
    );
    lastTextNodeId = nodeId;
  }

  if (nodes.length === 1) {
    // 只有单个检索节点：也交回原链路，避免为一次检索起执行引擎
    return { ...single('fast_path'), nodes };
  }

  nodes.push(
    buildNode(
      'synthesizer',
      'synthesize',
      '汇总',
      '把各节点产物整合成最终回答，说明产出了什么、结论是什么',
      'llm.synthesize',
      [lastTextNodeId ?? nodes[nodes.length - 1].nodeId],
    ),
  );

  const plan: TaskPlan = {
    runId,
    mode: 'multi',
    nodes,
    budget: {
      maxRounds: 1,
      deadlineMs: config.taskGraphDeadlineMs,
    },
    source: 'compiler',
  };

  logger.info('任务图：计划编译完成', {
    module: 'TaskGraphCompiler',
    runId,
    nodeCount: plan.nodes.length,
    kinds: plan.nodes.map((node) => `${node.nodeId}:${node.kind}`),
    routingRole: input.routingRole,
  });

  return plan;
}
