/**
 * ESM resolver + loader：
 * 1. 将 .js 导入和无扩展名导入解析到 .ts 源文件
 * 2. 为 .ts 文件注入 __dirname / __filename 垫片（CJS 兼容）
 *
 * 解决 Node.js --experimental-transform-types 不支持
 * TypeScript 的 "nodenext" 模块解析规则和 CJS 全局变量的问题。
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { dirname, resolve as pathResolve, sep as pathSep } from 'node:path';
import ts from 'typescript';

export async function resolve(specifier, context, nextResolve) {
  // CJS 互操作垫片：node-sql-parser 的命名导出无法被 cjs-module-lexer 静态检测，
  // 具名 import 会抛 SyntaxError（query-database.ts 等）。重定向到 createRequire
  // 包装的垫片模块（scripts/shims/node-sql-parser.mjs），仅影响脚本链路。
  if (specifier === 'node-sql-parser') {
    return nextResolve(new URL('./shims/node-sql-parser.mjs', import.meta.url).href, context);
  }

  // 只处理相对路径导入
  if (
    specifier.startsWith('./') ||
    specifier.startsWith('../')
  ) {
    const importerDir = dirname(fileURLToPath(context.parentURL));
    const targetPath = pathResolve(importerDir, specifier);

    // 情况 1：以 .js 结尾，且 .js 文件不存在但 .ts 存在
    if (specifier.endsWith('.js')) {
      const tsPath = targetPath.slice(0, -3) + '.ts';
      if (!existsSync(targetPath) && existsSync(tsPath)) {
        return nextResolve(pathToFileURL(tsPath).href, context);
      }
    }

    // 情况 2：无扩展名，尝试 .ts / .tsx / index.ts
    if (!specifier.endsWith('.js') && !specifier.endsWith('.ts') &&
        !specifier.endsWith('.mjs') && !specifier.endsWith('.cjs') &&
        !specifier.endsWith('.json')) {
      const tsPath = targetPath + '.ts';
      const tsxPath = targetPath + '.tsx';
      const indexPath = pathResolve(targetPath, 'index.ts');

      if (existsSync(tsPath)) {
        return nextResolve(pathToFileURL(tsPath).href, context);
      }
      if (existsSync(tsxPath)) {
        return nextResolve(pathToFileURL(tsxPath).href, context);
      }
      if (existsSync(indexPath)) {
        return nextResolve(pathToFileURL(indexPath).href, context);
      }
    }
  }

  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);

  // 为 .ts 文件注入 __dirname / __filename 垫片
  if (url.endsWith('.ts') && result.source) {
    const filePath = fileURLToPath(url);
    const fileDir = dirname(filePath);
    const source = result.source.toString();

    // 在文件开头注入 CJS 全局变量 + require 垫片
    // require：src 里存在模块顶层调用 require(...) 的文件（如 document-parser.ts），
    // 纯 ESM 加载下 require 未定义；统一注入 createRequire 包装，与 __dirname 同理
    const shim =
      `import { createRequire as __createRequire } from 'node:module';\n` +
      `const require = __createRequire(import.meta.url);\n` +
      `const __filename = ${JSON.stringify(filePath)};\n` +
      `const __dirname = ${JSON.stringify(fileDir)};\n`;

    // .ts 统一走 TypeScript 转译：Node --experimental-transform-types 不支持
    // 装饰器（tsconfig 是 experimentalDecorators legacy 语义），实体链脚本
    // （bench → prompt → doc-qa/kb-ops collector → entities）会在 import 期
    // 崩 `@Entity(...)` SyntaxError。transpileModule 与 tsc 构建同语义，且
    // tsconfig 已开 isolatedModules（无 const enum 等 isolated 不兼容构造），安全。
    // 实体文件必须关掉 emitDecoratorMetadata：design:type 元数据会在类字段处立即
    // 求值（typeof Document），ESM 循环依赖（document-version ↔ document）下
    // 报 "Cannot access 'Document' before initialization"——tsc 的 CJS 产物靠
    // require 缓存惰性绕开，ESM 直跑必炸。TypeORM 关系用惰性 () => Entity 声明，
    // 不读 design:type；脚本链路无 Nest DI 容器，元数据无消费方，关闭零影响。
    const isEntityFile = filePath.includes(`${pathSep}entities${pathSep}`);
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
        experimentalDecorators: true,
        emitDecoratorMetadata: !isEntityFile,
        esModuleInterop: true,
      },
      fileName: filePath,
    });
    return {
      ...result,
      source: shim + transpiled.outputText,
    };

    return {
      ...result,
      source: shim + source,
    };
  }

  return result;
}
