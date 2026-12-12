/**
 * services/document.service.spec.ts
 *
 * DocumentService.diffVersions（版本对比）纯单元测试。
 *
 * 重点覆盖占位文本防护：parseVersionText 在文件丢失/解析失败时的
 * 空串与「[解析失败: ...]」占位文本不得参与 diff 产出误导性结果。
 *
 * mock 策略：与 session.service.spec.ts 一致——mock @nestjs/typeorm 装饰器 +
 * 模拟各 Repository，直接 new 实例构造被测对象；
 * getDocument / parseVersionText 为私有方法，通过实例 spy 控制返回值。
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
  config: {},
  runtimePaths: { uploads: '/tmp/uploads' },
}));

jest.mock('../fundamentals/file-storage', () => ({
  saveVersionFile: jest.fn(),
  validateFileSize: jest.fn(),
  validateFileType: jest.fn(),
  calculateChecksum: jest.fn(),
  computeContentHash: jest.fn(),
  deleteVersionFile: jest.fn(),
  deleteDocumentFiles: jest.fn(),
  deleteDocumentImageFiles: jest.fn(),
  readVersionFile: jest.fn(),
}));

jest.mock('../fundamentals/document-parser', () => ({
  parseDocument: jest.fn(),
  getMimeType: jest.fn(),
}));

jest.mock('../fundamentals/vector-store', () => ({
  addDocuments: jest.fn(),
  addImageChunks: jest.fn(),
  removeDocumentVersion: jest.fn(),
  updateVersionVectorStatus: jest.fn(),
  reindexVersion: jest.fn(),
  resetVectorStore: jest.fn(),
  isVectorStoreMemoryMode: jest.fn(),
  getActiveCollectionName: jest.fn(),
}));

jest.mock('../fundamentals/vision-translator', () => ({
  translateImagesBatch: jest.fn(),
  loadImageBuffer: jest.fn(),
  persistImageAsset: jest.fn(),
  computeImageHashExport: jest.fn(),
}));

jest.mock('../fundamentals/document-generator', () => ({
  markdownToDocx: jest.fn(),
}));

// pdf-export 引入 puppeteer（ESM 包，ts-jest 无法解析）——统一 mock 掉
jest.mock('../fundamentals/pdf-export', () => ({
  markdownToPdf: jest.fn(),
}));

/* =====================================================================
 * Mock @nestjs/typeorm — InjectRepository 直接返回 mock
 * ==================================================================*/
