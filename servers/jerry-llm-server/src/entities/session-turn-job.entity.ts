/**
 * entities/session-turn-job.entity.ts
 *
 * 【作业层】会话回合作业（TurnJob）。
 *
 * 为什么需要落库：
 *   "重试 / 继续 / 取消"必须作用在**一个持久化的作业**上，而不是依赖
 *   "推断上一轮消息"。作业存了请求快照，重试才能原样重放（含图片），
 *   进程重启/断线重连后依然成立。
 *
 * 生命周期：
 *   queued → running → completed
 *                    ↘ failed / timed_out
 *   → awaiting_confirm / awaiting_clarification → running / cancelled
 *
 * TTL：默认 72 小时（config.turnActionJobTtlHours），过期作业不再可重放，
 * 避免用户几天后点"重试"把很久以前的请求翻出来重跑。
 */

import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type {
  TurnJobSnapshot,
  TurnJobStatus,
  TurnActionKind,
} from '../fundamentals/turn/turn-contract.js';

@Entity('session_turn_jobs')
@Index(['sessionId', 'createdAt'])
@Index(['sessionId', 'status'])
@Index(['idempotencyKey'])
export class SessionTurnJob {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** 作业归属用户（未登录为 default，与聊天口径一致） */
  @Column({ name: 'user_id', type: 'varchar', length: 64, default: 'default' })
  userId: string;

  @Column({ name: 'session_id', type: 'varchar', length: 128 })
  sessionId: string;

  /** 创建该作业的动作类型（new_task / retry / modify ...） */
  @Column({ type: 'varchar', length: 24 })
  kind: TurnActionKind;

  @Column({ type: 'varchar', length: 32 })
  status: TurnJobStatus;

  /** 重放所需的请求快照 */
  @Column({ type: 'json', nullable: true })
  snapshot: TurnJobSnapshot | null;

  /** 等待用户补充的槽位（如研究主题 topic） */
  @Column({ name: 'expected_slot', type: 'varchar', length: 32, nullable: true })
  expectedSlot: string | null;

  /** 已发出的澄清追问（恢复会话时用于回显） */
  @Column({
    name: 'clarification_question',
    type: 'text',
    nullable: true,
  })
  clarificationQuestion: string | null;

  /**
   * 幂等键：同一会话内短窗口重复提交（双击/网络重试）返回同一作业。
   * 由会话 id + 文本指纹生成，不做全局唯一索引（允许用户稍后重复同一句话）。
   */
  @Column({
    name: 'idempotency_key',
    type: 'varchar',
    length: 128,
    nullable: true,
  })
  idempotencyKey: string | null;

  /** 派生关系：regenerate/modify/continue 产出的新作业指向原作业 */
  @Column({ name: 'parent_job_id', type: 'varchar', length: 36, nullable: true })
  parentJobId: string | null;

  /** 外部检查点引用（如研究图的 threadId），供"继续"恢复 */
  @Column({
    name: 'checkpoint_ref',
    type: 'varchar',
    length: 128,
    nullable: true,
  })
  checkpointRef: string | null;

  /**
   * 外部副作用回执（邮件/飞书/工作流的幂等键）。
   * 重放类动作默认整轮禁止副作用；回执用于审计与"是否已外发"的判断。
   */
  @Column({ name: 'side_effect_receipts', type: 'json', nullable: true })
  sideEffectReceipts: string[] | null;

  /** 执行次数（首次为 0，每次重放 +1） */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ name: 'expires_at', type: 'datetime' })
  expiresAt: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
