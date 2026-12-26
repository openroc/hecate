'use strict'
//
// A+B 验证：① 新 peer 主动要 init　② 中继自产 bootstrap
//
// 用法：
//   node scripts/p2p-relay-bootstrap-test.js [--webm <真实 webm 路径>] [--chunks 40]
//
// 本脚本**不依赖 DHT、不依赖网络**：用进程内的假连接（FakeConn）把几个 P2PRoom
// 串成一条链 pub ── relay ── joiner，帧按真实协议走同一套 _handleFrame 路径。
//
// 断言（任一条不过 -> 非零退出）：
//   1) 中继能自产 bootstrap：init 段以 EBML 头开头
//   2) 自产 bootstrap 的水位线 == 中继自己的 selfSeq
//   3) 自产 bootstrap 尾段的最后一个字节 == selfSeq 那一片的最后一个字节
//   4) 尾段从**关键帧** Cluster 开始（不退化到普通 Cluster）
//   5) 横向请求者（不是中继的下游）拿不到自产 bootstrap（只能往上游转）
//   6) 新 peer 接上后主动发 REQ(wantInit)，不必等 4 s 缺口超时
//   7) 拿到 init 之后不再重复要
//   8) 非 WebM 数据流不会让中继 framer 无限吃内存
//   9) 端到端：joiner 经中继自产拿到 init，且之后的分片连续
//

const fs = require('fs')
const { EventEmitter } = require('events')

const {
  P2PRoom,
  FRAME_MEDIA,
  FRAME_REQ,
  FLAG_BOOTSTRAP,
} = require('../src/main/p2p')
const { WebMFramer } = require('../src/main/webm')

const DEFAULT_WEBM = 'H:/code/hecate-app-evidence/pubdht-public-dht.webm'

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
const CLUSTER_MAGIC = Buffer.from([0x1f, 0x43, 0xb6, 0x75])

// ── 断言收集 ──────────────────────────────────────────────────
const assertions = []
function assertOk(name, ok, detail) {
  assertions.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) })
  return !!ok
}

