/**
 * services/disk-report-delivery.service.spec.ts
 *
 * 磁盘报告交付任务服务测试（LLM / 文档 / 发送全部 mock）：
 *   1. createTask：clientTaskId 幂等、越权冲突拒绝、新建后立即触发执行
 *   2. resolveRecipients：显式地址优先、逐级回退记忆/账号邮箱/飞书会话、缺失与未配置区分
 *   3. executeTask：缺少收件人停 pending_recipient / 通道未配置永久失败 /
 *      成功链路（报告→PDF→逐通道发送→清空摘要）/ 已成功通道不重发 /
 *      失败按次数退避 / 达上限转永久失败
 *   4. retryDueTasks：领取到期任务并重新入队
 */

jest.mock('../fundamentals/logger.js', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../fundamentals/config.js', () => ({
  config: {
    notify: {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'secret',
      smtpHost: 'smtp.qq.com',
      smtpPort: 465,
      smtpUser: 'notify@qq.com',
      smtpPass: 'pass',
      smtpFrom: 'notify@qq.com',
    },
  },
}));

jest.mock('../fundamentals/tools/generate-document.js', () => ({
  persistDocument: jest.fn(),
}));

jest.mock('../fundamentals/tools/send-notification.js', () => ({
  dispatchNotification: jest.fn(),
}));

// 这两条依赖会拉起 LangChain / 数据访问层，单测只关心编排，按依赖倒置注入 mock
jest.mock('./disk-insight.service.js', () => ({ DiskInsightService: class {} }));
jest.mock('./memory.service.js', () => ({ MemoryService: class {} }));

import { DiskReportDeliveryService } from './disk-report-delivery.service';
import { persistDocument } from '../fundamentals/tools/generate-document.js';
import { dispatchNotification } from '../fundamentals/tools/send-notification.js';
import { config } from '../fundamentals/config.js';
import type { DiskReportTask } from '../entities/disk-report-task.entity.js';
import type { MemoryService } from './memory.service.js';
import type { DiskInsightService } from './disk-insight.service.js';
import { In } from 'typeorm';

const mockPersistDocument = persistDocument as jest.Mock;
const mockDispatchNotification = dispatchNotification as jest.Mock;

// ==================== 测试夹具 ====================

type MockRepo = {
  findOne: jest.Mock;
  find: jest.Mock;
  create: jest.Mock;
  save: jest.Mock;
  update: jest.Mock;
};

function createRepo(): MockRepo {
  return {
    findOne: jest.fn(),
    find: jest.fn(),
    create: jest.fn((v: Partial<DiskReportTask>) => ({ id: 'task-1', ...v })),
    save: jest.fn(async (v: DiskReportTask) => v),
    update: jest.fn(async () => ({ affected: 1 })),
  };
}

function createDigest(overrides: Record<string, unknown> = {}) {
  return {
    clientTaskId: 'client-task-0001',
    volume: 'C:',
    scanToken: 'scan-token-1',
    scannedAt: '2026-11-30T10:00:00.000Z',
    scan: { mode: 'full', totalFiles: 1200, totalDirs: 80, isElevated: true },
    rootTotalBytes: 1024,
    topItems: [
      {
        name: 'Windows',
        path: 'C:/Windows',
        sizeBytes: 800,
        isDir: true,
        contentType: 'software',
        contentBasis: ['大量 .dll / .exe'],
      },
    ],
    delivery: {
      channels: ['email', 'feishu'],
      explicitEmails: ['boss@qq.com'],
      explicitFeishuIds: ['ou_abc123'],
    },
    ...overrides,
  };
}

