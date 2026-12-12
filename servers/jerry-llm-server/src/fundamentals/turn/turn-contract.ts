/**
 * fundamentals/turn/turn-contract.ts
 *
 * 【契约层】会话回合动作（TurnAction）与作业（Job）的统一定义。
 *
 * 解决的根本问题：
 *   过去系统里只有"消息（message）"，没有"操作（action）"。
 *   用户输入"重试 / 继续 / 取消 / 换个角度"时，这些**指代型指令**会被当成
 *   新的内容任务，进入路由与研究管线（例如把"重试"当成研究主题）。
 *
 * 这里把"用户这一回合要做什么"抽象成显式契约：
 *   用户话语 ──TurnResolver（结合会话作业状态）──► TurnAction + 自包含文本
 *   执行层只允许消费解析后的自包含文本，不再直接读原始话语。
 *
 * 不变量（后续所有实现必须遵守）：
 *   1. 执行层（Supervisor / 长任务子图 / 编排 / FC）只消费 effectiveText；
 *   2. 每个动作都落到同一个 TurnJob 上（重试 = 拿原作业再跑，不是新消息）；
 *   3. 重放类动作默认禁止自动重放外部副作用（邮件/飞书/工作流）。
 */

import { z } from 'zod';

// ==================== 动作 ====================

/**
 * 回合动作类型。
 *
 * 这是"这一类问题"的完整集合，新增口语表达只需要在 resolver 的规则里
 * 补一个同义词，不需要改任何入口（聊天/飞书/UI 按钮共用）。
 */
export const TurnActionKindSchema = z.enum([
  /** 新的内容任务（默认） */
  'new_task',
  /** 重放上一轮请求（失败/超时后重试） */
  'retry',
  /** 基于上一轮重新生成（等价于"换个答案"） */
  'regenerate',
  /** 继续上次未完成的任务（确认/恢复） */
  'continue',
  /** 取消当前任务或放弃待确认任务 */
  'cancel',
  /** 确认挂起的确认项 */
  'confirm',
  /** 拒绝挂起的确认项 */
  'deny',
  /** 在上一轮基础上修改要求 */
  'modify',
  /** 回答系统的澄清追问（填槽） */
  'clarify_response',
]);
export type TurnActionKind = z.infer<typeof TurnActionKindSchema>;

export const TurnActionSchema = z.object({
  kind: TurnActionKindSchema,
  /** 明确指定的目标作业（UI 按钮可带；缺省按会话状态推断） */
  targetJobId: z.string().optional(),
  /** 修改类动作的具体要求（原始话语） */
  instruction: z.string().optional(),
  /** 动作来源：规则 / 会话状态 / 客户端按钮 */
  source: z.enum(['rule', 'state', 'client', 'legacy']).default('rule'),
  confidence: z.number().min(0).max(1).default(0.6),
  /** 解析依据（日志与排查用） */
  reason: z.string().default(''),
});
export type TurnAction = z.infer<typeof TurnActionSchema>;

// ==================== 作业状态机 ====================

/**
 * 作业状态。
 *
 * queued/running/awaiting_* 为活跃态；failed/timed_out/cancelled/completed 为终态。
 * 状态迁移：
 *   queued → running → completed
 *                    ↘ failed / timed_out
 *   queued/running → awaiting_confirm → running / cancelled
 *   queued/running → awaiting_clarification → running / cancelled
 *   任意活跃态 → cancelled
 */
export const TurnJobStatusSchema = z.enum([
  'queued',
  'running',
  'awaiting_confirm',
  'awaiting_clarification',
  'failed',
  'timed_out',
  'cancelled',
  'completed',
]);
export type TurnJobStatus = z.infer<typeof TurnJobStatusSchema>;

/** 活跃态（可被取消 / 可被继续） */
export const ACTIVE_JOB_STATUSES: readonly TurnJobStatus[] = [
  'queued',
  'running',
  'awaiting_confirm',
  'awaiting_clarification',
];

// ==================== 作业快照 ====================

/**
 * 作业快照：重放所需的全部输入。
 *
 * 只存"重新执行这一轮需要什么"，不存消息正文/模型输出：
 *   - text：用户本轮的自包含话语（重试时原样重放）
 *   - images：随消息上传的图片
 *   - documentBlockCount：文档块只记数量（正文已在 chat_history，避免快照膨胀）
 */
