/**
 * controllers/chat.controller.spec.ts
 *
 * ChatController 单元测试
 * 覆盖：会话 CRUD / 消息管理 / 统计 / 标签分类 / 确认 / 反馈 / 导出
 *
 * Mock 策略：mock 全部 5 个注入 Service + AppService（防止 ESM 链式加载崩溃）
 */

// 在任何 import 之前注入测试用环境变量，避免 fundamentals/config.ts 启动校验失败
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

/* =====================================================================
 * Mock 所有链式依赖，防止 ESM 加载崩溃
 * ==================================================================*/

// logger
jest.mock('../fundamentals/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// guards
jest.mock('../auth/optional-auth.guard', () => {
  class MockOptionalAuthGuard {
    canActivate(ctx: any) {
      const req = ctx.switchToHttp().getRequest();
      if (!req.userId) req.userId = 'u1';
      return true;
    }
  }
  return {
    OptionalAuthGuard: MockOptionalAuthGuard,
    // 路由装饰器在类定义阶段执行，mock 成空装饰器即可
    PublicRoute: () => () => {},
  };
});

// human-in-the-loop
jest.mock('../fundamentals/human-in-the-loop', () => ({
  handleConfirmationResponse: jest.fn().mockReturnValue(true),
}));

// AppService（防止其导入链触发 ESM 崩溃）
jest.mock('../app.service', () => ({
  AppService: class {
    prompt = jest.fn().mockResolvedValue(undefined);
    rag = jest.fn().mockResolvedValue([]);
  },
}));

// SessionService
jest.mock('../services/session.service', () => {
  return {
    SessionService: class {
      saveChatHistory = jest.fn().mockResolvedValue({});
      getSessionHistory = jest.fn().mockResolvedValue([]);
      getAllChatHistory = jest.fn().mockResolvedValue([]);
      getSessions = jest.fn().mockResolvedValue([]);
      createSession = jest.fn().mockResolvedValue({});
      deleteSession = jest.fn().mockResolvedValue({});
      toggleSessionPin = jest.fn().mockResolvedValue({});
      exportSession = jest
        .fn()
        .mockResolvedValue({ content: '', filename: 'x.json', messages: [] });
      getSessionBySessionId = jest.fn().mockResolvedValue({});
      updateSessionTitle = jest.fn().mockResolvedValue({});
      updateMessage = jest.fn().mockResolvedValue({});
      deleteMessage = jest.fn().mockResolvedValue({});
      updateSessionTags = jest.fn().mockResolvedValue({});
      updateSessionCategory = jest.fn().mockResolvedValue({});
      getSessionsByTag = jest.fn().mockResolvedValue([]);
      getSessionsByCategory = jest.fn().mockResolvedValue([]);
      getAllTags = jest.fn().mockResolvedValue([]);
      duplicateSession = jest.fn().mockResolvedValue({});
      ensureSessionAccess = jest.fn().mockResolvedValue(undefined);
    },
  };
});

// UsageService
jest.mock('../services/usage.service', () => ({
  UsageService: class {
    getLlmUsageStats = jest.fn().mockResolvedValue({});
  },
}));

// EvaluationService
jest.mock('../services/evaluation.service', () => ({
  EvaluationService: class {
    submitFeedback = jest.fn().mockResolvedValue({});
    getEvaluationStats = jest.fn().mockResolvedValue({});
  },
}));

// ToolUsageService
jest.mock('../services/tool-usage.service', () => ({
  ToolUsageService: class {
    getToolUsageStats = jest.fn().mockResolvedValue({});
  },
}));

// GeneratedDocumentService（防止 ESM 链式加载到 fundamentals/config.ts）
jest.mock('../services/generated-document.service', () => ({
  GeneratedDocumentService: class {
    save = jest.fn().mockResolvedValue({});
    read = jest.fn().mockResolvedValue(null);
    list = jest.fn().mockResolvedValue([]);
    listRecentBySession = jest.fn().mockResolvedValue([]);
    toggleFavorite = jest.fn().mockResolvedValue({});
    delete = jest.fn().mockResolvedValue({});
  },
}));

const mockFindFeishuChatSessionBySessionId = jest.fn();
const mockDeleteFeishuChatSessionBySessionId = jest.fn();
const mockSendPlainTextMessage = jest.fn();
const mockUploadImage = jest.fn();
const mockSendImageMessage = jest.fn();

jest.mock('../fundamentals/feishu/feishu-chat-session.js', () => ({
  findFeishuChatSessionBySessionId: (...args: unknown[]) =>
    mockFindFeishuChatSessionBySessionId(...args),
  deleteFeishuChatSessionBySessionId: (...args: unknown[]) =>
    mockDeleteFeishuChatSessionBySessionId(...args),
}));

jest.mock('../fundamentals/feishu-notify.service.js', () => ({
  sendPlainTextMessage: (...args: unknown[]) =>
    mockSendPlainTextMessage(...args),
  uploadImage: (...args: unknown[]) => mockUploadImage(...args),
  sendImageMessage: (...args: unknown[]) => mockSendImageMessage(...args),
}));

jest.mock('../fundamentals/chat-event-bus.js', () => ({
  subscribeChatHistoryEvents: jest.fn(() => () => {}),
}));

jest.mock('../auth/auth.service', () => ({
  AuthService: class {
    verifyToken = jest.fn().mockReturnValue(null);
    getUserById = jest.fn().mockResolvedValue(null);
  },
}));

import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { signDocumentAccessToken } from '../fundamentals/document-access-token';
import { AppService } from '../app.service';
import { SessionService } from '../services/session.service';
import { UsageService } from '../services/usage.service';
import { EvaluationService } from '../services/evaluation.service';
import { ToolUsageService } from '../services/tool-usage.service';
import { GeneratedDocumentService } from '../services/generated-document.service';
import { AuthService } from '../auth/auth.service';

describe('ChatController', () => {
  let controller: ChatController;
  let sessionService: any;
  let usageService: any;
  let evaluationService: any;
  let toolUsageService: any;
  let appService: any;

  beforeEach(async () => {
    mockFindFeishuChatSessionBySessionId.mockReset();
    mockDeleteFeishuChatSessionBySessionId.mockReset();
    mockSendPlainTextMessage.mockReset();
    mockUploadImage.mockReset();
    mockSendImageMessage.mockReset();
    mockFindFeishuChatSessionBySessionId.mockResolvedValue(null);
    mockDeleteFeishuChatSessionBySessionId.mockResolvedValue(undefined);
    mockSendPlainTextMessage.mockResolvedValue({ success: true });
    mockUploadImage.mockResolvedValue({ success: true, key: 'img_key_1' });
    mockSendImageMessage.mockResolvedValue({ success: true });

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ChatController],
      providers: [
        { provide: AppService, useValue: new (AppService as any)() },
        { provide: SessionService, useValue: new (SessionService as any)() },
        { provide: UsageService, useValue: new (UsageService as any)() },
        {
          provide: EvaluationService,
          useValue: new (EvaluationService as any)(),
        },
        {
          provide: ToolUsageService,
          useValue: new (ToolUsageService as any)(),
        },
        {
          provide: GeneratedDocumentService,
          useValue: new (GeneratedDocumentService as any)(),
        },
        { provide: AuthService, useValue: new (AuthService as any)() },
      ],
    }).compile();

    controller = module.get<ChatController>(ChatController);
    appService = module.get(AppService);
    sessionService = module.get(SessionService);
    usageService = module.get(UsageService);
    evaluationService = module.get(EvaluationService);
    toolUsageService = module.get(ToolUsageService);
  });

  /* ====================================================================
   * 会话管理
   * ==================================================================*/
  describe('getSessions', () => {
    it('应委托 SessionService.getSessions', async () => {
      await controller.getSessions({ userId: 'u1' });
      expect(sessionService.getSessions).toHaveBeenCalledWith('u1');
    });
  });

  describe('createSession', () => {
    it('应委托 SessionService.createSession', async () => {
      await controller.createSession(
        { sessionId: 's1', title: 'T' },
        { userId: 'u1' },
      );
      expect(sessionService.createSession).toHaveBeenCalledWith(
        's1',
        'T',
        'u1',
      );
    });
  });

  describe('deleteSession', () => {
    it('应委托 SessionService.deleteSession 并清理飞书映射', async () => {
      await controller.deleteSession('s1', { userId: 'u1' });
      expect(sessionService.deleteSession).toHaveBeenCalledWith('s1', 'u1');
      expect(mockDeleteFeishuChatSessionBySessionId).toHaveBeenCalledWith(
        's1',
        'u1',
      );
    });
  });

  describe('toggleSessionPin', () => {
    it('应委托 SessionService.toggleSessionPin', async () => {
      await controller.toggleSessionPin('s1', { userId: 'u1' });
      expect(sessionService.toggleSessionPin).toHaveBeenCalledWith('s1', 'u1');
    });
  });

  describe('updateSessionTitle', () => {
    it('应委托 SessionService.updateSessionTitle', async () => {
      await controller.updateSessionTitle(
        's1',
        { title: 'New' },
        { userId: 'u1' },
      );
      expect(sessionService.updateSessionTitle).toHaveBeenCalledWith(
        's1',
        'New',
        'u1',
      );
    });
  });

  describe('duplicateSession', () => {
    it('应委托 SessionService.duplicateSession', async () => {
      await controller.duplicateSession('s1', { userId: 'u1' });
      expect(sessionService.duplicateSession).toHaveBeenCalledWith('s1', 'u1');
    });
  });

  /* ====================================================================
   * 聊天记录
   * ==================================================================*/
  describe('saveChatHistory', () => {
    it('应委托 SessionService.saveChatHistory（无 documentCards）', async () => {
      await controller.saveChatHistory(
        { sessionId: 's1', role: 'user', content: 'hi' },
        { userId: 'u1' },
      );
      // 第五个参数 documentCards 未传时为 undefined；
      // 第六/七个参数为 f0f5b5f 引入的（来源标记 'web'，workflowCards 未传 undefined）；
      // 第八个参数 citations 为 k21 引用定位引入，未传 undefined；
      // 第九个参数 documentFailures 为 document_failed 失败回执引入，未传 undefined；
      // 第十个参数 diskActions 为磁盘入口卡片随消息落库引入，未传 undefined
      // 第十一个参数 messageKey 为聊天消息幂等键引入，未传 undefined
      expect(sessionService.saveChatHistory).toHaveBeenCalledWith(
        's1',
        'user',
        'hi',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );
    });

    it('应把 documentCards / citations 透传给 SessionService', async () => {
      const cards = [{ id: 'c1', fileName: 'test.docx', sizeBytes: 1024 }];
      const citations = [{ documentId: 7, chunkIndex: 2, quote: '引用原文' }];
      await controller.saveChatHistory(
        {
          sessionId: 's2',
          role: 'user',
          content: 'hello',
          documentCards: cards,
          citations,
        },
        { userId: 'u2' },
      );
      expect(sessionService.saveChatHistory).toHaveBeenCalledWith(
        's2',
        'user',
        'hello',
        'u2',
        cards,
        'web',
        undefined,
        citations,
        undefined,
        undefined,
        undefined,
      );
    });

    it('携带 clientMessageId 时应作为幂等键传给 SessionService', async () => {
      await controller.saveChatHistory(
        {
          sessionId: 's3',
          role: 'user',
          content: 'hi',
          clientMessageId: 'user-msg-1',
        },
        { userId: 'u1' },
      );
      expect(sessionService.saveChatHistory).toHaveBeenCalledWith(
        's3',
        'user',
        'hi',
        'u1',
        undefined,
        'web',
        undefined,
        undefined,
        undefined,
        undefined,
        // 服务端按 userId 做命名空间派生，防止客户端伪造他人幂等键
        expect.stringMatching(/^u[0-9a-f]{12}:user-msg-1$/),
      );
    });

    it('普通 Web 会话不应同步到飞书', async () => {
      await controller.saveChatHistory(
        { sessionId: 'normal-session', role: 'user', content: 'hi' },
        { userId: 'u1' },
      );
      await Promise.resolve();

      expect(mockFindFeishuChatSessionBySessionId).toHaveBeenCalledWith(
        'normal-session',
      );
      expect(mockSendPlainTextMessage).not.toHaveBeenCalled();
    });

    it('飞书私聊映射会话应把 Web user 消息同步到 sender open_id', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'p2p',
        chatId: 'p2p:ou_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        { sessionId: 'feishu-session', role: 'user', content: '继续聊' },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        '来自 Web 端的消息：\n继续聊',
        expect.any(String),
      );
    });

    it('飞书群聊映射会话应把 assistant 回复同步到 chat_id', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'group',
        chatId: 'oc_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        { sessionId: 'feishu-session', role: 'assistant', content: 'AI 回复' },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'oc_1',
        'chat_id',
        'AI 回复',
        expect.any(String),
      );
    });

    it('assistant 回复包含 Markdown 图片时应同步为飞书原生图片', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'p2p',
        chatId: 'p2p:ou_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        {
          sessionId: 'feishu-session',
          role: 'assistant',
          content: '生成好了\n![星空](https://example.com/star.png)',
        },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        '生成好了',
        expect.any(String),
      );
      expect(mockUploadImage).toHaveBeenCalledWith(
        'https://example.com/star.png',
      );
      expect(mockSendImageMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        'img_key_1',
        expect.any(String),
      );
    });

    it('群聊 assistant 回复包含 Markdown 图片时应同步为群内原生图片', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'group',
        chatId: 'oc_group_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        {
          sessionId: 'feishu-group-session',
          role: 'assistant',
          content: '生成好了\n![星空](https://example.com/group-star.png)',
        },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'oc_group_1',
        'chat_id',
        '生成好了',
        expect.any(String),
      );
      expect(mockUploadImage).toHaveBeenCalledWith(
        'https://example.com/group-star.png',
      );
      expect(mockSendImageMessage).toHaveBeenCalledWith(
        'oc_group_1',
        'chat_id',
        'img_key_1',
        expect.any(String),
      );
    });

    it('飞书图片上传失败时应降级发送图片链接', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'p2p',
        chatId: 'p2p:ou_1',
        senderOpenId: 'ou_1',
      });
      mockUploadImage.mockResolvedValue({
        success: false,
        error: 'download failed',
      });

      await controller.saveChatHistory(
        {
          sessionId: 'feishu-session',
          role: 'assistant',
          content: '![星空](https://example.com/star.png)',
        },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        'AI 生成了内容：',
        expect.any(String),
      );
      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        'https://example.com/star.png',
        expect.any(String),
      );
    });

    it('飞书映射 owner 不匹配时不应同步到飞书', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'other-user',
        chatType: 'p2p',
        chatId: 'p2p:ou_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        { sessionId: 'feishu-session', role: 'user', content: '越权消息' },
        { userId: 'u1' },
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).not.toHaveBeenCalled();
    });

    it('owner 为数字而映射存字符串时仍应判定为同一用户并同步', async () => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: '15',
        chatType: 'p2p',
        chatId: 'p2p:ou_1',
        senderOpenId: 'ou_1',
      });

      await controller.saveChatHistory(
        { sessionId: 'feishu-session', role: 'user', content: '继续聊' },
        { userId: 15 },
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(mockSendPlainTextMessage).toHaveBeenCalledWith(
        'ou_1',
        'open_id',
        '来自 Web 端的消息：\n继续聊',
        expect.any(String),
      );
    });
  });

  describe('prompt（幂等键透传）', () => {
    it('应把 clientMessageId 作为幂等键传给助手回复落库', async () => {
      const res = {
        setHeader: jest.fn(),
        on: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
        writableEnded: false,
      } as any;
      // 捕获 Controller 传给 AppService 的 onAssistantReply（第 13 个位置参数，
      // 索引 12），模拟流结束时服务端回调落库
      const fileCards = [{ key: 'doc-key-1' }];
      appService.prompt.mockImplementationOnce(async (...args: any[]) => {
        const onAssistantReply = args[12];
        onAssistantReply(
          '助手回复',
          undefined,
          undefined,
          undefined,
          undefined,
          fileCards,
        );
      });

      await controller.prompt(
        {
          message: '你好',
          sessionId: 's1',
          clientMessageId: 'assistant-msg-1',
        },
        res,
        { userId: 'u1' },
      );

      expect(sessionService.saveChatHistory).toHaveBeenCalledWith(
        's1',
        'assistant',
        '助手回复',
        'u1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        // 同样带用户命名空间，防止客户端伪造他人幂等键
        expect.stringMatching(/^u[0-9a-f]{12}:assistant-msg-1$/),
        // 本轮文件卡片透传给落库（用于刷新后把文档精确归属到该 assistant 消息）
        fileCards,
      );
    });
  });

  describe('syncWebMessageToFeishu 文档归属', () => {
    beforeEach(() => {
      mockFindFeishuChatSessionBySessionId.mockResolvedValue({
        ownerUserId: 'u1',
        chatType: 'group',
        chatId: 'chat-1',
        senderOpenId: 'open-1',
      });
    });

    it('传入 fileCards 时只读取本轮文档，不按 10 分钟窗口捞取上一轮文档', async () => {
      const docSvc = (controller as any).generatedDocumentService;
      const read = jest.fn().mockResolvedValue(null);
      docSvc.read = read;

      await (controller as any).syncWebMessageToFeishu(
        's1',
        'assistant',
        '已修改完成',
        'u1',
        [],
      );
      expect(read).not.toHaveBeenCalled();
      expect(docSvc.listRecentBySession).not.toHaveBeenCalled();

      await (controller as any).syncWebMessageToFeishu(
        's1',
        'assistant',
        '已生成文档',
        'u1',
        [{ key: 'doc-q1' }],
      );
      expect(read).toHaveBeenCalledWith('doc-q1', null);
      expect(docSvc.listRecentBySession).not.toHaveBeenCalled();
    });

    it('未传 fileCards 的旧链路仍回退到最近 10 分钟查询', async () => {
      const docSvc = (controller as any).generatedDocumentService;

      await (controller as any).syncWebMessageToFeishu(
        's1',
        'assistant',
        '旧链路回复',
        'u1',
      );
      expect(docSvc.listRecentBySession).toHaveBeenCalledWith(
        's1',
        expect.any(Number),
      );
    });
  });

  describe('getSessionHistory', () => {
    it('应委托 SessionService.getSessionHistory 并透传 userId', async () => {
      await controller.getSessionHistory('s1', { userId: 'u1' });
      expect(sessionService.getSessionHistory).toHaveBeenCalledWith('s1', 'u1');
    });
  });

  describe('getAllChatHistory', () => {
    it('开发环境本机访问时应委托 SessionService', async () => {
      await controller.getAllChatHistory({ ip: '127.0.0.1' });
      expect(sessionService.getAllChatHistory).toHaveBeenCalled();
    });

    it('非本机访问应返回 404（不暴露全局导出接口）', async () => {
      await expect(
        controller.getAllChatHistory({ ip: '10.0.0.8' }),
      ).rejects.toThrow(NotFoundException);
      expect(sessionService.getAllChatHistory).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * 消息管理
   * ==================================================================*/
  describe('updateMessage', () => {
    it('应委托 SessionService.updateMessage 并透传 userId', async () => {
      await controller.updateMessage(
        '42',
        { content: 'new' },
        { userId: 'u1' },
      );
      expect(sessionService.updateMessage).toHaveBeenCalledWith(
        '42',
        'new',
        'u1',
      );
    });
  });

  describe('deleteMessage', () => {
    it('应委托 SessionService.deleteMessage 并透传 userId', async () => {
      await controller.deleteMessage('42', { userId: 'u1' });
      expect(sessionService.deleteMessage).toHaveBeenCalledWith('42', 'u1');
    });
  });

  /* ====================================================================
   * 导出
   * ==================================================================*/
  describe('exportSession', () => {
    it('应委托 SessionService.exportSession 并透传 userId', async () => {
      await controller.exportSession('s1', { userId: 'u1' }, 'json');
      expect(sessionService.exportSession).toHaveBeenCalledWith(
        's1',
        'json',
        'u1',
      );
    });

    it('默认格式为 json', async () => {
      await controller.exportSession('s1', { userId: 'u1' }, undefined as any);
      expect(sessionService.exportSession).toHaveBeenCalledWith(
        's1',
        'json',
        'u1',
      );
    });
  });

  /* ====================================================================
   * getSessionBySessionId / getSessionMessages
   * ==================================================================*/
  describe('getSessionBySessionId', () => {
    it('应委托 SessionService.getSessionBySessionId 并透传 userId', async () => {
      await controller.getSessionBySessionId('s1', { userId: 'u1' });
      expect(sessionService.getSessionBySessionId).toHaveBeenCalledWith(
        's1',
        'u1',
      );
    });
  });

  describe('getSessionMessages', () => {
    it('应委托 SessionService.getSessionHistory 并透传 userId', async () => {
      await controller.getSessionMessages('s1', { userId: 'u1' });
      expect(sessionService.getSessionHistory).toHaveBeenCalledWith('s1', 'u1');
    });
  });

  /* ====================================================================
   * RAG / 统计 / 反馈 / 确认
   * ==================================================================*/
  describe('rag', () => {
    it('应委托 AppService.rag', async () => {
      await controller.rag({ message: 'test' });
      expect(appService.rag).toHaveBeenCalledWith('test');
    });
  });

  describe('getLlmUsageStats', () => {
    it('应委托 UsageService.getLlmUsageStats（默认 7 天）', async () => {
      await controller.getLlmUsageStats('7', { userId: 'u1' });
      expect(usageService.getLlmUsageStats).toHaveBeenCalledWith('u1', 7);
    });

    it('无效 days 应回退为 7', async () => {
      await controller.getLlmUsageStats('xyz', { userId: 'u1' });
      expect(usageService.getLlmUsageStats).toHaveBeenCalledWith('u1', 7);
    });
  });

  describe('getEvaluationStats', () => {
    it('应委托 EvaluationService.getEvaluationStats', async () => {
      await controller.getEvaluationStats('30', { userId: 'u1' });
      expect(evaluationService.getEvaluationStats).toHaveBeenCalledWith(
        'u1',
        30,
      );
    });
  });

  describe('getToolUsageStats', () => {
    it('应委托 ToolUsageService.getToolUsageStats', async () => {
      await controller.getToolUsageStats('14', { userId: 'u1' });
      expect(toolUsageService.getToolUsageStats).toHaveBeenCalledWith('u1', 14);
    });
  });

  describe('submitFeedback', () => {
    it('应委托 EvaluationService.submitFeedback', async () => {
      await controller.submitFeedback(
        {
          sessionId: 's1',
          userMessage: 'Q',
          assistantMessage: 'A',
          rating: 'positive',
        },
        { userId: 'u1' },
      );
      expect(evaluationService.submitFeedback).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'u1',
          sessionId: 's1',
          rating: 'positive',
        }),
      );
      expect(sessionService.ensureSessionAccess).toHaveBeenCalledWith(
        's1',
        'u1',
      );
    });
  });

  describe('handleConfirmation', () => {
    it('应委托 handleConfirmationResponse', async () => {
      const {
        handleConfirmationResponse,
      } = require('../fundamentals/human-in-the-loop');
      const r = await controller.handleConfirmation({
        confirmationId: 'c1',
        confirmed: true,
      });
      expect(handleConfirmationResponse).toHaveBeenCalledWith('c1', true);
      expect(r.success).toBe(true);
    });
  });

  /* ====================================================================
   * 标签和分类
   * ==================================================================*/
  describe('updateSessionTags', () => {
    it('应委托 SessionService.updateSessionTags', async () => {
      await controller.updateSessionTags(
        's1',
        { tags: ['ai'] },
        { userId: 'u1' },
      );
      expect(sessionService.updateSessionTags).toHaveBeenCalledWith(
        's1',
        ['ai'],
        'u1',
      );
    });
  });

  describe('updateSessionCategory', () => {
    it('应委托 SessionService.updateSessionCategory', async () => {
      await controller.updateSessionCategory(
        's1',
        { category: 'work' },
        { userId: 'u1' },
      );
      expect(sessionService.updateSessionCategory).toHaveBeenCalledWith(
        's1',
        'work',
        'u1',
      );
    });
  });

  describe('getSessionsByTag', () => {
    it('应委托 SessionService.getSessionsByTag', async () => {
      await controller.getSessionsByTag('ai', { userId: 'u1' });
      expect(sessionService.getSessionsByTag).toHaveBeenCalledWith('ai', 'u1');
    });
  });

  describe('getSessionsByCategory', () => {
    it('应委托 SessionService.getSessionsByCategory', async () => {
      await controller.getSessionsByCategory('work', { userId: 'u1' });
      expect(sessionService.getSessionsByCategory).toHaveBeenCalledWith(
        'work',
        'u1',
      );
    });
  });

  /* ====================================================================
   * 生成文档下载/预览鉴权（URL 令牌 + 归属校验）
   * ==================================================================*/
  describe('生成文档下载/预览鉴权', () => {
    function makeRes() {
      const res: any = {
        req: { headers: { accept: 'application/json' } },
        statusCode: 0,
        headers: {} as Record<string, string>,
        body: undefined as any,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        setHeader(k: string, v: string) {
          this.headers[k] = v;
          return this;
        },
        json(b: any) {
          this.body = b;
          return this;
        },
        end(b?: any) {
          this.body = b;
          return this;
        },
      };
      return res;
    }

    it('携带合法令牌时应按令牌归属用户读取文件', async () => {
      const svc = (controller as any).generatedDocumentService;
      svc.read = jest.fn().mockResolvedValue({
        entity: { filename: 'a.md', mimeType: 'text/markdown' },
        buffer: Buffer.from('hi'),
      });
      const token = signDocumentAccessToken('k1', 'u1');
      const res = makeRes();
      await controller.downloadGeneratedDocument('k1', token, res, {
        userId: 'default',
      });
      expect(svc.read).toHaveBeenCalledWith('k1', 'u1');
      expect(res.headers['Content-Type']).toBe('text/markdown');
      expect(res.body).toEqual(Buffer.from('hi'));
    });

    it('无令牌且请求方为 default 时应 404 且不读文件（裸 key 不再放行）', async () => {
      const svc = (controller as any).generatedDocumentService;
      svc.read = jest.fn();
      const res = makeRes();
      await controller.downloadGeneratedDocument('k1', undefined, res, {
        userId: 'default',
      });
      expect(svc.read).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('伪造令牌应 404', async () => {
      const svc = (controller as any).generatedDocumentService;
      svc.read = jest.fn();
      const res = makeRes();
      await controller.previewGeneratedDocument('k1', 'forged.token', res, {
        userId: 'default',
      });
      expect(svc.read).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(404);
    });

    it('HEAD 探测：归属不一致应 404', async () => {
      const svc = (controller as any).generatedDocumentService;
      svc.findByKey = jest.fn().mockResolvedValue({
        userId: 'u1',
        mimeType: 'text/plain',
        sizeBytes: 1,
      });
      const res = makeRes();
      const token = signDocumentAccessToken('k1', 'u2');
      await controller.headGeneratedDocument(
        'k1',
        token,
        { userId: 'default' },
        res,
      );
      expect(res.statusCode).toBe(404);
    });
  });

  describe('getAllTags', () => {
    it('应委托 SessionService.getAllTags', async () => {
      await controller.getAllTags({ userId: 'u1' });
      expect(sessionService.getAllTags).toHaveBeenCalledWith('u1');
    });
  });
});
