// @ts-check
import eslint from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      // ==================== lint:check 落地的存量放宽项 ====================
      // 存量代码 any 使用广泛，unsafe 系列一次性报 ~4600 error，
      // 存量改造单独立项，先关闭，随重构逐条恢复
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      // 低价值/存量噪音：降为 warn 保留可见性，不阻塞 lint:check
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unused-vars': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      '@typescript-eslint/no-base-to-string': 'warn',
      '@typescript-eslint/restrict-template-expressions': 'warn',
      // 注意：此规则不能降为 warn——eslint --fix 会自动删除"看起来多余"的
      // 断言，而部分断言实际参与了 TS 5.5 的类型窄化，删除会导致编译失败
      //（曾导致 multimodal-output.ts extractPieItems 构建失败）
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-redundant-type-constituents': 'warn',
      'no-control-regex': 'warn',
      // 空 catch 是既有容错风格（失败即走降级路径），只拦空 try
      'no-empty': ['error', { allowEmptyCatch: true }],
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
  {
    // 测试中断言 mock 方法引用（expect(xxx.method).toHaveBeenCalled...）是 Jest
    // 惯用法，方法未被 this 绑定不影响断言结果
    files: ['**/*.spec.ts'],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
    },
  },
);