function createTask(overrides: Partial<DiskReportTask> = {}): DiskReportTask {
  const digest = createDigest();
  return {
    id: 'task-1',
    clientTaskId: digest.clientTaskId,
    userId: '7',
    sessionId: null,
    status: 'queued',
    volume: 'C:',
    scanToken: digest.scanToken,
    digestJson: JSON.stringify(digest),
    deliveryJson: JSON.stringify(digest.delivery),
    resolvedRecipientsJson: null,
    channelStatusJson: null,
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    reportMarkdown: null,
    documentKey: null,
    sentAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as DiskReportTask;
}

function createService() {
  const taskRepo = createRepo();
  const feishuRepo = createRepo();
  const userRepo = createRepo();
  const memoryService = {
    getUserMemories: jest.fn(async () => []),
  } as unknown as MemoryService;
  const diskInsight = {
    generateReport: jest.fn(async () => ({
      report: '# 磁盘分析报告\n\n真实扫描结果。',
      cleanupSuggestions: [],
    })),
  } as unknown as DiskInsightService;

  const service = new DiskReportDeliveryService(
    taskRepo as never,
    feishuRepo as never,
    userRepo as never,
    memoryService,
    diskInsight,
  );
  return { service, taskRepo, feishuRepo, userRepo, memoryService, diskInsight };
}

describe('DiskReportDeliveryService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // 恢复默认可用配置（个别用例会临时改坏）
    Object.assign(config.notify, {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'secret',
      smtpHost: 'smtp.qq.com',
      smtpUser: 'notify@qq.com',
      smtpPass: 'pass',
    });
    mockPersistDocument.mockResolvedValue({
      success: true,
      key: 'doc-1',
      message: 'ok',
    });
    mockDispatchNotification.mockResolvedValue({
      success: true,
      delivered: 1,
      errors: [],
    });
  });

  // ==================== createTask ====================

  it('createTask 对相同 clientTaskId 幂等，不重复落库、越权拒绝', async () => {
    const { service, taskRepo } = createService();
    const existing = createTask({ status: 'succeeded' });
    taskRepo.findOne.mockResolvedValue(existing);

    const result = await service.createTask(createDigest() as never, '7');

    expect(result).toBe(existing);
    expect(taskRepo.save).not.toHaveBeenCalled();

    // 他人任务：不暴露存在性
    await expect(
      service.createTask(createDigest() as never, '8'),
    ).rejects.toThrow('任务标识冲突');
  });

  it('createTask 新建任务后立即触发执行', async () => {
    const { service, taskRepo } = createService();
    taskRepo.findOne.mockResolvedValue(null);
    const executeSpy = jest
      .spyOn(service, 'executeTask')
      .mockResolvedValue(undefined);

    const task = await service.createTask(createDigest() as never, '7');

    expect(taskRepo.save).toHaveBeenCalledTimes(1);
    expect(task.status).toBe('queued');
    expect(executeSpy).toHaveBeenCalledWith(task.id);
  });

  // ==================== resolveRecipients ====================

  it('resolveRecipients 显式地址优先，不再合并记忆/账号邮箱', async () => {
    const { service, memoryService, userRepo } = createService();
    (memoryService.getUserMemories as jest.Mock).mockResolvedValue([
      { content: '常用邮箱 old@qq.com，飞书 ou_old', importance: 5, updatedAt: new Date() },
    ]);
    userRepo.findOne.mockResolvedValue({ email: 'account@qq.com' });

    const result = await service.resolveRecipients(
      createTask() as never,
    );

    expect(result.email).toEqual(['boss@qq.com']);
    expect(result.feishu).toEqual(['ou_abc123']);
    expect(result.missing).toEqual([]);
  });

  it('resolveRecipients 显式地址缺失时回退记忆，再回退账号邮箱与最近飞书会话', async () => {
    const { service, memoryService, userRepo, feishuRepo } = createService();
    (memoryService.getUserMemories as jest.Mock).mockResolvedValue([
      { content: '我的邮箱 memory@qq.com', importance: 3, updatedAt: new Date() },
    ]);
    userRepo.findOne.mockResolvedValue({ email: 'account@qq.com' });
    feishuRepo.findOne.mockResolvedValue({
      chatType: 'p2p',
      chatId: 'oc_chat',
      senderOpenId: 'ou_sender',
    });

    const task = createTask({
      deliveryJson: JSON.stringify({
        channels: ['email', 'feishu'],
        explicitEmails: [],
        explicitFeishuIds: [],
      }),
    });

    const result = await service.resolveRecipients(task as never);

    expect(result.email).toEqual(['memory@qq.com']);
    expect(result.feishu).toEqual(['ou_sender']);
  });

  it('resolveRecipients 无记忆时账号邮箱兜底；飞书群聊取 chatId', async () => {
    const { service, userRepo, feishuRepo } = createService();
    userRepo.findOne.mockResolvedValue({ email: 'account@qq.com' });
    feishuRepo.findOne.mockResolvedValue({
      chatType: 'group',
      chatId: 'oc_group',
      senderOpenId: 'ou_sender',
    });

    const task = createTask({
      deliveryJson: JSON.stringify({ channels: ['email', 'feishu'] }),
    });

    const result = await service.resolveRecipients(task as never);

    expect(result.email).toEqual(['account@qq.com']);
    expect(result.feishu).toEqual(['oc_group']);
  });

  it('resolveRecipients 区分"缺收件人"与"通道未配置"', async () => {
    const { service, userRepo, feishuRepo } = createService();
    userRepo.findOne.mockResolvedValue({ email: null });
    feishuRepo.findOne.mockResolvedValue(null);

    const task = createTask({
      deliveryJson: JSON.stringify({ channels: ['email', 'feishu'] }),
    });
    const missing = await service.resolveRecipients(task as never);
    expect(missing.missing).toEqual(['email', 'feishu']);
    expect(missing.misconfigured).toEqual([]);

    config.notify.smtpHost = '';
    config.notify.feishuAppSecret = '';
    const misconfigured = await service.resolveRecipients(task as never);
    expect(misconfigured.misconfigured).toEqual(['email', 'feishu']);
  });

  // ==================== executeTask ====================

  it('executeTask 缺收件人时停在 pending_recipient，不生成报告', async () => {
    const { service, taskRepo, userRepo, feishuRepo, diskInsight } =
      createService();
    const task = createTask({
      deliveryJson: JSON.stringify({ channels: ['email'] }),
      digestJson: JSON.stringify(
        createDigest({ delivery: { channels: ['email'] } }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(task);
    userRepo.findOne.mockResolvedValue({ email: null });

    await service.executeTask(task.id);

    const patch = taskRepo.update.mock.calls.at(-1)?.[1];
    expect(patch.status).toBe('pending_recipient');
    expect(diskInsight.generateReport).not.toHaveBeenCalled();
    expect(mockDispatchNotification).not.toHaveBeenCalled();
  });

  it('executeTask 通道未配置时直接永久失败', async () => {
    const { service, taskRepo } = createService();
    config.notify.smtpHost = '';
    const task = createTask({
      deliveryJson: JSON.stringify({ channels: ['email'] }),
      digestJson: JSON.stringify(
        createDigest({ delivery: { channels: ['email'] } }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(task);

    await service.executeTask(task.id);

    const patch = taskRepo.update.mock.calls.at(-1)?.[1];
    expect(patch.status).toBe('failed_permanent');
    expect(patch.lastError).toContain('通道未配置');
  });

  it('executeTask 成功链路：生成报告 → PDF → 逐通道发送 → 清空摘要', async () => {
    const { service, taskRepo, diskInsight } = createService();
    const task = createTask();
    taskRepo.findOne.mockResolvedValue(task);

    await service.executeTask(task.id);

    expect(diskInsight.generateReport).toHaveBeenCalledWith(
      expect.objectContaining({ volume: 'C:', scanToken: 'scan-token-1' }),
      '7',
    );
    expect(mockPersistDocument).toHaveBeenCalledWith(
      expect.objectContaining({ format: 'pdf', userId: '7' }),
    );
    expect(mockDispatchNotification).toHaveBeenCalledTimes(2);
    expect(mockDispatchNotification).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'email', recipients: ['boss@qq.com'] }),
    );
    expect(mockDispatchNotification).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'feishu', recipients: ['ou_abc123'] }),
    );

    const finalPatch = taskRepo.update.mock.calls.at(-1)?.[1];
    expect(finalPatch.status).toBe('succeeded');
    expect(finalPatch.digestJson).toBeNull();
  });

  it('executeTask 重试时复用已有报告/PDF，并跳过已成功的通道', async () => {
    const { service, taskRepo } = createService();
    const task = createTask({
      reportMarkdown: '# 已有报告',
      documentKey: 'doc-1',
      channelStatusJson: JSON.stringify([
        { channel: 'email', success: true, delivered: 1, errors: [] },
      ]),
    });
    taskRepo.findOne.mockResolvedValue(task);

    await service.executeTask(task.id);

    expect(mockPersistDocument).not.toHaveBeenCalled();
    expect(mockDispatchNotification).toHaveBeenCalledTimes(1);
    expect(mockDispatchNotification).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'feishu' }),
    );
    expect(taskRepo.update.mock.calls.at(-1)?.[1].status).toBe('succeeded');
  });

  it('executeTask 发送失败按次数退避，达到上限转永久失败', async () => {
    const { service, taskRepo } = createService();
    mockDispatchNotification.mockResolvedValue({
      success: false,
      delivered: 0,
      errors: ['SMTP 连接超时'],
    });
    const task = createTask({
      deliveryJson: JSON.stringify({
        channels: ['email'],
        explicitEmails: ['boss@qq.com'],
      }),
      digestJson: JSON.stringify(
        createDigest({
          delivery: { channels: ['email'], explicitEmails: ['boss@qq.com'] },
        }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(task);

    await service.executeTask(task.id);
    const retryPatch = taskRepo.update.mock.calls.at(-1)?.[1];
    expect(retryPatch.status).toBe('failed_retryable');
    expect(retryPatch.attempts).toBe(1);
    expect(retryPatch.nextAttemptAt).toBeInstanceOf(Date);

    // 三档退避走完（第 4 次失败）：转永久失败
    const lastTry = createTask({
      attempts: 3,
      deliveryJson: JSON.stringify({
        channels: ['email'],
        explicitEmails: ['boss@qq.com'],
      }),
      digestJson: JSON.stringify(
        createDigest({
          delivery: { channels: ['email'], explicitEmails: ['boss@qq.com'] },
        }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(lastTry);

    await service.executeTask(lastTry.id);
    const permanentPatch = taskRepo.update.mock.calls.at(-1)?.[1];
    expect(permanentPatch.status).toBe('failed_permanent');
    expect(permanentPatch.attempts).toBe(4);
  });

  // ==================== retryDueTasks ====================

  it('retryDueTasks 领取到期任务并重新入队执行', async () => {
    const { service, taskRepo } = createService();
    const due = createTask({ status: 'failed_retryable' });
    // retryDueTasks 现在跑两条领取查询：退避队列 + 崩溃孤儿回收。
    // 第一条返回到期任务、第二条返回空，避免 mock 把同一份结果喂给两条查询。
    taskRepo.find.mockResolvedValueOnce([due]).mockResolvedValueOnce([]);
    const executeSpy = jest
      .spyOn(service, 'executeTask')
      .mockResolvedValue(undefined);

    const started = await service.retryDueTasks(5);

    expect(started).toBe(1);
    expect(taskRepo.update).toHaveBeenCalledWith(
      { id: due.id, status: 'failed_retryable' },
      { status: 'queued', nextAttemptAt: null },
    );
    expect(executeSpy).toHaveBeenCalledWith(due.id);
  });

  it('retryDueTasks 回收崩溃孤儿（执行中但长时间无更新）', async () => {
    const { service, taskRepo } = createService();
    // 第一次 find：退避队列（空）；第二次 find：孤儿查询
    taskRepo.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([createTask({ status: 'generating_pdf' })]);
    const executeSpy = jest
      .spyOn(service, 'executeTask')
      .mockResolvedValue(undefined);

    const started = await service.retryDueTasks(5);

    expect(started).toBe(1);
    expect(taskRepo.update).toHaveBeenCalledWith(
      { id: 'task-1', status: In(['generating_report', 'generating_pdf', 'sending']) },
      { status: 'queued', nextAttemptAt: null },
    );
    expect(executeSpy).toHaveBeenCalledWith('task-1');
  });

  it('updateRecipients 补齐收件人后重置 attempts 并重新入队', async () => {
    const { service, taskRepo, userRepo } = createService();
    const task = createTask({
      status: 'pending_recipient',
      attempts: 2,
      deliveryJson: JSON.stringify({ channels: ['email'] }),
      digestJson: JSON.stringify(
        createDigest({ delivery: { channels: ['email'] } }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(task);
    userRepo.findOne.mockResolvedValue({ email: 'account@qq.com' });
    // 模拟 update 真正落库：CAS 命中后任务回到 queued，getTask 才能读到新状态
    taskRepo.update.mockImplementation(async () => {
      task.status = 'queued';
      task.attempts = 0;
      return { affected: 1 };
    });
    // kickoff 会异步启动真实执行器并向 update 追加调用，干扰断言取"最后一次
    // update 调用"——本测试只关心入队行为，执行器行为已有专门用例覆盖
    jest.spyOn(service, 'executeTask').mockResolvedValue(undefined);

    const next = await service.updateRecipients('task-1', '7', {
      emails: ['fixed@qq.com'],
    });

    expect(next?.status).toBe('queued');
    const patch = taskRepo.update.mock.calls.at(-1)?.[1];
    // 重置退避计数：补收件人应获得完整的重试额度
    expect(patch.attempts).toBe(0);
    // CAS 限定原状态，防止与执行器竞态
    expect(taskRepo.update.mock.calls.at(-1)?.[0]).toEqual({
      id: 'task-1',
      status: In(['failed_retryable', 'pending_recipient', 'failed_permanent']),
    });
  });

  it('updateRecipients 与执行器竞态时 CAS 未命中，不回退状态', async () => {
    const { service, taskRepo, userRepo } = createService();
    const task = createTask({
      status: 'pending_recipient',
      deliveryJson: JSON.stringify({ channels: ['email'] }),
      digestJson: JSON.stringify(
        createDigest({ delivery: { channels: ['email'] } }),
      ),
    });
    taskRepo.findOne.mockResolvedValue(task);
    userRepo.findOne.mockResolvedValue({ email: 'account@qq.com' });
    // CAS 未命中：cron 已把任务推进到执行态
    taskRepo.update.mockResolvedValue({ affected: 0 });

    const next = await service.updateRecipients('task-1', '7', {
      emails: ['fixed@qq.com'],
    });

    // 收件人数据已保存，但状态不回退、不触发第二执行器
    expect(next?.status).toBe('pending_recipient');
  });
});
