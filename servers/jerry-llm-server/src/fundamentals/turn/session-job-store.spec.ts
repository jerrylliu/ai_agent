/**
 * session-job-store.spec.ts
 *
 * 覆盖副作用回执写入会话作业（重试时的"已经发过"判定依据）：
 *   - 按会话写入最近活跃作业
 *   - 同一回执重复写入只保留一条（幂等）
 *   - 找不到活跃作业时静默跳过，不影响交付主流程
 */
import type { Repository } from 'typeorm';
import type { SessionTurnJob } from '../../entities/session-turn-job.entity.js';
import {
  __resetSessionJobRepositoryForTest,
  appendSideEffectReceiptForSession,
  buildIdempotencyKey,
  createTurnJob,
  initSessionJobRepository,
} from './session-job-store.js';

/** 只实现被测函数用到的 Repository 能力（支持 In 状态过滤） */
class FakeJobRepo {
  jobs: SessionTurnJob[] = [];

  create(input: Partial<SessionTurnJob>): SessionTurnJob {
    return { ...(input as SessionTurnJob) };
  }

  async save(
    input: SessionTurnJob | SessionTurnJob[],
  ): Promise<SessionTurnJob | SessionTurnJob[]> {
    const list = Array.isArray(input) ? input : [input];
    for (const job of list) {
      const index = this.jobs.findIndex((item) => item.id === job.id);
      if (index >= 0) this.jobs[index] = job;
      else this.jobs.push(job);
    }
    return input;
  }

  async findOne(options: {
    where?: { sessionId?: string; status?: unknown; expiresAt?: unknown };
    order?: { createdAt?: 'ASC' | 'DESC' };
  }): Promise<SessionTurnJob | null> {
    const where = options.where ?? {};
    const statusIn = extractInValues(where.status);
    const list = this.jobs
      .filter((job) => !where.sessionId || job.sessionId === where.sessionId)
      .filter((job) => !statusIn || statusIn.includes(job.status))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return list[0] ?? null;
  }
}

/** 从 TypeORM In(...) 的 FindOperator 里取值；不是 In 时返回 null（不过滤） */
function extractInValues(operator: unknown): string[] | null {
  if (
    operator &&
    typeof operator === 'object' &&
    (operator as { _type?: string })._type === 'in'
  ) {
    const value = (operator as { _value?: unknown })._value;
    return Array.isArray(value) ? (value as string[]) : null;
  }
  return null;
}

function makeJob(overrides: Partial<SessionTurnJob>): SessionTurnJob {
  return {
    id: 'job-1',
    userId: 'u1',
    sessionId: 's1',
    kind: 'new_task',
    status: 'running',
    snapshot: { text: '生成报告', images: [], documentBlockCount: 0 },
    expectedSlot: null,
    clarificationQuestion: null,
    idempotencyKey: null,
    parentJobId: null,
    checkpointRef: null,
    sideEffectReceipts: null,
    attempts: 0,
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as SessionTurnJob;
}

describe('buildIdempotencyKey', () => {
  it('固定 64 字符，长会话 id 也不会超出列宽 128', () => {
    const key = buildIdempotencyKey('s'.repeat(200), '很长的用户输入'.repeat(50), 3);
    expect(key).toHaveLength(64);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('会话/文本/图片数任一项不同 → 键不同', () => {
    expect(buildIdempotencyKey('s1', 'a', 0)).not.toBe(
      buildIdempotencyKey('s2', 'a', 0),
    );
    expect(buildIdempotencyKey('s1', 'a', 0)).not.toBe(
      buildIdempotencyKey('s1', 'b', 0),
    );
    expect(buildIdempotencyKey('s1', 'a', 0)).not.toBe(
      buildIdempotencyKey('s1', 'a', 1),
    );
  });
});

describe('createTurnJob 短窗口幂等', () => {
  beforeEach(() => {
    __resetSessionJobRepositoryForTest();
  });

  it('活跃作业在窗口内被重复提交复用的是同一个 job（双击防重）', async () => {
    const repo = new FakeJobRepo();
    repo.jobs.push(
      makeJob({
        id: 'job-active',
        sessionId: 's1',
        userId: 'u1',
        status: 'running',
        idempotencyKey: 'same-key',
      }),
    );
    initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);

    const job = await createTurnJob({
      userId: 'u1',
      sessionId: 's1',
      kind: 'new_task',
      status: 'running',
      snapshot: { text: 'hello', images: [], documentBlockCount: 0 },
      idempotencyKey: 'same-key',
      ttlHours: 1,
    });

    expect(job?.id).toBe('job-active');
    expect(repo.jobs).toHaveLength(1);
  });

  it('已完成作业不复用：再次发送同一句话应开启新回合（避免旧回执污染新发送）', async () => {
    const repo = new FakeJobRepo();
    repo.jobs.push(
      makeJob({
        id: 'job-done',
        sessionId: 's1',
        userId: 'u1',
        status: 'completed',
        idempotencyKey: 'same-key',
      }),
    );
    initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);

    const job = await createTurnJob({
      userId: 'u1',
      sessionId: 's1',
      kind: 'new_task',
      status: 'running',
      snapshot: { text: 'hello', images: [], documentBlockCount: 0 },
      idempotencyKey: 'same-key',
      ttlHours: 1,
    });

    expect(job?.id).not.toBe('job-done');
    expect(repo.jobs).toHaveLength(2);
  });
});

describe('appendSideEffectReceiptForSession', () => {
  beforeEach(() => {
    __resetSessionJobRepositoryForTest();
  });

  it('把回执写入该会话最近的活跃作业', async () => {
    const repo = new FakeJobRepo();
    const older = makeJob({ id: 'job-old', createdAt: new Date(Date.now() - 10_000) });
    const latest = makeJob({ id: 'job-new', createdAt: new Date() });
    repo.jobs.push(older, latest);
    initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);

    await appendSideEffectReceiptForSession('s1', 'delivery-abc');

    expect(latest.sideEffectReceipts).toEqual(['delivery-abc']);
    expect(older.sideEffectReceipts ?? []).toEqual([]);
  });

  it('同一回执重复写入只保留一条', async () => {
    const repo = new FakeJobRepo();
    repo.jobs.push(makeJob({}));
    initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);

    await appendSideEffectReceiptForSession('s1', 'delivery-abc');
    await appendSideEffectReceiptForSession('s1', 'delivery-abc');

    expect(repo.jobs[0].sideEffectReceipts).toEqual(['delivery-abc']);
  });

  it('没有活跃作业时静默跳过（不抛错、不写别的会话）', async () => {
    const repo = new FakeJobRepo();
    const cancelled = makeJob({ id: 'job-c', status: 'cancelled' });
    repo.jobs.push(cancelled);
    initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);

    await expect(
      appendSideEffectReceiptForSession('s1', 'delivery-abc'),
    ).resolves.toBeUndefined();
    expect(cancelled.sideEffectReceipts ?? []).toEqual([]);

    await expect(
      appendSideEffectReceiptForSession('s-other', 'delivery-abc'),
    ).resolves.toBeUndefined();
  });
});
