/**
 * 定位 bench 库中降级摘要（summary_by_llm=false）所属文档（评测定向重试配套）。
 *
 * 背景：摘要生成 LLM 8s 超时会降级为抽取式兜底（doc-summary.ts / doc-tree.ts），
 * 兜底摘要作为检索入口的增益弱于 LLM 摘要，会稀释 A/B 实验组效应。
 * 配套改造：摘要 chunk metadata 新增 summary_by_llm 标记（true=LLM 生成）。
 *
 * 本脚本：
 * 1. 按元数据 where 条件统计 summary / section_summary 总块数与降级块数（降级率）；
 * 2. 捞出降级块所属 documentId 去重集合，写入输出文件（每行一个），
 *    喂给 rebuild-erb-summaries --doc-ids 做定向幂等重生成；
 * 3. 无 summary_by_llm 字段的块视为「旧数据不计入降级」，只计入总数。
 *
 * 运行前置（与 bench 相同守卫）：
 *   CHROMA_URL=http://localhost:8001
 *   CHROMA_PERSIST_DIR=E:\ragbench\bm25
 *
 * 用法：
 *   node --import ./scripts/ts-loader.mjs --experimental-transform-types \
 *     scripts/bench/list-fallback-summaries.ts E:/ragbench/ab/fallback-docs.txt
 */
import 'dotenv/config.js';
import * as fs from 'fs';
import { ChromaClient } from 'chromadb';
import { config } from '../../src/fundamentals/config.js';

const PAGE_SIZE = 500;

interface PageResult {
  ids: string[];
  metadatas?: Array<Record<string, unknown> | null>;
}

async function main(): Promise<void> {
  const outPath = process.argv[2];
  if (!outPath) {
    console.error('用法: list-fallback-summaries.ts <输出文件路径>');
    process.exit(1);
  }

  // 守卫：只在 bench 隔离环境运行（红线 #3）
  const chromaUrl = config.chromaUrl.replace(/\/+$/, '');
  if (chromaUrl.endsWith(':8000')) {
    console.error('🔴 CHROMA_URL 指向生产实例，拒绝运行');
    process.exit(1);
  }
  if (!config.chromaPersistDir) {
    console.error('🔴 CHROMA_PERSIST_DIR 未设置，拒绝运行');
    process.exit(1);
  }

  // chromadb 新版必须解析成 host/port（path 参数被静默忽略，默认连 8000）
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

  let totalSummaryChunks = 0;
  let fallbackChunks = 0;
  const fallbackDocIds = new Set<string>();

  for (const name of targets) {
    const col = await client.getCollection({ name });

    // 1. 总块数（summary + section_summary；分页计数绕开 SQL variables 上限）
    for (;;) {
      const page = (await col.get({
        where: { chunk_role: { $in: ['summary', 'section_summary'] } },
        limit: PAGE_SIZE,
        offset: totalSummaryChunks,
        include: [],
      })) as unknown as PageResult;
      if (page.ids.length === 0) break;
      totalSummaryChunks += page.ids.length;
      if (totalSummaryChunks > 1_000_000) break; // 防御性上限
    }

    // 2. 降级块：分页拉 metadata，收集 documentId
    let fetched = 0;
    for (;;) {
      const page = (await col.get({
        where: { summary_by_llm: { $eq: false } },
        limit: PAGE_SIZE,
        offset: fetched,
        include: ['metadatas'],
      })) as unknown as PageResult;
      if (page.ids.length === 0) break;
      fetched += page.ids.length;
      for (const meta of page.metadatas ?? []) {
        const documentId = meta?.documentId;
        if (typeof documentId === 'string') fallbackDocIds.add(documentId);
      }
      if (fetched > 1_000_000) break; // 防御性上限
    }
    fallbackChunks += fetched;
  }

  const rate =
    totalSummaryChunks > 0
      ? ((fallbackChunks / totalSummaryChunks) * 100).toFixed(1)
      : 'N/A';

  console.log('=== 降级摘要定位 ===');
  console.log(`summary/section_summary 总块数 : ${totalSummaryChunks}`);
  console.log(`降级块数（summary_by_llm=false）: ${fallbackChunks}`);
  console.log(`降级块率                        : ${rate}%`);
  console.log(`涉及文档数                      : ${fallbackDocIds.size}`);

  if (fallbackDocIds.size === 0) {
    console.log('无降级摘要，无需定向重试。');
    return;
  }

  fs.writeFileSync(outPath, [...fallbackDocIds].join('\n') + '\n', 'utf-8');
  console.log(`已写入文档清单: ${outPath}`);
}

main().catch((err: unknown) => {
  console.error('🔴 定位失败:', err);
  process.exit(1);
});
