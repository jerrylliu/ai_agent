/**
 * fundamentals/turn/turn-action-service.ts
 *
 * 【编排层】把 TurnAction 落到会话作业上，产出一轮可执行的输入。
 *
 * 职责边界：
 *   - 解析动作（turn-resolver）+ 读取作业状态（session-job-store）
 *   - 决定"这一轮到底执行什么"：重放哪个快照 / 是否先澄清 / 是否直接结束
 *   - 决定副作用策略：重放与派生任务默认整轮禁止自动外发
 *
 * 不负责：真正跑研究/FC/RAG（那是 prompt.ts 的事）。
 *
 * 关键安全约定：
 *   - retry / regenerate / continue / modify 一律 blockSideEffects=true。
 *     计算可以重跑，邮件/飞书/工作流不能因为一次"重试"再触发一遍；
 *     用户若确实要重发，需要明确说"重新发送"（按新任务处理）。
 */

import { config } from '../config.js';
import { logger } from '../logger.js';
import type { SessionTurnJob } from '../../entities/session-turn-job.entity.js';
import {
  isMetaOnlyText,
  isReferentialOnlyText,
  type TurnAction,
  type TurnActionKind,
  type TurnJobSnapshot,
} from './turn-contract.js';
import {
  actionFromClient,
  resolveTurnAction,
  type TurnResolverState,
} from './turn-resolver.js';
import {
  buildIdempotencyKey,
  cancelActiveJobs,
  createTurnJob,
  findAwaitingClarificationJob,
  findAwaitingConfirmationJob,
  findReplayableJob,
  getJobForUser,
  settleTurnJobStatus,
  updateTurnJob,
} from './session-job-store.js';

// ==================== 取消信号（同进程同步标记） ====================

/**
 * 取消请求标记。
 *
 * 为什么放内存：isCancelled 是同步回调（每个流式轮次都会调用），
 * 查 Redis 会变成异步；当前部署是单实例，内存标记足够且零延迟。
 * 多实例部署时应换成 Redis 标记 + 本地缓存（留 TODO 不如留注释）。
 */
const cancelRequests = new Map<string, number>();
const CANCEL_REQUEST_TTL_MS = 10 * 60_000;

export function markTurnCancelRequested(sessionId: string): void {
  cancelRequests.set(sessionId, Date.now() + CANCEL_REQUEST_TTL_MS);
}

export function isTurnCancelRequested(sessionId?: string): boolean {
  if (!sessionId) return false;
  const expiresAt = cancelRequests.get(sessionId);
  if (!expiresAt) return false;
  if (expiresAt < Date.now()) {
    cancelRequests.delete(sessionId);
    return false;
  }
  return true;
}

function clearTurnCancelRequest(sessionId: string): void {
  cancelRequests.delete(sessionId);
}

// ==================== 准备结果 ====================

export interface PrepareTurnParams {
  userId?: string;
  sessionId?: string;
  text?: string;
  images?: string[];
  imageModel?: string;
  documentBlockCount?: number;
  /** 客户端（UI 按钮）显式动作；缺省按文本 + 状态解析 */
  clientAction?: { kind: TurnActionKind; targetJobId?: string };
}

export interface PreparedTurn {
  action: TurnAction;
  /** 执行层唯一允许读取的话语（已消解指代） */
  effectiveText: string;
  effectiveImages: string[];
  /** 关联作业（可能为空：作业存储不可用时降级） */
  job: SessionTurnJob | null;
  /** 是否禁止本轮自动执行外部副作用 */
  blockSideEffects: boolean;
  /** 影子模式：解析结果只记录，行为未改变 */
  shadow: boolean;
  /** 非空表示本轮不执行，直接把这句话回复给用户 */
  shortCircuitMessage?: string;
}

// ==================== 主流程 ====================

/**
 * 解析并准备这一回合。
 *
 * 调用点：prompt.ts 在 Supervisor 路由之前（见 promptTemplate 入口）。
 */
