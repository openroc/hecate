'use strict'
//
// A+B 验证：① 新 peer 主动要 init ② 中继自产 bootstrap
//
// 用法：
//   node scripts/p2p-relay-bootstrap-test.js [--webm <真实 webm 路径>] [--chunks 40]
//
// 素材默认用脚本自己合成的 WebM（不依赖仓库外的文件）；
// 想跑真实素材就加 --webm <路径>。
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
const { WebMFramer, readId, readSize } = require('../src/main/webm')

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 轮询等待条件成立。
 *
 * 固定 sleep 的时序断言在不同 runner（Windows / Ubuntu 的定时器精度、负载）
 * 上会时红时绿 —— 门槛要跨平台稳定，就不能把「等够多久」写死。
 */
async function waitUntil(predicate, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(stepMs)
  }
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
//
// 自测素材必须自带。早先这里默认去读仓库外的绝对路径
// （H:/code/hecate-app-evidence/...）：本机有、别人的 clone 没有，
// 而读不到时的兜底是「合成的非 WebM 字节」——素材静默退化，
// 于是变成「本机 24 条断言全过、CI 上 init 段为空」的隐蔽红灯。
//
// 现在默认合成一段结构合法的 WebM（EBML 头 + Segment(unknown size)
// + Info + Tracks + 一串 Cluster），并且**关键帧与非关键帧 Cluster 都有**，
// 这样「尾段必须从关键帧 Cluster 开始」才是真的在判定，而不是恒真。

/** EBML 长度字段（VINT）：按最小字节数编码（0x7f / 0x3fff ... 是「未知长度」的哨兵） */
function vintSize(value) {
  if (value < 0x7f) return Buffer.from([0x80 | value])
  if (value < 0x3fff) {
    const b = Buffer.alloc(2)
    b.writeUInt16BE(0x4000 | value, 0)
    return b
  }
  if (value < 0x1fffff) {
    const b = Buffer.alloc(3)
    b.writeUIntBE(0x200000 | value, 0, 3)
    return b
  }
  const b = Buffer.alloc(4)
  b.writeUIntBE(0x10000000 | value, 0, 4)
  return b
}

/** EBML 元素 ID：按最短长度编码（readId 靠前导 1 位判定长度） */
function idBytes(id) {
  let len = 4
  while (len > 1 && (id >>> ((len - 1) * 8)) === 0) len--
  const b = Buffer.alloc(len)
  b.writeUIntBE(id, 0, len)
  return b
}

/** 一个完整的 EBML 元素：ID + 长度 + 内容 */
function element(id, content) {
  return Buffer.concat([idBytes(id), vintSize(content.length), content])
}

/** EBML 头 */
function synthEbmlHeader() {
  return element(
    0x1a45dfa3,
    Buffer.concat([
      element(0x4286, Buffer.from([0x01])), // EBMLVersion
      element(0x42f7, Buffer.from([0x01])), // EBMLReadVersion
      element(0x42f2, Buffer.from([0x04])), // EBMLMaxIDLength
      element(0x42f3, Buffer.from([0x08])), // EBMLMaxSizeLength
      element(0x4282, Buffer.from('webm', 'latin1')), // DocType
      element(0x4287, Buffer.from([0x02])), // DocTypeVersion
      element(0x4285, Buffer.from([0x02])), // DocTypeReadVersion
    ])
  )
}

/** Segment 头：直播流的长度未知（unknown size） */
function synthSegmentHeader() {
  return Buffer.concat([
    idBytes(0x18538067),
    Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
  ])
}

/** 一个 Cluster：Timecode + 一个 SimpleBlock */
function synthCluster(timecodeMs, keyframe, bodyLen) {
  const body = Buffer.alloc(bodyLen)
  for (let i = 0; i < bodyLen; i++) body[i] = (i * 31 + timecodeMs) & 0xff
  // SimpleBlock 内容的第一个字节就是关键帧标志位（webm.js 就看这一位）
  const blockContent = Buffer.concat([Buffer.from([keyframe ? 0x80 : 0x00]), body])
  const tc = Buffer.from([(timecodeMs >> 8) & 0xff, timecodeMs & 0xff])
  const content = Buffer.concat([element(0xe7, tc), element(0xa3, blockContent)])
  return Buffer.concat([idBytes(0x1f43b675), vintSize(content.length), content])
}

