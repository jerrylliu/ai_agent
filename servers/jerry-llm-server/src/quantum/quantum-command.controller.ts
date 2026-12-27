/**
 * QuantumCommandController - 量子线路 AI 指令端点
 *
 * POST /quantum/command：自然语言 → 结构化线路操作 + 物理解读。
 * 只做转发与参数校验（zod），业务在 QuantumCommandService。
 */

import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { OptionalAuthGuard } from '../auth/optional-auth.guard.js';
import { ZodValidationPipe } from '../fundamentals/zod-validation.pipe.js';
import {
  QuantumCommandRequestSchema,
  type QuantumCommandRequest,
} from './quantum-command.schema.js';
import { QuantumCommandService } from './quantum-command.service.js';

@Controller('quantum')
export class QuantumCommandController {
  constructor(
    private readonly quantumCommandService: QuantumCommandService,
  ) {}

  /**
   * AI 量子指令解析
   * @param body 用户消息 + 当前线路快照
   * @returns isQuantumCommand / reply（解读文案）/ ops（画布操作序列）
   */
  @Post('command')
  @UseGuards(OptionalAuthGuard)
  async command(
    @Body(new ZodValidationPipe(QuantumCommandRequestSchema, { label: 'QuantumCommand' }))
    body: QuantumCommandRequest,
  ) {
    return this.quantumCommandService.command(body);
  }
}
