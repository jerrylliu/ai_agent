/**
 * 清理 bench 库中所有章节摘要节点并重建 BM25（临时脚本，一次性使用后删除）。
 *
 * 场景：全量 A/B 的基线组需要无章节摘要的干净库；
 *       rebuild-erb-summaries 的幂等清理是按文档逐一进行的，
 *       全量清理需要独立入口。
 *
 * 实现说明：
 * - ChromaDB 直连 ChromaClient，遍历所有 knowledge_base_* 集合，
 *   用 where 条件原生删除（避免集合名指纹解析不一致导致删错集合）；
 * - BM25 分页拉取 Chroma 全量文档后重建（绕开 Chroma SQLite
 *   "too many SQL variables" 上限，一次性 get 10k+ 文档会失败）。
 *
 * 运行前置（与 bench 相同的守卫变量）：
 *   CHROMA_URL=http://localhost:8001
 *   CHROMA_PERSIST_DIR=E:\ragbench\bm25
 *   BM25_ENGINE=tantivy
 *
 * 运行：node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/bench/clear-section-summaries.ts
 */
import 'dotenv/config.js';
import { ChromaClient } from 'chromadb';
import { config } from '../../src/fundamentals/config.js';
import {
  initializeBM25Index,
  clearBM25Index,
  addToBM25Index,
  saveBM25Index,
} from '../../src/fundamentals/vector-store/index.js';

const PAGE_SIZE = 500;

interface PageResult {
  ids: string[];
  documents: Array<string | null>;
  metadatas?: Array<Record<string, unknown> | null>;
}

async function main(): Promise<void> {
  // 守卫：只在 bench 隔离环境运行
  const chromaUrl = config.chromaUrl.replace(/\/+$/, '');
  if (chromaUrl.endsWith(':8000')) {
    console.error('🔴 CHROMA_URL 指向生产实例，拒绝运行');
    process.exit(1);
  }
  if (!config.chromaPersistDir) {
    console.error('🔴 CHROMA_PERSIST_DIR 未设置，拒绝运行');
    process.exit(1);
  }

  // chromadb 新版弃用 path 参数（静默忽略会默认连 8000 生产库），
  // 必须解析成 host/port 传入
  const parsed = new URL(chromaUrl);
  const client = new ChromaClient({
    host: parsed.hostname,
    port: Number(parsed.port) || 80,
  });
  const collections = (await client.listCollections()) as Array<{
    name?: string;
  }>;
  const targets = collections
    .map((c) => c.name ?? '')
    .filter((name) => name.startsWith('knowledge_base'));
  if (targets.length === 0) {
    console.error('未找到任何 knowledge_base_* 集合，请确认 CHROMA_URL 正确');
    process.exit(1);
  }

  // 1. ChromaDB：where 条件原生删除章节摘要
  let chromaDeleted = 0;
  for (const name of targets) {
    const col = await client.getCollection({ name });
    // 先统计（limit 1000 分页计数，直到取空）
    let count = 0;
    for (;;) {
      const page = (await col.get({
        where: { chunk_role: 'section_summary' },
        limit: PAGE_SIZE,
        offset: count,
        include: [],
      })) as unknown as PageResult;
      if (page.ids.length === 0) break;
      count += page.ids.length;
      if (count > 1_000_000) break; // 防御性上限
    }
    if (count === 0) {
      console.log(`[${name}] 无章节摘要残留`);
      continue;
    }
    await col.delete({ where: { chunk_role: 'section_summary' } });
    // 删除后核验：确保真的删干净了（where 删除是服务端操作，必须回读确认）
    const verify = (await col.get({
      where: { chunk_role: 'section_summary' },
      limit: 10,
      include: [],
    })) as unknown as PageResult;
    if (verify.ids.length > 0) {
      console.error(`🔴 [${name}] 删除后仍有 ${verify.ids.length} 条残留，中止`);
      process.exit(1);
    }
    chromaDeleted += count;
    console.log(`[${name}] 已删除 ${count} 条章节摘要（核验通过）`);
  }

  // 2. BM25：分页拉取 Chroma 全量文档重建（只加 active/无 versionStatus）
  console.log('开始分页拉取 Chroma 文档并重建 BM25 索引…');
  await initializeBM25Index();
  await clearBM25Index();

  let added = 0;
  for (const name of targets) {
    const col = await client.getCollection({ name });
    let offset = 0;
    for (;;) {
      const page = (await col.get({
        limit: PAGE_SIZE,
        offset,
        include: ['documents', 'metadatas'],
      })) as unknown as PageResult;
      if (page.ids.length === 0) break;
      for (let i = 0; i < page.ids.length; i++) {
        const content = page.documents[i] ?? '';
        const meta = (page.metadatas?.[i] as Record<string, unknown>) ?? {};
        const vs = meta.versionStatus as string | undefined;
        if (vs && vs !== 'active') continue; // archived 不进 BM25，与生产口径一致
        await addToBM25Index(`doc_${added}`, content, meta, true);
        added++;
      }
      offset += page.ids.length;
      if (offset % 5000 === 0) {
        console.log(`  已处理 ${offset} 条…`);
      }
      if (offset > 1_000_000) break; // 防御性上限
    }
  }
  await saveBM25Index();

  console.log(
    `清理完成: ChromaDB 删除 ${chromaDeleted} 条章节摘要, BM25 重建 ${added} 条`,
  );
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
