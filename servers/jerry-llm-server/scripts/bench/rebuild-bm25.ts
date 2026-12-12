/**
 * scripts/bench/rebuild-bm25.ts
 *
 * 从指定 Chroma 实例分页拉取全量文档，重建 BM25 索引并落盘。
 *
 * 背景（2026-12-04）：vector-store.spec.ts 曾未隔离 PERSIST_DIR，
 * beforeEach 的 clearBM25Index() 清空了生产 chromadb_data/bm25_index.json。
 * 本脚本用于从 Chroma 真相源恢复 BM25 磁盘索引（对 8000/8001 通用）。
 *
 * 用法：
 *   # 重建生产库 BM25（默认 minisearch + chromadb_data）
 *   node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/bench/rebuild-bm25.ts --url http://localhost:8000
 *   # 重建 bench 库 BM25（需 bench 环境变量：CHROMA_PERSIST_DIR/BM25_ENGINE）
 *   $env:CHROMA_URL='http://localhost:8001'; $env:CHROMA_PERSIST_DIR='E:\ragbench\bm25'; $env:BM25_ENGINE='tantivy'
 *   node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/bench/rebuild-bm25.ts --url http://localhost:8001
 *
 * 关键实现（与 clear-section-summaries.ts 同款已验证逻辑）：
 *   - ChromaClient 用 {host, port}（新版 SDK 的 path 参数被静默忽略，默认连 8000）；
 *   - collection.get() 全量拉取超 SQLite 变量上限，必须分页（limit 500 + offset）；
 *   - 先 clearBM25Index() 删盘再逐条 addToBM25Index(skipSave=true)，最后统一 saveBM25Index()。
 */

import 'dotenv/config';
import { ChromaClient } from 'chromadb';
import { logger } from '../../src/fundamentals/logger.js';
import {
  clearBM25Index,
  addToBM25Index,
  saveBM25Index,
} from '../../src/fundamentals/vector-store/bm25-index.js';

const PAGE_SIZE = 500;

function parseArgs(): { url: string } {
  const argv = process.argv.slice(2);
  let url = 'http://localhost:8000';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url') url = argv[++i];
  }
  return { url };
}

async function main(): Promise<void> {
  const { url } = parseArgs();
  const parsed = new URL(url);
  const client = new ChromaClient({
    host: parsed.hostname,
    port: Number(parsed.port) || 80,
  });

  // 集合名是 knowledge_base_* 前缀（可能有多个，全部纳入索引）
  const collections = (await client.listCollections()) as Array<{
    name?: string;
  }>;
  const targets = collections.map((c) => c.name ?? '').filter((name) => name.startsWith('knowledge_base'));
  if (targets.length === 0) {
    throw new Error(`未找到任何 knowledge_base_* 集合（url=${url}）`);
  }

  // 先统计总量
  let total = 0;
  const colHandles: Array<{ name: string; col: any }> = [];
  for (const name of targets) {
    const col = await client.getCollection({ name });
    // count() 返回 Promise，必须 await（否则拿到 Promise 对象当数字用，循环不执行）
    const count = await (col as any)?.count?.();
    colHandles.push({ name, col });
    total += count;
  }
  logger.info('开始重建 BM25 索引', {
    module: 'RebuildBm25',
    url,
    collections: targets.join(','),
    persistDir: process.env.CHROMA_PERSIST_DIR ?? '(默认 chromadb_data)',
    engine: process.env.BM25_ENGINE ?? 'minisearch(默认)',
    total,
  });

  // 1. 先删盘（防止重建中途崩溃留下半旧索引）
  await clearBM25Index();

  // 2. 分页拉全量（limit 500 + offset；一次性 get 超 SQLite 变量上限会报 too many SQL variables）
  let added = 0;
  for (const { name, col } of colHandles) {
    let offset = 0;
    const colCount = await (col as any)?.count?.();
    while (offset < colCount) {
      const batch = await col.get({
        limit: PAGE_SIZE,
        offset,
        include: ['documents', 'metadatas'] as any,
      });
      const docs: string[] = (batch as any).documents ?? [];
      const metas: any[] = (batch as any).metadatas ?? [];
      const ids: string[] = (batch as any).ids ?? [];
      for (let i = 0; i < docs.length; i++) {
        if (!docs[i]) continue;
        // skipSave=true：批量阶段不落盘，全量完成后统一 save（一次原子写）
        await addToBM25Index(ids[i], docs[i], metas[i] ?? {}, true);
        added++;
      }
      offset += PAGE_SIZE;
      logger.info('BM25 重建进度', {
        module: 'RebuildBm25',
        collection: name,
        added,
        colOffset: offset,
        colCount,
      });
    }
  }

  // 3. 统一落盘
  await saveBM25Index();
  logger.info('BM25 索引重建完成', { module: 'RebuildBm25', added, total });
  console.log(`BM25 重建完成: ${added}/${total} 条已索引`);
  // 不调用 closeLogger：winsock 句柄关闭竞态会导致 win/async.c assertion 崩溃（exit -1073740791）
  process.exit(0);
}

main().catch(async (err) => {
  logger.error('BM25 重建失败', {
    module: 'RebuildBm25',
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
