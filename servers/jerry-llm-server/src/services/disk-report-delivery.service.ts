import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository } from 'typeorm';
import { z } from 'zod';

import { config } from '../fundamentals/config.js';
import { logger } from '../fundamentals/logger.js';
import { persistDocument } from '../fundamentals/tools/generate-document.js';
import {
  dispatchNotification,
  type SendNotificationParams,
} from '../fundamentals/tools/send-notification.js';
import {
  DiskReportTask,
  type DiskReportChannel,
  type DiskReportTaskStatus,
} from '../entities/disk-report-task.entity.js';
import { FeishuChatSession } from '../entities/feishu-chat-session.entity.js';
import { User } from '../entities/user.entity.js';
import { MemoryService } from './memory.service.js';
import { DiskInsightService } from './disk-insight.service.js';

// ==================== 数据契约 ====================

const topItemSchema = z.object({
  name: z.string().min(1).max(260),
  path: z.string().min(1).max(1000),
  sizeBytes: z.number().int().nonnegative(),
  isDir: z.boolean(),
  // 与 DiskInsightService.DiskContentType 保持一致：只接受客户端确定性分类的取值
  contentType: z
    .enum(['game', 'software', 'media', 'documents', 'mixed', 'empty'])
    .optional(),
  contentBasis: z.array(z.string().max(200)).max(3).optional(),
});

/** 客户端上报的扫描摘要（与磁盘窗口内"整体分析报告"同口径） */
export const diskDigestSchema = z.object({
  clientTaskId: z.string().min(8).max(64),
  sessionId: z.string().max(128).optional(),
  volume: z.string().regex(/^[A-Za-z]:$/),
  scanToken: z.string().min(1).max(64),
  scannedAt: z.string().max(40),
  scan: z.object({
    mode: z.string().max(32),
    totalFiles: z.number().int().nonnegative(),
    totalDirs: z.number().int().nonnegative(),
    inaccessibleDirs: z.number().int().nonnegative().optional(),
    isElevated: z.boolean().optional(),
    degradedReason: z.string().max(500).nullable().optional(),
  }),
  rootTotalBytes: z.number().int().nonnegative(),
  topItems: z.array(topItemSchema).max(15),
  delivery: z.object({
    channels: z.array(z.enum(['feishu', 'email'])).min(1),
    explicitEmails: z.array(z.string().max(254)).max(10).optional(),
    explicitFeishuIds: z.array(z.string().max(128)).max(10).optional(),
  }),
});

export type DiskDigest = z.infer<typeof diskDigestSchema>;

/** 补充收件人请求 */
export const updateRecipientsSchema = z
  .object({
    emails: z.array(z.string().max(254)).max(10).optional(),
    feishuIds: z.array(z.string().max(128)).max(10).optional(),
  })
  .refine((v) => (v.emails?.length ?? 0) + (v.feishuIds?.length ?? 0) > 0, {
    message: '至少提供一个邮箱或飞书收件人',
  });

const DIGEST_MAX_BYTES = 64 * 1024;
/**
 * 最大尝试次数（首次执行 + 3 次重试）。
 * 与 RETRY_DELAYS_SEC 三档一一对应：attempts=1/2/3 失败分别退避 10s/20s/40s，
 * 第 4 次失败转永久失败。调小会让高档退避变成不可达的死配置。
 */
const MAX_ATTEMPTS = 4;
/** 失败退避：10s / 20s / 40s（瞬时故障为主：浏览器启动抖动、SMTP 限流，快试快恢复） */
const RETRY_DELAYS_SEC = [10, 20, 40];
/**
 * 执行中状态超过该时长视为崩溃孤儿（进程重启后无人接管），
 * 由 retryDueTasks 回收重新入队。报告/PDF/通道结果都落库可续跑，回收是安全的。
 */
const STALE_EXEC_MS = 10 * 60 * 1000;

/** 允许"重新入队"的任务状态：手动重试与补充收件人共用同一口径 */
const REQUEUEABLE_STATUSES: DiskReportTaskStatus[] = [
  'failed_retryable',
  'pending_recipient',
  // 永久失败多因配置缺失/收件人长期缺失；用户修好后应允许手动重来
  'failed_permanent',
];

interface ResolvedRecipients {
  email: string[];
  feishu: string[];
  /** 请求了但没有解析到收件人的通道 */
  missing: DiskReportChannel[];
  /** 通道未配置（邮件 SMTP / 飞书应用），属于永久失败 */
  misconfigured: DiskReportChannel[];
}

