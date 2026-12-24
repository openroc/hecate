const js = require('@eslint/js')
const pluginVue = require('eslint-plugin-vue')
const globals = require('globals')

module.exports = [
  {
    ignores: [
      'dist/**',
      'dist_electron/**',
      'node_modules/**',
      '.smoke/**',
      '.history/**',
      // 2022 原型的试验脚本（含一份压缩过的 flv.js），旧构建链本来就没纳入 lint
      'test/**',
      // 2022 原型遗留的 flv.js UMD bundle，未被引用也不再纳入构建
      'src/renderer/assets/flv.js',
    ],
  },
  js.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.{js,mjs,vue}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // 主进程 / 构建脚本是 CommonJS
    files: ['src/main/**/*.js', 'scripts/**/*.js', 'eslint.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
]
