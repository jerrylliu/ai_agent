/**
 * KG 图谱查询 + 人工提取触发控制器（档位3：图谱可视化面板的数据源）
 * 路由前缀：/api/kg（main.ts 无全局前缀，此处写完整路径）
 *
 * 分层说明：数据访问与聚合逻辑在 KgGraphService（分层门禁：Controller
 * 不得触碰 TypeORM Repository），本类只做路由 / 限流 / 守卫 / 日志转发。
 *
 * 设计原则：
 *   - 读接口只读安全：GET 直查 MySQL，不依赖内存快照与 KG_ENABLED 开关——
 *     KG 关闭时依然可查历史落库数据，响应中透传 enabled 字段供前端提示
 *     "在线链路未启用"（口径见 KgGraphService 头注释）。
 *   - 写接口只有两个「提取触发」端点（POST）：抽取已从 @Interval 自动调度改为
 *     人工触发，端点内只做入队与前置校验，实际抽取在后台 fire-and-forget 执行，
 *     请求立即返回受理结果——单篇抽取上限 180s，同步等待必然撞上 HTTP / nginx
 *     代理超时。进度由前端轮询 GET /api/kg/stats 的 ops 计数观察。
 */

import {
  Controller,
  DefaultValuePipe,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OptionalAuthGuard } from '../auth/optional-auth.guard.js';
import { logger } from '../fundamentals/logger.js';
import { KgExtractService } from '../services/kg-extract.service.js';
import type { KgTriggerResult } from '../services/kg-extract.service.js';
import { KgGraphService } from '../services/kg-graph.service.js';
import type {
  DocGraphEdge,
  DocGraphNode,
  GraphEdge,
  GraphNode,
} from '../services/kg-graph.service.js';

const MODULE = 'KgGraphController';

@Controller('api/kg')
// 读限流与 document / chat 控制器对齐（60 次/分钟）：面板打开时拉 2~3 次，轮询刷新也够用
@Throttle({ default: { ttl: 60000, limit: 60 } })
@UseGuards(OptionalAuthGuard)
export class KgGraphController {
  constructor(
    private readonly kgGraphService: KgGraphService,
    private readonly kgExtractService: KgExtractService,
  ) {}

  /**
   * GET /api/kg/graph?limit=300
   * 全局聚合图：实体按 key 跨文档聚合，三元组按归一化端点对聚合计数。
   */
  @Get('graph')
  async getGraph(
    @Query('limit', new DefaultValuePipe(300), ParseIntPipe) limit: number,
  ): Promise<{
    enabled: boolean;
    truncated: boolean;
    nodeCount: number;
    edgeCount: number;
    nodes: GraphNode[];
    edges: GraphEdge[];
  }> {
    return this.kgGraphService.getGraph(limit);
  }

  /**
   * GET /api/kg/graph/document/:documentId
   * 单文档子图：不聚合（一实体行一节点、一三元组行一边）。
   */
  @Get('graph/document/:documentId')
  async getDocumentGraph(
    @Param('documentId', ParseIntPipe) documentId: number,
  ): Promise<{
    enabled: boolean;
    documentId: number;
    nodes: DocGraphNode[];
    edges: DocGraphEdge[];
  }> {
    return this.kgGraphService.getDocumentGraph(documentId);
  }

  /**
   * GET /api/kg/stats
   * 面板轻量统计：实体/三元组/文档规模、嵌入覆盖率、top 关系分布、
   * 抽取队列各状态计数、内存索引快照状态（builtAt）。
   */
  @Get('stats')
  async getStats(): Promise<{
    enabled: boolean;
    entities: {
      rows: number;
      distinctKeys: number;
      withEmbedding: number;
      documents: number;
    };
    triples: {
      rows: number;
      topRelations: { relation: string; count: number }[];
    };
    ops: {
      pending: number;
      processing: number;
      completed: number;
      failed: number;
    };
    index: { ready: boolean; builtAt: number | null };
  }> {
    return this.kgGraphService.getStats();
  }

  // ==================== 人工提取触发（写接口） ====================

  /**
   * POST /api/kg/extract/all
   * 全量提取：把所有「当前生效版本尚未成功抽取」的文档入队（含把历史失败项重置为待抽），
   * 后台执行。请求立即返回受理结果，不等待抽取完成——进度轮询 GET /api/kg/stats。
   */
  @Post('extract/all')
  @HttpCode(HttpStatus.ACCEPTED)
  // 一次触发即启动一整轮 LLM 长任务（直接消耗 token），限流远严于读接口
  @Throttle({ default: { ttl: 60000, limit: 6 } })
  async triggerExtractAll(): Promise<KgTriggerResult> {
    const result = await this.kgExtractService.triggerExtractAll();
    logger.info('收到 KG 全量提取请求', {
      module: MODULE,
      accepted: result.accepted,
      enqueued: result.enqueued,
      running: result.running,
      reason: result.reason,
    });
    return result;
  }

  /**
   * POST /api/kg/extract/document/:documentId
   * 单篇提取：按该文档当前生效版本入队并后台执行。
   * 文档无生效版本、已在队列中、KG 未启用或已有任务在跑时返回 accepted=false + reason。
   */
  @Post('extract/document/:documentId')
  @HttpCode(HttpStatus.ACCEPTED)
  // 单篇同样会触发 LLM 调用，但面板内可能连续点几篇，给到 12 次/分钟
  @Throttle({ default: { ttl: 60000, limit: 12 } })
  async triggerExtractDocument(
    @Param('documentId', ParseIntPipe) documentId: number,
  ): Promise<KgTriggerResult> {
    const result =
      await this.kgExtractService.triggerExtractDocument(documentId);
    logger.info('收到 KG 单篇提取请求', {
      module: MODULE,
      documentId,
      accepted: result.accepted,
      enqueued: result.enqueued,
      running: result.running,
      reason: result.reason,
    });
    return result;
  }
}