// ── 假连接：进程内的字节管道 ──────────────────────────────────
class FakeConn extends EventEmitter {
  constructor(name) {
    super()
    this.name = name
    this.peer = null
    this.written = []
    this.destroyed = false
  }
  write(buf) {
    if (this.destroyed) return false
    this.written.push(Buffer.from(buf))
    const peer = this.peer
    if (peer && !peer.destroyed) {
      setImmediate(() => {
        if (!peer.destroyed) peer.emit('data', Buffer.from(buf))
      })
    }
    return true
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

/** 把两个 room 用一条假连接连起来 */
function link(roomA, roomB, nameA, nameB) {
  const a = new FakeConn(nameA)
  const b = new FakeConn(nameB)
  a.peer = b
  b.peer = a
  roomA._attach(a, {})
  roomB._attach(b, {})
  return { a, b }
}

/** 解码一条连接上写出去的所有帧 */
function decodeFrames(conn) {
  const out = []
  const buf = Buffer.concat(conn.written)
  let off = 0
  while (off + 14 <= buf.length) {
    const type = buf[off]
    const flags = buf[off + 1]
    const seq = Number(buf.readBigUInt64BE(off + 2))
    const len = buf.readUInt32BE(off + 10)
    if (off + 14 + len > buf.length) break
    out.push({ type, flags, seq, payload: Buffer.from(buf.subarray(off + 14, off + 14 + len)) })
    off += 14 + len
  }
  return out
}

const mediaOf = (conn) => decodeFrames(conn).filter((f) => f.type === FRAME_MEDIA)
const reqOf = (conn) => decodeFrames(conn).filter((f) => f.type === FRAME_REQ)
const isBootstrap = (f) => (f.flags & FLAG_BOOTSTRAP) !== 0

/** REQ 帧的载荷：count(u32BE) | wantInit(u8) */
function reqWantInit(frame) {
  return frame.payload.length >= 5 && frame.payload[4] === 1
}

// ── 素材 ──────────────────────────────────────────────────────
function loadChunks(webmPath, chunkCount, chunkSize) {
  if (fs.existsSync(webmPath)) {
    const buf = fs.readFileSync(webmPath)
    const chunks = []
    for (let off = 0; off < buf.length && chunks.length < chunkCount; off += chunkSize) {
      chunks.push(Buffer.from(buf.subarray(off, Math.min(off + chunkSize, buf.length))))
    }
    return { chunks, source: webmPath }
  }
  // 兜底：合成非 WebM 数据（用来测「非 WebM 保护」），这里也拿它当素材
  const chunks = []
  for (let i = 0; i < chunkCount; i++) chunks.push(Buffer.alloc(chunkSize, i & 0xff))
  return { chunks, source: 'synthetic(non-webm)' }
}

// ── 测试 1：中继自产 bootstrap ────────────────────────────────
async function testRelaySelfBootstrap(chunks) {
  const room = new P2PRoom('relay-self#t1', { role: 'peer' })
  // 直接把分片当作「从上游收到的媒体帧」喂进去（连续、seq 从 1 开始）
  for (let i = 0; i < chunks.length; i++) {
    room._handleMedia({ write() {}, destroy() {} }, 0, i + 1, chunks[i])
  }
  const selfSeq = room.selfSeq
  assertOk('T1.1 中继连续收包后 selfSeq 等于收到的片数', selfSeq === chunks.length, `selfSeq=${selfSeq} 片数=${chunks.length}`)

  // 造一个「把我当上游」的下游
  const child = new FakeConn('child')
  room._attach(child, {})
  const peer = room.peers.get(child)
  peer.parentId = Buffer.from(room.peerId) // 下游选了我做上游
  room.children.add(child)

  room._handleReq(child, 0, 1, true)

  const boots = mediaOf(child).filter(isBootstrap)
  if (!assertOk('T1.2 中继给下游自产出 bootstrap', boots.length === 1, `bootstrap 帧数=${boots.length}`)) {
    room.stop()
    return null
  }
  const boot = boots[0]
  const payload = boot.payload

  assertOk('T1.3 自产 bootstrap 的水位线 == 中继自己的 selfSeq', boot.seq === selfSeq, `bootstrap.seq=${boot.seq} selfSeq=${selfSeq}`)
  assertOk('T1.4 自产 bootstrap 以 EBML 头开头（init 段）', payload.subarray(0, 4).equals(EBML_MAGIC), `头=${payload.subarray(0, 4).toString('hex')}`)
  assertOk('T1.5 自产 bootstrap 里含 init 段统计 relayBootstrapSent=1', room.stats.relayBootstrapSent === 1, `relayBootstrapSent=${room.stats.relayBootstrapSent}`)

  // 尾段 = payload 去掉 init 段之后的部分：用参考 framer 的 init 长度定位
  const ref = new WebMFramer()
  for (const c of chunks) ref.push(c)
  const initLen = ref.initSegment ? ref.initSegment.length : 0
  const tail = payload.subarray(initLen)
  assertOk('T1.6 自产 bootstrap 的尾段以 Cluster ID 开头', tail.subarray(0, 4).equals(CLUSTER_MAGIC), `尾段头=${tail.subarray(0, 4).toString('hex')} initLen=${initLen}`)

  // 关键约束：尾段最后一个字节 == selfSeq 那一片的最后一个字节
  const lastChunk = chunks[chunks.length - 1]
  assertOk(
    'T1.7 尾段最后一个字节 == selfSeq 那一片的最后一个字节（水位线对齐）',
    tail.length > 0 && tail[tail.length - 1] === lastChunk[lastChunk.length - 1],
    `尾段末字节=${tail.length ? tail[tail.length - 1] : 'n/a'} 期望=${lastChunk[lastChunk.length - 1]}`
  )

  // 尾段必须从**关键帧** Cluster 开始
  // （整段 payload 一起解析：单独解析尾段的话 Cluster 落在顶层，会被跳过）
  const parse = new WebMFramer()
  parse.push(Buffer.from(payload))
  const firstCluster = parse.clusters[0] || parse.current
  const startsAtKeyframe = !!firstCluster && firstCluster.keyframe === true
  assertOk('T1.8 尾段从关键帧 Cluster 开始（不退化到普通 Cluster）', startsAtKeyframe, `首个 Cluster=${firstCluster ? JSON.stringify(firstCluster) : 'null'}`)

  room.stop()
  return { boot, tail, selfSeq }
}

// ── 测试 2：横向请求者不能自产 ────────────────────────────────
async function testLateralRequester(chunks) {
  const room = new P2PRoom('relay-lateral#t2', { role: 'peer' })
  for (let i = 0; i < chunks.length; i++) {
    room._handleMedia({ write() {}, destroy() {} }, 0, i + 1, chunks[i])
  }
  // 上游连接（用来观察「往上游转」）
  const up = new FakeConn('up')
  room._attach(up, {})
  room.parent = up
  room.parentPeerId = Buffer.alloc(8, 1)

  // 横向请求者：不是我的下游（parentId 为空）
  const lateral = new FakeConn('lateral')
  room._attach(lateral, {})
  room._handleReq(lateral, 0, 1, true)

  const boots = mediaOf(lateral).filter(isBootstrap)
  assertOk('T2.1 横向请求者拿不到自产 bootstrap', boots.length === 0, `bootstrap 帧数=${boots.length}`)
  const forwarded = reqOf(up).filter(reqWantInit)
  assertOk('T2.2 横向请求被往上游转', forwarded.length >= 1, `往上游转发的 REQ(wantInit) 数=${forwarded.length}`)
  assertOk('T2.3 中继自己没发自产 bootstrap', room.stats.relayBootstrapSent === 0, `relayBootstrapSent=${room.stats.relayBootstrapSent}`)

  room.stop()
}

// ── 测试 3：新 peer 主动要 init ───────────────────────────────
async function testActiveInitRequest(chunks) {
  const room = new P2PRoom('joiner#t3', { role: 'peer' })
  const up = new FakeConn('up')
  room._attach(up, {})

  await sleep(900) // 退避表第一档 300 ms，900 ms 足够
  const reqs = reqOf(up).filter(reqWantInit)
  assertOk('T3.1 新 peer 接上后主动发 REQ(wantInit)（不用等 4 s 缺口超时）', reqs.length >= 1, `REQ(wantInit) 数=${reqs.length} stats.initRequested=${room.stats.initRequested}`)
  assertOk('T3.2 统计里记了 initRequested', room.stats.initRequested === reqs.length, `stats.initRequested=${room.stats.initRequested}`)

  // 拿到 init 之后不再重复要
  const before = reqOf(up).length
  room._handleMedia(up, FLAG_BOOTSTRAP, 50, Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32)]))
  await sleep(900)
  const after = reqOf(up).length
  assertOk('T3.3 拿到 init 之后不再重复要 init', after === before, `要之前=${before} 要之后=${after}`)

  room.stop()
}