const mockRepos: Record<string, any> = {};
function getMockRepo(name: string) {
  if (!mockRepos[name]) {
    mockRepos[name] = {
      find: jest.fn(),
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      create: jest.fn(),
      increment: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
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
import { DocumentService } from './document.service';
import { NotFoundException, BadRequestException } from '@nestjs/common';

const mockDataSource = { transaction: jest.fn(), query: jest.fn() };

describe('DocumentService.diffVersions', () => {
  function createService() {
    return new DocumentService(
      getMockRepo('document'),
      getMockRepo('version'),
      getMockRepo('auditLog'),
      getMockRepo('pendingVectorOp'),
      getMockRepo('imageDescription'),
      mockDataSource as any,
    );
  }

  function makeVersion(id: number, versionNumber: number): any {
    return {
      id,
      documentId: 1,
      versionNumber,
      fileUrl: `documents/1/v${versionNumber}/document.txt`,
      fileType: 'txt',
      status: 'active',
    };
  }

  function setupVersions(service: DocumentService, v1: any, v2: any | null) {
    (getMockRepo('version').findOne as jest.Mock).mockImplementation(
      (args: any) => {
        if (args.where.id === v1.id) return Promise.resolve(v1);
        if (v2 && args.where.id === v2.id) return Promise.resolve(v2);
        return Promise.resolve(null);
      },
    );
    jest
      .spyOn(service as any, 'getDocument')
      .mockResolvedValue({ id: 1, title: '测试文档' });
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('版本不存在时抛 NotFoundException', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    setupVersions(service, v1, null);

    await expect(service.diffVersions(1, 101, 999)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('正常对比：返回行级 diff 且包含 added/removed 标记', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    const v2 = makeVersion(102, 2);
    setupVersions(service, v1, v2);
    jest
      .spyOn(service as any, 'parseVersionText')
      .mockImplementation((v: any) =>
        Promise.resolve(
          v.id === 101 ? '第一行A\n第二行共' : '第一行B\n第二行共',
        ),
      );

    const changes = await service.diffVersions(1, 101, 102);

    expect(changes.length).toBeGreaterThan(0);
    // diffLines 的 value 保留行尾换行符
    const flattened = changes.map((c) => ({
      v: c.value,
      a: !!c.added,
      r: !!c.removed,
    }));
    expect(flattened).toContainEqual({ v: '第一行A\n', a: false, r: true });
    expect(flattened).toContainEqual({ v: '第一行B\n', a: true, r: false });
    expect(flattened).toContainEqual({ v: '第二行共', a: false, r: false });
  });

  it('占位文本防护：解析失败占位文本必须中止对比并抛业务异常，而非产出假 diff', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    const v2 = makeVersion(102, 2);
    setupVersions(service, v1, v2);
    jest
      .spyOn(service as any, 'parseVersionText')
      .mockImplementation((v: any) =>
        Promise.resolve(
          v.id === 101 ? '[解析失败: 文件损坏]' : '第二版的正常内容',
        ),
      );

    await expect(service.diffVersions(1, 101, 102)).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.diffVersions(1, 101, 102)).rejects.toThrow(
      /v1.*解析失败/,
    );
  });

  it('占位文本防护：文件丢失（空文本且磁盘无文件）必须中止对比并指明具体版本', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    const v2 = makeVersion(102, 2);
    setupVersions(service, v1, v2);
    jest
      .spyOn(service as any, 'parseVersionText')
      .mockImplementation((v: any) =>
        Promise.resolve(v.id === 102 ? '' : '第一版正常内容'),
      );
    // readVersionFile 显式 mock 为 null（磁盘无文件）：
    // 模块级 jest.fn() 不受 afterEach restoreAllMocks 重置，
    // 不显式设置会被其他用例泄漏的 mockReturnValue 污染（测试顺序脆弱性）
    const { readVersionFile } = require('../fundamentals/file-storage');
    (readVersionFile as jest.Mock).mockReturnValue(null);
    await expect(service.diffVersions(1, 101, 102)).rejects.toThrow(/v2.*丢失/);
  });

  it('空内容但文件存在的版本是合法版本，允许参与对比（产出全文新增 diff）', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    const v2 = makeVersion(102, 2);
    setupVersions(service, v1, v2);
    jest
      .spyOn(service as any, 'parseVersionText')
      .mockImplementation((v: any) =>
        Promise.resolve(v.id === 101 ? '' : '第二版正常内容'),
      );
    // 文件存在但内容为空：合法版本，不再拦截（真值判断：Buffer 对象为真）
    const { readVersionFile } = require('../fundamentals/file-storage');
    (readVersionFile as jest.Mock).mockReturnValue(Buffer.from(''));

    const changes = await service.diffVersions(1, 101, 102);
    const added = changes.filter((c) => c.added);
    expect(added.length).toBeGreaterThan(0);
    expect(changes.some((c) => c.removed)).toBe(false);
  });

  it('v1 与 v2 为同一版本时应直接返回空 diff（跳过文件解析）', async () => {
    const service = createService();
    const v1 = makeVersion(101, 1);
    setupVersions(service, v1, null);
    const parseSpy = jest
      .spyOn(service as any, 'parseVersionText')
      .mockResolvedValue('任意内容');

    const changes = await service.diffVersions(1, 101, 101);

    expect(changes).toEqual([]);
    expect(parseSpy).not.toHaveBeenCalled();
  });
});

/**
 * 导出 md / docx / pdf 的"单一真源"约束：
 * 三个出口的 markdown 都必须来自 document.contentJson 反序列化，
 * 否则"md 预览 == 导出的 md"这个产品承诺无法保证。
 */
describe('DocumentService.exportVersion（md 与预览同源）', () => {
  function createService() {
    return new DocumentService(
      getMockRepo('document'),
      getMockRepo('version'),
      getMockRepo('auditLog'),
      getMockRepo('pendingVectorOp'),
      getMockRepo('imageDescription'),
      mockDataSource as any,
    );
  }

  /** contentJson：标题 + 有序列表（版本文本里这些结构已丢失） */
  const contentJson = JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'heading',
        attrs: { level: 1 },
        content: [{ type: 'text', text: '架构总览' }],
      },
      { type: 'paragraph', content: [{ type: 'text', text: '正文一段' }] },
    ],
  });

  function setup(service: DocumentService, doc: any) {
    const version = {
      id: 101,
      documentId: 1,
      versionNumber: 1,
      fileUrl: 'documents/1/v1/document.txt',
      fileType: 'txt',
    };
    (getMockRepo('version').findOne as jest.Mock).mockImplementation(
      (args: any) => {
        // isLatestVersion 查询（where.documentId）：返回该版本自身 = 视为最新
        if (args.where.documentId) return Promise.resolve(version);
        if (args.where.id === version.id) return Promise.resolve(version);
        return Promise.resolve(null);
      },
    );
    (getMockRepo('document').findOne as jest.Mock).mockResolvedValue(doc);
    jest
      .spyOn(service as any, 'parseVersionText')
      .mockResolvedValue('架构总览\n正文一段');
    return version;
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('md：由 contentJson 反序列化，保留标题层级（不是版本文本）', async () => {
    const service = createService();
    setup(service, { id: 1, title: '技术架构', contentJson });

    const out = await service.exportVersion(101, 'md');

    expect(out.fileName).toBe('技术架构.md');
    expect(out.mimeType).toBe('text/markdown');
    expect(out.buffer.toString('utf-8')).toBe('# 架构总览\n\n正文一段');
  });

  it('md：无 contentJson 的旧文档回退版本文本（不产出空文件）', async () => {
    const service = createService();
    setup(service, { id: 1, title: '旧文档', contentJson: null });

    const out = await service.exportVersion(101, 'md');

    expect(out.buffer.toString('utf-8')).toBe('架构总览\n正文一段');
  });

  it('md：contentJson 损坏时回退版本文本，不抛错', async () => {
    const service = createService();
    setup(service, { id: 1, title: '坏数据', contentJson: '{不是 json' });

    const out = await service.exportVersion(101, 'md');

    expect(out.buffer.toString('utf-8')).toBe('架构总览\n正文一段');
  });

  it('md：历史版本导出返回该版本自己的文本，不用当前 contentJson', async () => {
    const service = createService();
    const version = setup(service, { id: 1, title: '技术架构', contentJson });
    // 构造"有更新版本存在"：isLatestVersion 查最新时返回 v2
    (getMockRepo('version').findOne as jest.Mock).mockImplementation(
      (args: any) => {
        if (args.where.documentId)
          return Promise.resolve({ ...version, id: 202, versionNumber: 2 });
        if (args.where.id === version.id) return Promise.resolve(version);
        return Promise.resolve(null);
      },
    );

    const out = await service.exportVersion(101, 'md');

    // contentJson 是"当前内容"（v2），导出 v1 必须是 v1 自己的文本
    expect(out.buffer.toString('utf-8')).toBe('架构总览\n正文一段');
  });

  it('docx：与 md 出口同一份 markdown（含标题标记 #）', async () => {
    const { markdownToDocx } = require('../fundamentals/document-generator');
    (markdownToDocx as jest.Mock).mockResolvedValue(Buffer.from('docx'));
    const service = createService();
    setup(service, { id: 1, title: '技术架构', contentJson });

    await service.exportVersion(101, 'docx');

    expect(markdownToDocx).toHaveBeenCalledWith('# 架构总览\n\n正文一段', {
      title: '技术架构',
      withToc: true,
    });
  });
});
