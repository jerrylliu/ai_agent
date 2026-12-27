/**
 * fundamentals/turn/session-job-store.ts
 *
 * 【作业层】会话作业的读写封装（Repository 单例注入）。
 *
 * 为什么不用 Nest DI：
 *   prompt.ts 是函数式执行层（非 Injectable），沿用项目既有做法
 *   （initGenerateDocumentTool / initFeishuChatSessionRepository），
 *   由 AppModule.onModuleInit 注入 Repository，避免为纯函数链路引入容器依赖。
 *
 * 可用性策略：
 *   - 查询失败 → 返回 null 并告警，绝不阻断聊天主链路；
 *   - 语义层（重试目标不存在）由 turn-action-service 决定如何提示用户。
 */

import { createHash } from 'node:crypto';
import type { Repository } from 'typeorm';
import { In, MoreThan, Not } from 'typeorm';
import { logger } from '../logger.js';
import { SessionTurnJob } from '../../entities/session-turn-job.entity.js';
import {
  ACTIVE_JOB_STATUSES,
  type TurnActionKind,
  type TurnJobSnapshot,
  type TurnJobStatus,
} from './turn-contract.js';

let jobRepository: Repository<SessionTurnJob> | null = null;

/** 幂等窗口：60 秒内同会话同文本只建一个作业（双击/网络重试） */
const IDEMPOTENCY_WINDOW_MS = 60_000;

export function initSessionJobRepository(repo: Repository<SessionTurnJob>): void {
  jobRepository = repo;
  logger.info('会话作业存储已注入', { module: 'SessionJobStore' });
}

function getRepository(): Repository<SessionTurnJob> | null {
  if (!jobRepository) {
    logger.warn('会话作业存储未初始化，跳过作业持久化', {
      module: 'SessionJobStore',
    });
    return null;
  }
  return jobRepository;
}

/** 作业字段更新补丁 */
export interface TurnJobPatch {
  status?: TurnJobStatus;
  snapshot?: TurnJobSnapshot;
  expectedSlot?: string | null;
  clarificationQuestion?: string | null;
  checkpointRef?: string | null;
  attempts?: number;
  sideEffectReceipts?: string[];
}

/**
 * 基于会话 + 文本生成幂等键（只用于短窗口去重）。
 *
 * 输出固定 64 字符（sha256 hex）：列宽 128，若直接拼 sessionId 会随会话 id
 * 长度增长而溢出（MySQL 严格模式直接报错，作业静默降级）。
 */
export function buildIdempotencyKey(
  sessionId: string,
  text: string,
  imageCount: number,
): string {
  return createHash('sha256')
    .update(`${sessionId}\u0000${text}\u0000${imageCount}`)
    .digest('hex');
}

export interface CreateTurnJobParams {
  userId: string;
  sessionId: string;
  kind: TurnActionKind;
  status: TurnJobStatus;
  snapshot: TurnJobSnapshot;
  idempotencyKey?: string;
  parentJobId?: string | null;
  checkpointRef?: string | null;
  expectedSlot?: string | null;
  clarificationQuestion?: string | null;
  ttlHours: number;
}

/**
 * 创建作业（短窗口幂等：仅活跃作业会被重复提交复用）。
 */