interface ChannelResult {
  channel: DiskReportChannel;
  success: boolean;
  delivered: number;
  errors: string[];
}

/**
 * 邮箱提取（仅用于从记忆自由文本里捞收件人）。
 * 域名末段要求至少两个字母：排除 "@数字x" 这类尺寸标注误捞
 * （如"文件大小@1024x768"），也排除纯数字伪域名。
 */
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]*[a-z][a-z0-9-]*\.[a-z]{2,}/gi;
/**
 * 飞书 ID 提取（仅用于从记忆自由文本里捞收件人）。
 * 要求前缀后至少 16 位：真实的 open_id/chat_id 都是长随机串，
 * 短的 ou_xxx/oc_xxx 多是路径片段或变量名，误捞会成为真实收件人。
 */
const FEISHU_ID_RE = /\b(?:ou|oc)_[A-Za-z0-9]{16,}\b/g;

/**
 * 磁盘报告交付任务服务
 *
 * 分层：Controller（参数校验/鉴权）→ 本服务（状态机/收件人/编排）→
 * DiskInsightService（报告）、persistDocument（PDF）、dispatchNotification（发送）。
 * 任务落库后异步执行，客户端关闭不影响完成。
 */
@Injectable()
export class DiskReportDeliveryService {
  constructor(
    @InjectRepository(DiskReportTask)
    private readonly taskRepo: Repository<DiskReportTask>,
    @InjectRepository(FeishuChatSession)
    private readonly feishuRepo: Repository<FeishuChatSession>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly memoryService: MemoryService,
    private readonly diskInsight: DiskInsightService,
  ) {}

  /** 建任务（clientTaskId 幂等；同键重复提交返回已有任务） */
  async createTask(
    digest: DiskDigest,
    userId: string,
  ): Promise<DiskReportTask> {
    const serialized = JSON.stringify(digest);
    if (Buffer.byteLength(serialized, 'utf-8') > DIGEST_MAX_BYTES) {
      throw new BadRequestException('扫描摘要超过大小上限');
    }

    const existing = await this.taskRepo.findOne({
      where: { clientTaskId: digest.clientTaskId },
    });
    if (existing) {
      if (existing.userId !== userId) {
        // 不暴露他人任务存在性
        throw new BadRequestException('任务标识冲突');
      }
      // 上一次提交若在建任务后、执行前中断，再次提交应把它接起来
      this.kickoff(existing);
      return existing;
    }

    const task = this.taskRepo.create({
      clientTaskId: digest.clientTaskId,
      userId,
      sessionId: digest.sessionId ?? null,
      status: 'queued',
      volume: digest.volume.toUpperCase(),
      scanToken: digest.scanToken,
      digestJson: serialized,
      deliveryJson: JSON.stringify(digest.delivery),
      attempts: 0,
    });

    try {
      const saved = await this.taskRepo.save(task);
      this.kickoff(saved);
      return saved;
    } catch (err: any) {
      // 并发重复提交：唯一索引兜底，回读已有任务
      const raced = await this.taskRepo.findOne({
        where: { clientTaskId: digest.clientTaskId },
      });
      if (raced) {
        // 与首次回读同一道越权防线：撞他人 clientTaskId 不能把他人任务
        // 视图（状态/下载地址）返回给当前用户
        if (raced.userId !== userId) {
          throw new BadRequestException('任务标识冲突');
        }
        // 上一次提交若在建任务后、执行前中断，再次提交应把它接起来
        this.kickoff(raced);
        return raced;
      }
      throw err;
    }
  }

  /** 查询任务（仅本人可见） */
  async getTask(id: string, userId: string): Promise<DiskReportTask | null> {
    const task = await this.taskRepo.findOne({ where: { id } });
    if (!task || task.userId !== userId) return null;
    return task;
  }

  /** 手动重试（待补充收件人 / 可重试失败 / 永久失败后修复配置） */
  async retry(id: string, userId: string): Promise<DiskReportTask | null> {
    const task = await this.getTask(id, userId);
    if (!task) return null;
    if (!REQUEUEABLE_STATUSES.includes(task.status)) {
      return task;
    }
    await this.taskRepo.update(
      { id: task.id, status: In(REQUEUEABLE_STATUSES) },
      // 手动重试重置退避计数，否则一次失败会立刻又变成永久失败
      { status: 'queued', nextAttemptAt: null, lastError: null, attempts: 0 },
    );
    const next = await this.getTask(id, userId);
    if (next) this.kickoff(next);
    return next;
  }

