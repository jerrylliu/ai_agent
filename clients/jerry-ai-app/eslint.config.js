// @ts-check
import eslint from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist', 'src-tauri', 'eslint.config.js'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.vitest,
      },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      // React 头号 bug 源：Hook 依赖数组写错/条件调用 Hook
      ...reactHooks.configs['recommended-latest'].rules,
      // HMR 边界：组件文件混导出非组件值会导致 Fast Refresh 失效
      'react-refresh/only-export-components': 'warn',
      // ==================== 与服务端保持一致的放宽项 ====================
      '@typescript-eslint/no-explicit-any': 'off',
      // 存量代码 any/断言遍地，unsafe 系列按服务端口径处理：
      // 开启即 250+ error，存量改造单独立项，不阻塞 lint 体系落地
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-floating-promises': 'warn',
      // 存量迁移项：降为 warn 保留可见性，不阻塞（改造后应逐条升回 error）
      '@typescript-eslint/no-misused-promises': 'warn',
      '@typescript-eslint/no-unnecessary-type-assertion': 'warn',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/await-thenable': 'warn',
      // react-hooks v7 编译器级新规则（immutability/refs/set-state-in-effect 等），
      // 存量代码一次性报 ~60 处，先降为 warn，随重构逐条消化
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/refs': 'warn',
      'react-hooks/preserve-manual-memoization': 'warn',
      // 空 catch 是既有容错风格（失败即走降级路径），只拦空 try
      'no-empty': ['error', { allowEmptyCatch: true }],
      // `_` 前缀 = 有意不使用的占位参数（测试 mock 回调等场景）
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
