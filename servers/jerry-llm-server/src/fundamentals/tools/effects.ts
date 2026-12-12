/**
 * fundamentals/tools/effects.ts
 *
 * 【工具副作用分级】
 *
 * 企业级 Agent 的共同做法：副作用工具默认拒绝（deny-by-default），
 * 只有用户"明确要求"该副作用时，策略层才把它放进本轮允许集合。
 *
 * 这里把工具按影响面分为三类：
 *   - read：只读查询（搜索、知识库、天气、计算）
 *   - write：写本地/平台数据（生成资产、改文档、删文档）
 *   - external_side_effect：一旦执行就无法撤回的外部动作（发邮件/飞书、打开磁盘、跑工作流）
 *
 * 目前只对 external_side_effect 做"默认拒绝"，
 * 因为它们是本次事故（误发邮件）的直接风险面；其余类型保持现有行为。
 */
export type ToolEffect = 'read' | 'write' | 'external_side_effect';

export const TOOL_EFFECTS: Readonly<Record<string, ToolEffect>> = {
  // 外部副作用：不可撤回，必须由用户明确要求
  send_notification: 'external_side_effect',
  suggest_disk_cleanup: 'external_side_effect',

  // 写操作：修改本地/平台数据
  // execute_workflow 归为 write 而不是 external_side_effect：
  // 它只组合执行预置流水线里的内部工具（当前模板仅含 search/generate 这类读写步骤），
  // 本身不直接外发；若归为 external_side_effect 会被"默认拒绝"永久拦截，导致流水线不可用。
  // 未来若模板引入 send_notification 等外发步骤，需在执行层单独做副作用校验。
  execute_workflow: 'write',
  generate_image: 'write',
  generate_chart: 'write',
  create_mindmap: 'write',
  generate_document: 'write',
  create_document: 'write',
  update_document: 'write',
  update_document_meta: 'write',
  delete_document: 'write',
  restore_document_version: 'write',
  add_knowledge_source: 'write',
  delete_knowledge_source: 'write',
  sync_knowledge_source: 'write',
  rebuild_knowledge_index: 'write',
  toggle_document_favorite: 'write',
  toggle_feature: 'write',
  switch_model: 'write',
  manage_session: 'write',
  create_plan: 'write',
  update_plan_step: 'write',
};

export const EXTERNAL_SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(TOOL_EFFECTS)
    .filter(([, effect]) => effect === 'external_side_effect')
    .map(([name]) => name),
);

export function isExternalSideEffectTool(name: string): boolean {
  return EXTERNAL_SIDE_EFFECT_TOOLS.has(name);
}
