/**
 * 等待 Vite dev server 就绪后拉起 Electron。
 *
 * 用法：node scripts/dev-electron.js
 * 依赖环境变量 VITE_DEV_SERVER_URL（默认 http://127.0.0.1:5173）。
 */
const { spawn } = require('child_process')
const path = require('path')
const http = require('http')

const APP_ROOT = path.join(__dirname, '..')
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5173'

function waitForServer(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume()
        resolve()
      })
      req.on('error', () => {
        if (Date.now() > deadline) {
          reject(new Error(`dev server not ready: ${url}`))
          return
        }
        setTimeout(attempt, 500)
      })
      req.setTimeout(2000, () => req.destroy())
    }
    attempt()
  })
}

async function main() {
  await waitForServer(DEV_SERVER_URL)

  const electronBinary = require('electron')
  const child = spawn(electronBinary, [APP_ROOT], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'development',
      VITE_DEV_SERVER_URL: DEV_SERVER_URL,
    },
  })

  child.on('close', (code) => process.exit(code === null ? 1 : code))
}

main().catch((err) => {
  console.error('[dev-electron] 启动失败:', err.message)
  process.exit(1)
})