export async function prepareTurn(
  params: PrepareTurnParams,
): Promise<PreparedTurn> {
  const text = params.text ?? '';
  const images = params.images ?? [];
  const userId = params.userId || 'default';
  const sessionId = params.sessionId;
  const documentBlockCount = params.documentBlockCount ?? 0;

  // 总开关关闭：完全保留旧行为（紧急回滚路径）
  if (!config.turnActionEnabled) {
    return legacyPrepared(text, images, '开关关闭');
  }
  if (!sessionId) {
    return legacyPrepared(text, images, '缺少会话 id，无法关联作业');
  }

  const state = await loadResolverState(sessionId, userId);
  const action = params.clientAction
    ? actionFromClient(params.clientAction.kind, params.clientAction.targetJobId)
    : resolveTurnAction(text, state);

  logMetric(action, sessionId, Boolean(params.clientAction));

  // 影子模式：只记录解析结果，不改变行为（灰度期）
  if (config.turnActionShadow) {
    return {
      ...legacyPrepared(text, images, '影子模式'),
      action,
      shadow: true,
    };
  }

  // 除"取消"外，进入新一轮时清掉历史取消标记，避免误伤后续请求
  if (action.kind !== 'cancel') clearTurnCancelRequest(sessionId);

  const base = {
    action,
    effectiveText: text,
    effectiveImages: images,
    job: null as SessionTurnJob | null,
    blockSideEffects: false,
    shadow: false,
  };

  switch (action.kind) {
    case 'retry': {
      const target = await resolveTargetJob(action, sessionId, userId);
      if (!target) {
        return shortCircuit(base, '没有可重试的任务（可能已过期）。请重新描述你的需求。');
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      if (!isReplayableSnapshot(snapshot)) {
        return shortCircuit(base, '上一轮没有可重放的内容，请重新描述你的需求。');
      }
      const nextAttempts = target.attempts + 1;
      const updated = await updateTurnJob(target, {
        status: 'running',
        attempts: nextAttempts,
      });
      logger.info('回合动作：重放上一轮作业', {
        module: 'TurnActionService',
        jobId: target.id,
        attempts: nextAttempts,
        blockSideEffects: true,
      });
      return {
        ...base,
        job: updated ?? target,
        effectiveText: snapshot.text,
        effectiveImages: snapshot.images,
        // 重试不重放外部副作用：邮件/飞书已经发过的不再发
        blockSideEffects: true,
      };
    }

    case 'regenerate': {
      const target = await resolveTargetJob(action, sessionId, userId);
      if (!target) {
        return shortCircuit(base, '没有可重新生成的内容，请先提出你的需求。');
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      if (!isReplayableSnapshot(snapshot)) {
        return shortCircuit(base, '没有可重新生成的内容，请先提出你的需求。');
      }
      const job = await createTurnJob({
        userId,
        sessionId,
        kind: 'regenerate',
        status: 'running',
        snapshot,
        parentJobId: target.id,
        ttlHours: config.turnActionJobTtlHours,
      });
      return {
        ...base,
        job,
        effectiveText: snapshot.text,
        effectiveImages: snapshot.images,
        blockSideEffects: true,
      };
    }

    case 'continue': {
      const target =
        (await findAwaitingConfirmationJob(sessionId, userId)) ??
        (await resolveTargetJob(action, sessionId, userId));
      if (!target) {
        return shortCircuit(base, '没有可继续的任务（可能已完成或已过期）。');
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      if (!isReplayableSnapshot(snapshot)) {
        return shortCircuit(base, '没有可继续的任务（可能已完成或已过期）。');
      }
      // 已确认的挂起任务从 running 继续；不是恢复旧流，而是按原快照重新执行
      const updated = await updateTurnJob(target, {
        status: 'running',
        attempts: target.attempts + 1,
        checkpointRef: null,
      });
      return {
        ...base,
        job: updated ?? target,
        effectiveText: snapshot.text,
        effectiveImages: snapshot.images,
        blockSideEffects: true,
      };
    }

    case 'cancel': {
      const cancelled = await cancelActiveJobs(sessionId, userId);
      markTurnCancelRequested(sessionId);
      logger.info('回合动作：取消', {
        module: 'TurnActionService',
        sessionId,
        cancelled,
      });
      return shortCircuit(
        base,
        cancelled > 0 ? '已取消当前任务。' : '当前没有正在执行的任务。',
      );
    }

    case 'confirm': {
      const target = await resolveTargetJob(action, sessionId, userId);
      if (!target) {
        return shortCircuit(base, '没有待确认的任务（可能已超时失效）。');
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      if (!isReplayableSnapshot(snapshot)) {
        return shortCircuit(base, '待确认的任务内容已丢失，请重新描述需求。');
      }
      const updated = await updateTurnJob(target, {
        status: 'running',
        attempts: target.attempts + 1,
        expectedSlot: null,
        clarificationQuestion: null,
      });
      return {
        ...base,
        job: updated ?? target,
        effectiveText: snapshot.text,
        effectiveImages: snapshot.images,
        // 确认的是"计划"，不是"重发邮件"，因此不限副作用；外发仍需模型显式调用且经策略放行
        blockSideEffects: false,
      };
    }

    case 'deny': {
      const target = await resolveTargetJob(action, sessionId, userId);
      if (target) {
        await updateTurnJob(target, { status: 'cancelled' });
      }
      return shortCircuit(base, '已放弃该任务。');
    }

    case 'modify': {
      const target = await resolveTargetJob(action, sessionId, userId);
      if (!target) {
        // 没有可引用的上一轮：把这句话当新任务（例如"改成 PDF"本身就是明确请求）
        return createNewTask(base, {
          userId,
          sessionId,
          text,
          images,
          imageModel: params.imageModel,
          documentBlockCount,
        });
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      if (!isReplayableSnapshot(snapshot)) {
        return createNewTask(base, {
          userId,
          sessionId,
          text,
          images,
          imageModel: params.imageModel,
          documentBlockCount,
        });
      }
      const mergedText = snapshot.text
        ? `${snapshot.text}\n\n补充要求：${action.instruction ?? text}`
        : (action.instruction ?? text);
      const job = await createTurnJob({
        userId,
        sessionId,
        kind: 'modify',
        status: 'running',
        snapshot: {
          ...snapshot,
          text: mergedText,
        },
        parentJobId: target.id,
        ttlHours: config.turnActionJobTtlHours,
      });
      return {
        ...base,
        job,
        effectiveText: mergedText,
        effectiveImages: snapshot.images,
        blockSideEffects: true,
      };
    }

    case 'clarify_response': {
      const target = action.targetJobId
        ? await getJobForUser(action.targetJobId, userId)
        : await findAwaitingClarificationJob(sessionId, userId);
      if (!target) {
        return createNewTask(base, {
          userId,
          sessionId,
          text,
          images,
          imageModel: params.imageModel,
          documentBlockCount,
        });
      }
      const snapshot = normalizeSnapshot(target.snapshot);
      const slot = target.expectedSlot || 'task';
      // task 槽位表示"上一轮是纯指代，整个任务就是这次回答"；
      // 其余槽位（如 topic）把回答补进原任务。
      const effectiveText =
        slot === 'task' || !snapshot.text || isMetaOnlyText(snapshot.text)
          ? text
          : `${snapshot.text}\n\n补充（${slot}）：${text}`;
      const updated = await updateTurnJob(target, {
        status: 'running',
        expectedSlot: null,
        clarificationQuestion: null,
        snapshot: {
          ...snapshot,
          text: effectiveText,
          images: snapshot.images.length > 0 ? snapshot.images : images,
        },
      });
      return {
        ...base,
        job: updated ?? target,
        effectiveText,
        effectiveImages:
          snapshot.images.length > 0 ? snapshot.images : images,
        blockSideEffects: false,
      };
    }

    case 'new_task':
    default:
      return createNewTask(base, {
        userId,
        sessionId,
        text,
        images,
        imageModel: params.imageModel,
        documentBlockCount,
      });
  }
}

// ==================== 作业状态辅助（供 prompt.ts 的研究闸门使用） ====================

/** 把作业置为"等待用户补充信息"，并记录追问文案 */
export async function markJobAwaitingClarification(
  job: SessionTurnJob | null,
  slot: string,
  question: string,
): Promise<void> {
  if (!job) return;
  await updateTurnJob(job, {
    status: 'awaiting_clarification',
    expectedSlot: slot,
    clarificationQuestion: question,
  });
}

/** 把作业置为"等待用户确认"（研究计划确认等） */
export async function markJobAwaitingConfirm(
  job: SessionTurnJob | null,
  checkpointRef?: string,
): Promise<void> {
  if (!job) return;
  await updateTurnJob(job, {
    status: 'awaiting_confirm',
    checkpointRef: checkpointRef ?? job.checkpointRef,
  });
}

/**
 * 结算本轮作业（执行层结束时调用）。
 *
 * @param cancelled 本轮是否被取消（客户端断开 / 服务端取消动作）
 *
 * 为什么用条件更新而不是直接改状态：原请求与"取消/重试"可能是并发请求，
 * 谁先结束谁都不该覆盖对方写入的终态（例如取消后不能被标记为 completed）。
 */
export async function settleTurnJob(
  job: SessionTurnJob | null,
  cancelled: boolean,
): Promise<void> {
  if (!job) return;
  await settleTurnJobStatus(job.id, cancelled ? 'cancelled' : 'completed');
}

// ==================== 内部实现 ====================

async function loadResolverState(
  sessionId: string,
  userId: string,
): Promise<TurnResolverState> {
  const [clarifyJob, confirmJob, replayable] = await Promise.all([
    findAwaitingClarificationJob(sessionId, userId),
    findAwaitingConfirmationJob(sessionId, userId),
    findReplayableJob(sessionId, userId),
  ]);

  const state: TurnResolverState = {};
  if (clarifyJob) {
    state.awaitingClarification = {
      jobId: clarifyJob.id,
      expectedSlot: clarifyJob.expectedSlot || 'task',
    };
  }
  if (confirmJob) {
    state.awaitingConfirmation = { jobId: confirmJob.id };
  }
  if (replayable) {
    state.lastReplayableJob = { jobId: replayable.id };
  }
  return state;
}

async function resolveTargetJob(
  action: TurnAction,
  sessionId: string,
  userId: string,
): Promise<SessionTurnJob | null> {
  if (action.targetJobId) {
    return getJobForUser(action.targetJobId, userId);
  }
  return findReplayableJob(sessionId, userId);
}

/** 新任务：纯指代话语先澄清，绝不直接送进研究/编排管线 */
async function createNewTask(
  base: PreparedTurn,
  params: {
    userId: string;
    sessionId: string;
    text: string;
    images: string[];
    imageModel?: string;
    documentBlockCount: number;
  },
): Promise<PreparedTurn> {
  const snapshot: TurnJobSnapshot = {
    text: params.text,
    images: params.images,
    documentBlockCount: params.documentBlockCount,
    imageModel: params.imageModel,
  };

  const hasPayload =
    params.images.length > 0 || params.documentBlockCount > 0;
  // 只有"纯指代"才澄清；"谢谢/好的"这类社交话语按正常聊天处理，
  // 不能被追问"你指的是哪件事？"（会打断正常寒暄）
  if (isReferentialOnlyText(params.text) && !hasPayload) {
    const question = '你指的是哪件事？请补充要处理的对象或问题。';
    const job = await createTurnJob({
      userId: params.userId,
      sessionId: params.sessionId,
      kind: 'new_task',
      status: 'awaiting_clarification',
      snapshot,
      expectedSlot: 'task',
      clarificationQuestion: question,
      ttlHours: config.turnActionJobTtlHours,
    });
    logger.info('回合动作：指代不明，先澄清不执行', {
      module: 'TurnActionService',
      sessionId: params.sessionId,
      jobId: job?.id,
    });
    return { ...base, job, shortCircuitMessage: question };
  }

  const job = await createTurnJob({
    userId: params.userId,
    sessionId: params.sessionId,
    kind: 'new_task',
    status: 'running',
    snapshot,
    idempotencyKey: buildIdempotencyKey(
      params.sessionId,
      params.text,
      params.images.length,
    ),
    ttlHours: config.turnActionJobTtlHours,
  });

  return { ...base, job };
}

function legacyPrepared(
  text: string,
  images: string[],
  reason: string,
): PreparedTurn {
  return {
    action: {
      kind: 'new_task',
      source: 'legacy',
      confidence: 0.5,
      reason,
    },
    effectiveText: text,
    effectiveImages: images,
    job: null,
    blockSideEffects: false,
    shadow: false,
  };
}

function shortCircuit(base: PreparedTurn, message: string): PreparedTurn {
  return { ...base, shortCircuitMessage: message };
}

function normalizeSnapshot(
  snapshot: TurnJobSnapshot | null | undefined,
): TurnJobSnapshot {
  return {
    text: snapshot?.text ?? '',
    images: snapshot?.images ?? [],
    documentBlockCount: snapshot?.documentBlockCount ?? 0,
    imageModel: snapshot?.imageModel,
  };
}

/** 快照是否真的可以重放：有图片，或有实际内容（不是"那个呢"这类纯指代） */
function isReplayableSnapshot(snapshot: TurnJobSnapshot): boolean {
  if (snapshot.images.length > 0) return true;
  return Boolean(snapshot.text) && !isMetaOnlyText(snapshot.text);
}

function logMetric(
  action: TurnAction,
  sessionId: string,
  fromClient: boolean,
): void {
  logger.info('回合动作指标', {
    module: 'TurnActionService',
    action: action.kind,
    source: action.source,
    confidence: action.confidence,
    sessionId,
    fromClient,
    shadow: config.turnActionShadow,
    reason: action.reason,
  });
}
