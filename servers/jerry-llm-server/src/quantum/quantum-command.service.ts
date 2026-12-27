/**
 * QuantumCommandService - 量子线路 AI 指令解析（AI Copilot 第一层）
 *
 * 职责：把"帮我搭一个贝尔态"这类自然语言指令，经 LLM 结构化输出
 * 转换为前端画布可直接执行的操作序列（clear/addGate）+ 物理解读文案。
 *
 * 设计取舍：
 * - 独立轻量端点而不进主聊天管线的 Supervisor：量子指令是确定性的
 *   "意图 → 操作"映射，一次结构化调用即可完成，不需要 Agent 编排；
 *   关键词命中才调用（前端侧），普通聊天零额外开销
 * - withStructuredOutput 走 function calling 自动重试：LLM 返回值
 *   必须通过 zod 校验，非法输出不会到达前端画布
 * - 解析失败抛 500（可观察），由前端回落普通聊天链路兜底，不静默吞错
 */

import { Injectable } from '@nestjs/common';
import { InternalServerErrorException } from '@nestjs/common';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { logger } from '../fundamentals/logger.js';
import {
  buildModelConfig,
  createRateLimitedLLM,
  getCurrentModelId,
} from '../fundamentals/model-provider.js';
import {
  QuantumCommandResultSchema,
  type QuantumCommandRequest,
  type QuantumCommandResult,
} from './quantum-command.schema.js';

const SYSTEM_INSTRUCTION = `你是"以太忆核"应用内置的量子线路编辑器 AI 助手。画布规格：
- 3 条 qubit 线（q0/q1/q2），q0 在最下方、是最低有效位；读态时比特串为 q2q1q0（如 |001⟩ 表示 q0=1）
- 16 列（column 0~15），从左到右是时间步；同一列的不同 qubit 行可以共存门
- 可用门：H（对半叠加）、X（比特翻转）、Y/Z（泡利门）、CNOT（控制位为 1 时翻转目标位；qubit 字段是控制行，目标行 = qubit+1，因此 CNOT 的 qubit 只能是 0 或 1）、M（测量标记，不塌缩线路）
- 常用配方：
  - 贝尔态 |Φ+⟩：H(q0, col0) → CNOT(q0, col1)
  - GHZ 态：H(q0, col0) → CNOT(q0, col1) → CNOT(q1, col2)
  - |111⟩：X(q0)、X(q1)、X(q2) 放同一列
  - 单比特叠加：H 放在目标行
- 搭线路前若画布已有不相关门，先下发一个 clear 操作；新线路从 column 0 开始紧凑排布（纠缠门依次占下一列）

判定与回复规则：
- isQuantumCommand：用户想搭建/修改线路、询问线路物理含义时为 true；普通闲聊、与应用其他功能相关的问题一律为 false，且 ops 为空数组
- isQuantumCommand=true 时，reply 用中文解释最终线路的物理意义（叠加了什么、是否纠缠、期望的测量概率分布），简洁 3~5 句
- ops 是前端画布将按序执行的指令，只能使用 clear/addGate 两种操作`;

@Injectable()
export class QuantumCommandService {
  /**
   * 解析量子指令：自然语言 + 当前线路快照 → 操作序列 + 解读文案。
   * LLM 输出经 QuantumCommandResultSchema 校验，失败抛 500（前端回落普通聊天）
   */
  async command(
    request: QuantumCommandRequest,
  ): Promise<QuantumCommandResult> {
    const llm = createRateLimitedLLM({
      ...buildModelConfig(getCurrentModelId()),
      temperature: 0,
    });
    const structured = llm.withStructuredOutput(QuantumCommandResultSchema, {
      includeRaw: true,
    });

    try {
      const { parsed } = (await structured.invoke([
        new SystemMessage(SYSTEM_INSTRUCTION),
        new HumanMessage(
          `当前线路：${JSON.stringify(request.gates)}\n\n用户指令：${request.message}`,
        ),
      ])) as unknown as { parsed: QuantumCommandResult };

      // 出口兜底校验：withStructuredOutput 已校验过，这里防御性复核字段边界
      // （例如模型给出的 ops 长度异常），避免越界数据进入前端画布
      const safe = QuantumCommandResultSchema.parse({
        ...parsed,
        ops: parsed.ops.slice(0, 32),
      });
      logger.info('量子指令解析成功', {
        module: 'QuantumCommandService',
        isQuantumCommand: safe.isQuantumCommand,
        opCount: safe.ops.length,
      });
      return safe;
    } catch (err) {
      logger.error('量子指令解析失败', {
        module: 'QuantumCommandService',
        error: (err as Error).message,
      });
      throw new InternalServerErrorException('量子指令解析失败，请稍后重试');
    }
  }
}
