/**
 * 磁盘报告交付任务重试调度器
 *
 * 职责：每分钟领取到期的 failed_retryable 任务并重新执行（最多 5 个/轮）。
 * 为什么需要它：发送失败（SMTP 临时不可用、飞书限流）必须自动恢复，
 * 不能要求用户回到磁盘窗口手动点重试；进程重启后 nextAttemptAt 仍然有效，
 * 所以任务落库而非驻留内存。
 */

import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { logger } from '../fundamentals/logger.js';
import { DiskReportDeliveryService } from './disk-report-delivery.service.js';

@Injectable()
export class DiskReportDeliverySchedulerService {
  constructor(
    private readonly deliveryService: DiskReportDeliveryService,
  ) {}

  /** 每分钟扫描一次到期重试任务；单轮上限在 service 内控制 */
  @Cron('* * * * *')
  async retryDueTasks(): Promise<void> {
    try {
      const started = await this.deliveryService.retryDueTasks(5);
      if (started > 0) {
        logger.info('磁盘报告任务：本轮重试已启动', {
          module: 'DiskReportDeliveryScheduler',
          started,
        });
      }
    } catch (e: any) {
      // 定时任务永不向上抛，避免影响其他调度
      logger.error('磁盘报告任务：重试调度异常', {
        module: 'DiskReportDeliveryScheduler',
        error: e?.message || String(e),
      });
    }
  }
}
