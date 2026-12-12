/**
 * 知识库运维巡检 CLI（方案第⑧项，临时交付脚本保留为长期运维工具）
 *
 * 用途：命令行跑知识库六维巡检（聊天入口之外的第二入口）。
 *       默认只报告；--fix 才执行白名单自动修复（同步重试/孤块清理/缺失重建）。
 *
 * 用法（servers/jerry-llm-server 下，先 ppm build 再从 dist 跑——依赖 TypeORM 实体链）：
 *   巡检只报告：node dist/scripts/kb-ops-batch.js
 *   巡检并修复：node dist/scripts/kb-ops-batch.js --fix
 *
 * 产物：E:\ragbench\kb-ops\report-<时间戳>.md + summary.json
 * 成本：巡检主链路零 LLM；发现项非空时 reporter ≈¥0.01 总结一次
 */

import dotenv from 'dotenv';
dotenv.config();

process.env.SUPERVISOR_ENABLED = 'false';

// 静态 import：typeorm-data-source 动态 import 的 default 导出类型解析有问题（已知坑）
import AppDataSource from '../src/typeorm-data-source.js';

async function main(): Promise<void> {
  const { runKbOpsAgent, setKbOpsDataSource } = await import(
    '../src/fundamentals/kb-ops/index.js'
  );
  const { switchModel, getDeepseekApiKey } = await import(
    '../src/fundamentals/model-provider.js'
  );
  const fs = await import('fs');
  const path = await import('path');

  const autoFix = process.argv.includes('--fix');
  if (!getDeepseekApiKey()) {
    console.error('[kb-ops] 缺少 DEEPSEEK_API_KEY（reporter 总结需要；巡检本身零 LLM）');
    process.exit(1);
  }
  switchModel('deepseek:deepseek-v4-flash');

  // CLI 独立 DataSource；不注入 fixer 服务（syncSource/enqueueFullReindex 依赖
  // Nest DI 容器，手工构造不现实）——CLI --fix 实际只支持孤儿清理
  // （纯 vector-store 层，无需服务注入），sync_retry/reindex_missing 会以
  // "修复服务未注入"失败结果呈现在报告里，提示去聊天入口执行
  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }
  setKbOpsDataSource(AppDataSource);
  if (autoFix) {
    console.log('[kb-ops] --fix 模式：仅孤儿清理可自动执行（同步重试/分块重建需在聊天入口或服务进程内执行）');
  }

  const result = await runKbOpsAgent({
    autoFix,
    trigger: autoFix ? 'cli_fix' : 'cli_report',
    userId: 'cli',
  });
  const report = String(result.content);

  const outDir = path.join('E:', 'ragbench', 'kb-ops');
  fs.mkdirSync(outDir, { recursive: true });
  const reportPath = path.join(outDir, `report-${Date.now()}.md`);
  fs.writeFileSync(reportPath, report, 'utf-8');

  const verdictMatch = report.match(/判定 (.+?)\*\*/);
  const findingMatch = report.match(/判定完成（(\d+) 项发现）/);
  console.log(`[kb-ops] 巡检完成（${autoFix ? '已执行白名单修复' : '只报告'}）`);
  console.log(`[kb-ops] 发现 ${findingMatch ? findingMatch[1] : '?'} 项，判定 ${verdictMatch ? verdictMatch[1] : '?'}`);
  console.log(`[kb-ops] 报告已写入 ${reportPath}`);
  process.exit(0);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[kb-ops] 巡检失败:', msg);
  process.exit(1);
});