  /** 补充收件人后重试（与 retry() 共用 REQUEUEABLE 口径，行为保持一致） */
  async updateRecipients(
    id: string,
    userId: string,
    input: z.infer<typeof updateRecipientsSchema>,
  ): Promise<DiskReportTask | null> {
    const task = await this.getTask(id, userId);
    if (!task) return null;
    // 只有"等收件人"或失败任务才允许改动；已发出/执行中的任务不重发
    if (!REQUEUEABLE_STATUSES.includes(task.status)) {
      return task;
    }

    const delivery = task.deliveryJson ? JSON.parse(task.deliveryJson) : {};
    delivery.explicitEmails = Array.from(
      new Set([...(delivery.explicitEmails ?? []), ...(input.emails ?? [])]),
    );
    delivery.explicitFeishuIds = Array.from(
      new Set([
        ...(delivery.explicitFeishuIds ?? []),
        ...(input.feishuIds ?? []),
      ]),
    );

    const recipients = await this.resolveRecipients({
      ...task,
      deliveryJson: JSON.stringify(delivery),
    });
    const nextStatus: DiskReportTaskStatus =
      recipients.missing.length > 0 ? 'pending_recipient' : 'queued';

    // CAS 限定原状态：cron 可能在读取后已把任务推进到执行态，
    // affected=0 说明有执行器在跑——不回退状态也不 kickoff，
    // 否则两个执行器会基于各自的 channelStatusJson 并发发送
    await this.taskRepo.update(
      { id: task.id, status: In(REQUEUEABLE_STATUSES) },
      {
        deliveryJson: JSON.stringify(delivery),
        resolvedRecipientsJson: JSON.stringify(recipients),
        status: nextStatus,
        // 与 retry() 一致：重新入队必须重置退避计数，否则补一次收件人后
        // 一次失败就直接永久失败
        attempts: 0,
        nextAttemptAt: null,
        lastError:
          nextStatus === 'pending_recipient'
            ? `仍缺少收件人：${recipients.missing.join('、')}`
            : null,
      },
    );
    const next = await this.getTask(id, userId);
    // 只在确实回到 queued 时启动执行；CAS 未命中时保持现状
    if (next && next.status === 'queued') this.kickoff(next);
    return next;
  }

  /** 仅 queued 的任务才会被立即执行；已有任务在跑时 CAS 会自然挡掉 */
  private kickoff(task: DiskReportTask): void {
    if (task.status !== 'queued') return;
    void this.executeTask(task.id).catch((err) => {
      logger.error('磁盘报告任务启动异常', {
        module: 'DiskReportDelivery',
        taskId: task.id,
        error: err?.message || String(err),
      });
    });
  }

  /**
   * 解析收件人
   *
   * 优先级（产品决策）：
   * 1. 消息显式地址
   * 2. 用户记忆（正则过滤邮箱 / ou_ oc_）
   * 3. 飞书最近会话（p2p→senderOpenId，group→chatId）/ 账号注册邮箱
   * 4. 仍为空 → 标记缺失，任务停在"待补充收件人"
   */
  async resolveRecipients(
    task: Pick<DiskReportTask, 'userId' | 'deliveryJson'>,
  ): Promise<ResolvedRecipients> {
    const delivery = task.deliveryJson ? JSON.parse(task.deliveryJson) : {};
    const channels: DiskReportChannel[] = Array.isArray(delivery.channels)
      ? delivery.channels
      : [];
    const result: ResolvedRecipients = {
      email: [],
      feishu: [],
      missing: [],
      misconfigured: [],
    };

    const memoryText = await this.loadMemoryText(task.userId);
    const memoryEmails = memoryText.match(EMAIL_RE) ?? [];
    const memoryFeishuIds = memoryText.match(FEISHU_ID_RE) ?? [];

    if (channels.includes('email')) {
      // 与 send-notification 的可用性判定保持一致：缺任意一项都发不出去
      if (
        !config.notify.smtpHost ||
        !config.notify.smtpUser ||
        !config.notify.smtpPass
      ) {
        result.misconfigured.push('email');
      } else {
        // 逐级回退而不是全部合并：记忆/账号邮箱可能已经过期，
        // 只有用户本轮显式给出的地址为空时才回退，避免把报告发到旧地址
        let emails: string[] = delivery.explicitEmails ?? [];
        if (emails.length === 0) emails = memoryEmails;
        if (emails.length === 0) emails = await this.loadAccountEmail(task.userId);
        result.email = dedupeValidEmails(emails);
        if (result.email.length === 0) result.missing.push('email');
      }
    }

    if (channels.includes('feishu')) {
      if (!config.notify.feishuAppId || !config.notify.feishuAppSecret) {
        result.misconfigured.push('feishu');
      } else {
        // 同样逐级回退：显式 ID → 记忆里的 ou_/oc_ → 最近一次飞书会话
        let ids = delivery.explicitFeishuIds ?? [];
        if (ids.length === 0) ids = memoryFeishuIds;
        if (ids.length === 0) ids = await this.loadFeishuRecipient(task.userId);
        result.feishu = dedupeFeishuIds(ids);
        if (result.feishu.length === 0) result.missing.push('feishu');
      }
    }

    return result;
  }

