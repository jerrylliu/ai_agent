/**
 * fundamentals/acts/decide.ts
 *
 * 【统一请求决策】
 *
 * 所有下游（编排准入、tool_choice、提示注入、副作用拦截）都只读这一份决策，
 * 不再各自跑正则。决策是纯函数，便于单测与回归。
 */
import {
  SAFE_LOCKABLE_TOOLS,
  TOOL_ONLY_DELIVERABLES,
} from '../fc-intent.js';
import type { Act, ActClassificationResult } from './act-schema.js';
import {
  EXTERNAL_SIDE_EFFECT_TOOLS,
} from '../tools/effects.js';

/** act.target.kind -> 生成类工具 */
const TARGET_TOOL: Readonly<Record<string, string>> = {
  image: 'generate_image',
  chart: 'generate_chart',
  mindmap: 'create_mindmap',
  document: 'generate_document',
};

export interface RequestDecision {
  /** 原始 acts，便于日志与排查 */
  acts: Act[];
  source: ActClassificationResult['source'];
  /** 本轮要求产出的工具型交付物（图片/图表/导图/文档） */
  deliverableTools: string[];
  /** 单一且安全时锁定的工具（供 tool_choice 使用） */
  lockedTool?: string;
  /** 本轮允许执行的外部副作用工具（默认空 = 全部拒绝） */
  allowedSideEffectTools: Set<string>;
  /** 是否允许进入多轮编排 */
  orchestrationEligible: boolean;
  /** 是否期望模型真实调用生成类工具（用于嘴炮防线口径） */
  expectsToolUse: boolean;
  /** 是否需要向用户澄清 */
  needsClarification: boolean;
  reason: string;
}

/**
 * 由 acts + 上下文推导请求级决策。
 *
 * 规则：
 * 1. create(image/chart/mindmap/document) → 工具型交付物，禁止进入编排（编排无工具）。
 * 2. send / operate(disk) → 外部副作用，禁止进入编排，且只有明确 act 时才允许执行对应工具。
 * 3. 其余（chat/explain/search/modify）→ 允许编排（保持原有行为）。
 * 4. 副作用工具默认拒绝：allowedSideEffectTools 为空时，执行层必须拦截。
 */
export function decideRequest(
  classification: ActClassificationResult,
): RequestDecision {
  const acts = classification.acts ?? [];

  const deliverableTools: string[] = [];
  for (const act of acts) {
    if (act.type !== 'create' || act.confidence < 0.5) continue;
    const kind = act.target?.kind;
    const tool = kind ? TARGET_TOOL[kind] : undefined;
    if (!tool) continue;
    if (!TOOL_ONLY_DELIVERABLES.has(tool)) continue;
    if (!deliverableTools.includes(tool)) deliverableTools.push(tool);
  }

  const allowedSideEffectTools = new Set<string>();
  for (const act of acts) {
    if (act.confidence < 0.6) continue;
    if (act.type === 'send') allowedSideEffectTools.add('send_notification');
    if (act.type === 'operate' && act.target?.kind === 'disk') {
      allowedSideEffectTools.add('suggest_disk_cleanup');
    }
  }

  const orchestrationEligible =
    deliverableTools.length === 0 && allowedSideEffectTools.size === 0;

  const lockedTool =
    deliverableTools.length === 1 && SAFE_LOCKABLE_TOOLS.has(deliverableTools[0])
      ? deliverableTools[0]
      : undefined;

  const maxConfidence = acts.reduce(
    (max, a) => Math.max(max, a.confidence ?? 0),
    0,
  );
  const needsClarification =
    Boolean(classification.ambiguity) && maxConfidence < 0.6;

  const decisionParts: string[] = [];
  if (deliverableTools.length > 0) {
    decisionParts.push(`交付物工具=${deliverableTools.join('/')}`);
  }
  if (allowedSideEffectTools.size > 0) {
    decisionParts.push(`允许副作用=${[...allowedSideEffectTools].join('/')}`);
  }
  if (decisionParts.length === 0) {
    decisionParts.push(
      `无工具型交付物（acts=${acts.map((a) => a.type).join('/') || 'none'}）`,
    );
  }

  return {
    acts,
    source: classification.source,
    deliverableTools,
    lockedTool,
    allowedSideEffectTools,
    orchestrationEligible,
    expectsToolUse: deliverableTools.length > 0,
    needsClarification,
    reason: decisionParts.join('；'),
  };
}

/** 供执行层快速判断某工具是否被本轮策略拒绝 */
export function isSideEffectDenied(
  decision: RequestDecision | undefined,
  toolName: string,
): boolean {
  if (!decision) return false;
  if (!EXTERNAL_SIDE_EFFECT_TOOLS.has(toolName)) return false;
  return !decision.allowedSideEffectTools.has(toolName);
}
