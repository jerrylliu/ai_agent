/**
 * fundamentals/acts/act-schema.ts
 *
 * 【行为识别（Language Act）schema】
 *
 * 背景：旧实现用正则判断"用户想不想生成/发送"，无法区分
 *   - "生成一张图片"（create）
 *   - "把刚刚生成的图片解释一下"（explain + 引用过去产物）
 * 导致"解释请求被误判成生成/发送"，进而误触发工具与外发。
 *
 * 这里把"用户这句话在做什么"抽象成结构化 act，交给 LLM 结构化输出分类，
 * 正则仅保留为兜底。所有下游（编排准入、tool_choice、提示注入、副作用拦截）
 * 统一消费同一份 act 结果，避免多处各写一套规则。
 */
import { z } from 'zod';

/** 言语行为类型 */
export const ActTypeSchema = z.enum([
  'chat', // 普通闲聊
  'explain', // 解释 / 总结 / 对比 / 分析已有内容
  'create', // 现在要求生成新产物（图片/图表/导图/文档）
  'send', // 明确要求外发（邮件/飞书）
  'search', // 检索 / 查询（网页、知识库、天气等）
  'modify', // 修改已有内容（文档编辑、会话改名等）
  'operate', // 打开/执行本机操作（如磁盘分析）
]);

/** 行为作用对象类型 */
export const ActTargetKindSchema = z.enum([
  'image',
  'chart',
  'mindmap',
  'document',
  'asset', // 泛指上文资产
  'email',
  'feishu',
  'disk',
  'data',
  'web',
  'session',
  'other',
]);

/** 作用对象的引用来源 */
export const ActRefSchema = z.enum([
  'current', // 本轮新内容
  'previous_turn', // 指代上一轮/过去已生成的产物
  'explicit', // 用户明确给出了对象
  'unspecified',
]);

export const ActSchema = z.object({
  type: ActTypeSchema.describe('这句话的行为类型'),
  target: z
    .object({
      kind: ActTargetKindSchema.describe('作用对象的类型'),
      ref: ActRefSchema.describe('作用对象的引用来源'),
    })
    .optional()
    .describe('行为的对象；chat 类可以省略'),
  confidence: z.number().min(0).max(1).describe('该判断的置信度，0~1'),
});

export const ActClassificationSchema = z.object({
  acts: z
    .array(ActSchema)
    .max(6)
    .describe('这句话包含的全部行为，可能同时存在多个（如生成图片 + 查询天气）'),
  ambiguity: z.boolean().describe('是否存在无法可靠判断的歧义'),
});

export type ActType = z.infer<typeof ActTypeSchema>;
export type ActTargetKind = z.infer<typeof ActTargetKindSchema>;
export type Act = z.infer<typeof ActSchema>;
export type ActClassification = z.infer<typeof ActClassificationSchema>;

/** 行为识别来源，用于日志与影子模式对比 */
export type ActSource = 'llm' | 'rules' | 'shadow-rules';

export interface ActClassificationResult extends ActClassification {
  source: ActSource;
}