  /**
   * 执行任务（幂等：只有 queued 能被抢占，CAS 失败直接返回）
   *
   * 单通道失败只重试该通道：已成功的通道记录在 channelStatusJson 中，重试时跳过。
   */
  async executeTask(id: string): Promise<void> {
    const claimed = await this.taskRepo.update(
      { id, status: In(['queued']) },
      { status: 'generating_report' },
    );
    if (claimed.affected !== 1) return;

    const task = await this.taskRepo.findOne({ where: { id } });
    if (!task) return;

    try {
      const recipients = await this.resolveRecipients(task);
      if (recipients.misconfigured.length > 0) {
        await this.finalizePermanent(
          task,
          `通道未配置：${recipients.misconfigured.join('、')}（请在服务端配置 SMTP/飞书应用）`,
        );
        return;
      }
      if (recipients.missing.length > 0) {
        await this.taskRepo.update(
          { id: task.id },
          {
            status: 'pending_recipient',
            lastError: `缺少收件人：${recipients.missing.join('、')}`,
            resolvedRecipientsJson: JSON.stringify(recipients),
          },
        );
        logger.warn('磁盘报告任务缺少收件人', {
          module: 'DiskReportDelivery',
          taskId: task.id,
          missing: recipients.missing,
        });
        return;
      }
      await this.taskRepo.update(
        { id: task.id },
        { resolvedRecipientsJson: JSON.stringify(recipients) },
      );

      const digest: DiskDigest = JSON.parse(task.digestJson ?? '{}');
      if (!digest.topItems || digest.topItems.length === 0) {
        await this.finalizePermanent(task, '扫描摘要为空，无法生成报告');
        return;
      }

      // 1) 报告：重试时复用已生成的正文
      let report = task.reportMarkdown;
      if (!report) {
        const generated = await this.diskInsight.generateReport(
          {
            volume: digest.volume,
            scanToken: digest.scanToken,
            topItems: digest.topItems,
          },
          task.userId,
        );
        report = generated.report;
        if (!report || report.trim().length === 0) {
          throw new Error('报告生成为空');
        }
        await this.taskRepo.update(
          { id: task.id },
          { reportMarkdown: report, status: 'generating_pdf' },
        );
      } else {
        await this.taskRepo.update(
          { id: task.id },
          { status: 'generating_pdf' },
        );
      }

      // 心跳：LLM 报告生成可能远超孤儿回收阈值（STALE_EXEC_MS），
      // 期间没有任何状态更新会被第二个执行器误接管并发发送。
      // 进入每个慢阶段前写一次 updatedAt，让孤儿判定始终以"真实最后一次活动"为准。
      const heartbeat = (): Promise<unknown> =>
        this.taskRepo.update({ id: task.id }, { status: 'generating_pdf' });

      // 2) PDF：重试时复用已落盘的文档
      let documentKey = task.documentKey;
      if (!documentKey) {
        await heartbeat();
        const doc = await persistDocument({
          title: `磁盘分析报告-${digest.volume || task.volume}`,
          content: report,
          format: 'pdf',
          userId: task.userId,
          sessionId: task.sessionId ?? undefined,
        });
        if (!doc.success || !doc.key) {
          throw new Error(doc.message || 'PDF 生成失败');
        }
        documentKey = doc.key;
        await this.taskRepo.update({ id: task.id }, { documentKey });
      }

      // 3) 发送：逐通道记录，已成功通道不重复发
      // 发送前再跳一次心跳：逐通道 SMTP/飞书调用同样可能慢于回收阈值
      await this.taskRepo.update({ id: task.id }, { status: 'sending' });
      const previous: ChannelResult[] = task.channelStatusJson
        ? JSON.parse(task.channelStatusJson)
        : [];
      const succeeded = new Set(
        previous.filter((c) => c.success).map((c) => c.channel),
      );

      const results: ChannelResult[] = previous.filter((c) => c.success);
      const attachment = {
        url: `fc://document/${documentKey}`,
        filename: `磁盘分析报告-${task.volume}.pdf`,
      };

      for (const channel of digest.delivery.channels) {
        if (succeeded.has(channel)) continue;
        const recipientsForChannel =
          channel === 'email' ? recipients.email : recipients.feishu;
        const params: SendNotificationParams = {
          channel,
          title: `磁盘分析报告（${task.volume}）`,
          content: report,
          recipients: recipientsForChannel,
          attachments: [attachment],
        };
        const sent = await dispatchNotification(params);
        results.push({
          channel,
          success: sent.success,
          delivered: sent.delivered,
          errors: sent.errors ?? [],
        });
      }

      await this.taskRepo.update(
        { id: task.id },
        { channelStatusJson: JSON.stringify(results) },
      );

      const failedChannels = results.filter((c) => !c.success);
      if (failedChannels.length > 0) {
        await this.scheduleRetry(
          task,
          failedChannels
            .map((c) => `${c.channel}: ${c.errors.join('; ') || '发送失败'}`)
            .join(' | '),
        );
        return;
      }

      await this.taskRepo.update(
        { id: task.id },
        {
          status: 'succeeded',
          sentAt: new Date(),
          lastError: null,
          // 成功后清空摘要：地址/路径等隐私数据不再长期保留
          digestJson: null,
        },
      );
      logger.info('磁盘报告任务发送完成', {
        module: 'DiskReportDelivery',
        taskId: task.id,
        volume: task.volume,
        channels: digest.delivery.channels,
      });
    } catch (err: any) {
      await this.scheduleRetry(task, err?.message || String(err));
    }
  }

