/**
 * 量子指令 zod schema（AI Copilot 第一层：自然语言 → 结构化线路操作）
 *
 * 消费方：
 * - Controller：QuantumCommandRequestSchema 作为 ZodValidationPipe 入参校验
 * - Service：QuantumCommandResultSchema 作为 withStructuredOutput 的出参契约，
 *   LLM 返回值必须通过校验才进入前端，防止非法 JSON 击穿画布
 * - 前端 types/quantum.ts 的 QuantumOp / QuantumCommandResultDto 与本文件
 *   字段一一对应（前后端跨端约定）
 */

import { z } from 'zod';

/** 与前端 GateType 一致（types/quantum.ts） */
export const QUANTUM_GATE_TYPES = ['H', 'X', 'Y', 'Z', 'CNOT', 'M'] as const;

// ==================== 请求 ====================

/** 请求体：用户消息 + 当前线路快照（供 LLM 参考，决定是否先 clear） */
export const QuantumCommandRequestSchema = z.object({
  message: z.string().min(1).max(2000).describe('用户输入的自然语言指令'),
  gates: z
    .array(
      z.object({
        id: z.string(),
        type: z.enum(QUANTUM_GATE_TYPES),
        qubit: z.number().int().min(0).max(2),
        column: z.number().int().min(0).max(15),
      }),
    )
    .max(64)
    .default([]),
});

export type QuantumCommandRequest = z.infer<typeof QuantumCommandRequestSchema>;

// ==================== 响应（LLM 结构化输出契约） ====================

/** 清空线路：画布回到空线路（进入撤销历史，可 undo） */
export const ClearOpSchema = z.object({
  op: z.literal('clear'),
});

/** 添加单个门：CNOT 的 qubit 字段指控制位行（目标位 = qubit + 1） */
export const AddGateOpSchema = z.object({
  op: z.literal('addGate'),
  gateType: z.enum(QUANTUM_GATE_TYPES),
  qubit: z
    .number()
    .int()
    .min(0)
    .max(2)
    .describe('目标 qubit 行 0/1/2；CNOT 只能 0 或 1（控制该行、作用于下一行）'),
  column: z
    .number()
    .int()
    .min(0)
    .max(15)
    .describe('线路列（时间步）0~15，0 为最左；同一列不同行可共存'),
});

export const QuantumCommandResultSchema = z.object({
  isQuantumCommand: z
    .boolean()
    .describe(
      '用户消息是否意图操作/询问量子线路；普通闲聊为 false 且 ops 必须为空数组',
    ),
  reply: z
    .string()
    .describe(
      '给用户的中文回复；isQuantumCommand=true 时必须包含对最终线路的物理解读（叠加/纠缠/期望测量分布）',
    ),
  ops: z
    .array(z.discriminatedUnion('op', [ClearOpSchema, AddGateOpSchema]))
    .describe('按序执行的操作序列；先 clear 再 addGate，从第 0 列开始排布'),
});

export type QuantumCommandResult = z.infer<typeof QuantumCommandResultSchema>;