/** 合成一段 WebM 直播流；每 8 个 Cluster 一个关键帧 */
function synthWebM(totalBytes) {
  const head = Buffer.concat([
    synthEbmlHeader(),
    synthSegmentHeader(),
    element(
      0x1549a966, // Info
      Buffer.concat([
        element(0x2ad7b1, Buffer.from([0x0f, 0x42, 0x40])), // TimecodeScale = 1000000
        element(0x4d80, Buffer.from('hecate-selftest', 'latin1')),
        element(0x5741, Buffer.from('hecate-selftest', 'latin1')),
      ])
    ),
    element(
      0x1654ae6b, // Tracks
      element(
        0xae, // TrackEntry
        Buffer.concat([
          element(0xd7, Buffer.from([0x01])), // TrackNumber
          element(0x73c5, Buffer.from([0x00, 0x01])), // TrackUID
          element(0x83, Buffer.from([0x01])), // TrackType = video
          element(0x86, Buffer.from('V_VP8', 'latin1')), // CodecID
          element(
            0xe0, // Video
            Buffer.concat([
              element(0xb0, Buffer.from([0x01, 0x40])), // PixelWidth = 320
              element(0xba, Buffer.from([0x00, 0xf0])), // PixelHeight = 240
            ])
          ),
        ])
      )
    ),
  ])

  const parts = [head]
  const clusters = []
  let len = head.length
  let tc = 0
  let idx = 0
  while (len < totalBytes) {
    const keyframe = idx % 8 === 0
    const start = len
    const cl = synthCluster(tc, keyframe, 4000)
    parts.push(cl)
    len += cl.length
    clusters.push({ start, end: len, keyframe })
    tc += 40
    idx += 1
  }
  const bytes = Buffer.concat(parts).subarray(0, totalBytes)
  const full = clusters.filter((c) => c.end <= totalBytes)
  return {
    bytes,
    keyframes: full.filter((c) => c.keyframe).length,
    nonKeyframes: full.filter((c) => !c.keyframe).length,
  }
}

/** 按 chunkSize 切分字节流 */
function splitChunks(buf, chunkCount, chunkSize) {
  const chunks = []
  for (let off = 0; off < buf.length && chunks.length < chunkCount; off += chunkSize) {
    chunks.push(Buffer.from(buf.subarray(off, Math.min(off + chunkSize, buf.length))))
  }
  return chunks
}

function loadChunks(webmPath, chunkCount, chunkSize) {
  if (webmPath && fs.existsSync(webmPath)) {
    const buf = fs.readFileSync(webmPath)
    return {
      chunks: splitChunks(buf, chunkCount, chunkSize),
      source: webmPath,
      keyframes: null,
      nonKeyframes: null,
    }
  }
  const synth = synthWebM(chunkCount * chunkSize)
  return {
    chunks: splitChunks(synth.bytes, chunkCount, chunkSize),
    source: webmPath ? `${webmPath}（不存在，已改用合成素材）` : 'synthetic(webm)',
    keyframes: synth.keyframes,
    nonKeyframes: synth.nonKeyframes,
  }
}

/**
 * 尾段的第一个 Cluster 是不是关键帧 Cluster。
 *
 * 直接读字节判定，不能用 framer 的 clusters[0]：prune() 会把更早的
 * Cluster 从 clusters 里剔掉，剩下的第一个未必是尾段真正的第一个 Cluster。
 *
 * 判定口径必须和 webm.js 一致：
 *  - **Cluster 内只要有任一 SimpleBlock 带关键帧位**就算关键帧 Cluster
 *    （webm.js 也是这么标的），只看第一个 SimpleBlock 会误判；
 *  - Cluster 自己的长度字段可能是「未知长度」（直播流常态），所以按子元素
 *    顺序一路走到下一个 Cluster 为止，不能拿 Cluster 长度当边界。
 */
function tailStartsWithKeyframeCluster(tail) {
  if (!tail || tail.length < 8) return false
  if (!tail.subarray(0, 4).equals(CLUSTER_MAGIC)) return false
  const size = readSize(tail, 4)
  if (!size) return false
  let p = 4 + size.length
  while (p < tail.length) {
    const cid = readId(tail, p)
    if (!cid) return false
    if (cid.id === 0x1f43b675) return false // 走到下一个 Cluster 了：本 Cluster 没有关键帧
    const csize = readSize(tail, p + cid.length)
    if (!csize || csize.unknown) return false
    const contentStart = p + cid.length + csize.length
    const contentEnd = contentStart + csize.value
    if (cid.id === 0xa3) {
      // SimpleBlock：内容首字节就是关键帧标志位
      if (tail[contentStart] & 0x80) return true
    } else if (cid.id === 0xa0) {
      // BlockGroup：里面的 Block(0xa1) 同样带关键帧标志位
      let q = contentStart
      while (q < contentEnd) {
        const bid = readId(tail, q)
        if (!bid) break
        const bsize = readSize(tail, q + bid.length)
        if (!bsize || bsize.unknown) break
        const bStart = q + bid.length + bsize.length
        if (bid.id === 0xa1 && tail[bStart] & 0x80) return true
        q = bStart + bsize.value
      }
    }
    p = contentEnd
  }
  return false
}