  /**
   * 领取到期重试任务（定时器调用），单轮上限防止长时间占用。
   *
   * 同时回收崩溃孤儿：进程在 generating_report/generating_pdf/sending 状态下
   * 重启后无人接管，任务会永久卡死——超过 STALE_EXEC_MS 未更新的执行中任务
   * 视为孤儿，重新入队续跑（报告/PDF/通道结果都已落库，续跑安全）。
   */
  async retryDueTasks(limit = 5): Promise<number> {
    let started = 0;
    started += await this.claimRetryable(limit);
    started += await this.claimStaleExecuting(limit);
    return started;
  }

  /** 领取退避到期的 failed_retryable 任务 */
  private async claimRetryable(limit: number): Promise<number> {
    const due = await this.taskRepo.find({
      where: {
        status: 'failed_retryable',
        nextAttemptAt: LessThanOrEqual(new Date()),
      },
      order: { nextAttemptAt: 'ASC' },
      take: limit,
    });

    let started = 0;
    for (const task of due) {
      const claimed = await this.taskRepo.update(
        { id: task.id, status: 'failed_retryable' },
        { status: 'queued', nextAttemptAt: null },
      );
      if (claimed.affected !== 1) continue;
      started += 1;
      void this.executeTask(task.id).catch((err) => {
        logger.error('磁盘报告任务重试异常', {
          module: 'DiskReportDelivery',
          taskId: task.id,
          error: err?.message || String(err),
        });
      });
    }
    return started;
  }

  /** 领取超时的执行中任务（崩溃孤儿回收） */
  private async claimStaleExecuting(limit: number): Promise<number> {
    const staleBefore = new Date(Date.now() - STALE_EXEC_MS);
    const stale = await this.taskRepo.find({
      where: {
        status: In(['generating_report', 'generating_pdf', 'sending']),
        updatedAt: LessThanOrEqual(staleBefore),
      },
      order: { updatedAt: 'ASC' },
      take: limit,
    });

    let started = 0;
    for (const task of stale) {
      logger.warn('磁盘报告任务执行超时，按崩溃孤儿回收', {
        module: 'DiskReportDelivery',
        taskId: task.id,
        status: task.status,
      });
      // CAS：仅仍处于执行中状态才回收，避免与正常执行器竞态
      const claimed = await this.taskRepo.update(
        {
          id: task.id,
          status: In(['generating_report', 'generating_pdf', 'sending']),
        },
        { status: 'queued', nextAttemptAt: null },
      );
      if (claimed.affected !== 1) continue;
      started += 1;
      void this.executeTask(task.id).catch((err) => {
        logger.error('磁盘报告任务孤儿回收执行异常', {
          module: 'DiskReportDelivery',
          taskId: task.id,
          error: err?.message || String(err),
        });
      });
    }
    return started;
  }