export async function createTurnJob(
  params: CreateTurnJobParams,
): Promise<SessionTurnJob | null> {
  const repo = getRepository();
  if (!repo) return null;

  try {
    if (params.idempotencyKey) {
      const recent = await repo.findOne({
        where: {
          sessionId: params.sessionId,
          userId: params.userId,
          idempotencyKey: params.idempotencyKey,
          // 只有活跃作业视为同一逻辑回合的重复提交（双击/网络重试）；
          // 已完成或失败的旧作业不能复用，否则用户再次发同一句话会拿到旧 job
          // （回执/状态/幂等键都被旧回合污染），应当开启新一轮作业。
          status: In(ACTIVE_JOB_STATUSES),
          createdAt: MoreThan(new Date(Date.now() - IDEMPOTENCY_WINDOW_MS)),
        },
        order: { createdAt: 'DESC' },
      });
      if (recent) return recent;
    }

    const entity = repo.create({
      userId: params.userId,
      sessionId: params.sessionId,
      kind: params.kind,
      status: params.status,
      snapshot: params.snapshot,
      idempotencyKey: params.idempotencyKey ?? null,
      parentJobId: params.parentJobId ?? null,
      checkpointRef: params.checkpointRef ?? null,
      expectedSlot: params.expectedSlot ?? null,
      clarificationQuestion: params.clarificationQuestion ?? null,
      sideEffectReceipts: null,
      attempts: 0,
      expiresAt: new Date(Date.now() + params.ttlHours * 3600_000),
    });
    return await repo.save(entity);
  } catch (err) {
    logger.warn('创建会话作业失败（已降级：本轮不落作业）', {
      module: 'SessionJobStore',
      sessionId: params.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 按 id 取作业并校验归属（越权返回 null） */
export async function getJobForUser(
  jobId: string,
  userId: string,
): Promise<SessionTurnJob | null> {
  const repo = getRepository();
  if (!repo) return null;
  try {
    return await repo.findOne({ where: { id: jobId, userId } });
  } catch (err) {
    logger.warn('读取会话作业失败', {
      module: 'SessionJobStore',
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 最近一个可重放的作业：未过期、快照里有内容（文本或图片）。
 *
 * 排除 awaiting_clarification：那是"等用户补充信息"的占位作业，
 * 其快照往往只有"那个呢"这类指代词，重放它没有意义。
 */
export async function findReplayableJob(
  sessionId: string,
  userId: string,
): Promise<SessionTurnJob | null> {
  const repo = getRepository();
  if (!repo) return null;
  try {
    const jobs = await repo.find({
      where: {
        sessionId,
        userId,
        expiresAt: MoreThan(new Date()),
        status: Not(In(['awaiting_clarification'])),
      },
      order: { createdAt: 'DESC' },
      take: 5,
    });
    return (
      jobs.find(
        (job) =>
          Boolean(job.snapshot?.text) || (job.snapshot?.images?.length ?? 0) > 0,
      ) ?? null
    );
  } catch (err) {
    logger.warn('查询可重放作业失败', {
      module: 'SessionJobStore',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 等待用户补充信息的作业（澄清闭环的锚点） */
export async function findAwaitingClarificationJob(
  sessionId: string,
  userId: string,
): Promise<SessionTurnJob | null> {
  return findActiveJobByStatus(sessionId, userId, 'awaiting_clarification');
}

/** 等待用户确认的作业（研究计划确认等） */
export async function findAwaitingConfirmationJob(
  sessionId: string,
  userId: string,
): Promise<SessionTurnJob | null> {
  return findActiveJobByStatus(sessionId, userId, 'awaiting_confirm');
}

async function findActiveJobByStatus(
  sessionId: string,
  userId: string,
  status: TurnJobStatus,
): Promise<SessionTurnJob | null> {
  const repo = getRepository();
  if (!repo) return null;
  try {
    return await repo.findOne({
      where: {
        sessionId,
        userId,
        status,
        expiresAt: MoreThan(new Date()),
      },
      order: { createdAt: 'DESC' },
    });
  } catch (err) {
    logger.warn('查询活跃作业失败', {
      module: 'SessionJobStore',
      sessionId,
      status,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 更新作业（读改写；失败仅告警） */
export async function updateTurnJob(
  job: SessionTurnJob,
  patch: TurnJobPatch,
): Promise<SessionTurnJob | null> {
  const repo = getRepository();
  if (!repo) return null;
  try {
    Object.assign(job, patch);
    return await repo.save(job);
  } catch (err) {
    logger.warn('更新会话作业失败', {
      module: 'SessionJobStore',
      jobId: job.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 原子推进作业终态（completed / cancelled）。
 *
 * 只更新仍处于活跃态的作业：并发的"取消"可能已把它置为 cancelled，
 * 主流程结束时不能再把它改成 completed（反之亦然）。用条件 UPDATE 而不是
 * 读改写，避免两个请求（原请求 + 重试请求）互相覆盖状态。
 */
export async function settleTurnJobStatus(
  jobId: string,
  status: 'completed' | 'cancelled',
): Promise<void> {
  const repo = getRepository();
  if (!repo) return;
  try {
    await repo.update(
      { id: jobId, status: In(['queued', 'running', 'awaiting_confirm']) },
      { status },
    );
  } catch (err) {
    logger.warn('结算会话作业状态失败', {
      module: 'SessionJobStore',
      jobId,
      status,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 记录一条外部副作用回执（幂等去重） */
export async function appendSideEffectReceipt(
  job: SessionTurnJob,
  receiptKey: string,
): Promise<void> {
  if (!receiptKey) return;
  const receipts = new Set(job.sideEffectReceipts ?? []);
  if (receipts.has(receiptKey)) return;
  receipts.add(receiptKey);
  await updateTurnJob(job, { sideEffectReceipts: [...receipts] });
}

/**
 * 按会话把外部副作用回执写入当前活跃作业（fc-loop 交付收口调用）。
 *
 * 为什么按会话找而不是要求调用方传 jobId：fc-loop 是纯函数执行层，
 * 透传作业 id 需要穿过整条工具循环；回执本身已通过 SSE 送达用户，
 * 作业上的副本只用于审计与"重试时判断是否已经发过"，找不到作业时静默跳过。
 */
export async function appendSideEffectReceiptForSession(
  sessionId: string,
  receiptKey: string,
): Promise<void> {
  if (!sessionId || !receiptKey) return;
  const repo = getRepository();
  if (!repo) return;
  try {
    const job = await repo.findOne({
      where: {
        sessionId,
        status: In(['running', 'awaiting_confirm']),
        expiresAt: MoreThan(new Date()),
      },
      order: { createdAt: 'DESC' },
    });
    if (!job) return;
    await appendSideEffectReceipt(job, receiptKey);
  } catch (err) {
    logger.warn('写入副作用回执失败（不影响交付结果）', {
      module: 'SessionJobStore',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 取消会话内所有活跃作业（"取消"动作 / 用户主动中断）。
 * @returns 被取消的作业数
 */
export async function cancelActiveJobs(
  sessionId: string,
  userId: string,
): Promise<number> {
  const repo = getRepository();
  if (!repo) return 0;
  try {
    const jobs = await repo.find({
      where: {
        sessionId,
        userId,
        status: In([...ACTIVE_JOB_STATUSES]),
      },
    });
    if (jobs.length === 0) return 0;
    for (const job of jobs) {
      job.status = 'cancelled';
    }
    await repo.save(jobs);
    return jobs.length;
  } catch (err) {
    logger.warn('取消会话作业失败', {
      module: 'SessionJobStore',
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/** 仅测试使用：重置单例 */
export function __resetSessionJobRepositoryForTest(): void {
  jobRepository = null;
}
