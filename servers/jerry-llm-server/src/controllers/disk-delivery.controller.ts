/**
 * 磁盘报告交付任务控制器
 * 路由前缀：/api/disk/delivery-tasks（main.ts 无全局前缀）
 *
 * 链路：磁盘分析窗口扫描完成 → 客户端提交扫描摘要（POST）→ 返回 202 →
 * 后端异步生成报告/PDF 并发送到飞书 / 邮箱，客户端轮询 GET 看状态。
 *
 * 分层：本类只做鉴权、参数校验与转发；状态机/收件人解析/发送编排全在
 * DiskReportDeliveryService。
 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';

import { ZodValidationPipe } from '../fundamentals/zod-validation.pipe.js';
import { buildDocumentAccessUrls } from '../fundamentals/document-access-token.js';
import { OptionalAuthGuard } from '../auth/optional-auth.guard.js';
import {
  DiskReportDeliveryService,
  diskDigestSchema,
  updateRecipientsSchema,
} from '../services/disk-report-delivery.service.js';
import type { DiskReportTask } from '../entities/disk-report-task.entity.js';

/** 任务视图：只暴露前端需要的字段，避免把整份摘要/报告反复传输 */
interface DiskReportTaskView {
  id: string;
  clientTaskId: string;
  status: string;
  volume: string;
  channels: string[];
  attempts: number;
  lastError: string | null;
  documentKey: string | null;
  downloadUrl: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function toTaskView(task: DiskReportTask): DiskReportTaskView {
  let channels: string[] = [];
  try {
    const delivery = task.deliveryJson ? JSON.parse(task.deliveryJson) : {};
    if (Array.isArray(delivery.channels)) channels = delivery.channels;
  } catch {
    // 历史脏数据不影响任务查询
  }
  return {
    id: task.id,
    clientTaskId: task.clientTaskId,
    status: task.status,
    volume: task.volume,
    channels,
    attempts: task.attempts,
    lastError: task.lastError,
    documentKey: task.documentKey,
    // 与 generate-document 的 downloadUrl 口径一致，前端拼接 baseUrl；
    // 携带访问令牌（绑定 key + 归属 userId）
    downloadUrl: task.documentKey
      ? buildDocumentAccessUrls(task.documentKey, task.userId).downloadUrl
      : null,
    sentAt: task.sentAt ? task.sentAt.toISOString() : null,
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
  };
}

@Controller('api/disk/delivery-tasks')
@UseGuards(OptionalAuthGuard)
export class DiskDeliveryController {
  constructor(private readonly deliveryService: DiskReportDeliveryService) {}

  /**
   * POST /api/disk/delivery-tasks
   * 提交扫描摘要并创建交付任务（clientTaskId 幂等）。
   */
  @Post()
  @HttpCode(202)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async create(
    @Body(new ZodValidationPipe(diskDigestSchema, { label: 'DiskDigest' }))
    body: z.infer<typeof diskDigestSchema>,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskReportTaskView> {
    const task = await this.deliveryService.createTask(
      body,
      req.userId ?? 'default',
    );
    return toTaskView(task);
  }

  /**
   * GET /api/disk/delivery-tasks/:id：查询任务状态（仅本人可见）
   *
   * 独立限流额度：前端 3 秒轮询一次（20 次/分钟），全局默认 10 次/分钟
   * 会把状态查询打成 429——读操作与写操作（create/retry）分开配额。
   */
  @Get(':id')
  @Throttle({ default: { ttl: 60000, limit: 40 } })
  async get(
    @Param('id') id: string,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskReportTaskView> {
    const task = await this.deliveryService.getTask(
      id,
      req.userId ?? 'default',
    );
    if (!task) throw new NotFoundException('任务不存在');
    return toTaskView(task);
  }

  /**
   * POST /api/disk/delivery-tasks/:id/retry
   * 手动重试（待补充收件人 / 可重试失败）；已成功的任务原样返回，不会重发。
   */
  @Post(':id/retry')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async retry(
    @Param('id') id: string,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskReportTaskView> {
    const task = await this.deliveryService.retry(id, req.userId ?? 'default');
    if (!task) throw new NotFoundException('任务不存在');
    return toTaskView(task);
  }

  /**
   * POST /api/disk/delivery-tasks/:id/recipients
   * 补充收件人后重新解析并继续执行。
   */
  @Post(':id/recipients')
  @HttpCode(202)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async updateRecipients(
    @Param('id') id: string,
    @Body(
      new ZodValidationPipe(updateRecipientsSchema, {
        label: 'DiskRecipients',
      }),
    )
    body: z.infer<typeof updateRecipientsSchema>,
    @Req() req: Request & { userId?: string },
  ): Promise<DiskReportTaskView> {
    const task = await this.deliveryService.updateRecipients(
      id,
      req.userId ?? 'default',
      body,
    );
    if (!task) throw new NotFoundException('任务不存在');
    return toTaskView(task);
  }
}
