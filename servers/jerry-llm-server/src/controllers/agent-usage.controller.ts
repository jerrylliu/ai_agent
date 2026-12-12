/**
 * controllers/agent-usage.controller.ts
 *
 * 【成本台账】按 Agent 分账查询接口（P0-4）。
 *
 * 路由：GET /api/agent-usage/breakdown?days=7&agentId=research
 * 认证：OptionalAuthGuard（未登录归 default 用户，仅能查自己的数据）
 */
import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { AgentUsageLedgerService } from '../services/agent-usage-ledger.service.js';
import { OptionalAuthGuard } from '../auth/optional-auth.guard.js';

@Controller('api/agent-usage')
@UseGuards(OptionalAuthGuard)
export class AgentUsageController {
  constructor(
    private readonly agentUsageLedgerService: AgentUsageLedgerService,
  ) {}

  /**
   * 按 Agent 分账查询。
   *
   * @param days    最近天数，默认 7，范围 [1, 365]
   * @param agentId 可选，只看某个 Agent
   */
  @Get('breakdown')
  async getBreakdown(
    @Query('days') days: string = '7',
    @Query('agentId') agentId: string | undefined,
    @Req() req: any,
  ) {
    const parsed = parseInt(days, 10);
    const daysNum = Number.isFinite(parsed)
      ? Math.min(365, Math.max(1, parsed))
      : 7;
    return this.agentUsageLedgerService.getBreakdown({
      userId: req.userId,
      days: daysNum,
      agentId: agentId || undefined,
    });
  }
}
