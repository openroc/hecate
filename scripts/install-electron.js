/**
 * Electron 二进制不会随 npm install 自动下载（npm 会跳过 postinstall 里的下载脚本），
 * 这里补一次下载。默认走 npmmirror 镜像，可用 ELECTRON_MIRROR 覆盖。
 */
const path = require('path')

if (!process.env.ELECTRON_MIRROR) {
  process.env.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
}

const installScript = path.join(__dirname, '..', 'node_modules', 'electron', 'install.js')

try {
  require(installScript)
} catch (err) {
  console.warn('[install-electron] Electron 二进制下载失败，可稍后手动执行：')
  console.warn(`  $ node node_modules\\electron\\install.js`)
  console.warn(`  原因：${err.message}`)
}
