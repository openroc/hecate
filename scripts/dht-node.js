'use strict'
//
// 自建 DHT 引导节点（hyperdht）。
//
// 为什么需要：公共 DHT（bootstrap.hyperdht.io）在部分网络里解析不了，
// 局域网内跑一个自己的引导节点即可让两端互相发现。
//
// 用法：
//   node scripts/dht-node.js --host 192.168.3.59 --port 49737
//

const HyperDHT = require('hyperdht')

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

async function main() {
  const host = arg('host', '127.0.0.1')
  const port = Number.parseInt(arg('port', '49737'), 10)

  const dht = HyperDHT.bootstrapper(port, host)
  // dht-rpc 的 IO 默认懒绑定套接字，这里显式 bind，否则节点不会真正监听 UDP
  await dht.io.bind()
  await dht.resume()

  const addr = dht.address()
  console.log(`[dht] bootstrap node up on ${addr ? addr.address + ':' + addr.port : '(未监听)'} (host=${host})`)
  console.log('[dht] 让对端使用：HECATE_DHT_BOOTSTRAP=' + `${host}:${addr ? addr.port : port}`)

  const shutdown = async () => {
    console.log('\n[dht] bye')
    try { await dht.destroy() } catch { /* ignore */ }
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('[dht] 启动失败:', err.message)
  process.exit(1)
})
