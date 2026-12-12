/**
 * fundamentals/vector-store/tantivy-engine.spec.ts
 *
 * Tantivy BM25 引擎适配器集成测试（真实原生绑定 + 真实临时目录）
 *
 * 与 bm25-engine.spec.ts（纯工厂/单例、mock fs）不同，本 spec **不 mock fs 与原生绑定**，
 * 直接驱动 @pngwasi/node-tantivy-binding 落盘，验证 S1.7b spike 固化的关键行为：
 * - init 创建索引目录且幂等；
 * - add + commit 后 search 命中，content/metadata 从 stored fields 正确回取；
 * - 空索引 search 返回 []；
 * - delete-by-term 后检索不到；
 * - clear 清空全部文档；
 * - 落盘后目录产生持久化产物（持久化核心价值）。
 *
 * 隔离策略（Windows 兼容）：
 * 原生绑定不提供 close/dispose，Index/IndexWriter 持有的文件句柄要到进程退出或
 * GC 后才释放。Windows 不允许删除仍被打开的文件/目录，若所有用例共用同一目录并在
 * beforeEach 里 rmSync，首个用例之后的清理必然 ENOTEMPTY/EPERM（Linux 可删打开文件，
 * 所以 CI 不暴露）。
 * 因此改为**每个用例独立临时目录**：通过 jest.resetModules + doMock 注入各用例专属
 * PERSIST_DIR，再重新 require 引擎模块，用例间零共享；afterAll 尽力清理
 * （句柄未释放时忽略失败，不把环境限制变成测试失败）。
 */

/* =====================================================================
 * Mock：仅隔离 logger；PERSIST_DIR 由各用例动态注入
 * ==================================================================*/
jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 与上方注释一致：每个用例一个新目录，记录后统一在 afterAll 清理 */
const createdDirs: string[] = [];

/**
 * 加载一份"指向全新临时目录"的引擎模块。
 * jest.resetModules 保证每次拿到新的模块实例（PERSIST_DIR 在模块加载时被解构）。
 */
function loadEngine(): {
  TantivyBM25Engine: typeof import('./tantivy-engine').TantivyBM25Engine;
  indexDir: string;
} {
  const persistDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'tantivy-engine-spec-'),
  );
  createdDirs.push(persistDir);
  jest.resetModules();
  jest.doMock('./store-state', () => ({ PERSIST_DIR: persistDir }));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('./tantivy-engine') as typeof import('./tantivy-engine');
  return {
    TantivyBM25Engine: mod.TantivyBM25Engine,
    indexDir: path.join(persistDir, 'bm25_index_tantivy'),
  };
}

// 真实原生绑定 + 磁盘 IO，放宽超时
jest.setTimeout(30000);

afterAll(() => {
  for (const dir of createdDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 下句柄随进程退出才释放；清理失败不影响用例结论
    }
  }
});

describe('TantivyBM25Engine', () => {
  it('type 应为 tantivy', () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    expect(engine.type).toBe('tantivy');
  });

  it('init 应创建索引目录且幂等', async () => {
    const { TantivyBM25Engine, indexDir } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    expect(fs.existsSync(indexDir)).toBe(true);
    // 再次 init 不应抛错（幂等）
    await expect(engine.init()).resolves.toBeUndefined();
  });

  it('add + commit 后 search 应命中并回取 content/metadata', async () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    await engine.add('d1', 'the quick brown fox jumps', { tag: 'alpha', n: 1 });

    const hits = await engine.search('quick fox', 10);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].id).toBe('d1');
    expect(hits[0].content).toBe('the quick brown fox jumps');
    expect(hits[0].metadata).toEqual({ tag: 'alpha', n: 1 });
    expect(typeof hits[0].score).toBe('number');
  });

  it('空索引 search 应返回空数组', async () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    const hits = await engine.search('anything at all', 10);
    expect(hits).toEqual([]);
  });

  it('delete 后应检索不到该文档', async () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    await engine.add('d1', 'unique zebra content', {});
    expect((await engine.search('zebra', 10)).length).toBe(1);

    engine.delete('d1');
    expect(await engine.search('zebra', 10)).toEqual([]);
  });

  it('clear 应清空所有文档', async () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    await engine.add('d1', 'beta keyword here', {});
    await engine.add('d2', 'gamma keyword here', {});

    await engine.clear();
    expect(await engine.search('beta', 10)).toEqual([]);
    expect(await engine.search('gamma', 10)).toEqual([]);
  });

  it('批量 add（skipCommit）后统一 commit 应全部可见', async () => {
    const { TantivyBM25Engine } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    await engine.add('d1', 'first batched doc', {}, true);
    await engine.add('d2', 'second batched doc', {}, true);
    // skipCommit 期间尚未落盘，检索可能不可见
    await engine.commit();

    const hits = await engine.search('batched doc', 10);
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.id).sort()).toEqual(['d1', 'd2']);
  });

  it('commit 后索引应落盘产生持久化产物', async () => {
    // 注意：Tantivy 对同一目录同进程仅允许一个 IndexWriter（文件锁互斥），
    // 故无法在 jest 同进程内用第二个适配器实例重开同一目录（会 LockBusy）。
    // 跨进程重开（导入进程退出 → 检索进程重开）已由 S1.7b spike 与 S2.4 实跑覆盖。
    // 此处验证 commit 确实将数据写入磁盘目录（绕开 V8 单字符串上限的核心价值）。
    const { TantivyBM25Engine, indexDir } = loadEngine();
    const engine = new TantivyBM25Engine();
    await engine.init();
    await engine.add('d1', 'persistent delta content', { v: 1 });
    await engine.commit();

    expect(fs.existsSync(indexDir)).toBe(true);
    const entries = fs.readdirSync(indexDir);
    expect(entries.length).toBeGreaterThan(0);
  });
});
