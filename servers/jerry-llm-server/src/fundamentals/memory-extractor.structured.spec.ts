/**
 * fundamentals/memory-extractor.structured.spec.ts
 *
 * 第二期（写链路）结构化抽取单元测试：
 *   1. guardExtractedMemories：kind/value/owner/label 校验通过保留、失败整组置空降级、
 *      单值身份 owner 强制 self、contact 必须有 owner+label
 *   2. mergeMemories 的结构化字段回注（mock LLM，验证 new/降级路径字段跟随）
 */

jest.mock('./logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('./config.js', () => ({
  config: { memoryVectorEnabled: true, memoryCoreLayerLimit: 10, memoryVectorTimeoutMs: 3000, ollamaBaseUrl: 'http://localhost:11434', deepseekBaseUrl: 'https://api.deepseek.com' },
}));

jest.mock('./model-provider.js', () => ({
  getDeepseekApiKey: jest.fn(() => null),
}));

import { guardExtractedMemories } from './memory-extractor';

describe('guardExtractedMemories 结构化字段守护', () => {
  it('本人邮箱（合法）→ 保留，owner 强制 self，label 置空', () => {
    const [r] = guardExtractedMemories([
      {
        content: '我的qq邮箱是 2656280677@qq.com',
        category: 'fact',
        importance: 5,
        kind: 'my_email',
        value: '2656280677@qq.com',
        owner: null,
        label: null,
      },
    ]);
    expect(r.kind).toBe('my_email');
    expect(r.value).toBe('2656280677@qq.com');
    expect(r.owner).toBe('self');
    expect(r.label).toBeNull();
  });

  it('本人邮箱 value 格式非法（缺域名）→ 整组置空降级为普通记忆', () => {
    const [r] = guardExtractedMemories([
      {
        content: '我的qq是 2656280677',
        category: 'fact',
        importance: 3,
        kind: 'my_email',
        value: '2656280677',
        owner: 'self',
        label: null,
      },
    ]);
    expect(r.kind).toBeNull();
    expect(r.value).toBeNull();
    expect(r.owner).toBeNull();
    expect(r.label).toBeNull();
    // 内容保留，不丢用户信息
    expect(r.content).toBe('我的qq是 2656280677');
  });

  it('朋友邮箱 → contact 保留（owner=兆恒，label=邮箱）', () => {
    const [r] = guardExtractedMemories([
      {
        content: '我的朋友兆恒的邮箱是 1104299813@qq.com',
        category: 'fact',
        importance: 3,
        kind: 'contact',
        value: '1104299813@qq.com',
        owner: '兆恒',
        label: '邮箱',
      },
    ]);
    expect(r.kind).toBe('contact');
    expect(r.owner).toBe('兆恒');
    expect(r.label).toBe('邮箱');
  });

  it('contact 缺 owner/label → 整组置空（宁降级不留脏数据）', () => {
    const [r] = guardExtractedMemories([
      {
        content: '朋友的邮箱是 a@qq.com',
        category: 'fact',
        importance: 3,
        kind: 'contact',
        value: 'a@qq.com',
        owner: null,
        label: null,
      },
    ]);
    expect(r.kind).toBeNull();
  });

  it('my_feishu_id：合法 ou_ 长串保留，短串置空', () => {
    const [good] = guardExtractedMemories([
      {
        content: '我的飞书ID',
        category: 'fact',
        importance: 4,
        kind: 'my_feishu_id',
        value: `ou_${'a'.repeat(16)}`,
        owner: null,
        label: null,
      },
    ]);
    expect(good.kind).toBe('my_feishu_id');

    const [bad] = guardExtractedMemories([
      {
        content: '我的飞书ID',
        category: 'fact',
        importance: 4,
        kind: 'my_feishu_id',
        value: 'ou_short',
        owner: null,
        label: null,
      },
    ]);
    expect(bad.kind).toBeNull();
  });

  it('未知 kind → 整组置空', () => {
    const [r] = guardExtractedMemories([
      {
        content: '住北京市',
        category: 'fact',
        importance: 3,
        kind: 'my_address',
        value: '北京市',
        owner: null,
        label: null,
      },
    ]);
    expect(r.kind).toBeNull();
  });

  it('无结构化字段的普通记忆 → 字段显式置空（NULL 而非 undefined）', () => {
    const [r] = guardExtractedMemories([
      { content: '用户喜欢深色主题', category: 'preference', importance: 4 },
    ]);
    expect(r.kind).toBeNull();
    expect(r.category).toBe('preference');
  });

  it('my_phone：合法手机号保留', () => {
    const [r] = guardExtractedMemories([
      {
        content: '我的手机号 13812345678',
        category: 'fact',
        importance: 4,
        kind: 'my_phone',
        value: '13812345678',
        owner: null,
        label: null,
      },
    ]);
    expect(r.kind).toBe('my_phone');
    expect(r.value).toBe('13812345678');
  });
});
