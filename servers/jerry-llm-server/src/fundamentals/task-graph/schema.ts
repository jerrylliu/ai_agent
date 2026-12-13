import { z } from 'zod';

/**
 * 统一任务图（Task Graph）数据契约
 *
 * 设计目标：一次请求编译成一张 TaskPlan（1~6 个节点），节点按 capability
 * 绑定执行器。单节点计划走快路径（不调用规划 LLM），多节点计划由执行引擎
 * 逐节点执行并推送 agent_node 进度。
 */

/** 节点类型：决定前端图标与执行器类别 */
export const TaskNodeKindSchema = z.enum([
  'reason', // 纯推理：分析、对比、撰写
  'retrieve', // 检索：联网搜索 / 知识库召回
  'subgraph', // 长任务子图（研究 / 文档问答 / 评测运维 / 知识库运维）
  'tool', // 工具：生成文档 / 图表 / 图片 / 导图
  'approve', // 人工审批（预留，当前由工具内置 HITL 承担）
  'synthesize', // 汇总
]);
export type TaskNodeKind = z.infer<typeof TaskNodeKindSchema>;

export const TaskNodeSchema = z.object({
  /** 稳定节点标识：s1 / s2 …，汇总节点固定为 synthesizer */
  nodeId: z.string().min(1),
  kind: TaskNodeKindSchema,
  /** 前端展示名（中文，直接渲染到图上） */
  title: z.string().min(1).max(60),
  /** 交给执行器的子任务说明 */
  instruction: z.string().min(1).max(2000),
  /** 能力标识：llm.reason / retrieve.web / tool.generate_document … */
  capability: z.string().min(1),
  dependsOn: z.array(z.string()).default([]),
  /** 失败时允许跳过，不阻断汇总 */
  optional: z.boolean().default(false),
  timeoutMs: z.number().int().positive().optional(),
  /** 工具节点产物格式（docx / pdf / xlsx …） */
  format: z.string().optional(),
  policy: z
    .object({
      sideEffect: z.boolean().default(false),
      idempotencyKey: z.string().optional(),
    })
    .optional(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const TaskPlanSchema = z.object({
  runId: z.string().min(1),
  /** single：1 节点快路径（交给原链路）；multi：由任务图引擎执行 */
  mode: z.enum(['single', 'multi']),
  // 上限 8：文档问答子图的固定流水线有 7 个节点；编译器产出的计划不超过 6
  nodes: z.array(TaskNodeSchema).min(1).max(8),
  budget: z.object({
    maxRounds: z.number().int().min(1).max(5).default(1),
    maxTokens: z.number().int().positive().optional(),
    deadlineMs: z.number().int().positive().default(240_000),
  }),
  source: z.enum(['fast_path', 'supervisor', 'planner', 'compiler', 'degraded']),
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;

/** 节点执行结果 */
export interface TaskNodeResult {
  ok: boolean;
  /**
   * 供下游节点与最终回答使用的文本产物。
   * 工具节点不返回 text：它的产物是文件，"已生成文件"这类回执不能当回答。
   */
  text?: string;
  /** 失败原因 / 完成说明 */
  detail?: string;
}

/** 校验计划：依赖必须存在且无环（编译期与执行前各校验一次） */
export function validateTaskPlan(plan: TaskPlan): string | null {
  const ids = new Set(plan.nodes.map((node) => node.nodeId));
  if (ids.size !== plan.nodes.length) return '节点 id 重复';
  for (const node of plan.nodes) {
    for (const dep of node.dependsOn) {
      if (!ids.has(dep)) return `节点 ${node.nodeId} 依赖不存在的节点 ${dep}`;
    }
  }
  // 拓扑排序检测环
  const indegree = new Map<string, number>();
  plan.nodes.forEach((node) => indegree.set(node.nodeId, node.dependsOn.length));
  const queue = plan.nodes.filter((node) => node.dependsOn.length === 0);
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    for (const node of plan.nodes) {
      if (!node.dependsOn.includes(current.nodeId)) continue;
      const next = (indegree.get(node.nodeId) ?? 0) - 1;
      indegree.set(node.nodeId, next);
      if (next === 0) queue.push(node);
    }
  }
  return visited === plan.nodes.length ? null : '节点依赖存在环';
}

/** 按依赖顺序执行：无依赖的节点保持编译顺序（稳定输出） */
export function topoOrder(plan: TaskPlan): TaskNode[] {
  const byId = new Map(plan.nodes.map((node) => [node.nodeId, node]));
  const ordered: TaskNode[] = [];
  const done = new Set<string>();
  while (ordered.length < plan.nodes.length) {
    const next = plan.nodes.find(
      (node) =>
        !done.has(node.nodeId) &&
        node.dependsOn.every((dep) => done.has(dep) && byId.has(dep)),
    );
    if (!next) break; // validateTaskPlan 已保证无环，这里只做兜底
    ordered.push(next);
    done.add(next.nodeId);
  }
  return ordered;
}
