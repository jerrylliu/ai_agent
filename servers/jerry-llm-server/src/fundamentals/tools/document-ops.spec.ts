/**
 * fundamentals/tools/document-ops.spec.ts
 *
 * document-ops 工具单元测试
 * Mock DocumentService, LangChain, diff，测试 schema 和核心逻辑
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../model-provider', () => ({
  createLLM: jest.fn(),
  buildModelConfig: jest.fn().mockReturnValue({ temperature: 0.3 }),
}));

jest.mock('@langchain/core/messages', () => ({
  HumanMessage: class {},
  SystemMessage: class {},
}));

jest.mock('diff', () => ({
  diffLines: jest.fn(),
}));

import {
  createDocumentSchema,
  updateDocumentSchema,
  executeCreateDocument,
  executeUpdateDocument,
  initDocumentTools,
} from './document-ops';

describe('document-ops 工具', () => {
  /* ====================================================================
   * Schema
   * ==================================================================*/
  describe('Schema', () => {
    it('create_document 应要求 title 和 content 必填', () => {
      expect(createDocumentSchema.function.parameters.required).toEqual(
        expect.arrayContaining(['title', 'content']),
      );
    });

    it('update_document 应要求 documentId 和 content 必填', () => {
      expect(updateDocumentSchema.function.parameters.required).toEqual(
        expect.arrayContaining(['documentId', 'content']),
      );
    });
  });

  /* ====================================================================
   * executeCreateDocument
   * ==================================================================*/
  describe('executeCreateDocument', () => {
    it('DocumentService 未注入时应返回失败', async () => {
      // reset modules to clear static injection
      jest.resetModules();
      const fresh = require('./document-ops');
      const r = await fresh.executeCreateDocument({
        title: 'test',
        content: 'hello',
      });
      expect(r.success).toBe(false);
      expect(r.message).toContain('未初始化');
    });

    it('DocumentService 注入后应委托上传', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        uploadDocument: jest
          .fn()
          .mockResolvedValue({ document: { id: 42 }, version: {} }),
      };
      fresh.initDocumentTools(mockService);

      const r = await fresh.executeCreateDocument({
        title: 'test',
        content: 'hello',
        tags: ['ai'],
      });
      expect(mockService.uploadDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          buffer: expect.any(Buffer),
          originalname: 'test.md',
          mimetype: 'text/markdown',
        }),
        expect.objectContaining({
          title: 'test',
          tags: ['ai'],
        }),
      );
      expect(r.success).toBe(true);
      expect(r.documentId).toBe(42);
    });
  });

  /* ====================================================================
   * executeUpdateDocument
   * ==================================================================*/
  describe('executeUpdateDocument', () => {
    it('未注入时应返回失败', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const r = await fresh.executeUpdateDocument({
        documentId: 1,
        content: 'updated',
      });
      expect(r.success).toBe(false);
      expect(r.message).toContain('未初始化');
    });

    it('提供 tags 时应调用 updateDocument 更新标签元信息', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        uploadDocument: jest.fn().mockResolvedValue({
          document: { id: 7 },
          version: { versionNumber: 2 },
        }),
        updateDocument: jest.fn().mockResolvedValue({ id: 7 }),
      };
      fresh.initDocumentTools(mockService);

      const r = await fresh.executeUpdateDocument({
        documentId: 7,
        content: 'updated',
        tags: ['a', 'b'],
      });
      expect(r.success).toBe(true);
      expect(mockService.uploadDocument).toHaveBeenCalled();
      expect(mockService.updateDocument).toHaveBeenCalledWith(7, {
        tags: ['a', 'b'],
      });
    });

    it('tags 为空数组时应生效（清空语义，不能被 truthy 判断吞掉）', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        uploadDocument: jest.fn().mockResolvedValue({
          document: { id: 7 },
          version: { versionNumber: 2 },
        }),
        updateDocument: jest.fn().mockResolvedValue({ id: 7 }),
      };
      fresh.initDocumentTools(mockService);

      const r = await fresh.executeUpdateDocument({
        documentId: 7,
        content: 'updated',
        tags: [],
      });
      expect(r.success).toBe(true);
      expect(mockService.updateDocument).toHaveBeenCalledWith(7, { tags: [] });
    });

    it('不传 tags 且不传 title 时不应调用 updateDocument', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        uploadDocument: jest.fn().mockResolvedValue({
          document: { id: 7 },
          version: { versionNumber: 3 },
        }),
        updateDocument: jest.fn(),
      };
      fresh.initDocumentTools(mockService);

      const r = await fresh.executeUpdateDocument({
        documentId: 7,
        content: 'updated',
      });
      expect(r.success).toBe(true);
      expect(mockService.updateDocument).not.toHaveBeenCalled();
    });
  });

  /* ====================================================================
   * executeCompareDocuments
   * ==================================================================*/
  describe('executeCompareDocuments', () => {
    // jest.resetModules() 会重建 'diff' 模块实例，缓存的引用会失效，
    // 必须在每次 reset 之后重新取当前 mock
    const getDiffLinesMock = () =>
      jest.requireMock('diff').diffLines as jest.Mock;

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('应使用 contentText 做对比，而不是读二进制文件字节', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        getDocument: jest.fn(async (id: number) =>
          id === 1
            ? { id: 1, title: 'A', contentText: '第一行\n第二行' }
            : { id: 2, title: 'B', contentText: '第一行\n第三行' },
        ),
        listVersions: jest.fn(),
      };
      fresh.initDocumentTools(mockService);
      const diffLines = getDiffLinesMock();
      diffLines.mockReturnValue([
        { value: '第一行', count: 1 },
        { value: '第二行', count: 1, removed: true },
        { value: '第三行', count: 1, added: true },
      ]);

      const r = await fresh.executeCompareDocuments({
        documentId1: 1,
        documentId2: 2,
      });

      expect(r.success).toBe(true);
      expect(diffLines).toHaveBeenCalledWith(
        '第一行\n第二行',
        '第一行\n第三行',
      );
      // contentText 命中时不应再去解析版本文件
      expect(mockService.listVersions).not.toHaveBeenCalled();
    });

    it('contentText 为空时应回落到 getVersionText 的解析文本', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        getDocument: jest.fn(async (id: number) => ({
          id,
          title: `T${id}`,
          contentText: '',
        })),
        listVersions: jest
          .fn()
          .mockResolvedValue([{ status: 'active', fileUrl: 'x.pdf' }]),
        getVersionText: jest.fn().mockResolvedValue('解析后的正文'),
      };
      fresh.initDocumentTools(mockService);
      getDiffLinesMock().mockReturnValue([{ value: '解析后的正文', count: 1 }]);

      const r = await fresh.executeCompareDocuments({
        documentId1: 1,
        documentId2: 2,
      });

      expect(r.success).toBe(true);
      expect(mockService.getVersionText).toHaveBeenCalledTimes(2);
      expect(r.similarity).toBe(100);
    });

    it('解析失败占位文本不得冒充正文，应返回明确失败原因', async () => {
      jest.resetModules();
      const fresh = require('./document-ops');
      const mockService = {
        getDocument: jest.fn(async (id: number) => ({
          id,
          title: `T${id}`,
          contentText: '',
        })),
        listVersions: jest
          .fn()
          .mockResolvedValue([{ status: 'active', fileUrl: 'x.pdf' }]),
        getVersionText: jest.fn().mockResolvedValue('[解析失败: 不支持的格式]'),
      };
      fresh.initDocumentTools(mockService);

      const r = await fresh.executeCompareDocuments({
        documentId1: 1,
        documentId2: 2,
      });

      expect(r.success).toBe(false);
      expect(r.message).toContain('解析失败');
      expect(getDiffLinesMock()).not.toHaveBeenCalled();
    });
  });
});
