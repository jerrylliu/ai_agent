/**
 * 分层架构门禁（机械化的分层约束检查）
 *
 * 背景：分层规则此前只写在 .trae/rules/nestjs-backend.md 里靠 code review 自觉遵守，
 * 本脚本把两条最容易破例的规则机械化，违规直接非零退出：
 *   规则 A：src/controllers/** 禁止触碰 TypeORM Repository
 *           （Controller 只做转发，数据访问必须下沉到 Service）
 *   规则 B：src/services/** 禁止出现 @Req() / @Res() 装饰器
 *           （Service 层不含 HTTP 概念，HTTP 对象只在 Controller 层出现）
 *
 * 运行：pnpm gate（或 node scripts/gate-layering.mjs）
 * 依赖：仅使用本工作区已安装的 typescript 包做 AST 解析，无新增依赖
 */

import ts from 'typescript';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

/** 递归收集目录下所有 .ts 文件（跳过 node_modules / dist / spec 测试文件） */
function collectTsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      collectTsFiles(full, out);
    } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** 遍历 AST 节点 */
function walk(node, cb) {
  cb(node);
  ts.forEachChild(node, (child) => walk(child, cb));
}

/** 检查单个文件，返回违规项数组 */
function checkFile(filePath) {
  const violations = [];
  const rel = relative(ROOT, filePath).split(sep).join('/');
  const source = ts.createSourceFile(
    filePath,
    readFileSync(filePath, 'utf-8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const isController = rel.startsWith('src/controllers/');
  const isService = rel.startsWith('src/services/');

  walk(source, (node) => {
    // 规则 A：Controller 禁止 import @nestjs/typeorm
    if (isController && ts.isImportDeclaration(node)) {
      const mod = node.moduleSpecifier.text;
      if (mod === '@nestjs/typeorm' || mod.startsWith('@nestjs/typeorm/')) {
        violations.push(
          `${rel}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} [规则A] Controller 禁止 import '${mod}'，数据访问必须下沉到 Service`,
        );
      }
    }
    // 规则 B：Service 禁止 @Req() / @Res() 装饰器
    if (isService && ts.isDecorator(node)) {
      const expr = node.expression;
      if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
        const name = expr.expression.text;
        if (name === 'Req' || name === 'Res') {
          violations.push(
            `${rel}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} [规则B] Service 禁止使用 @${name}()，HTTP 层对象不得进入 Service 层`,
          );
        }
      }
    }
  });
  return violations;
}

// ==================== 主流程 ====================

const srcDir = join(ROOT, 'src');
const files = collectTsFiles(srcDir);
const allViolations = files.flatMap(checkFile);

if (allViolations.length > 0) {
  console.error(`\n[分层门禁] 违规 ${allViolations.length} 处：\n`);
  for (const v of allViolations) console.error(`  ${v}`);
  console.error('\n分层规范见 .trae/rules/nestjs-backend.md 第 2 节');
  process.exit(1);
}
console.log(`[分层门禁] 通过（检查 ${files.length} 个文件，无违规）`);