  // ==================== 内部工具 ====================

  /** 失败后按次数退避；超过上限转永久失败 */
  private async scheduleRetry(
    task: DiskReportTask,
    message: string,
  ): Promise<void> {
    const attempts = (task.attempts ?? 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      await this.finalizePermanent(task, message, attempts);
      return;
    }
    const delaySec =
      RETRY_DELAYS_SEC[Math.min(attempts - 1, RETRY_DELAYS_SEC.length - 1)];
    await this.taskRepo.update(
      { id: task.id },
      {
        status: 'failed_retryable',
        attempts,
        nextAttemptAt: new Date(Date.now() + delaySec * 1000),
        lastError: message.slice(0, 1000),
      },
    );
    logger.warn('磁盘报告任务失败，已安排重试', {
      module: 'DiskReportDelivery',
      taskId: task.id,
      attempts,
      retryInSec: delaySec,
      error: maskError(message),
    });
  }

  private async finalizePermanent(
    task: DiskReportTask,
    message: string,
    attempts = task.attempts ?? 0,
  ): Promise<void> {
    await this.taskRepo.update(
      { id: task.id },
      {
        status: 'failed_permanent',
        attempts,
        lastError: message.slice(0, 1000),
        nextAttemptAt: null,
      },
    );
    logger.error('磁盘报告任务永久失败', {
      module: 'DiskReportDelivery',
      taskId: task.id,
      error: maskError(message),
    });
  }

  /** 记忆正文（无关键词检索能力，取出后由调用方正则过滤） */
  private async loadMemoryText(userId: string): Promise<string> {
    try {
      const memories = await this.memoryService.getUserMemories(userId);
      return memories
        .slice()
        .sort(
          (a, b) =>
            (b.importance ?? 0) - (a.importance ?? 0) ||
            (b.updatedAt?.getTime?.() ?? 0) - (a.updatedAt?.getTime?.() ?? 0),
        )
        .slice(0, 50)
        .map((m) => (m.content ?? '').slice(0, 2000))
        .join('\n');
    } catch (err: any) {
      logger.warn('读取用户记忆失败，收件人回退到账号/飞书会话', {
        module: 'DiskReportDelivery',
        error: err?.message || String(err),
      });
      return '';
    }
  }

  private async loadAccountEmail(userId: string): Promise<string[]> {
    if (!userId || userId === 'default') return [];
    // User.id 是自增数字，而上下文 userId 是字符串形式（String(decoded.sub)）
    const numericId = Number(userId);
    if (!Number.isInteger(numericId)) return [];
    try {
      const user = await this.userRepo.findOne({ where: { id: numericId } });
      return user?.email ? [user.email] : [];
    } catch {
      return [];
    }
  }

  /** 飞书最近会话：p2p 用 senderOpenId，群聊用 chatId */
  private async loadFeishuRecipient(userId: string): Promise<string[]> {
    if (!userId || userId === 'default') return [];
    try {
      const session = await this.feishuRepo.findOne({
        where: { ownerUserId: userId },
        order: { lastActiveAt: 'DESC' },
      });
      if (!session) return [];
      return [session.chatType === 'group' ? session.chatId : session.senderOpenId];
    } catch {
      return [];
    }
  }
}

/**
 * 邮箱归一化去重。
 *
 * 提取正则（EMAIL_RE）已要求域名含字母，"icon@2x.png""v1@2.3.docx"这类
 * 资源文件名在提取阶段就被排除；此处仅做结构性校验与去重兜底
 * （防御上游显式传入的非法形态），不再重复维护误捞黑名单。
 */
function dedupeValidEmails(input: string[]): string[] {
  return Array.from(
    new Set(
      input
        .map((v) => v.trim())
        .filter((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)),
    ),
  );
}

function dedupeFeishuIds(input: string[]): string[] {
  return Array.from(
    new Set(
      input
        .map((v) => v.trim())
        .filter((v) => /^(?:ou|oc)_[A-Za-z0-9]+$/.test(v)),
    ),
  );
}

/** 日志脱敏：邮箱只保留首字符与域名 */
function maskError(message: string): string {
  return message.replace(
    /([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})/gi,
    '$1***@$2',
  );
}
