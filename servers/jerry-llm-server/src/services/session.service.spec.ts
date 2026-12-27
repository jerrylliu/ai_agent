/**
 * services/session.service.spec.ts
 *
 * SessionService 纯单元测试（不依赖 NestJS DI 容器）
 *
 * mock 策略：直接 mock @nestjs/typeorm 的装饰器 + 模拟各 Repository
 */

/* =====================================================================
 * Mock 基础模块，防止级联 import 报错
 * ==================================================================*/
jest.mock('../fundamentals/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../fundamentals/config', () => ({
  config: {
    jwtSecret: 'test-jwt-secret',
    port: 3000,
    db: {
      host: 'localhost',
      port: 3306,
      username: 'root',
      password: '',
      database: 'test',
    },
    ollamaBaseUrl: 'http://localhost:11434',
    chromaUrl: 'http://localhost:8000',
    chromaHost: 'localhost',
    chromaPort: 8000,
    serverBaseUrl: 'http://localhost:3000',
    deepseekBaseUrl: 'https://api.deepseek.com',
    zhipuBaseUrl: '',
    dashscopeBaseUrl: '',
    dashscopeApiKey: '',
    logLevel: 'info',
    searchApiUrl: '',
    searchApiKey: '',
    qweatherApiKey: '',
    qweatherApiBase: '',
    lokiHost: '',
    corsOrigins: ['http://localhost:5173'],
  },
}));

/* =====================================================================
 * Mock @nestjs/typeorm — InjectRepository 直接返回 mock
 * ==================================================================*/
const mockRepos: Record<string, any> = {};
function getMockRepo(name: string) {
  if (!mockRepos[name]) {
    const repo: any = {
      find: jest.fn(),
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      create: jest.fn(),
      createQueryBuilder: jest.fn(),
      findOneOrFail: jest.fn(),
    };
    // 事务桩：直接执行回调，并把 manager.delete 指向 repo.delete，
    // 这样级联删除的断言仍落在同一个 delete mock 上
    repo.manager = {
      transaction: jest.fn(async (cb: any) => cb({ delete: repo.delete })),
    };
    mockRepos[name] = repo;
  }
  return mockRepos[name];
}

jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => (target: any, key: string, index: number) => {},
  getRepositoryToken: () => 'mockRepo',
}));

/* =====================================================================
 * 导入被测模块
 * ==================================================================*/
import { SessionService, safeParseJsonArray } from './session.service';
import { ForbiddenException, NotFoundException } from '@nestjs/common';

const mockSummaryService = {
  checkAndUpdateSummary: jest.fn().mockResolvedValue(undefined),
};
const mockMemoryService = {
  checkAndExtractMemories: jest.fn().mockResolvedValue(undefined),
};