export const TurnJobSnapshotSchema = z.object({
  text: z.string().default(''),
  images: z.array(z.string()).default([]),
  documentBlockCount: z.number().int().nonnegative().default(0),
  imageModel: z.string().optional(),
});
export type TurnJobSnapshot = z.infer<typeof TurnJobSnapshotSchema>;

// ==================== 解析结果 ====================

export const TurnResolutionSchema = z.object({
  action: TurnActionSchema,
  /** 真正交给执行层的自包含文本（执行层唯一允许读取的话语） */
  effectiveText: z.string(),
  /** 澄清追问（存在时本轮不执行） */
  clarificationQuestion: z.string().optional(),
  /** 是否禁止本轮自动重放外部副作用 */
  blockSideEffects: z.boolean().default(false),
  /** 关联作业 id（重放/澄清/确认时） */
  jobId: z.string().optional(),
});
export type TurnResolution = z.infer<typeof TurnResolutionSchema>;

// ==================== 文本判定（纯函数，便于单测） ====================

/** 纯指令/指代型短句：没有自己的内容，必须依赖会话状态才有意义 */
const META_ONLY_EXACT =
  /^(重试|再试一次|再来一次|重新生成|重新回答|重新写|重写|继续|接着|往下|取消|停止|停|算了|不用了|确认|确定|可以|好的|好|行|是|对|不是|不要|不|那个|这个|它|然后呢|呢|谢谢|嗯|嗯嗯)[。.!！?？]*$/;

/** 代词/指代开头（"那个方案呢""这个再改改"） */
const META_ONLY_PREFIX = /^(那个|这个|它|上面|刚才|前面|这些|那些)/;

/**
 * 判断一句话是否是"纯指代/纯指令"（自身不携带任务内容）。
 *
 * 用途：新任务入口的兜底闸门——纯指代话语在没有任何可引用作业时，
 * 必须先澄清，绝不能直接送入研究/编排管线（这就是"重试"被当主题的根因）。
 */
export function isMetaOnlyText(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (META_ONLY_EXACT.test(trimmed)) return true;
  const compact = trimmed.replace(/\s+/g, '');
  return compact.length <= 6 && META_ONLY_PREFIX.test(compact);
}

/** 纯指代型短句（"那个呢""上面那个""它"）：必须有可引用的上文才能执行 */
const REFERENTIAL_ONLY_EXACT =
  /^(那个|这个|它|上面那个|刚才那个|前面那个|这些|那些|然后呢|呢)[。.!！?？]*$/;

/**
 * 判断一句话是否"只有指代、没有任务内容"。
 *
 * 与 isMetaOnlyText 的区别：isMetaOnlyText 把"谢谢/好的/嗯"这类社交话语
 * 也算作无内容（用于研究主题充分性判定），但社交话语不该触发"你指的是哪件事？"
 * 的澄清追问——那样会把正常的寒暄变成盘问。只有真正指代上文的话语才需要澄清。
 */
export function isReferentialOnlyText(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (REFERENTIAL_ONLY_EXACT.test(trimmed)) return true;
  const compact = trimmed.replace(/\s+/g, '');
  return compact.length <= 6 && META_ONLY_PREFIX.test(compact);
}

/** 只有动作没有对象的说法（"帮我研究一下""调研一下"） */
const ACTION_ONLY_RE =
  /^(请|帮我|麻烦)?(研究|调研|分析|对比|调查|查)(一下|下|研究|调研|分析|对比)?$/;

/**
 * 判断研究主题是否"足以启动深度研究"。
 *
 * 深度研究是成本最高的长任务，主题必须有实际对象：
 *   - "重试 / 继续 / 帮我研究一下" → 不充分，必须澄清
 *   - "chromaDB 和 milvus 在 AI 场景下的优劣" → 充分
 */
export function isResearchTopicSufficient(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (isMetaOnlyText(trimmed)) return false;
  const compact = trimmed.replace(/[\s，。！？、,.!?：:；;]/g, '');
  if (compact.length < 6) return false;
  if (ACTION_ONLY_RE.test(compact)) return false;
  return true;
}
