/**
 * 文档入库质检 · 合成缺陷集验收脚本（方案第⑦项验收①）
 *
 * 思路：构造一批植入已知缺陷的合成 DocQaCollected（含干净对照），
 *       直接喂三个规则 checker（纯函数零 IO 零 LLM 费用），
 *       统计"预期缺陷检出率"与"干净篇误报率"。
 *
 * 用法（servers/jerry-llm-server 下）：
 *   node --import ./scripts/ts-loader.mjs --experimental-transform-types scripts/doc-qa-acceptance.ts
 *
 * 产物：E:\ragbench\doc-qa\acceptance-synthetic-<时间戳>.json
 */

import {
  runContentChecker,
  runMediaChecker,
  runStructureChecker,
} from '../src/fundamentals/doc-qa/checkers.js';
import type { DocQaCollected, QaIssue } from '../src/fundamentals/doc-qa/state.js';
// 只 import 纯函数链（checkers / score），不碰 graph.ts 的 TypeORM 依赖
import { scoreIssues } from '../src/fundamentals/doc-qa/score.js';

// ==================== 合成数据工具 ====================

/** 生成一段 ≥45 字符、互不重复的正常正文（单行超 40 字符，避开短行残留统计） */
function long(n: number): string {
  return (
    `这是第${n}号正常分块的正文内容，包含足够多的中文字符与完整语义，` +
    `长度超过四十个字符的阈值线，确保不会被任何粒度或短行规则误判为异常数据。`
  );
}

function images(overrides: Partial<DocQaCollected['imageStats']> = {}): DocQaCollected['imageStats'] {
  return {
    total: 0, processed: 0, failed: 0, pendingOrProcessing: 0,
    skipped: 0, noDescription: 0, fallbackLayer4: 0,
    ...overrides,
  };
}

function base(overrides: Partial<DocQaCollected> = {}): DocQaCollected {
  return {
    documentId: 0,
    title: 'synthetic',
    found: true,
    parsingStatus: 'success',
    declaredChunkCount: 1,
    actualChunkCount: 1,
    chromaReachable: true,
    chunkTexts: [long(0)],
    imageStats: images(),
    ...overrides,
  };
}

// ==================== 用例集 ====================

interface SynthCase {
  name: string;
  collected: DocQaCollected;
  /** 预期检出的缺陷 code（空数组 = 干净对照，任何检出都算误报） */
  expect: string[];
}

// 乱码样本：单块 72 字符含 20 个 U+FFFD（27.8% ≥ 20% → critical）
const garbledCriticalText =
  '这是一段被损坏的文本样本，'.repeat(4) + '\uFFFD'.repeat(20);
// 乱码样本：107 字符含 8 个 U+FFFD（7.5%，介于 5%~20% → warning）
const garbledWarnText = '正常文本内容样本。'.repeat(11) + '\uFFFD'.repeat(8);
// 混合篇乱码样本：100 字符含 60 个 U+FFFD（块内 60%，全篇加权 ≈28.6% ≥ 20% → critical）
const garbledMixedText = '样本文本'.repeat(5) + '\uFFFD'.repeat(60) + '尾部正文'.repeat(5);

const CASES: SynthCase[] = [
  // ---- 内容类 ----
  {
    name: 'C01 空块×2（含纯空白）',
    collected: base({
      declaredChunkCount: 4, actualChunkCount: 4,
      chunkTexts: [long(1), '', '   ', long(2)],
    }),
    expect: ['empty_chunk'],
  },
  {
    name: 'C02 重复块 3/5（长文本避免短行残留干扰）',
    collected: base({
      declaredChunkCount: 5, actualChunkCount: 5,
      chunkTexts: [long(3), long(3), long(3), long(4), long(5)],
    }),
    expect: ['duplicate_chunk'],
  },
  {
    name: 'C03 乱码 ≥20% → critical',
    collected: base({ chunkTexts: [garbledCriticalText] }),
    expect: ['garbled_text'],
  },
  {
    name: 'C04 乱码 5%~20% → warning',
    collected: base({ chunkTexts: [garbledWarnText] }),
    expect: ['garbled_text'],
  },
  {
    name: 'C05 页眉残留（同一短行出现在 5 块）',
    collected: base({
      declaredChunkCount: 5, actualChunkCount: 5,
      chunkTexts: Array.from({ length: 5 }, (_, i) => `第 3 页\n${long(6 + i)}`),
    }),
    expect: ['header_residue'],
  },
  // ---- 结构类 ----
  {
    name: 'C06 分块计数对账（声明 10 实际 4）',
    collected: base({
      declaredChunkCount: 10, actualChunkCount: 4,
      chunkTexts: [long(11), long(12), long(13), long(14)],
    }),
    expect: ['chunk_count_mismatch'],
  },
  {
    name: 'C07 块过小（10~29 字符，warning）',
    collected: base({
      declaredChunkCount: 4, actualChunkCount: 4,
      chunkTexts: ['这一块的内容比较短。', '这一块也很短一些。', '短块内容示例文本。', '另一个短内容块。'],
    }),
    expect: ['chunk_too_small'],
  },
  {
    name: 'C08 块过大（2/5 超 3000 字符 → warning）',
    collected: base({
      declaredChunkCount: 5, actualChunkCount: 5,
      chunkTexts: ['A'.repeat(3100), 'B'.repeat(3200), long(15), long(16), long(17)],
    }),
    expect: ['chunk_too_large'],
  },
  {
    name: 'C09 标题跳级 h1→h3',
    collected: base({
      declaredChunkCount: 3, actualChunkCount: 3,
      chunkTexts: [`# 一级标题\n${long(18)}`, `### 三级标题\n${long(19)}`, long(20)],
    }),
    expect: ['heading_level_break'],
  },
  // ---- 媒体类 ----
  {
    name: 'C10 图片管线未跑（声明 5 图无记录）→ critical',
    collected: base({ imageStats: images({ total: 5, noDescription: 5 }) }),
    expect: ['image_pipeline_not_run'],
  },
  {
    name: 'C11 图片失败 3/10（30% > 20%）→ critical',
    collected: base({ imageStats: images({ total: 10, processed: 7, failed: 3, noDescription: 3 }) }),
    expect: ['image_failed'],
  },
  {
    name: 'C12 图片失败 1/10 → warning',
    collected: base({ imageStats: images({ total: 10, processed: 9, failed: 1 }) }),
    expect: ['image_failed'],
  },
  {
    name: 'C13 图片卡在 pending/processing',
    collected: base({ imageStats: images({ total: 4, processed: 2, pendingOrProcessing: 2 }) }),
    expect: ['image_stuck'],
  },
  {
    name: 'C14 图片无描述',
    collected: base({ imageStats: images({ total: 6, processed: 6, noDescription: 2 }) }),
    expect: ['image_no_description'],
  },
  {
    name: 'C15 Layer 4 元数据兜底 → info',
    collected: base({ imageStats: images({ total: 4, processed: 4, fallbackLayer4: 2 }) }),
    expect: ['image_metadata_fallback'],
  },
  // ---- 混合缺陷 ----
  {
    name: 'C16 混合篇（空块 + 乱码 critical + 图片失败 critical）',
    collected: base({
      declaredChunkCount: 4, actualChunkCount: 4,
      chunkTexts: [long(21), '', garbledMixedText, long(22)],
      imageStats: images({ total: 10, processed: 7, failed: 3, noDescription: 3 }),
    }),
    expect: ['empty_chunk', 'garbled_text', 'image_failed'],
  },
  // ---- 干净对照 ----
  {
    name: 'C17 干净对照①（4 块正常 + 图片全处理）',
    collected: base({
      declaredChunkCount: 4, actualChunkCount: 4,
      chunkTexts: [long(23), long(24), long(25), long(26)],
      imageStats: images({ total: 3, processed: 3 }),
    }),
    expect: [],
  },
  {
    name: 'C18 干净对照②（单块无图）',
    collected: base(),
    expect: [],
  },
];

