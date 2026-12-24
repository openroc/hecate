'use strict'
//
// P2P 连接诊断：打印本机 DHT 通告的地址、swarm 状态与连接错误详情。
//
//   node scripts/p2p-diag.js --room r1 --bootstrap 192.168.3.52:49737 --duration 20000
//

const Hyperswarm = require('hyperswarm')
const HyperDHT = require('hyperdht')
const Holepuncher = require('hyperdht/lib/holepuncher')
const crypto = require('crypto')

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

const roomId = arg('room', 'diag')
const duration = Number.parseInt(arg('duration', '20000'), 10)
const bootstrap = arg('bootstrap', '')
  .split(',')
  .filter(Boolean)
  .map((s) => {
    const i = s.lastIndexOf(':')
    return { host: i > 0 ? s.slice(0, i) : s, port: i > 0 ? Number.parseInt(s.slice(i + 1), 10) : 49737 }
  })

function dump(tag, dht, swarm) {
  let sockAddr = null
  try {
    sockAddr = dht.io.serverSocket.address()
  } catch {}
  let remote = null
  try {
    remote = dht.remoteAddress()
  } catch {}
  let localAddrs = null
  try {
    localAddrs = Holepuncher.localAddresses(dht.io.serverSocket)
  } catch {}
  console.log(`[diag ${tag}]`)
  console.log('  io.serverSocket      :', JSON.stringify(sockAddr))
  console.log('  dht.remoteAddress()  :', JSON.stringify(remote))
  console.log('  localAddresses       :', JSON.stringify(localAddrs))
  console.log('  dht.listening        :', dht.listening)
  console.log('  swarm.peers          :', swarm.peers.size)
  console.log('  swarm.connections    :', swarm.connections.size)
  console.log('  swarm.stats          :', JSON.stringify(swarm.stats))
}

async function main() {
  const dht = new HyperDHT(bootstrap.length ? { bootstrap } : {})
  const swarm = new Hyperswarm({ dht })
  const topic = crypto.createHash('sha256').update(roomId).digest()

  swarm.on('peer-add', (peer) => {
    console.log('[diag] peer-add', peer && peer.id ? peer.id.toString('hex').slice(0, 12) : '?')
  })
  swarm.on('connection', (conn, peerInfo) => {
    console.log('[diag] connection open', peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 12) : '?')
  })
  swarm.on('update', () => {
    // 打印 swarm 认为的连接目标
    for (const peerInfo of swarm.peers.values()) {
      if (!peerInfo.client) continue
      console.log('[diag] update peer', peerInfo.id.toString('hex').slice(0, 12), 'attempts=', peerInfo.attempts)
    }
  })

  await swarm.join(topic)
  dump('after join', dht, swarm)

  await new Promise((r) => setTimeout(r, 4000))
  dump('after 4s', dht, swarm)

  // 主动连接时，把 dht.connect 包装一层，打印尝试的目标地址
  const origConnect = dht.connect.bind(dht)
  dht.connect = (pk, opts) => {
    const conn = origConnect(pk, opts)
    conn.on('error', (err) => {
      console.log('[diag] connect error:', err && err.code, err && err.message)
    })
    return conn
  }

  await new Promise((r) => setTimeout(r, duration))
  dump('end', dht, swarm)
  await swarm.destroy()
  await dht.destroy()
  process.exit(0)
}

main().catch((e) => {
  console.error('[diag] 失败', e)
  process.exit(1)
})
