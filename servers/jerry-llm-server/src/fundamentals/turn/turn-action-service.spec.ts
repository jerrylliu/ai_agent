/**
 * turn-action-service.spec.ts
 *
 * 覆盖"动作 → 作业 → 可执行输入"的编排语义：
 *   - 新任务创建作业并落快照
 *   - 重试原样重放上一轮快照，且默认禁止外部副作用
 *   - 取消终止活跃作业
 *   - 纯指代先澄清，不执行
 *   - 澄清回答填回作业并继续执行
 *   - 修改派生新作业（引用原作业）
 *   - 短窗口幂等：重复提交返回同一作业
 *
 * 使用内存假 Repository，不依赖数据库。
 */
import type { Repository } from 'typeorm';
import type { SessionTurnJob } from '../../entities/session-turn-job.entity.js';
import {
  __resetSessionJobRepositoryForTest,
  initSessionJobRepository,
} from './session-job-store.js';
import { prepareTurn } from './turn-action-service.js';

/** 只实现被测代码用到的 Repository 能力 */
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
      if (!job.id) {
        job.id = `job-${this.jobs.length + 1}`;
        job.createdAt = new Date(Date.now() + this.jobs.length);
        job.updatedAt = job.createdAt;
        this.jobs.push(job);
      } else {
        const index = this.jobs.findIndex((item) => item.id === job.id);
        if (index >= 0) this.jobs[index] = job;
        else this.jobs.push(job);
      }
    }
    return input;
  }

  async find(options: {
    where?: { sessionId?: string; status?: unknown };
    order?: { createdAt?: 'ASC' | 'DESC' };
    take?: number;
  }): Promise<SessionTurnJob[]> {
    let list = this.jobs.filter(
      (job) => !options.where?.sessionId || job.sessionId === options.where.sessionId,
    );
    if (typeof options.where?.status === 'string') {
      list = list.filter((job) => job.status === options.where?.status);
    }
    list = [...list].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
    return options.take ? list.slice(0, options.take) : list;
  }

  async findOne(options: {
    where?: { sessionId?: string; status?: unknown };
    order?: { createdAt?: 'ASC' | 'DESC' };
  }): Promise<SessionTurnJob | null> {
    const list = await this.find(options);
    return list[0] ?? null;
  }
}

function installFakeRepo(): FakeJobRepo {
  const repo = new FakeJobRepo();
  initSessionJobRepository(repo as unknown as Repository<SessionTurnJob>);
  return repo;
}

describe('prepareTurn', () => {
  beforeEach(() => {
    __resetSessionJobRepositoryForTest();
  });

  it('新任务创建作业并保留快照', async () => {
    const repo = installFakeRepo();
    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-new',
      text: '调研 chromaDB 和 milvus 的优劣',
    });

    expect(turn.shortCircuitMessage).toBeUndefined();
    expect(turn.effectiveText).toBe('调研 chromaDB 和 milvus 的优劣');
    expect(turn.blockSideEffects).toBe(false);
    expect(turn.job?.status).toBe('running');
    expect(repo.jobs).toHaveLength(1);
    expect(repo.jobs[0].snapshot?.text).toContain('chromaDB');
  });

  it('重试重放上一轮快照，并禁止外部副作用', async () => {
    const repo = installFakeRepo();
    await prepareTurn({
      userId: 'u1',
      sessionId: 's-retry',
      text: '调研 chromaDB 和 milvus 的优劣',
    });

    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-retry',
      text: '重试',
    });

    expect(turn.action.kind).toBe('retry');
    expect(turn.effectiveText).toBe('调研 chromaDB 和 milvus 的优劣');
    expect(turn.effectiveText).not.toContain('重试');
    expect(turn.blockSideEffects).toBe(true);
    expect(turn.job?.attempts).toBe(1);
    // 重试复用原作业，不新建
    expect(repo.jobs).toHaveLength(1);
  });

  it('没有可重放任务时给出明确提示，不执行', async () => {
    installFakeRepo();
    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-empty',
      text: '重试',
    });

    expect(turn.shortCircuitMessage).toContain('没有可重试');
    expect(turn.effectiveText).toBe('重试');
  });

  it('取消终止活跃作业并回执', async () => {
    const repo = installFakeRepo();
    await prepareTurn({
      userId: 'u1',
      sessionId: 's-cancel',
      text: '写一份季度总结',
    });

    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-cancel',
      text: '取消',
    });

    expect(turn.action.kind).toBe('cancel');
    expect(turn.shortCircuitMessage).toContain('已取消');
    expect(repo.jobs.every((job) => job.status === 'cancelled')).toBe(true);
  });

  it('纯指代先澄清，不启动任何任务', async () => {
    const repo = installFakeRepo();
    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-meta',
      text: '那个呢',
    });

    expect(turn.shortCircuitMessage).toContain('你指的是哪件事');
    expect(repo.jobs[0].status).toBe('awaiting_clarification');
    expect(repo.jobs[0].expectedSlot).toBe('task');
  });

  it('社交话语（谢谢/好的）按普通聊天处理，不触发澄清盘问', async () => {
    const repo = installFakeRepo();
    for (const text of ['谢谢', '好的', '嗯嗯']) {
      const turn = await prepareTurn({
        userId: 'u1',
        sessionId: `s-social-${text}`,
        text,
      });
      expect(turn.shortCircuitMessage).toBeUndefined();
      expect(turn.action.kind).toBe('new_task');
    }
    // 只建了 running 作业，没有任何 awaiting_clarification 占位
    expect(repo.jobs.every((job) => job.status === 'running')).toBe(true);
  });

  it('澄清回答填回作业并作为可执行输入', async () => {
    const repo = installFakeRepo();
    await prepareTurn({
      userId: 'u1',
      sessionId: 's-clarify',
      text: '那个呢',
    });

    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-clarify',
      text: 'chromaDB 和 milvus 的对比',
    });

    expect(turn.action.kind).toBe('clarify_response');
    expect(turn.effectiveText).toBe('chromaDB 和 milvus 的对比');
    expect(turn.shortCircuitMessage).toBeUndefined();
    expect(repo.jobs).toHaveLength(1);
    expect(repo.jobs[0].status).toBe('running');
    expect(repo.jobs[0].snapshot?.text).toBe('chromaDB 和 milvus 的对比');
  });

  it('修改派生新作业并引用原作业，默认禁止外发', async () => {
    const repo = installFakeRepo();
    await prepareTurn({
      userId: 'u1',
      sessionId: 's-modify',
      text: '调研 chromaDB 和 milvus',
    });

    const turn = await prepareTurn({
      userId: 'u1',
      sessionId: 's-modify',
      text: '改成 PDF',
    });

    expect(turn.action.kind).toBe('modify');
    expect(turn.effectiveText).toContain('调研 chromaDB 和 milvus');
    expect(turn.effectiveText).toContain('改成 PDF');
    expect(turn.blockSideEffects).toBe(true);
    expect(repo.jobs).toHaveLength(2);
    expect(repo.jobs.some((job) => job.parentJobId)).toBe(true);
  });

  it('重复提交同一句话在短窗口内复用同一作业（幂等）', async () => {
    const repo = installFakeRepo();
    const first = await prepareTurn({
      userId: 'u1',
      sessionId: 's-idem',
      text: '帮我写一份周报',
    });
    const second = await prepareTurn({
      userId: 'u1',
      sessionId: 's-idem',
      text: '帮我写一份周报',
    });

    expect(second.job?.id).toBe(first.job?.id);
    expect(repo.jobs).toHaveLength(1);
  });
});
