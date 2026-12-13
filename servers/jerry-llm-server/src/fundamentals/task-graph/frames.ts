import type { TaskPlan, TaskNode } from './schema.js';

/**
 * 长任务子图的静态计划骨架
 *
 * 四个子图的节点是固定流水线（不是 LLM 规划出来的），因此骨架在代码里静态定义，
 * 由子图 runner 在开跑前推送给前端。节点 id 必须与子图内部 emitNode 的 node 名一致，
 * 前端才能把 agent_node 进度挂到对应节点上。
 *
 * 说明：子图内部的 planner / confirm 不单独列节点——前端 DAG 自带"规划"节点，
 * confirm 属于交互，不是执行步骤。
 */

function node(
  nodeId: string,
  title: string,
  capability: string,
  dependsOn: string[],
  kind: TaskNode['kind'] = 'reason',
): TaskNode {
  return {
    nodeId,
    kind,
    title,
    instruction: title,
    capability,
    dependsOn,
    optional: false,
  };
}

function buildPlan(
  runId: string,
  nodes: TaskNode[],
): TaskPlan {
  return {
    runId,
    mode: 'multi',
    nodes,
    budget: { maxRounds: 1, deadlineMs: 600_000 },
    source: 'planner',
  };
}

/** 深度研究：检索 → 合并 → 事实校验 → 成文 */
export function buildResearchFramePlan(runId: string): TaskPlan {
  return buildPlan(runId, [
    node('searcher', '检索资料', 'retrieve.web', [], 'retrieve'),
    node('merger', '合并资料', 'llm.reason', ['searcher']),
    node('fact_checker', '事实校验', 'llm.reason', ['merger']),
    node('writer', '撰写报告', 'llm.reason', ['fact_checker']),
  ]);
}

/** 文档问答：采集 → 三项并行检查 → 评分 → 建议 → 报告 */
export function buildDocQaFramePlan(runId: string): TaskPlan {
  return buildPlan(runId, [
    node('collector', '读取文档', 'retrieve.kb', [], 'retrieve'),
    node('structure_checker', '结构检查', 'llm.reason', ['collector']),
    node('content_checker', '内容检查', 'llm.reason', ['collector']),
    node('media_checker', '媒体检查', 'llm.reason', ['collector']),
    node('scorer', '综合评分', 'llm.reason', [
      'structure_checker',
      'content_checker',
      'media_checker',
    ]),
    node('advisor_node', '改进建议', 'llm.reason', ['scorer']),
    node('reporter', '生成报告', 'llm.reason', ['advisor_node']),
  ]);
}

/** 评测运维：变更检测 → 用例选择 → 执行 → 分析 → 报告 */
export function buildEvalOpsFramePlan(runId: string): TaskPlan {
  return buildPlan(runId, [
    node('change_detector', '检测变更', 'llm.reason', []),
    node('case_selector', '选择用例', 'llm.reason', ['change_detector']),
    node('runner', '执行评测', 'retrieve.kb', ['case_selector']),
    node('analyzer', '结果分析', 'llm.reason', ['runner']),
    node('reporter', '生成报告', 'llm.reason', ['analyzer']),
  ]);
}

/** 知识库运维：采集 → 评估 → 修复 → 报告 */
export function buildKbOpsFramePlan(runId: string): TaskPlan {
  return buildPlan(runId, [
    node('collector', '采集知识库', 'retrieve.kb', [], 'retrieve'),
    node('assessor', '评估质量', 'llm.reason', ['collector']),
    node('fixer', '自动修复', 'llm.reason', ['assessor']),
    node('reporter', '生成报告', 'llm.reason', ['fixer']),
  ]);
}