// ── 测试 1：中继自产 bootstrap ────────────────────────────────
async function testRelaySelfBootstrap(material) {
  const { chunks } = material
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
  // （直接读尾段字节判定：framer 的 prune 会把更早的 Cluster 剔出 clusters，
  //  clusters[0] 未必是尾段真正的第一个 Cluster）
  const startsAtKeyframe = tailStartsWithKeyframeCluster(tail)
  assertOk('T1.8 尾段从关键帧 Cluster 开始（不退化到普通 Cluster）', startsAtKeyframe, `尾段首 Cluster 是否关键帧=${startsAtKeyframe}`)

  room.stop()
  return { boot, tail, selfSeq }
}

// ── 测试 2：横向请求者不能自产 ────────────────────────────────
async function testLateralRequester(material) {
  const { chunks } = material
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
async function testActiveInitRequest() {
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
async function testEndToEnd(material) {
  const { chunks } = material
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
  const gotBootstrap = await waitUntil(() => joinerMedia.some((m) => m.bootstrap), 5000)
  const bootMsgs = joinerMedia.filter((m) => m.bootstrap)
  assertOk('T5.3 迟到观众经中继自产拿到了 init（bootstrap）', gotBootstrap && bootMsgs.length >= 1, `bootstrap 事件数=${bootMsgs.length}`)
  // T5.4：中继**具备**自产 bootstrap 的能力（手上这段字节接得上，能自己产 init+尾段）。
  //
  // 这里**不能**断言 relay.stats.relayBootstrapSent >= 1 —— 那是「这次恰好走了
  // 自产那条路」的实现细节，不是协议保证。中继把 bootstrap 交给下游有三条都
  // 合法的路：
  //   1) 自产（_canSelfBootstrap + _ownBootstrap）      → relayBootstrapSent++
  //   2) 拿缓存的上游 bootstrap 直接答（lastBootstrap） → bootstrapSent++
  //   3) 上游的 bootstrap 到达时直接往下游转发          → 两个计数都不加
  // 命中哪条取决于「上游的 bootstrap 有没有先到中继」，是时序问题：同一条断言在
  // 本机、在 Windows runner、在 Ubuntu runner 上会随机红绿。
  //
  // 真正该保证的是两件事：迟到观众**最终**拿到了 bootstrap（T5.3，用轮询等待
  // 而不是固定 sleep），以及中继**有**自产能力（本条）。自产这条路本身由
  // 测试 1（T1.2–T1.8，含 relayBootstrapSent === 1）在受控场景下确定性地覆盖。
  assertOk(
    'T5.4 中继具备自产 bootstrap 的能力（_ownBootstrap 可用）',
    relay._ownBootstrap() !== null,
    `selfSeq=${relay.selfSeq} framerEndSeq=${relay._relayFramerEndSeq}`
  )
  console.log(
    `[观测] 迟到观众这条 bootstrap 的来源：自产=${relay.stats.relayBootstrapSent} ` +
      `缓存回答=${relay.stats.bootstrapSent} initAnsSelf=${relay.stats.initAnsSelf} ` +
      `initAnsCached=${relay.stats.initAnsCached}（relayBootstrapSent 只在走「自产」那条路时才 +1）`
  )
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
  const webmPath = arg('webm', '')
  const chunkCount = Number.parseInt(arg('chunks', '40'), 10)
  const chunkSize = Number.parseInt(arg('chunk-size', '16384'), 10)
  const material = loadChunks(webmPath, chunkCount, chunkSize)

  console.log(`素材：${material.source}`)
  console.log(`分片：${material.chunks.length} 片，每片 ${chunkSize} B`)
  if (material.keyframes !== null) {
    console.log(`Cluster：关键帧 ${material.keyframes} 个 / 非关键帧 ${material.nonKeyframes} 个`)
  }
  console.log('')

  // 素材自检：关键帧与非关键帧 Cluster 都得有，否则「尾段从关键帧开始」
  // 这条断言就是恒真的，测不出东西。
  if (material.keyframes !== null) {
    assertOk(
      'M.1 素材里同时有关键帧和非关键帧 Cluster',
      material.keyframes > 0 && material.nonKeyframes > 0,
      `关键帧=${material.keyframes} 非关键帧=${material.nonKeyframes}`
    )
  }

  await testRelaySelfBootstrap(material)
  await testLateralRequester(material)
  await testActiveInitRequest()
  await testNonWebmGuard()
  await testEndToEnd(material)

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

module.exports = { synthWebM, loadChunks, tailStartsWithKeyframeCluster }

if (require.main === module) {
  main().catch((err) => {
    console.error('测试异常：', err)
    process.exit(2)
  })
}