// ==================== 执行与统计 ====================

interface CaseResult {
  name: string;
  found: string[];
  missing: string[];
  extra: string[];
  pass: boolean;
  score: number;
  verdict: string;
}

function runCase(c: SynthCase): CaseResult {
  const issues: QaIssue[] = [
    ...runStructureChecker(c.collected),
    ...runContentChecker(c.collected),
    ...runMediaChecker(c.collected),
  ];
  const found = [...new Set(issues.map((i) => i.code))];
  const missing = c.expect.filter((e) => !found.includes(e));
  const extra = found.filter((f) => !c.expect.includes(f));
  const score = scoreIssues(issues);
  return {
    name: c.name,
    found,
    missing,
    extra,
    pass: missing.length === 0 && (c.expect.length > 0 || found.length === 0),
    score: score.score,
    verdict: score.verdict,
  };
}

async function main(): Promise<void> {
  const results = CASES.map(runCase);
  const expectedTotal = CASES.reduce((s, c) => s + c.expect.length, 0);
  const detectedTotal = CASES.reduce(
    (s, c, i) => s + (c.expect.length - results[i].missing.length),
    0,
  );
  const defectiveCount = CASES.filter((c) => c.expect.length > 0).length;
  const cleanCount = CASES.length - defectiveCount;
  const falsePositives = CASES.filter((c, i) => c.expect.length === 0 && results[i].found.length > 0).length;
  const fpRate = cleanCount === 0 ? 0 : falsePositives / cleanCount;

  console.log('\n========== 合成缺陷集质检验收 ==========\n');
  for (const r of results) {
    const mark = r.pass ? '✅' : '❌';
    console.log(`${mark} ${r.name}`);
    console.log(`   检出: [${r.found.join(', ') || '无'}]  评分: ${r.score}/100（${r.verdict}）`);
    if (r.missing.length > 0) console.log(`   ❗漏检: [${r.missing.join(', ')}]`);
    if (r.extra.length > 0) console.log(`   ⚠️ 额外: [${r.extra.join(', ')}]`);
  }
  console.log('\n---------------- 汇总 ----------------');
  console.log(`预期缺陷检出率: ${detectedTotal}/${expectedTotal} = ${((detectedTotal / Math.max(expectedTotal, 1)) * 100).toFixed(1)}%`);
  console.log(`干净篇误报率:   ${falsePositives}/${cleanCount} = ${(fpRate * 100).toFixed(1)}%`);
  const allPass = detectedTotal === expectedTotal && falsePositives === 0;
  console.log(`验收判定: ${allPass ? '✅ 通过（检出率 100% 且零误报）' : '❌ 未达标'}`);

  const fs = await import('fs');
  const path = await import('path');
  const outPath = path.join('E:', 'ragbench', 'doc-qa', `acceptance-synthetic-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        detectRate: { detected: detectedTotal, expected: expectedTotal, rate: detectedTotal / Math.max(expectedTotal, 1) },
        falsePositive: { cases: falsePositives, total: cleanCount, rate: fpRate },
        verdict: allPass ? 'pass' : 'fail',
        cases: results,
      },
      null,
      2,
    ),
    'utf-8',
  );
  console.log(`\n产物已写入: ${outPath}`);
  process.exit(allPass ? 0 : 1);
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error('[doc-qa-acceptance] 执行失败:', msg);
  process.exit(1);
});
