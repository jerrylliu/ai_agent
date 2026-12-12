/**
 * 文档入库质检 CLI（方案第⑦项，临时交付脚本保留为长期运维工具）
 *
 * 用途：批量质检历史文档（聊天入口单篇 / 发布 hook 自动触发之外的三号入口）。
 *
 * 用法（servers/jerry-llm-server 下）：
 *   质检指定文档：node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/doc-qa-batch.ts --ids 123,456
 *   质检最近 N 篇：node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/doc-qa-batch.ts --limit 10
 *
 * 产物：E:\ragbench\doc-qa\<时间戳>\qa-report-<docId>.md（逐篇）+ summary.json
 * 成本：每篇 ≈1 次 advisor LLM 调用（≈¥0.01），规则检查零成本
 */

import dotenv from 'dotenv';
dotenv.config();

process.env.SUPERVISOR_ENABLED = 'false';

interface CliArgs {
  ids: number[];
  limit: number;
}

function parseArgs(): CliArgs {
  const argv = process.argv.slice(2);
  let ids: number[] = [];
  let limit = 10;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ids' && argv[i + 1]) {
      ids = argv[i + 1]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      i += 1;
    } else if (argv[i] === '--limit' && argv[i + 1]) {
      limit = Math.max(1, Math.min(50, Number(argv[i + 1]) || 10));
      i += 1;
    }
  }
  return { ids, limit };
}

async function main(): Promise<void> {
  const { runDocQaAgent } = await import('../src/fundamentals/doc-qa/index.js');
  const { listDocIdsForQa } = await import('../src/fundamentals/doc-qa/index.js');
  const { switchModel, getDeepseekApiKey } = await import(
    '../src/fundamentals/model-provider.js'
  );
  const fs = await import('fs');
  const path = await import('path');

  const args = parseArgs();
  const docIds = args.ids.length > 0 ? args.ids : await listDocIdsForQa(args.limit);
  if (docIds.length === 0) {
    console.error('[doc-qa] 没有待质检文档（--ids 或 --limit 指定）');
    process.exit(1);
  }

  if (!getDeepseekApiKey()) {
    console.error('[doc-qa] 缺少 DEEPSEEK_API_KEY（advisor 修复建议需要）');
    process.exit(1);
  }
  switchModel('deepseek:deepseek-v4-flash');

  const outDir = path.join('E:', 'ragbench', 'doc-qa', `batch_${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`[doc-qa] 开始批量质检 ${docIds.length} 篇 → ${outDir}`);
  const summary: Array<{
    documentId: number;
    score: number;
    verdict: string;
    critical: number;
    warning: number;
    info: number;
    reportPath: string;
  }> = [];

  for (const docId of docIds) {
    try {
      const result = await runDocQaAgent({
        documentId: docId,
        trigger: 'cli_batch',
        userId: 'cli',
      });
      const report = String(result.content);

      // 从报告中提取评分与判定（报告首行格式固定：**评分 X/100 · 判定**）
      const scoreMatch = report.match(/评分 (\d+)\/100 · (.+?)\*\*/);
      const critMatch = report.match(/critical×(\d+) \/ warning×(\d+) \/ info×(\d+)/);
      const item = {
        documentId: docId,
        score: scoreMatch ? Number(scoreMatch[1]) : -1,
        verdict: scoreMatch ? scoreMatch[2].trim() : 'unknown',
        critical: critMatch ? Number(critMatch[1]) : -1,
        warning: critMatch ? Number(critMatch[2]) : -1,
        info: critMatch ? Number(critMatch[3]) : -1,
        reportPath: path.join(outDir, `qa-report-${docId}.md`),
      };
      fs.writeFileSync(item.reportPath, report, 'utf-8');
      summary.push(item);
      console.log(
        `[doc-qa] #${docId} → ${item.score}/100（${item.verdict}，⛔${item.critical} ⚠️${item.warning} ℹ️${item.info}）`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[doc-qa] #${docId} 质检失败: ${msg}`);
      summary.push({
        documentId: docId,
        score: -1,
        verdict: `failed: ${msg.slice(0, 80)}`,
        critical: -1,
        warning: -1,
        info: -1,
        reportPath: '',
      });
    }
  }

  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), total: summary.length, items: summary }, null, 2),
    'utf-8',
  );
  console.log(`[doc-qa] 批量完成：${summary.length} 篇，汇总 ${path.join(outDir, 'summary.json')}`);
  process.exit(0);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[doc-qa] 批量质检失败:', msg);
  process.exit(1);
});
