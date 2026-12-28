/**
 * services/memory-structured.spec.ts
 *
 * 结构化身份字段单元测试（记忆结构化方案·第一期任务 7）：
 *   1. normalizeStructuredFields / validateStructuredValue：kind 守护、value 格式校验、
 *      owner/label 缺省与降级规则（写入唯一出口的格式防线）
 *   2. MemoryService.getStructuredValue：按 (userId, kind, owner='self') 精确查表
 *   3. MemoryService.upsertStructuredMemory：单值 UPSERT（覆盖不新增）、
 *      importance 取 max、contact 按 (owner,label) 覆盖、守护失败返回 null
 *
 * Repository 全部 mock（不依赖数据库）；向量同步 mock 掉（只验证调用参数）。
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
  config: { memoryVectorTimeoutMs: 3000 },
}));

jest.mock('../fundamentals/vector-store/memory-collection.js', () => ({
  searchMemoryVectors: jest.fn(async () => []),
  countMemoryVectorsForUser: jest.fn(async () => 0),
  upsertMemoryVector: jest.fn(async () => undefined),
  deleteMemoryVector: jest.fn(async () => undefined),
  deleteAllMemoryVectorsForUser: jest.fn(async () => undefined),
  rebuildMemoryVectorsForUser: jest.fn(async () => 0),
}));

jest.mock('../fundamentals/memory-extractor.js', () => ({
  extractMemories: jest.fn(async () => []),
  mergeMemories: jest.fn(async () => []),
  shouldExtractMemory: jest.fn(() => false),
  guardCategory: (raw: string) => raw || 'fact',
}));

import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  MemoryService,
  normalizeStructuredFields,
  validateStructuredValue,
  extractStructuredValueFromText,
} from './memory.service';
import { ChatHistory } from '../entities/chat-history.entity';
import { UserMemory } from '../entities/user-memory.entity';
import { upsertMemoryVector } from '../fundamentals/vector-store/memory-collection.js';

type MockRepo = Partial<Record<string, jest.Mock>>;

function makeMemoryRepo(): MockRepo {
  return {
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    create: jest.fn((v: Partial<UserMemory>) => ({ id: 0, ...v }) as UserMemory),
    save: jest.fn(async (m: UserMemory) => ({ ...m, id: m.id || 1 })),
    update: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
    count: jest.fn(async () => 0),
  };
}

describe('validateStructuredValue / normalizeStructuredFields 格式守护', () => {
  it('my_email：合法邮箱通过并归一化（trim）', () => {
    expect(validateStructuredValue('my_email', ' user@qq.com ')).toBe(
      'user@qq.com',
    );
  });

  it('my_email：非法值返回 null', () => {
    expect(validateStructuredValue('my_email', '2656280677')).toBeNull();
    expect(validateStructuredValue('my_email', '我说不出')).toBeNull();
  });

  it('my_phone：11 位手机号通过（容忍 +86），其他拒绝', () => {
    expect(validateStructuredValue('my_phone', '13812345678')).toBe(
      '13812345678',
    );
    expect(validateStructuredValue('my_phone', '+8613812345678')).toBe(
      '+8613812345678',
    );
    expect(validateStructuredValue('my_phone', '12345')).toBeNull();
  });

  it('my_feishu_id：ou_/oc_ + ≥16 位通过，短 ID 拒绝', () => {
    expect(validateStructuredValue('my_feishu_id', `ou_${'a'.repeat(16)}`)).toBe(
      `ou_${'a'.repeat(16)}`,
    );
    expect(validateStructuredValue('my_feishu_id', 'ou_short')).toBeNull();
  });

  it('contact：value 必须是邮箱或飞书 ID', () => {
    expect(validateStructuredValue('contact', 'mom@qq.com')).toBe('mom@qq.com');
    expect(validateStructuredValue('contact', '13812345678')).toBeNull();
  });

  it('未知 kind 直接 null', () => {
    expect(validateStructuredValue('my_address', '北京市')).toBeNull();
  });

  it('normalizeStructuredFields：单值身份 owner 缺省为 self，label 忽略', () => {
    const r = normalizeStructuredFields({
      kind: 'my_email',
      value: 'a@qq.com',
      label: '不应生效',
    });
    expect(r).toEqual({
      kind: 'my_email',
      value: 'a@qq.com',
      owner: 'self',
      label: null,
    });
  });

  it('normalizeStructuredFields：contact 必须有 owner 和 label，缺一降级为 null', () => {
    expect(
      normalizeStructuredFields({ kind: 'contact', value: 'a@qq.com' }),
    ).toBeNull();
    expect(
      normalizeStructuredFields({ kind: 'contact', value: 'a@qq.com', owner: '妈妈' }),
    ).toBeNull();
    expect(
      normalizeStructuredFields({
        kind: 'contact',
        value: 'a@qq.com',
        owner: '妈妈',
        label: '妈妈',
      }),
    ).toEqual({ kind: 'contact', value: 'a@qq.com', owner: '妈妈', label: '妈妈' });
  });

  it('normalizeStructuredFields：value 格式非法整体降级为 null（宁可普通记忆不留脏数据）', () => {
    expect(
      normalizeStructuredFields({ kind: 'my_email', value: 'not-an-email' }),
    ).toBeNull();
  });
});

describe('extractStructuredValueFromText value 真相重取（防 content/value 失联）', () => {
  it('从改写后的 content 重取新邮箱（"我的邮箱换成 new@qq.com 了"）', () => {
    expect(extractStructuredValueFromText('my_email', '我的邮箱换成 new@qq.com 了')).toBe('new@qq.com');
  });

  it('文本无合法值时返回 null（调用方保留旧值，不猜）', () => {
    expect(extractStructuredValueFromText('my_email', '我的邮箱见上一条')).toBeNull();
  });

  it('半截值（QQ 号无域名）不产出——守护拒绝', () => {
    expect(extractStructuredValueFromText('my_email', '我的qq是 2656280677')).toBeNull();
  });

  it('my_phone：从文本重取手机号', () => {
    expect(extractStructuredValueFromText('my_phone', '手机改成 13812345678 了')).toBe('13812345678');
  });

  it('contact：文本含邮箱时能取到', () => {
    expect(extractStructuredValueFromText('contact', '兆恒的新邮箱是 zh@qq.com')).toBe('zh@qq.com');
  });
});

describe('MemoryService 结构化读写', () => {
  let service: MemoryService;
  let memoryRepo: MockRepo;

  beforeEach(async () => {
    memoryRepo = makeMemoryRepo();
    const moduleRef = await Test.createTestingModule({
      providers: [
        MemoryService,
        { provide: getRepositoryToken(ChatHistory), useValue: { count: jest.fn(async () => 0), find: jest.fn(async () => []) } },
        { provide: getRepositoryToken(UserMemory), useValue: memoryRepo },
      ],
    }).compile();
    service = moduleRef.get(MemoryService);
    jest.clearAllMocks();
  });

  describe('getStructuredValue', () => {
    it('按 (userId, kind, owner=self) 查询并返回 value', async () => {
      memoryRepo.findOne!.mockResolvedValueOnce({
        value: 'user@qq.com',
      } as UserMemory);

      const v = await service.getStructuredValue('1', 'my_email');

      expect(v).toBe('user@qq.com');
      expect(memoryRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: '1', kind: 'my_email', owner: 'self' },
        }),
      );
    });

    it('contact 带 label 精确匹配（不限定 owner）', async () => {
      memoryRepo.findOne!.mockResolvedValueOnce(null);

      await service.getStructuredValue('1', 'contact', '妈妈');

      expect(memoryRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: '1', kind: 'contact', label: '妈妈' },
        }),
      );
    });

    it('查不到返回 null（不抛错）', async () => {
      memoryRepo.findOne!.mockResolvedValueOnce(null);
      expect(await service.getStructuredValue('1', 'my_email')).toBeNull();
    });
  });

  describe('upsertStructuredMemory', () => {
    it('单值身份已存在 → 覆盖同一行（UPSERT 不新增），importance 取 max', async () => {
      const existing = {
        id: 7,
        userId: '1',
        content: '我的qq邮箱是：old@qq.com',
        kind: 'my_email',
        value: 'old@qq.com',
        owner: 'self',
        label: null,
        importance: 5,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      const saved = await service.upsertStructuredMemory('1', {
        content: '我的邮箱换成 new@qq.com 了',
        kind: 'my_email',
        value: 'new@qq.com',
        importance: 3,
      });

      expect(saved).not.toBeNull();
      expect(saved!.id).toBe(7);
      expect(saved!.value).toBe('new@qq.com');
      // 用户手动标记的 importance=5 不被后续提取的 3 覆盖回去
      expect(saved!.importance).toBe(5);
      // 内容变更 → re-embed 同步
      expect(upsertMemoryVector).toHaveBeenCalled();
      expect(memoryRepo.create).not.toHaveBeenCalled();
    });

    it('单值身份不存在 → 新建', async () => {
      memoryRepo.findOne!.mockResolvedValueOnce(null);

      const saved = await service.upsertStructuredMemory('1', {
        content: '我的邮箱是 user@qq.com',
        kind: 'my_email',
        value: 'user@qq.com',
      });

      expect(memoryRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'my_email',
          value: 'user@qq.com',
          owner: 'self',
          label: null,
        }),
      );
      expect(saved).not.toBeNull();
    });

    it('contact 已存在同 (owner,label) → 覆盖；否则新建', async () => {
      const existing = {
        id: 9,
        userId: '1',
        content: '我妈妈邮箱是 mom@qq.com',
        kind: 'contact',
        value: 'mom-old@qq.com',
        owner: '妈妈',
        label: '妈妈',
        importance: 3,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      const saved = await service.upsertStructuredMemory('1', {
        content: '我妈妈邮箱是 mom-new@qq.com',
        kind: 'contact',
        value: 'mom-new@qq.com',
        owner: '妈妈',
        label: '妈妈',
      });

      expect(saved!.id).toBe(9);
      expect(saved!.value).toBe('mom-new@qq.com');
    });

    it('守护失败（value 非法）→ 返回 null，不写库', async () => {
      const saved = await service.upsertStructuredMemory('1', {
        content: '邮箱忘了写域名：2656280677',
        kind: 'my_email',
        value: '2656280677',
      });

      expect(saved).toBeNull();
      expect(memoryRepo.create).not.toHaveBeenCalled();
      expect(memoryRepo.save).not.toHaveBeenCalled();
    });

    it('kind 未知 → 返回 null', async () => {
      const saved = await service.upsertStructuredMemory('1', {
        content: '住在北京市',
        kind: 'my_address',
        value: '北京市',
      });
      expect(saved).toBeNull();
    });

    it('手动编辑同步：改 content 里的邮箱文本 → value 跟着更新（防失联）', async () => {
      const existing = {
        id: 11,
        userId: '1',
        content: '我的qq邮箱是：old@qq.com',
        kind: 'my_email',
        value: 'old@qq.com',
        owner: 'self',
        label: null,
        importance: 3,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      const saved = await service.updateUserMemory(
        11,
        '1',
        '我的qq邮箱是：new@qq.com',
      );

      expect(saved.value).toBe('new@qq.com');
      expect(saved.content).toBe('我的qq邮箱是：new@qq.com');
    });

    it('手动编辑 content 无合法邮箱值 → value 保留旧值（不猜）', async () => {
      const existing = {
        id: 14,
        userId: '1',
        content: '我的qq邮箱是：old@qq.com',
        kind: 'my_email',
        value: 'old@qq.com',
        owner: 'self',
        label: null,
        importance: 3,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      const saved = await service.updateUserMemory(14, '1', '我的邮箱见置顶');

      expect(saved.value).toBe('old@qq.com');
    });

    it('提取链路失联修复：merge 转述后新文本重取 value（upsert 接收重取值）', async () => {
      const existing = {
        id: 12,
        userId: '1',
        content: '我的qq邮箱是：old@qq.com',
        kind: 'my_email',
        value: 'old@qq.com',
        owner: 'self',
        label: null,
        importance: 3,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      // 模拟 checkAndExtractMemories 的失联恢复路径：
      // action.structured 缺失 → extractStructuredValueFromText(newMemory) 补值
      const newContent = '邮箱更新为 fresh@qq.com';
      const recovered = extractStructuredValueFromText('my_email', newContent);
      const saved = await service.upsertStructuredMemory('1', {
        content: newContent,
        kind: 'my_email',
        value: recovered,
      });

      expect(recovered).toBe('fresh@qq.com');
      expect(saved!.value).toBe('fresh@qq.com');
      expect(saved!.id).toBe(12);
    });

    it('contact 覆盖时 importance 取 max（与单值身份一致）', async () => {
      const existing = {
        id: 13,
        userId: '1',
        content: '妈妈邮箱 mom@qq.com',
        kind: 'contact',
        value: 'mom@qq.com',
        owner: '妈妈',
        label: '妈妈',
        importance: 5,
      } as UserMemory;
      memoryRepo.findOne!.mockResolvedValueOnce(existing);

      const saved = await service.upsertStructuredMemory('1', {
        content: '妈妈邮箱 mom-new@qq.com',
        kind: 'contact',
        value: 'mom-new@qq.com',
        owner: '妈妈',
        label: '妈妈',
        importance: 3,
      });

      expect(saved!.importance).toBe(5);
      expect(saved!.value).toBe('mom-new@qq.com');
    });
  });
});