// ── 测试 4：非 WebM 保护 ──────────────────────────────────────
async function testNonWebmGuard() {
  const room = new P2PRoom('nonwebm#t4', { role: 'peer' })
  const junk = Buffer.alloc(4096, 0x41)
  for (let i = 0; i < 8; i++) {
    room._handleMedia({ write() {}, destroy() {} }, 0, i + 1, junk)
  }
  assertOk('T4.1 非 WebM 数据把中继 framer 关掉（防 buffer 无限增长）', room._relayFramerOff === true && room.relayFramer === null, `off=${room._relayFramerOff} framer=${room.relayFramer ? '存在' : 'null'}`)
  assertOk('T4.2 非 WebM 时自产 bootstrap 返回 null', room._ownBootstrap() === null, '应为 null')
  room.stop()
}

// ── 测试 5：端到端 pub ── relay ── joiner ─────────────────────
async function testEndToEnd(chunks) {
  const pubFramer = new WebMFramer()
  const pub = new P2PRoom('e2e#t5', {
    role: 'pub',
    // 主播侧提供 init + 关键帧尾巴（和 p2p-hub 一样的口径）
    getBootstrap: () => {
      const init = pubFramer.initSegment
      const tail = pubFramer.lateJoinTail()
      if (!init && !tail) return null
      const parts = []
      if (init) parts.push(init)
      if (tail) parts.push(tail)
      return { bytes: Buffer.concat(parts), watermark: pub.outSeq }
    },
  })
  const relay = new P2PRoom('e2e#t5', { role: 'peer' })
  const joiner = new P2PRoom('e2e#t5', { role: 'peer' })

  const link1 = link(pub, relay, 'pub-relay', 'relay-pub')
  const link2 = link(relay, joiner, 'relay-joiner', 'joiner-relay')
  await sleep(200) // 让 STATE / 上游选举走完

  const joinerMedia = []
  joiner.on('media', (m) => joinerMedia.push(m))

  // 主播开播（分片从第 1 片开始，中继从流头就收到了 -> 中继自己有 init）
  const publishCount = Math.min(chunks.length, 30)
  for (let i = 0; i < publishCount; i++) {
    pubFramer.push(chunks[i])
    pub.publishMedia(chunks[i])
    await sleep(2)
  }
  await sleep(300)

  assertOk('T5.1 中继自上游收到了全部已发布分片', relay.selfSeq === publishCount, `relay.selfSeq=${relay.selfSeq} 已发布=${publishCount}`)
  assertOk('T5.2 中继自己有 init 段（从流头就开始收）', !!(relay.relayFramer && relay.relayFramer.initSegment), `init=${relay.relayFramer && relay.relayFramer.initSegment ? relay.relayFramer.initSegment.length : 'null'}`)

  // 迟到观众接入：它会主动要 init，中继自产给他
  const before = joinerMedia.length
  await sleep(1200)
  const bootMsgs = joinerMedia.filter((m) => m.bootstrap)
  assertOk('T5.3 迟到观众经中继自产拿到了 init（bootstrap）', bootMsgs.length >= 1, `bootstrap 事件数=${bootMsgs.length}`)
  assertOk('T5.4 中继统计 relayBootstrapSent>0', relay.stats.relayBootstrapSent >= 1, `relayBootstrapSent=${relay.stats.relayBootstrapSent}`)
  if (bootMsgs.length) {
    const m = bootMsgs[0]
    assertOk('T5.5 迟到观众拿到的 init 以 EBML 头开头', m.payload.subarray(0, 4).equals(EBML_MAGIC), `头=${m.payload.subarray(0, 4).toString('hex')}`)
    // 水位线必须是中继**真实到过**的位置（自产那一刻中继可能还在往前推）
    assertOk('T5.6 自产 bootstrap 的水位线是中继到过的位置', m.seq > 0 && m.seq <= relay.selfSeq, `joiner 收到 seq=${m.seq} relay.selfSeq=${relay.selfSeq}`)
    // 关键不变式：尾段最后一个字节 == 水位线那一片的最后一个字节
    const ref = new WebMFramer()
    for (let i = 0; i < publishCount; i++) ref.push(chunks[i])
    const initLen = ref.initSegment ? ref.initSegment.length : 0
    const tail = m.payload.subarray(initLen)
    const wmChunk = chunks[m.seq - 1]
    assertOk(
      'T5.6b 自产尾段末字节 == 水位线那一片的末字节',
      tail.length > 0 && wmChunk && tail[tail.length - 1] === wmChunk[wmChunk.length - 1],
      `尾段末字节=${tail.length ? tail[tail.length - 1] : 'n/a'} 期望=${wmChunk ? wmChunk[wmChunk.length - 1] : 'n/a'} seq=${m.seq}`
    )
  }

  // 继续播：迟到观众应当收到**连续**的后续分片
  for (let i = publishCount; i < Math.min(chunks.length, publishCount + 5); i++) {
    pubFramer.push(chunks[i])
    pub.publishMedia(chunks[i])
    await sleep(5)
  }
  await sleep(400)
  const bootIdx = joinerMedia.findIndex((m) => m.bootstrap)
  const base = bootIdx >= 0 ? joinerMedia[bootIdx].seq : 0
  const contSeqs = bootIdx >= 0 ? joinerMedia.slice(bootIdx + 1).map((m) => m.seq) : []
  const expect = contSeqs.map((_, i) => base + 1 + i)
  assertOk(
    'T5.7 迟到观众在 bootstrap 之后收到连续的分片',
    contSeqs.length > 0 && JSON.stringify(contSeqs) === JSON.stringify(expect),
    `收到=${JSON.stringify(contSeqs)} 期望=${JSON.stringify(expect)}`
  )

  void link1
  void link2
  pub.stop()
  relay.stop()
  joiner.stop()
}

async function main() {
  const webmPath = arg('webm', DEFAULT_WEBM)
  const chunkCount = Number.parseInt(arg('chunks', '40'), 10)
  const chunkSize = Number.parseInt(arg('chunk-size', '16384'), 10)
  const { chunks, source } = loadChunks(webmPath, chunkCount, chunkSize)

  console.log(`素材：${source}`)
  console.log(`分片：${chunks.length} 片，每片 ${chunkSize} B`)
  console.log('')

  await testRelaySelfBootstrap(chunks)
  await testLateralRequester(chunks)
  await testActiveInitRequest(chunks)
  await testNonWebmGuard()
  await testEndToEnd(chunks)

  console.log('── 断言 ─────────────────────────────')
  let failed = 0
  for (const a of assertions) {
    if (!a.ok) failed += 1
    console.log(`${a.ok ? '✓' : '✗'} ${a.name}${a.detail ? `  —— ${a.detail}` : ''}`)
  }
  console.log('')
  console.log(`共 ${assertions.length} 条断言，失败 ${failed} 条`)
  process.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error('测试异常：', err)
  process.exit(2)
})
