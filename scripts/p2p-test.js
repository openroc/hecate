'use strict'
//
// 跨机 P2P 直播验证脚本（hyperswarm 底层，不依赖 Electron）。
//
// 发布端（主播机器）：
//   node scripts/p2p-test.js --role pub --room r1 --bootstrap 192.168.3.59:49737 \
//        --dir .smoke/dump --interval 300 --duration 20000
//
// 订阅端（观众机器）：
//   node scripts/p2p-test.js --role sub --room r1 --bootstrap 192.168.3.59:49737 \
//        --duration 20000 --out .smoke/received.webm
//
// 订阅端会把收到的字节喂给 WebMFramer，校验初始化段与 Cluster 边界，
// 并在结束时打印统计（收到的字节数、init 段大小、Cluster 数、关键帧数）。
//

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

const { P2PRoom } = require('../src/main/p2p')
// WebMFramer 只在本地做结构校验时需要；远端只收字节时可以不带这个文件
let WebMFramer = null
try {
  WebMFramer = require('../src/main/webm').WebMFramer
} catch {
  WebMFramer = null
}

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function boolArg(name, fallback) {
  const v = arg(name, null)
  if (v === null) return fallback
  return v === 'true' || v === '1' || v === 'yes'
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  const role = arg('role', 'sub')
  const roomId = arg('room', 'test-room')
  const bootstrap = arg('bootstrap', process.env.HECATE_DHT_BOOTSTRAP || '')
  const dir = arg('dir', '')
  const out = arg('out', '')
  const interval = Number.parseInt(arg('interval', '300'), 10)
  const duration = Number.parseInt(arg('duration', '20000'), 10)
  const dhtPort = Number.parseInt(arg('dht-port', '0'), 10)
  const firewalled = boolArg('firewalled', false)
  const ephemeral = boolArg('ephemeral', false)

  const bootstrapList = bootstrap
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const idx = s.lastIndexOf(':')
      return {
        host: idx > 0 ? s.slice(0, idx) : s,
        port: idx > 0 ? Number.parseInt(s.slice(idx + 1), 10) : 49737,
      }
    })

  console.log(`[p2p] role=${role} room=${roomId} bootstrap=${bootstrap || '(默认公共 DHT)'}`)
  console.log(`[p2p] dht 选项 port=${dhtPort || '(默认 49737)'} firewalled=${firewalled} ephemeral=${ephemeral}`)

  const room = new P2PRoom(roomId, {
    bootstrap: bootstrapList,
    role,
    dhtPort,
    firewalled,
    ephemeral
  })
  room.on('nat-update', ({ host, port }) =>
    console.log(`[p2p] nat-update: ${host}:${port}`)
  )
  const diagTimer = setInterval(() => {
    const d = room.diagnostics()
    if (!d) return
    console.log(
      `[p2p] diag firewalled=${d.firewalled} ephemeral=${d.ephemeral} ` +
        `nat=${d.natHost}:${d.natPort} remote=${d.remoteAddress ? d.remoteAddress.host + ':' + d.remoteAddress.port : 'null'} ` +
        `server=${d.serverSocket ? d.serverSocket.host + ':' + d.serverSocket.port : 'null'} ` +
        `peers=${d.swarmPeers} conns=${d.conns} punches.open=${d.punches.open} punches.consistent=${d.punches.consistent}`
    )
  }, 5000)
  diagTimer.unref && diagTimer.unref()
  room.on('peer', ({ peerInfo }) => {
    console.log('[p2p] peer connected:', peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 16) : '?')
  })
  room.on('peer-closed', () => console.log('[p2p] peer closed'))
  room.on('conn-error', (err) => console.warn('[p2p] conn error:', err.message))

  await room.start()
  console.log('[p2p] joined topic', room.topic.toString('hex').slice(0, 16))

  const deadline = Date.now() + duration
  let sent = 0

  if (role === 'pub') {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('chunk-') && f.endsWith('.bin'))
      .sort()
    console.log(`[p2p] 待发送分片 ${files.length} 个，间隔 ${interval} ms`)

    // 等到有 peer 连上来再发
    while (room.conns.size === 0 && Date.now() < deadline) {
      await sleep(200)
    }
    console.log(`[p2p] peer 数 ${room.conns.size}，开始发送`)

    const sentBytes = []
    for (const name of files) {
      if (Date.now() > deadline) break
      const buf = fs.readFileSync(path.join(dir, name))
      const res = room.publishMedia(buf)
      sentBytes.push(buf)
      sent += 1
      if (sent % 10 === 0 || res.sent === 0) {
        console.log(
          `[p2p] 已发 ${sent}/${files.length} 片 (${buf.length} B) seq=${res.seq} -> ${res.sent} 个 peer`
        )
      }
      await sleep(interval)
    }
    const sentAll = Buffer.concat(sentBytes)
    console.log(`[p2p] 发送结束，共 ${sent} 片，out=${room.stats.bytesOut} B`)
    console.log(`[p2p] 发送侧 sha256 = ${sha256(sentAll)}  (${sentAll.length} B)`)
    if (out) {
      fs.writeFileSync(out, sentAll)
      console.log(`[p2p] 发送侧原始字节已写入 ${out}`)
    }
  } else {
    const framer = WebMFramer ? new WebMFramer() : null
    const chunks = []
    let received = 0
    let bytes = 0

    room.on('media', (m) => {
      const payload = Buffer.isBuffer(m.payload) ? m.payload : Buffer.from(m.payload)
      received += 1
      bytes += payload.length
      chunks.push(payload)
      if (framer) framer.push(payload)
      if (received % 10 === 0) {
        console.log(
          `[p2p] 已收 ${received} 片 / ${bytes} B / seq=${m.seq} / peers=${room.conns.size} ` +
            `parent=${room.hasParent ? 'yes' : 'no'} children=${room.children.size}`
        )
      }
    })

    while (Date.now() < deadline) {
      await sleep(500)
    }

    if (out) {
      fs.writeFileSync(out, Buffer.concat(chunks))
      console.log(`[p2p] 原始字节已写入 ${out}`)
    }
    console.log('[p2p] ==== 汇总 ====')
    console.log(`  DHT 状态   : ${JSON.stringify(room.diagnostics())}`)
    console.log(`  收到分片数 : ${received}`)
    console.log(`  收到字节数 : ${bytes}`)
    console.log(`  连续序号   : selfSeq=${room.selfSeq} recvHigh=${room.recvHigh}`)
    console.log(
      `  转发统计   : relayed=${room.stats.relayed} filled=${room.stats.filled} ` +
        `gaps=${room.stats.gaps} stale=${room.stats.stale} bootstrapRecv=${room.stats.bootstrapRecv}`
    )
    console.log(`  接收侧 sha256 = ${sha256(Buffer.concat(chunks))}`)
    if (framer) {
      console.log(`  init 段    : ${framer.initSegment ? framer.initSegment.length + ' B' : '(缺失)'}`)
      console.log(`  Cluster 数 : ${framer.clusters.length}`)
      console.log(`  关键帧数   : ${framer.clusters.filter((c) => c.keyframe).length}`)
      console.log(`  解析告警   : ${framer.warnings.length ? framer.warnings.join(' | ') : '(无)'}`)
    } else {
      console.log(`  首字节     : ${chunks.length ? [...chunks[0].subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ') : '(无)'}`)
    }
  }

  await room.stop()
  process.exit(0)
}

main().catch((err) => {
  console.error('[p2p] 失败:', err)
  process.exit(1)
})
