import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

/**
 * 磁盘报告交付任务状态
 *
 * 正常链路：queued → generating_report → generating_pdf → sending → succeeded
 * 异常：failed_retryable（可退避重试）/ failed_permanent（配置缺失、超次、地址非法）/ cancelled
 * 收件人缺失：pending_recipient（补齐后转 queued）
 */
export type DiskReportTaskStatus =
  | 'queued'
  | 'pending_recipient'
  | 'generating_report'
  | 'generating_pdf'
  | 'sending'
  | 'succeeded'
  | 'failed_retryable'
  | 'failed_permanent'
  | 'cancelled';

/** 报告交付通道 */
export type DiskReportChannel = 'feishu' | 'email';

/**
 * 磁盘报告交付任务
 *
 * 为什么任务在后端：扫描在客户端（Tauri/Rust），但报告生成、PDF、发送、重试
 * 都在服务端执行——客户端提交扫描摘要后即使关闭应用，任务仍能完成。
 *
 * 幂等：clientTaskId 由客户端生成并加唯一索引，StrictMode 双挂载/网络重试不会重复建任务。
 */
@Entity('disk_report_tasks')
@Unique(['clientTaskId'])
@Index(['status', 'nextAttemptAt'])
@Index(['userId', 'createdAt'])
export class DiskReportTask {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** 客户端生成的幂等键 */
  @Column({ name: 'client_task_id', type: 'varchar', length: 64 })
  clientTaskId: string;

  /** 任务归属用户（与聊天一致，未登录为 default） */
  @Column({ name: 'user_id', type: 'varchar', length: 64, default: 'default' })
  userId: string;

  /** 来源会话，便于排查 */
  @Column({ name: 'session_id', type: 'varchar', length: 128, nullable: true })
  sessionId: string | null;

  @Column({ type: 'varchar', length: 32 })
  status: DiskReportTaskStatus;

  /** 盘符（如 "C:"） */
  @Column({ type: 'varchar', length: 8 })
  volume: string;

  /** 客户端扫描会话令牌：报告缓存与"数据是否过期"的边界 */
  @Column({ name: 'scan_token', type: 'varchar', length: 64 })
  scanToken: string;

  /** 扫描摘要（JSON，成功后清空以减少隐私暴露） */
  @Column({ name: 'digest_json', type: 'longtext', nullable: true })
  digestJson: string | null;

  /** 发送诉求与显式收件人（JSON） */
  @Column({ name: 'delivery_json', type: 'longtext', nullable: true })
  deliveryJson: string | null;

  /** 解析后的收件人（JSON，日志与排查用，需脱敏） */
  @Column({ name: 'resolved_recipients_json', type: 'longtext', nullable: true })
  resolvedRecipientsJson: string | null;

  /** 各通道发送结果（JSON，支持只重试失败通道） */
  @Column({ name: 'channel_status_json', type: 'longtext', nullable: true })
  channelStatusJson: string | null;

  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'next_attempt_at', type: 'datetime', nullable: true })
  nextAttemptAt: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  /** 生成的 Markdown 报告（成功后保留，便于复查） */
  @Column({ name: 'report_markdown', type: 'longtext', nullable: true })
  reportMarkdown: string | null;

  /** PDF 文档 key（fc://document/{key}） */
  @Column({ name: 'document_key', type: 'varchar', length: 64, nullable: true })
  documentKey: string | null;

  @Column({ name: 'sent_at', type: 'datetime', nullable: true })
  sentAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
