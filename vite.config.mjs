import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import fs from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

// Electron 45 = Chromium 156，编译目标对齐它，避免降级转译带来的额外体积
const ELECTRON_CHROME_TARGET = 'chrome156'

// 主题核心脚本（唯一一份主题解析实现）
const THEME_CORE_FILE = fileURLToPath(new URL('./src/renderer/lib/theme-core.js', import.meta.url))

/**
 * 把 src/renderer/lib/theme-core.js 原样内联进 index.html。
 *
 * 为什么要有这个插件：主题要在首帧之前生效（否则深色用户会看到一帧白底），
 * 而首帧之前能跑的只有 <head> 里的同步脚本。渲染层的 theme.js 也需要同一份解析逻辑，
 * 所以核心写成经典脚本（不用 import/export），内联时**不做任何字符串改写**——
 * 改写就等于又有了第二份实现。
 */
function hecateThemeCore() {
  return {
    name: 'hecate-theme-core',
    enforce: 'pre',
    transformIndexHtml(html) {
      const src = fs.readFileSync(THEME_CORE_FILE, 'utf8')
      const marker = '<!--hecate:theme-core-->'
      if (!html.includes(marker)) {
        throw new Error('index.html 里缺少主题核心注入点 ' + marker)
      }
      if (src.includes('</script')) {
        throw new Error('theme-core.js 里出现了 </script>，不能原样内联')
      }
      return html.replace(marker, '<script>\n' + src + '\n</script>')
    }
  }
}

export default defineConfig(({ command }) => ({
  root: '.',
  // 生产环境走 file:// 加载 dist/index.html，必须用相对路径
  base: command === 'build' ? './' : '/',
  plugins: [hecateThemeCore(), vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: ELECTRON_CHROME_TARGET,
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
}))
