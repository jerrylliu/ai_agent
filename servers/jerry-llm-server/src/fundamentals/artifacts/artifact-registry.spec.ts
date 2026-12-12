/**
 * artifacts/artifact-registry.spec.ts
 *
 * 资产注册表是 P2 的核心：send_notification 的 attachmentIds 依赖它做
 * "按会话归属解析"。这里锁定三条不变量：
 *   1. 同一 kind + url 的资产 ID 稳定（跨轮可复用）
 *   2. 同一会话内按 kind + url 去重
 *   3. 解析时不属于本会话 / 未登记的 ID 必须进入 missing，交给调用方拒发
 */
import {
  makeArtifactId,
  registerArtifacts,
  listArtifacts,
  resolveArtifactIds,
} from './artifact-registry.js';

describe('会话资产注册表', () => {
  it('makeArtifactId 对同一 kind+url 稳定，且 kind 不同则 ID 不同', () => {
    const a1 = makeArtifactId('image', 'https://cdn.example.com/a.png');
    const a2 = makeArtifactId('image', 'https://cdn.example.com/a.png');
    const chart = makeArtifactId('chart', 'https://cdn.example.com/a.png');
    expect(a1).toBe(a2);
    expect(a1).not.toBe(chart);
    expect(a1).toMatch(/^img_[a-z0-9]{6}$/);
    expect(chart).toMatch(/^chart_[a-z0-9]{6}$/);
  });

  it('登记后可按会话解析出真实资产，未知 ID 进入 missing', async () => {
    const sessionId = `spec-${Date.now()}-resolve`;
    const url = 'https://cdn.example.com/star.png';
    await registerArtifacts(sessionId, [
      { kind: 'image', url, title: '星空' },
    ]);

    const id = makeArtifactId('image', url);
    const { found, missing } = await resolveArtifactIds(sessionId, [
      id,
      'img_notexist',
    ]);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id, kind: 'image', url, title: '星空' });
    expect(missing).toEqual(['img_notexist']);
  });

  it('同一 kind+url 重复登记只保留一条', async () => {
    const sessionId = `spec-${Date.now()}-dedupe`;
    const url = 'https://cdn.example.com/chart.png';
    await registerArtifacts(sessionId, [{ kind: 'chart', url }]);
    await registerArtifacts(sessionId, [{ kind: 'chart', url }]);

    const all = await listArtifacts(sessionId);
    expect(all).toHaveLength(1);
  });

  it('不同会话之间的资产互相隔离', async () => {
    const s1 = `spec-${Date.now()}-s1`;
    const s2 = `spec-${Date.now()}-s2`;
    const url = 'https://cdn.example.com/doc.pdf';
    await registerArtifacts(s1, [{ kind: 'document', url }]);

    const id = makeArtifactId('document', url);
    const { found, missing } = await resolveArtifactIds(s2, [id]);
    expect(found).toHaveLength(0);
    expect(missing).toEqual([id]);
  });
});
