/**
 * fundamentals/doc-qa/score.ts
 *
 * 【评分口径】确定性打分核心（方案第⑦项）——独立纯模块，无任何 IO 依赖。
 *
 * 抽成独立文件的动机：验收脚本 / 报告工具需要直接 import 评分逻辑做审计复算，
 * 而 graph.ts 会连带拉起 collector → TypeORM 实体链（装饰器在 Node 原生
 * transform-types 下无法加载），纯模块保证评分逻辑可脱离 DB 单独运行。
 *
 * 口径：100 起步，critical -15 / warning -5 / info -1，下限 0。
 * 同类缺陷聚合为一条 issue（如 8 个空块 = 1 条 empty_chunk），扣分按条计不按个计。
 */

import type { QaIssue, QaScore } from './state.js';

/** 确定性评分（导出供单测 / 验收脚本直接验证） */
export function scoreIssues(issues: QaIssue[]): QaScore {
  const counts = {
    critical: issues.filter((i) => i.severity === 'critical').length,
    warning: issues.filter((i) => i.severity === 'warning').length,
    info: issues.filter((i) => i.severity === 'info').length,
  };
  const raw = 100 - counts.critical * 15 - counts.warning * 5 - counts.info * 1;
  const score = Math.max(0, raw);
  const verdict: QaScore['verdict'] =
    counts.critical > 0 ? 'critical_need_fix' : counts.warning > 0 ? 'pass_with_warnings' : 'pass';
  return { score, verdict, counts };
}
