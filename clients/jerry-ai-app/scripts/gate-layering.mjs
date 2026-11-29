/**
 * 前端分层架构门禁（机械化的分层约束检查）
 *
 * 背景：lib/api.ts 是全项目唯一的 HTTP 出口（.trae/rules/react-frontend.md 第 4 节），
 * 此前"组件不得直接调用 fetch"只靠 review 自觉，本脚本把规则机械化，违规直接非零退出：
 *   规则 C：src/components/**、src/hooks/**、src/pages/**、src/contexts/**
 *           禁止直接调用全局 fetch（必须经由 src/lib/api.ts 封装）
 *
 * 豁免：*.test.ts / *.test.tsx（测试 Mock 自由）、src/lib/**（API 封装层本身）、
 *       src/test/**（测试 setup）
 *
 * 运行：pnpm gate（或 node scripts/gate-layering.mjs）
 * 依赖：仅使用本工作区已安装的 typescript 包做 AST 解析，无新增依赖
 */

import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

/** 递归收集目录下所有 ts/tsx 文件（跳过 node_modules / dist） */
function collectFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      collectFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function walk(node, cb) {
  cb(node);
  ts.forEachChild(node, (child) => walk(child, cb));
}

/** 受管目录：这些目录里的 fetch 调用一律违规 */
const GUARDED_DIRS = ['src/components/', 'src/hooks/', 'src/pages/', 'src/contexts/'];

function checkFile(filePath) {
  const violations = [];
  const rel = relative(ROOT, filePath).split(sep).join('/');

  // 豁免：测试文件与 lib 封装层本身
  if (/\.test\.(ts|tsx)$/.test(rel)) return violations;
  if (rel.startsWith('src/lib/') || rel.startsWith('src/test/')) return violations;
  if (!GUARDED_DIRS.some((d) => rel.startsWith(d))) return violations;

  const source = ts.createSourceFile(
    filePath,
    readFileSync(filePath, 'utf-8'),
    ts.ScriptTarget.Latest,
    true,
  );

  walk(source, (node) => {
    // 规则 C：禁直接调用 fetch（fetch(x) 形式；window.fetch 等属性访问不在此列）
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
      violations.push(
        `${rel}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} [规则C] 禁止直接调用 fetch()，HTTP 请求必须封装在 src/lib/api.ts`,
      );
    }
  });
  return violations;
}

// ==================== 主流程 ====================

const srcDir = join(ROOT, 'src');
const files = collectFiles(srcDir);
const allViolations = files.flatMap(checkFile);

if (allViolations.length > 0) {
  console.error(`\n[分层门禁] 违规 ${allViolations.length} 处：\n`);
  for (const v of allViolations) console.error(`  ${v}`);
  console.error('\n分层规范见 .trae/rules/react-frontend.md 第 4 节');
  process.exit(1);
}
console.log(`[分层门禁] 通过（检查 ${files.length} 个文件，无违规）`);