describe('SessionService', () => {
  /* ====================================================================
   * 测试辅助：直接构造 SessionService 实例
   * ==================================================================*/
  function createService() {
    return new SessionService(
      getMockRepo('chatHistory'),
      getMockRepo('session'),
      getMockRepo('sessionSummary'),
      getMockRepo('llmUsage'),
      getMockRepo('messageFeedback'),
      getMockRepo('autoEvaluation'),
      getMockRepo('generatedDocument'),
      mockSummaryService as any,
      mockMemoryService as any,
    );
  }

  beforeEach(() => {
    Object.keys(mockRepos).forEach((k) => {
      const r = mockRepos[k];
      Object.keys(r).forEach((m) => r[m].mockClear?.());
      // manager 是嵌套对象，上面的 mockClear 清不到其上的 transaction 调用记录
      r.manager?.transaction?.mockClear?.();
    });
    mockSummaryService.checkAndUpdateSummary.mockClear();
    mockMemoryService.checkAndExtractMemories.mockClear();
  });

  /* ====================================================================
   * saveChatHistory
   * ==================================================================*/
  describe('saveChatHistory', () => {
    const chatRepo = getMockRepo('chatHistory');
    const sessionRepo = getMockRepo('session');

    /**
     * 模拟幂等写入的 QueryBuilder 链：
     * createQueryBuilder().insert().into().values().orUpdate().execute()
     * 返回 execute mock，由各用例按 affectedRows 编排新插入 / 唯一键命中。
     */
    function mockIdempotentInsert(): jest.Mock {
      const execute = jest.fn();
      chatRepo.createQueryBuilder.mockReturnValue({
        insert: () => ({
          into: () => ({
            values: () => ({
              orUpdate: () => ({ execute }),
            }),
          }),
        }),
      });
      return execute;
    }

    it('首次聊天时应创建新会话', async () => {
      const service = createService();
      chatRepo.create.mockReturnValue({ id: 1 });
      chatRepo.save.mockResolvedValue({ id: 1 });
      sessionRepo.findOne.mockResolvedValue(null);
      sessionRepo.create.mockReturnValue({});
      sessionRepo.save.mockResolvedValue({});

      await service.saveChatHistory('s1', 'user', 'hello', 'u1');

      expect(sessionRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1', title: 'hello' }),
      );
      expect(sessionRepo.save).toHaveBeenCalled();
    });

    it('已有会话时应更新 updatedAt', async () => {
      const service = createService();
      chatRepo.create.mockReturnValue({ id: 1 });
      chatRepo.save.mockResolvedValue({ id: 1 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory('s1', 'user', 'msg', 'u1');

      expect(sessionRepo.update).toHaveBeenCalledWith(
        { sessionId: 's1' },
        expect.objectContaining({ updatedAt: expect.any(Date) }),
      );
    });

    it('assistant 消息应触发摘要和记忆检查（异步）', async () => {
      const service = createService();
      chatRepo.create.mockReturnValue({ id: 1 });
      chatRepo.save.mockResolvedValue({ id: 1 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory('s1', 'assistant', 'reply', 'u1');

      expect(mockSummaryService.checkAndUpdateSummary).toHaveBeenCalledWith(
        's1',
        'u1',
      );
      expect(mockMemoryService.checkAndExtractMemories).toHaveBeenCalledWith(
        's1',
        'u1',
      );
    });

    it('与最后一条消息同角色同内容时应去重（服务端自动落库 + 旧客户端双写保护）', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
      );

      // 不应插入新记录，直接返回已有消息
      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(result).toBe(existing);
    });

    it('重复保存携带 workflowCards 且已有记录缺失卡片时应富化更新而非插入', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const cards = [
        { workflowId: 'wf-1', name: '工作流', status: 'completed', steps: [] },
      ];

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        cards,
      );

      // 不插入新记录，仅把卡片字段补充到已有消息上
      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 7,
          workflowCards: JSON.stringify(cards),
        }),
      );
      expect(result.workflowCards).toBe(JSON.stringify(cards));
    });

    it('重复保存携带 citations 且已有记录缺失引用时应富化更新而非插入', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
        citations: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const cites = [
        { ref: 1, documentId: 'doc-a', title: '文档A', snippet: '依据片段' },
      ];

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        undefined,
        cites,
      );

      // 不插入新记录，仅把引用字段补充到已有消息上
      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 7,
          citations: JSON.stringify(cites),
        }),
      );
      expect(result.citations).toBe(JSON.stringify(cites));
    });

    it('重复保存携带 documentFailures 且已有记录缺失时应富化更新而非插入', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
        citations: null,
        documentFailures: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const failures = [
        { filename: '销售报表', format: 'xlsx', reason: '未解析到表格数据行' },
      ];

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        failures,
      );

      // 不插入新记录，仅把失败回执字段补充到已有消息上
      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 7,
          documentFailures: JSON.stringify(failures),
        }),
      );
      expect(result.documentFailures).toBe(JSON.stringify(failures));
    });

    it('重复保存携带 diskActions 且已有记录缺失时应富化更新而非插入', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
        citations: null,
        documentFailures: null,
        diskActions: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const actions = [
        { type: 'disk_action_card', volume: 'C:', title: '磁盘空间分析' },
      ];

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        actions,
      );

      // 不插入新记录，仅把磁盘入口卡片补充到已有消息上
      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 7,
          diskActions: JSON.stringify(actions),
        }),
      );
      expect(result.diskActions).toBe(JSON.stringify(actions));
    });

    it('新消息携带 diskActions 时应序列化为 JSON 持久化', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue(null);
      chatRepo.create.mockReturnValue({ id: 9 });
      chatRepo.save.mockResolvedValue({ id: 9 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });
      const actions = [{ type: 'disk_action_card', volume: 'D:' }];

      await service.saveChatHistory(
        's1',
        'assistant',
        '带磁盘入口卡片的回复',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        actions,
      );

      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          diskActions: JSON.stringify(actions),
        }),
      );
    });

    it('新消息携带 documentFailures 时应序列化为 JSON 持久化', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue(null);
      chatRepo.create.mockReturnValue({ id: 9 });
      chatRepo.save.mockResolvedValue({ id: 9 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });
      const failures = [
        { filename: '报告', format: 'pdf', reason: '生成失败' },
      ];

      await service.saveChatHistory(
        's1',
        'assistant',
        '带失败回执的回复',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        failures,
      );

      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          documentFailures: JSON.stringify(failures),
        }),
      );
    });

    it('重复保存同时携带三类富化字段时应单次 save 补齐全部缺失字段（防覆盖竞态）', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: null,
        citations: null,
        documentFailures: null,
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const cards = [
        { workflowId: 'wf-1', name: '工作流', status: 'completed', steps: [] },
      ];
      const cites = [
        { ref: 1, documentId: 'doc-a', title: '文档A', snippet: '片段' },
      ];
      const failures = [
        { filename: '报表', format: 'xlsx', reason: '无表格数据' },
      ];

      await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        cards,
        cites,
        failures,
      );

      // 关键：三类字段在同一次 save 中原子生效（而不是三次整行 save 互相覆盖）
      expect(chatRepo.save).toHaveBeenCalledTimes(1);
      expect(chatRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 7,
          workflowCards: JSON.stringify(cards),
          citations: JSON.stringify(cites),
          documentFailures: JSON.stringify(failures),
        }),
      );
    });

    it('助手消息携带 fileCards 时应只持久化 key 引用（空数组也显式落库）', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue(null);
      chatRepo.create.mockReturnValue({ id: 10 });
      chatRepo.save.mockResolvedValue({ id: 10 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory(
        's1',
        'assistant',
        '已生成文档',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [
          {
            key: 'doc-key-1',
            filename: '新闻.pdf',
            downloadUrl: 'https://example.com/signed',
          },
        ],
      );
      expect(chatRepo.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          fileCards: JSON.stringify([{ key: 'doc-key-1' }]),
        }),
      );

      await service.saveChatHistory(
        's1',
        'assistant',
        '无文档回复',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [],
      );
      expect(chatRepo.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ fileCards: '[]' }),
      );

      // 未传 fileCards（旧链路 / 飞书兼容）保持 NULL，不能伪造显式空归属
      await service.saveChatHistory(
        's1',
        'assistant',
        '旧链路回复',
        'u1',
        undefined,
        'feishu',
      );
      expect(chatRepo.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ fileCards: null }),
      );
    });

    it('重复保存且无可富化字段（已有记录字段齐全）时应直接返回不触发 save', async () => {
      const service = createService();
      const existing = {
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '同一条回复',
        workflowCards: '[{"workflowId":"wf-1"}]',
        citations: '[{"ref":1}]',
        documentFailures: '[{"filename":"x"}]',
      };
      chatRepo.findOne.mockResolvedValue(existing);
      chatRepo.save.mockImplementation(async (entity: any) => entity);

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '同一条回复',
        'u1',
        undefined,
        'web',
        [{ workflowId: 'wf-1' }],
        [{ ref: 1 }],
        [{ filename: 'x' }],
      );

      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.save).not.toHaveBeenCalled();
      expect(result).toBe(existing);
    });

    it('新消息携带 citations 时应序列化为 JSON 持久化', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue(null);
      chatRepo.create.mockReturnValue({ id: 9 });
      chatRepo.save.mockResolvedValue({ id: 9 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });
      const cites = [
        { ref: 1, documentId: 'doc-a', title: '文档A', snippet: '片段1' },
        { ref: 2, documentId: 'doc-b', title: '文档B', snippet: '片段2' },
      ];

      await service.saveChatHistory(
        's1',
        'assistant',
        '带引用的回复',
        'u1',
        undefined,
        'web',
        undefined,
        cites,
      );

      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          citations: JSON.stringify(cites),
        }),
      );
    });

    it('新消息不携带 citations 时 citations 字段落库为 null', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue(null);
      chatRepo.create.mockReturnValue({ id: 10 });
      chatRepo.save.mockResolvedValue({ id: 10 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory('s1', 'assistant', '无引用回复', 'u1');

      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          citations: null,
        }),
      );
    });

    it('内容不同时不应误判为重复', async () => {
      const service = createService();
      chatRepo.findOne.mockResolvedValue({
        id: 7,
        sessionId: 's1',
        role: 'assistant',
        content: '上一条回复',
        workflowCards: null,
      });
      chatRepo.create.mockReturnValue({ id: 8 });
      chatRepo.save.mockResolvedValue({ id: 8 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory('s1', 'assistant', '新回复', 'u1');

      expect(chatRepo.create).toHaveBeenCalled();
      expect(chatRepo.save).toHaveBeenCalled();
    });

    /* ==================== 幂等键（messageKey） ==================== */

    it('同一 messageKey 连续保存两次：首次插入，第二次由唯一索引去重并返回同一行', async () => {
      const service = createService();
      const existing = {
        id: 9,
        sessionId: 's1',
        role: 'assistant',
        content: '回复内容',
        workflowCards: null,
        citations: null,
        documentFailures: null,
        diskActions: null,
      };
      const execute = mockIdempotentInsert();
      execute
        .mockResolvedValueOnce({ raw: { affectedRows: 1 } })
        .mockResolvedValueOnce({ raw: { affectedRows: 0 } });
      chatRepo.findOneOrFail
        .mockResolvedValueOnce({ ...existing })
        .mockResolvedValueOnce(existing);
      chatRepo.create.mockReturnValue({ id: 9 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory(
        's1',
        'assistant',
        '回复内容',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        'key-1',
      );
      const second = await service.saveChatHistory(
        's1',
        'assistant',
        '回复内容',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        'key-1',
      );

      // 幂等写入走 INSERT ... ON DUPLICATE KEY UPDATE，不再调用 save
      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ messageKey: 'key-1' }),
      );
      expect(chatRepo.save).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(second).toBe(existing);
    });

    it('唯一索引命中（affectedRows=0）时读回既有行并富化，不抛错', async () => {
      const service = createService();
      const existing = {
        id: 11,
        sessionId: 's1',
        role: 'assistant',
        content: '并发回复',
        workflowCards: null,
        citations: null,
        documentFailures: null,
        diskActions: null,
      };
      const execute = mockIdempotentInsert();
      execute.mockResolvedValueOnce({ raw: { affectedRows: 0 } });
      chatRepo.findOneOrFail.mockResolvedValueOnce(existing);
      chatRepo.create.mockReturnValue({ id: 11 });
      chatRepo.save.mockImplementation(async (entity: any) => entity);
      const cards = [{ workflowId: 'wf-1' }];

      const result = await service.saveChatHistory(
        's1',
        'assistant',
        '并发回复',
        'u1',
        undefined,
        'web',
        cards,
        undefined,
        undefined,
        undefined,
        'key-2',
      );

      expect(result).toBe(existing);
      expect(result.workflowCards).toBe(JSON.stringify(cards));
      expect(chatRepo.save).toHaveBeenCalledTimes(1);
    });

    it('数据库写入异常应直接上抛（不再被 ER_DUP_ENTRY 分支吞掉）', async () => {
      const service = createService();
      const originalError = new Error('insert failed');
      const execute = mockIdempotentInsert();
      execute.mockRejectedValueOnce(originalError);
      chatRepo.create.mockReturnValue({ id: 12 });

      await expect(
        service.saveChatHistory(
          's1',
          'assistant',
          '冲突回复',
          'u1',
          undefined,
          'web',
          undefined,
          undefined,
          undefined,
          undefined,
          'key-3',
        ),
      ).rejects.toBe(originalError);
    });

    it('提供不同 messageKey 时不应被"查最后一条"误判为重复而吞掉', async () => {
      const service = createService();
      const execute = mockIdempotentInsert();
      execute.mockResolvedValueOnce({ raw: { affectedRows: 1 } });
      chatRepo.findOneOrFail.mockResolvedValueOnce({
        id: 13,
        sessionId: 's1',
        role: 'assistant',
        content: '同样内容',
      });
      chatRepo.create.mockReturnValue({ id: 13 });
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.saveChatHistory(
        's1',
        'assistant',
        '同样内容',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        'key-4',
      );

      expect(chatRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ messageKey: 'key-4' }),
      );
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('会话归属其他用户时应拒绝写入，且不产生任何插入（IDOR 防护）', async () => {
      const service = createService();
      sessionRepo.findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'other-user',
      });

      await expect(
        service.saveChatHistory('s1', 'user', 'hello', 'u1'),
      ).rejects.toThrow(ForbiddenException);

      expect(chatRepo.create).not.toHaveBeenCalled();
      expect(chatRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(chatRepo.save).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * getSessionHistory
   * ==================================================================*/
  describe('getSessionHistory', () => {
    it('应按创建时间升序返回消息', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      const msgs = [
        { id: 1, role: 'user', createdAt: new Date('2024-01-01T00:00:00Z') },
        {
          id: 2,
          role: 'assistant',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
      ];
      repo.find.mockResolvedValue(msgs);
      // 没有附件场景：返回空数组，确保不影响消息顺序断言
      docRepo.find.mockResolvedValue([]);

      const result = await service.getSessionHistory('s1');
      expect(result).toEqual(msgs.map((m) => ({ ...m, attachments: [] })));
      expect(repo.find).toHaveBeenCalledWith({
        where: { sessionId: 's1' },
        order: { createdAt: 'ASC' },
      });
    });

    it('无附件场景也应还原 diskActions（否则会话刷新后入口卡片消失）', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      repo.find.mockResolvedValue([
        {
          id: 1,
          role: 'assistant',
          content: '磁盘分析入口',
          diskActions: '[{"volume":"C:","reason":"清理 C 盘"}]',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
      ]);
      docRepo.find.mockResolvedValue([]);

      const result = await service.getSessionHistory('s1');

      expect(result[0].diskActions).toEqual([
        { volume: 'C:', reason: '清理 C 盘' },
      ]);
    });

    it('JSON 列脏数据不应炸掉历史加载（降级为 undefined，消息本体保留）', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      repo.find.mockResolvedValue([
        // 非法 JSON（如手工改库截断）
        {
          id: 1,
          role: 'assistant',
          content: '回复一',
          citations: '{invalid json',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
        // 合法 JSON 但不是数组（如旧版本对象格式）
        {
          id: 2,
          role: 'assistant',
          content: '回复二',
          citations: '{"not":"an array"}',
          createdAt: new Date('2024-01-01T00:00:02Z'),
        },
        // 正常数组：应正常解析
        {
          id: 3,
          role: 'assistant',
          content: '回复三',
          citations: '[{"ref":1,"documentId":"d","title":"t","snippet":"s"}]',
          createdAt: new Date('2024-01-01T00:00:03Z'),
        },
      ]);
      docRepo.find.mockResolvedValue([]);

      const result = await service.getSessionHistory('s1');

      // 三条消息全部返回，脏数据只损失附加字段
      expect(result).toHaveLength(3);
      expect(result[0].citations).toBeUndefined();
      expect(result[1].citations).toBeUndefined();
      expect(result[0].content).toBe('回复一');
      // 正常数组不受影响
      expect(result[2].citations).toEqual([
        { ref: 1, documentId: 'd', title: 't', snippet: 's' },
      ]);
    });

    it('新链路：文档应按 fileCards 显式归属，下一轮 assistant 在 60 秒内完成也不得串位', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      const docTime = new Date('2026-12-26T13:36:39.000Z');
      repo.find.mockResolvedValue([
        {
          id: 1,
          role: 'user',
          content: '生成新闻 pdf',
          fileCards: null,
          createdAt: new Date('2026-12-26T13:36:00.000Z'),
        },
        {
          id: 2,
          role: 'assistant',
          content: '已生成新闻文档',
          fileCards: JSON.stringify([{ key: 'news-pdf' }]),
          createdAt: new Date('2026-12-26T13:36:42.000Z'),
        },
        {
          id: 3,
          role: 'user',
          content: '改一下文档 114 的 1.1 节标题',
          fileCards: null,
          createdAt: new Date('2026-12-26T13:37:20.000Z'),
        },
        {
          id: 4,
          role: 'assistant',
          content: '已修改完成',
          // 新链路显式声明本轮无文档，不能被上一轮文档吸附
          fileCards: '[]',
          createdAt: new Date('2026-12-26T13:37:31.000Z'),
        },
      ]);
      docRepo.find.mockResolvedValue([
        {
          key: 'news-pdf',
          filename: '近期新闻汇总.pdf',
          format: 'pdf',
          sizeBytes: 457987,
          userId: 'u1',
          expiresAt: new Date('2027-01-02T13:36:39.000Z'),
          favorited: false,
          createdAt: docTime,
        },
      ]);

      const result = await service.getSessionHistory('s1');

      expect(result[1].attachments).toHaveLength(1);
      expect(result[1].attachments[0]).toMatchObject({
        key: 'news-pdf',
        filename: '近期新闻汇总.pdf',
      });
      expect(result[3].attachments).toEqual([]);
    });

    it('存量兼容：fileCards 为 NULL 时应贴回文档后最早的 assistant，不得吸走下一轮', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      const docTime = new Date('2026-12-26T13:36:39.000Z');
      repo.find.mockResolvedValue([
        {
          id: 2,
          role: 'assistant',
          content: '已生成新闻文档',
          fileCards: null,
          createdAt: new Date('2026-12-26T13:36:42.000Z'),
        },
        {
          id: 4,
          role: 'assistant',
          content: '已修改完成',
          fileCards: null,
          // 距文档落盘仅 52 秒：旧实现的 60 秒窗口会把它误判为文档归属消息
          createdAt: new Date('2026-12-26T13:37:31.000Z'),
        },
      ]);
      docRepo.find.mockResolvedValue([
        {
          key: 'news-pdf',
          filename: '近期新闻汇总.pdf',
          format: 'pdf',
          sizeBytes: 457987,
          userId: 'u1',
          expiresAt: new Date('2027-01-02T13:36:39.000Z'),
          favorited: false,
          createdAt: docTime,
        },
      ]);

      const result = await service.getSessionHistory('s1');

      expect(result[0].attachments.map((a) => a.key)).toEqual(['news-pdf']);
      expect(result[1].attachments).toEqual([]);
    });

    it('存量文档不应贴到已显式声明无文档的新 assistant 消息上', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const docRepo = getMockRepo('generatedDocument');
      repo.find.mockResolvedValue([
        {
          id: 4,
          role: 'assistant',
          content: '新链路无文档回复',
          fileCards: '[]',
          createdAt: new Date('2026-12-26T13:36:42.000Z'),
        },
      ]);
      docRepo.find.mockResolvedValue([
        {
          key: 'orphan-doc',
          filename: '孤儿文档.pdf',
          format: 'pdf',
          sizeBytes: 1024,
          userId: 'u1',
          expiresAt: new Date('2027-01-02T13:36:39.000Z'),
          favorited: false,
          createdAt: new Date('2026-12-26T13:36:39.000Z'),
        },
      ]);

      const result = await service.getSessionHistory('s1');

      expect(result[0].attachments).toEqual([]);
    });

    it('传入 userId 且会话归属匹配时正常返回', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });
      getMockRepo('chatHistory').find.mockResolvedValue([]);
      getMockRepo('generatedDocument').find.mockResolvedValue([]);

      await expect(service.getSessionHistory('s1', 'u1')).resolves.toEqual([]);
    });

    it('会话归属其他用户时拒绝读取（IDOR 防护）', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u2',
      });

      await expect(service.getSessionHistory('s1', 'u1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(getMockRepo('chatHistory').find).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * getSessions
   * ==================================================================*/
  describe('getSessions', () => {
    it('应返回会话列表（置顶优先）', async () => {
      const service = createService();
      const repo = getMockRepo('session');
      repo.find.mockResolvedValue([{ id: 1 }]);

      await service.getSessions('u1');
      expect(repo.find).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        order: { isPinned: 'DESC', updatedAt: 'DESC' },
      });
    });
  });

  /* ====================================================================
   * createSession
   * ==================================================================*/
  describe('createSession', () => {
    it('应创建并保存会话', async () => {
      const service = createService();
      const repo = getMockRepo('session');
      const s = { sessionId: 'new' };
      repo.create.mockReturnValue(s);
      repo.save.mockResolvedValue(s);

      await service.createSession('new', 'Title', 'u1');
      expect(repo.create).toHaveBeenCalledWith({
        sessionId: 'new',
        title: 'Title',
        userId: 'u1',
      });
    });
  });

  /* ====================================================================
   * deleteSession
   * ==================================================================*/
  describe('deleteSession', () => {
    it('删除会话时应清理 6 张关联表', async () => {
      const service = createService();
      Object.values(mockRepos).forEach((r) => r.delete?.mockResolvedValue({}));
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u1',
      });

      await service.deleteSession('s1', 'u1');

      expect(getMockRepo('sessionSummary').delete).toHaveBeenCalledWith({
        sessionId: 's1',
      });
      expect(getMockRepo('llmUsage').delete).toHaveBeenCalledWith({
        sessionId: 's1',
      });
      expect(getMockRepo('messageFeedback').delete).toHaveBeenCalledWith({
        sessionId: 's1',
      });
      expect(getMockRepo('autoEvaluation').delete).toHaveBeenCalledWith({
        sessionId: 's1',
      });
      expect(getMockRepo('chatHistory').delete).toHaveBeenCalledWith({
        sessionId: 's1',
      });
      expect(getMockRepo('session').delete).toHaveBeenCalledWith({
        sessionId: 's1',
        userId: 'u1',
      });
    });

    it('会话归属其他用户时应先拒绝，且不删除任何关联数据', async () => {
      const service = createService();
      Object.values(mockRepos).forEach((r) => r.delete?.mockResolvedValue({}));
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        userId: 'u2',
      });

      await expect(service.deleteSession('s1', 'u1')).rejects.toThrow(
        ForbiddenException,
      );

      expect(getMockRepo('sessionSummary').delete).not.toHaveBeenCalled();
      expect(getMockRepo('chatHistory').delete).not.toHaveBeenCalled();
      expect(getMockRepo('session').delete).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * toggleSessionPin
   * ==================================================================*/
  describe('toggleSessionPin', () => {
    it('应翻转 isPinned', async () => {
      const service = createService();
      const repo = getMockRepo('session');
      const s = { sessionId: 's1', isPinned: false };
      repo.findOne.mockResolvedValue(s);

      await service.toggleSessionPin('s1');
      expect(s.isPinned).toBe(true);
    });

    it('会话不存在时返回 null', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue(null);
      const result = await service.toggleSessionPin('ghost');
      expect(result).toBeNull();
    });
  });

  /* ====================================================================
   * 标签和分类
   * ==================================================================*/
  describe('标签和分类', () => {
    it('getSessionsByTag 应过滤标签', async () => {
      const service = createService();
      getMockRepo('session').find.mockResolvedValue([
        { tags: ['ai'] },
        { tags: ['code'] },
        { tags: ['ai', 'chat'] },
      ]);
      const result = await service.getSessionsByTag('ai');
      expect(result).toHaveLength(2);
    });

    it('getAllTags 应去重返回所有标签', async () => {
      const service = createService();
      getMockRepo('session').find.mockResolvedValue([
        { tags: ['ai', 'code'] },
        { tags: ['code', 'chat'] },
        { tags: null },
      ]);
      const result = await service.getAllTags('u1');
      expect(result.sort()).toEqual(['ai', 'chat', 'code'].sort());
    });
  });

  /* ====================================================================
   * 消息操作
   * ==================================================================*/
  describe('消息操作', () => {
    it('updateMessage 应更新消息', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      await service.updateMessage('42', 'new');
      expect(repo.update).toHaveBeenCalledWith({ id: 42 }, { content: 'new' });
    });

    it('deleteMessage 删除用户消息时应级联删除紧随其后的助手回复', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      repo.findOne
        .mockResolvedValueOnce({ id: 10, sessionId: 's1', role: 'user' })
        .mockResolvedValueOnce({ id: 11, sessionId: 's1', role: 'assistant' });

      await service.deleteMessage('10');

      // 两条删除应在同一事务内执行
      expect(repo.manager.transaction).toHaveBeenCalledTimes(1);
      // 事务内的 manager.delete(Entity, criteria) 会带上实体类作为第一个参数
      expect(repo.delete).toHaveBeenCalledWith(expect.anything(), { id: 11 });
      expect(repo.delete).toHaveBeenCalledWith(expect.anything(), { id: 10 });
    });

    it('deleteMessage 下一条不是助手回复时只删自己', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      repo.findOne
        .mockResolvedValueOnce({ id: 20, sessionId: 's1', role: 'user' })
        .mockResolvedValueOnce({ id: 21, sessionId: 's1', role: 'user' });

      await service.deleteMessage('20');

      expect(repo.manager.transaction).not.toHaveBeenCalled();
      expect(repo.delete).toHaveBeenCalledWith({ id: 20 });
      expect(repo.delete).not.toHaveBeenCalledWith({ id: 21 });
    });

    it('deleteMessage 非法 ID 直接返回空影响且不查库', async () => {
      const service = createService();
      const repo = getMockRepo('chatHistory');
      const result = await service.deleteMessage('not-a-number');
      expect(result).toEqual({ affected: 0, raw: [] });
      expect(repo.findOne).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * duplicateSession
   * ==================================================================*/
  describe('duplicateSession', () => {
    it('应复制会话及消息', async () => {
      const service = createService();
      const sessionRepo = getMockRepo('session');
      const chatRepo = getMockRepo('chatHistory');

      sessionRepo.findOne.mockResolvedValue({
        sessionId: 'orig',
        title: 'O',
        userId: 'u1',
      });
      sessionRepo.save.mockResolvedValue({});
      chatRepo.find.mockResolvedValue([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ]);
      chatRepo.create.mockReturnValue({});
      chatRepo.save.mockResolvedValue({});

      await service.duplicateSession('orig', 'u1');
      expect(chatRepo.create).toHaveBeenCalledTimes(2);
      expect(chatRepo.save).toHaveBeenCalledTimes(2);
    });

    it('原会话不存在时抛出 NotFound', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue(null);
      await expect(service.duplicateSession('ghost')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('原会话归属其他用户时拒绝复制', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 'orig',
        userId: 'u2',
      });
      await expect(service.duplicateSession('orig', 'u1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(getMockRepo('chatHistory').find).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * exportSession
   * ==================================================================*/
  describe('exportSession', () => {
    it('导出 JSON 格式', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        title: 'T',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      getMockRepo('chatHistory').find.mockResolvedValue([
        { role: 'user', content: 'hi', createdAt: new Date('2025-01-01') },
      ]);
      const result = await service.exportSession('s1', 'json');
      expect(result.messages).toHaveLength(1);
      expect(result.filename).toContain('.json');
    });

    it('导出 markdown 格式', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue({
        sessionId: 's1',
        title: 'My Chat',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      getMockRepo('chatHistory').find.mockResolvedValue([
        { role: 'user', content: '你好', createdAt: new Date() },
      ]);
      const result = await service.exportSession('s1', 'markdown');
      expect(result.content).toContain('# My Chat');
      expect(result.content).toContain('你好');
      expect(result.filename).toContain('.md');
    });

    it('会话不存在时抛出 NotFound', async () => {
      const service = createService();
      getMockRepo('session').findOne.mockResolvedValue(null);
      await expect(service.exportSession('ghost')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});

/* =====================================================================
 * safeParseJsonArray — 聊天记录 JSON 列安全反序列化（纯函数）
 * ==================================================================*/
describe('safeParseJsonArray', () => {
  it('null / undefined / 空字符串应返回 undefined', () => {
    expect(safeParseJsonArray(null)).toBeUndefined();
    expect(safeParseJsonArray(undefined)).toBeUndefined();
    expect(safeParseJsonArray('')).toBeUndefined();
  });

  it('合法 JSON 数组应正常解析', () => {
    const arr = [{ ref: 1, title: '文档A' }];
    expect(safeParseJsonArray(JSON.stringify(arr))).toEqual(arr);
  });

  it('非法 JSON 应返回 undefined 而非抛错', () => {
    expect(safeParseJsonArray('{invalid json')).toBeUndefined();
    expect(safeParseJsonArray('[1, 2')).toBeUndefined();
  });

  it('合法 JSON 但非数组（对象/字符串/数字）应返回 undefined', () => {
    expect(safeParseJsonArray('{"not":"an array"}')).toBeUndefined();
    expect(safeParseJsonArray('"just a string"')).toBeUndefined();
    expect(safeParseJsonArray('42')).toBeUndefined();
  });
});
