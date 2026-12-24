import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

// Electron 45 = Chromium 156，编译目标对齐它，避免降级转译带来的额外体积
const ELECTRON_CHROME_TARGET = 'chrome156'

export default defineConfig(({ command }) => ({
  root: '.',
  // 生产环境走 file:// 加载 dist/index.html，必须用相对路径
  base: command === 'build' ? './' : '/',
  plugins: [vue()],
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
