'use strict'
//
// 同机 N peer **分批加入** 规模测试（hyperswarm + hyperdht）。
//
// 与 scripts/p2p-mesh-test.js 的区别：
//   1) 主播是「活着的」——真实 WebM 分片持续推流，主播侧提供 getBootstrap
//      （与 src/main/p2p-hub.js:133 同口径：init 段 + 关键帧尾巴）。
//   2) peer 分批加入：批次之间有间隔，模拟「主播已经开播一段时间后观众陆续进来」，
//      这正是 A（主动要 init）+ B（中继自产 bootstrap）要解决的场景。
//   3) 指标围绕「迟到加入者能不能拿到 init、拿到之后流是不是连续的、内容对不对」。
//
// 口径说明：同机多实例、同一 IP / 同一 NAT，**不是跨 NAT 测试**；
// 300 个 DHT 实例共享同一个 Node 事件循环，CPU 数字带单进程色彩。
//
// 用法：
//   node scripts/p2p-mesh-scale-test.js --peers 300 --room mesh300#k1 \
//        --bootstrap 127.0.0.1:49737 --port-base 50200 \
//        --batch-size 25 --batch-gap-ms 8000 --run-ms 120000 \
//        --webm H:/code/hecate-app-evidence/pubdht-public-dht.webm \
//        --out evidence/mesh300-report.json
//

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { monitorEventLoopDelay } = require('perf_hooks')

const {
  P2PRoom,
  FRAME_REQ,
  FLAG_FILL,
  FLAG_BOOTSTRAP,
} = require('../src/main/p2p')
const { WebMFramer, readId, readSize } = require('../src/main/webm')

const ID_CLUSTER = 0x1f43b675
const ID_SIMPLEBLOCK = 0xa3
const ID_BLOCKGROUP = 0xa0
const ID_BLOCK = 0xa1

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseBootstrap(str) {
  return String(str || '')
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
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function sliceChunks(file, size) {
  const buf = fs.readFileSync(file)
  const out = []
  for (let off = 0; off < buf.length; off += size) {
    out.push(buf.subarray(off, Math.min(off + size, buf.length)))
  }
  return { chunks: out, bytes: buf.length }
}

function pct(arr, p) {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  const i = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))
  return s[i]
}

/**
 * 校验一份 bootstrap blob：
 *   - 以 EBML 头开头（init 段）
 *   - 尾段从**关键帧** Cluster 开始（否则观众拿到了字节也解不出画面）
 *   - 尾段最后一个字节 == 水位线那一片的最后一个字节
 *
 * 「尾段从关键帧 Cluster 开始」是**在收到的字节上直接解析**得到的，
 * 不是靠「framer 里存在某个关键帧」推断的：
 *   1. 找 payload 里第一个 Cluster（ID 0x1f43b675）——init 段里不会有 Cluster；
 *   2. 解析这个 Cluster 的子元素，看有没有 SimpleBlock/Block 的关键帧位（0x80），
 *      判定口径与 src/main/webm.js 的 cluster.keyframe 一致。
 */
function inspectBootstrap(payload, watermark, chunkAt) {
  const out = {
    ebml: false,
    keyframeStart: false,
    tailEndMatches: false,
    initLen: 0,
    tailLen: 0,
    tailStart: -1,
  }
  if (!payload || payload.length < 4) return out
  out.ebml = payload.readUInt32BE(0) === 0x1a45dfa3

  const tailStart = findClusterStart(payload)
  out.tailStart = tailStart
  if (tailStart >= 0) {
    out.initLen = tailStart
    out.tailLen = payload.length - tailStart
    out.keyframeStart = clusterHasKeyframe(payload, tailStart) === true
  }
  const ref = chunkAt(watermark)
  out.tailEndMatches = !!ref && ref.length > 0 && ref[ref.length - 1] === payload[payload.length - 1]
  return out
}

/** 找 payload 里第一个 Cluster 元素的起始偏移（init 段里不会出现 Cluster ID） */
function findClusterStart(buf) {
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf.readUInt32BE(i) !== ID_CLUSTER) continue
    if (!readSize(buf, i + 4)) continue
    return i
  }
  return -1
}

/** 这个 Cluster 里有没有关键帧块（与 webm.js 的 cluster.keyframe 判定一致） */
function clusterHasKeyframe(buf, cStart) {
  const idInfo = readId(buf, cStart)
  if (!idInfo || idInfo.id !== ID_CLUSTER) return null
  let pos = cStart + idInfo.length
  const sz = readSize(buf, pos)
  if (!sz) return null
  pos += sz.length
  const end = sz.unknown ? buf.length : Math.min(buf.length, pos + sz.value)

  let sawBlock = false
  while (pos < end) {
    const el = readId(buf, pos)
    if (!el) return sawBlock ? null : null
    const esz = readSize(buf, pos + el.length)
    if (!esz) return null
    const dataStart = pos + el.length + esz.length
    const dataEnd = esz.unknown ? end : Math.min(end, dataStart + esz.value)

    if (el.id === ID_SIMPLEBLOCK) {
      if (dataStart >= buf.length) return null
      sawBlock = true
      if (buf[dataStart] & 0x80) return true
    } else if (el.id === ID_BLOCKGROUP) {
      const r = blockGroupHasKeyframe(buf, dataStart, dataEnd)
      if (r === true) return true
      if (r === false) sawBlock = true
    }
    if (esz.unknown) return null
    pos = dataStart + esz.value
  }
  return sawBlock ? false : null
}

/** BlockGroup 里有没有关键帧 Block */
function blockGroupHasKeyframe(buf, start, end) {
  let p = start
  while (p < end) {
    const be = readId(buf, p)
    if (!be) return null
    const bsz = readSize(buf, p + be.length)
    if (!bsz) return null
    const bStart = p + be.length + bsz.length
    if (be.id === ID_BLOCK) {
      if (bStart >= buf.length) return null
      return (buf[bStart] & 0x80) !== 0
    }
    if (bsz.unknown) return null
    p = bStart + bsz.value
  }
  return null
}

async function main() {
  const peerCount = Number.parseInt(arg('peers', '300'), 10)
  const roomId = arg('room', 'mesh300#k1')
  const bootstrap = arg('bootstrap', '127.0.0.1:49737')
  const portBase = Number.parseInt(arg('port-base', '49800'), 10)
  const batchSize = Number.parseInt(arg('batch-size', '25'), 10)
  const batchGapMs = Number.parseInt(arg('batch-gap-ms', '8000'), 10)
  const staggerMs = Number.parseInt(arg('stagger-ms', '150'), 10)
  const runMs = Number.parseInt(arg('run-ms', '60000'), 10)
  const chunkSize = Number.parseInt(arg('chunk-size', '32768'), 10)
  const publishInterval = Number.parseInt(arg('publish-interval', '200'), 10)
  // --pub-start-delay-ms：主播延迟开播。
  // 用途：把「不同配置的 peer 加入时刻落在流的不同位置」这个混淆变量消掉 ——
  // 所有 peer 都在开播前入网，观察期也从开播时刻开始算，各配置的媒体口径才可比。
  const pubStartDelayMs = Number.parseInt(arg('pub-start-delay-ms', '0'), 10)
  // --cache-max-age-ms：每个 peer 的补发缓存保留时长（覆盖 src/main/p2p.js 的 CACHE_MAX_AGE_MS）。
  // 0 = 用生产默认值（5000 ms）。用于「缓存留多久」这一维的对照实验。
  const cacheMaxAgeMs = Number.parseInt(arg('cache-max-age-ms', '0'), 10)
  const webmFile = arg('webm', '')
  const outFile = arg('out', '')
  // --no-stream：主播不推流，只做「发现层」对照实验（隔离 DHT 发现与媒体转发的瓶颈）
  const noStream = process.argv.includes('--no-stream')
  // --no-pub：本进程不建主播（多进程分组实验里，主播只在一个进程里）
  const noPub = process.argv.includes('--no-pub')
  // --replace-mode on|off：步骤 2 的「替换策略」开关。
  //   on  = 实验组（宽限槽位 + 待定窗口 + 替换 + 回位）
  //   off = 对照组（与步骤 2 之前完全一致的行为）
  // 两组跑的是**同一份代码**，只是开关不同 -> 对照实验不引入「版本差异」这个混淆变量。
  const replaceMode = (arg('replace-mode', 'on') || 'on').toLowerCase()
  // --capacity-signal on|off：步骤 3 的「候选容量信号」开关。
  //   on  = 实验组（STATE 自报剩余槽位 + 候选条目带槽位 + 拨号优先选有空位的）
  //   off = 对照组（与步骤 2 之前的候选帧逐字节一致）
  const capacitySignal = (arg('capacity-signal', 'on') || 'on').toLowerCase()
  // --gate-mode strict|relaxed：步骤 4 的「替换策略门控」开关。
  //   strict = 与上一轮逐字节一致的行为（对照组）
  //   relaxed= 放宽 2 s 待定窗口 + 缩短替换冷却 + 允许踢次优 victim
  // 数值可用 --pending-window-ms / --replace-cooldown-ms 单独覆盖。
  const gateMode = (arg('gate-mode', 'strict') || 'strict').toLowerCase()
  const pendingWindowMs = arg('pending-window-ms', '')
  const replaceCooldownMs = arg('replace-cooldown-ms', '')
  // --hop-mode strict|dial|equal|relaxed：步骤 4 的「hop 约束 / 上游选举」开关。
  //   strict = 对照组（拨号留两跳余量 + 换上游只接受不更远）
  //   dial   = 只放宽拨号余量（c.hop < myHop）
  //   equal  = 只允许同跳换上游
  //   relaxed= 两者都开
  const hopMode = (arg('hop-mode', 'strict') || 'strict').toLowerCase()
  // --ancestor-guard on|off：步骤 4 第二步的「祖先集合守卫」开关（防环机制）。
  //   on  = 默认（祖先 Bloom 守卫开着）
  //   off = 负对照（只有 hop 软不变量，没有结构性防环）
  // 仍然是**运行时开关**：两组跑同一份源码，不引入版本差异。
  const ancestorGuard = (arg('ancestor-guard', 'on') || 'on').toLowerCase() !== 'off'
  // --ancestor-exact on|off：第三轮 P1 的「精确祖先集合」开关。
  //   on  = 默认（祖先集合升级为精确集合：完整 peerId 列表，判定确定性）
  //   off = 对照组（退回 Bloom 概率型祖先集合）
  // 同样是**运行时开关**：实验组与对照组同一份源码。
  const ancestorExact = (arg('ancestor-exact', 'on') || 'on').toLowerCase() !== 'off'
  // --proposal-mode on|off：第四轮 P1b 的「父边两阶段提交」开关。
  //   on  = 默认（PROPOSE/ACCEPT：父边必须双方同意才生效）
  //   off = 对照组（退回第三轮「选完立刻生效」，互选窗口会真实出现）
  // 同样是**运行时开关**：实验组与对照组同一份源码。
  const proposalMode = (arg('proposal-mode', 'on') || 'on').toLowerCase() !== 'off'
  // --proposal-root on|off：第四轮 P1c 的「主播协同提交」开关。
  //   on  = 父边落定的裁决权交给主播（唯一裁决点，理论上给出真保证）
  //   off = 用本地两阶段提交（P1b）
  // 需要 --proposal-mode on 才生效（两阶段提交是 P1c 的载体）。
  const proposalRoot = (arg('proposal-root', 'off') || 'off').toLowerCase() !== 'off'
  // --multi-parent on|off：第四轮 P4 的「多父边 / 冗余上游」开关。
  //   on  = 实验组（主干父边 + 一条冗余热备父边；主干断链时本地零等待提升）
  //   off = 对照组（只有一条父边；主干断链后必须重新选举）
  // 同样是**运行时开关**：实验组与对照组同一份源码，只差这一个布尔量。
  const multiParent = (arg('multi-parent', 'off') || 'off').toLowerCase() !== 'off'
  // --stop-at <epochMs>：**共同停止时刻**（绝对毫秒时间戳，Unix epoch）。
  // 为什么需要它（第四轮 P4 实测踩到的坑）：
  //   多进程分组实验里，每个进程的观察期是「自己进程启动时刻 + runMs」，
  //   各进程结束时刻**天然错开**（实测 P1 比 P7/P8/P9 早写文件 306~475 ms）。
  //   于是主播进程导出的候选边集合（`_rootApproved`）比其它进程导出的活边**旧**，
  //   在这段错开窗口里被主播批准的边，会在跨进程核对里表现为「活边 ∉ 候选边」——
  //   这是**测量口径的假象**，不是协议缺陷（实测：532 条冗余 commit 里只有 4 条异常，
  //   且 4/4 都是各节点最后一条事件，中途 0 例）。
  // 给了 --stop-at 之后，所有进程在**同一个绝对时刻**退出观察期并同步采样
  // （采样段是同步块，没有 await -> 状态读取是原子的），
  // 「活边 ⊆ 候选边」才是可比的跨进程断言。
  // 0 / 不给 = 退回旧行为（各进程各自的 runMs 窗口）。
  const stopAt = Number.parseInt(arg('stop-at', '0'), 10) || 0
  // --settle-ms <ms>：观察期结束到**开始采样**之间的额外等待（默认 0）。
  // 只给**主播进程**用（驱动脚本里设 200 ms），理由：
  //   「活边 ⊆ 候选边」要求主播的候选集快照**不早于**任何进程的活边快照。
  //   共同停止时刻只能把各进程的对齐误差压到几毫秒，而一条边从「主播批准」
  //   到「孩子落定」有一趟往返（几毫秒到几十毫秒）。
  //   让主播晚 200 ms 采样 -> 凡是已被孩子采到的活边，其批准时刻必然早于主播采样时刻
  //   -> 断言成立**与往返时长无关**（往返更慢的边，孩子那边还没落定，不进快照）。
  const settleMs = Number.parseInt(arg('settle-ms', '0'), 10) || 0

  // 门控参数（relaxed 的取值）
  const GATE = {
    strict: { pendingAttachWindowMs: 2000, replaceCooldownMs: 30000, replacedCooldownMs: 30000, replaceRelaxVictim: false },
    relaxed: { pendingAttachWindowMs: 8000, replaceCooldownMs: 3000, replacedCooldownMs: 3000, replaceRelaxVictim: true },
  }
  const gate = { ...(GATE[gateMode] || GATE.strict) }
  if (pendingWindowMs !== '') gate.pendingAttachWindowMs = Number(pendingWindowMs)
  if (replaceCooldownMs !== '') gate.replaceCooldownMs = Number(replaceCooldownMs)

  if (!webmFile || !fs.existsSync(webmFile)) {
    console.error(`[scale] 找不到素材：${webmFile || '(未指定 --webm)'}`)
    process.exit(2)
  }

  const bootstrapList = parseBootstrap(bootstrap)
  const { chunks: allChunks, bytes: fileBytes } = sliceChunks(webmFile, chunkSize)
  const totalChunks = allChunks.length
  const chunkHashes = allChunks.map((c) => sha256(c))
  /** 主播的 seq s 对应第 (s-1) % totalChunks 片 */
  const chunkAt = (seq) => (seq >= 1 && seq <= totalChunks ? allChunks[seq - 1] : null)
  const hashAt = (seq) => (seq >= 1 && seq <= totalChunks ? chunkHashes[seq - 1] : null)

  console.log(`[scale] peer=${peerCount} room=${roomId} bootstrap=${bootstrap}`)
  console.log(`[scale] 素材 ${fileBytes} B -> ${totalChunks} 片（每片 ${chunkSize} B），发布间隔 ${publishInterval} ms`)
  console.log(`[scale] 分批：每批 ${batchSize} 个，批间隔 ${batchGapMs} ms，批内错峰 ${staggerMs} ms，跑完后再观察 ${runMs} ms`)

  const instances = []
  const byId = new Map()
  let publisher = null
  let pubFramer = null
  let pubChunkIdx = 0
  // 开播时刻（延迟开播时 = publishStart + pubStartDelayMs）；延迟开播对照组里
  // 用它把「等开播的等待时间」从 init 延迟口径里剔除。
  let pubStartAt = 0

  async function spawnPeer(idx, role) {
    const room = new P2PRoom(roomId, {
      bootstrap: bootstrapList,
      role,
      dhtPort: portBase + idx,
      firewalled: false,
      ephemeral: false,
      ...(cacheMaxAgeMs > 0 ? { cacheMaxAgeMs } : {}),
      replaceEnabled: replaceMode !== 'off',
      capacitySignal: capacitySignal !== 'off',
      ...gate,
      hopMode,
      ancestorGuard,
      ancestorExact,
      proposalMode,
      proposalRoot,
      multiParent,
    })
    const st = {
      idx,
      role,
      room,
      peerIdHex: room.peerId.toString('hex'),
      joinedAt: Date.now(),
      batch: -1,
      // init 相关
      bootstrapRecv: 0,
      bootstrapReboots: 0,
      bootstrapWatermark: 0,
      bootstrapOk: false,
      bootstrapKeyframe: false,
      bootstrapTailEndOk: false,
      bootstrapStaleDrop: 0, // 到达时水位线已落后于自己 -> 会被判过期丢掉
      initLatencyMs: null,
      initAfterPubMs: null, // 延迟开播模式：开播时刻 -> 拿到 init 的延迟
      mediaBeforeInit: 0, // 拿到 init 之前先收到的直播分片数（竞态指标）
      selfSeqAtBootstrap: null,
      // 连续性
      mediaCount: 0,
      firstSeq: null,
      lastSeq: 0,
      holes: 0,
      holeSamples: [],
      dupSeq: 0,
      oooSeq: 0,
      contentMismatch: 0,
      expectNext: null,
      // 拓扑
      parentId: null,
      conns: 0,
      gaps: 0,
      reqRecv: 0,
      reqSent: 0,
      fillRecv: 0,
      relayed: 0,
      // 发现层诊断：区分「一个候选都没发现」和「发现了但拨号全失败」
      discoveredPeers: 0,
      swarmConns: 0,
      dhtQueries: 0,
    }

    // 帧层插桩：在原始处理**之前**看，能判断「这份 bootstrap 会不会被当过期丢掉」
    const origHandleMedia = room._handleMedia.bind(room)
    room._handleMedia = function (conn, flags, seq, payload) {
      if (flags & FLAG_FILL) st.fillRecv += 1
      if (flags & FLAG_BOOTSTRAP) {
        // 与 src/main/p2p.js:1652 的生产判定完全一致：
        //   seq < selfSeq  -> 过期
        //   seq == selfSeq && _initSeen -> 过期（破例只在「还没拿到 init」时）
        const wouldDrop = seq < room.selfSeq || (seq === room.selfSeq && room._initSeen)
        if (wouldDrop) st.bootstrapStaleDrop += 1
        if (st.selfSeqAtBootstrap === null) st.selfSeqAtBootstrap = room.selfSeq
      }
      return origHandleMedia(conn, flags, seq, payload)
    }
    const origHandleFrame = room._handleFrame.bind(room)
    room._handleFrame = function (conn, frame) {
      if (frame.type === FRAME_REQ) st.reqRecv += 1
      return origHandleFrame(conn, frame)
    }
    const origSendReq = room._sendReq.bind(room)
    room._sendReq = function (conn, wantSeq, count, wantInit) {
      st.reqSent += 1
      return origSendReq(conn, wantSeq, count, wantInit)
    }

    room.on('media', (m) => {
      if (m.bootstrap) {
        st.bootstrapRecv += 1
        st.bootstrapWatermark = Number(m.seq)
        const insp = inspectBootstrap(m.payload, st.bootstrapWatermark, chunkAt)
        st.bootstrapOk = insp.ebml
        st.bootstrapKeyframe = insp.keyframeStart
        st.bootstrapTailEndOk = insp.tailEndMatches
        if (st.initLatencyMs === null) st.initLatencyMs = Date.now() - st.joinedAt
        // 延迟开播模式下，initLatencyMs 会把「等开播的延迟」也算进去，
        // 口径不可比；另记一个「开播 → 拿到 init」的延迟。
        if (st.initAfterPubMs === null && typeof pubStartAt !== 'undefined') {
          st.initAfterPubMs = Math.max(0, Date.now() - pubStartAt)
        }
        // 二次 bootstrap = 缺口在 GAP_TIMEOUT_MS 内没补回来，退回重同步。
        // 这本身是个真实的可靠性信号，单列统计。
        if (st.bootstrapRecv > 1) st.bootstrapReboots += 1
        // ⚠️ 关键口径：bootstrap 尾段的最后一个字节就是水位线那一片，
        // 所以本节点在 bootstrap 之后「已经连续拥有」到 watermark 为止的字节。
        // 必须把 expectNext 推进到 watermark+1，否则下一片媒体会被当成
        // 一大段空洞（实测：6×50 的 4054 个「洞」里绝大多数是这个假象）。
        st.expectNext = st.bootstrapWatermark + 1
        st.lastSeq = st.bootstrapWatermark
        st.firstSeq = st.firstSeq === null ? st.bootstrapWatermark : st.firstSeq
        return
      }
      st.mediaCount += 1
      const seq = Number(m.seq)
      if (st.bootstrapRecv === 0) st.mediaBeforeInit += 1
      if (st.firstSeq === null) st.firstSeq = seq
      if (seq <= st.lastSeq) {
        st.dupSeq += 1
        if (seq < st.lastSeq) st.oooSeq += 1
      }
      if (st.expectNext !== null && seq > st.expectNext) {
        st.holes += seq - st.expectNext
        if (st.holeSamples.length < 6) st.holeSamples.push({ expect: st.expectNext, got: seq })
      }
      st.expectNext = seq + 1
      st.lastSeq = seq
      // 内容校验：收到的分片必须和主播发出的那一片逐字节一致
      const h = hashAt(seq)
      if (h && sha256(m.payload) !== h) st.contentMismatch += 1
    })
    room.on('peer', () => { st.conns = room.conns.size })

    instances.push(st)
    byId.set(st.peerIdHex, st)
    await room.start()
    st.conns = room.conns.size
    return st
  }

  // ── 1) 主播上线并开始推流 ─────────────────────────────────────
  if (!noPub) {
    const pubSt = await spawnPeer(0, 'pub')
    publisher = pubSt.room
    pubFramer = new WebMFramer()
    // 主播侧：init 段 + 关键帧尾巴（与 p2p-hub.js:133 同口径）
    publisher.getBootstrap = () => {
      const init = pubFramer.initSegment
      const tail = pubFramer.lateJoinTail()
      if (!init && !tail) return null
      const parts = []
      if (init) parts.push(init)
      if (tail) parts.push(tail)
      return { bytes: Buffer.concat(parts), watermark: publisher.outSeq }
    }
    pubSt.batch = 0
    console.log(`[scale] 主播已上线 (peer ${pubSt.peerIdHex.slice(0, 8)})，开始推流`)
  } else {
    console.log('[scale] --no-pub：本进程不建主播（多进程分组实验）')
  }

  const cpuStart = process.cpuUsage()
  // 事件循环延迟：单进程承载 N 个 DHT 实例时，循环被排队拖慢，
  // 会把 hyperdht 的握手超时（10 s，见 node_modules/hyperdht/lib/connect.js:245）
  // 顶穿 —— 这是「发现了候选却连不上」的直接证据。
  const eld = monitorEventLoopDelay({ resolution: 20 })
  eld.enable()
  // 分段采样用：每批/每 10 s 拍一次快照，用来对齐「批次越到后面越慢」与「循环延迟越到后面越大」
  const eldSeg = monitorEventLoopDelay({ resolution: 20 })
  eldSeg.enable()
  const publishStart = Date.now()
  pubStartAt = publishStart + pubStartDelayMs
  if (!noStream && publisher) {
    const publishTimer = setInterval(() => {
      // 延迟开播：到点之前既不喂 framer 也不发分片，
      // 保证所有 peer 都在「流还没开始」的状态下入网。
      if (Date.now() < pubStartAt) return
      const chunk = allChunks[pubChunkIdx % totalChunks]
      pubChunkIdx += 1
      pubFramer.push(chunk)
      publisher.publishMedia(chunk)
    }, publishInterval)
    publishTimer.unref()
    globalThis.__publishTimer = publishTimer
    if (pubStartDelayMs > 0) {
      console.log(`[scale] 主播延迟开播 ${pubStartDelayMs} ms（等所有 peer 入网后再发流）`)
    }
  } else {
    console.log('[scale] --no-stream：只测发现层，不推流')
  }

  // ── 2) 分批加入 peer ──────────────────────────────────────────
  const batches = []
  let nextIdx = noPub ? 0 : 1
  for (let b = 0; nextIdx < peerCount; b++) {
    const batchNo = b + 1
    const size = Math.min(batchSize, peerCount - nextIdx)
    const bt = Date.now()
    for (let i = 0; i < size; i++) {
      const st = await spawnPeer(nextIdx, 'peer')
      st.batch = batchNo
      nextIdx += 1
      await sleep(staggerMs)
    }
    const elapsed = Date.now() - bt
    const mem = Math.round(process.memoryUsage().rss / 1024 / 1024)
    const segP99 = Number((eldSeg.percentile(99) / 1e6).toFixed(1))
    const segMax = Number((eldSeg.max / 1e6).toFixed(1))
    batches.push({
      batch: batchNo,
      size,
      tookMs: elapsed,
      atMs: Date.now() - publishStart,
      rssMB: mem,
      eldP99Ms: segP99,
      eldMaxMs: segMax,
    })
    eldSeg.reset()
    console.log(
      `[scale] 第 ${batchNo} 批：+${size} peer（累计 ${nextIdx}/${peerCount}）耗时 ${elapsed} ms，` +
      `距开播 ${Math.round((pubStartAt - Date.now()) / 1000)} s，RSS ${mem} MB，事件循环延迟 p99=${segP99} ms`
    )
    if (nextIdx < peerCount) await sleep(batchGapMs)
  }

  // ── 3) 观察期 ────────────────────────────────────────────────
  const waitToPub = pubStartAt - Date.now()
  if (waitToPub > 0) {
    console.log(`[scale] 全部 ${nextIdx} 个实例已加入，等待主播开播 ${waitToPub} ms`)
    await sleep(waitToPub)
  }
  // 观察期终点：给了 --stop-at 就用**共同停止时刻**，否则用本进程自己的 runMs 窗口。
  const watchStart = Date.now()
  let watchEnd = watchStart + runMs
  if (stopAt > 0) {
    if (stopAt > Date.now()) {
      watchEnd = stopAt
      console.log(`[scale] 使用共同停止时刻 --stop-at=${stopAt}（本进程观察期 ${stopAt - watchStart} ms）`)
    } else {
      console.log(`[scale] ⚠ --stop-at=${stopAt} 已过期（现在 ${Date.now()}），退回本进程 runMs 窗口`)
    }
  }
  console.log(`[scale] 进入 ${watchEnd - watchStart} ms 观察期（从主播开播时刻起算）`)
  const watchSamples = []
  while (Date.now() < watchEnd) {
    // 末段用「剩余时间」而不是固定 10 s：否则各进程会在共同停止时刻之后
    // 最多再漂 10 s 才退出，观察期终点就又不齐了。
    await sleep(Math.min(10000, Math.max(1, watchEnd - Date.now())))
    const mem = Math.round(process.memoryUsage().rss / 1024 / 1024)
    const gotInit = instances.filter((s) => s.bootstrapRecv > 0).length
    const wP99 = Number((eldSeg.percentile(99) / 1e6).toFixed(1))
    const wMax = Number((eldSeg.max / 1e6).toFixed(1))
    watchSamples.push({
      atMs: Date.now() - watchStart,
      gotInit,
      rssMB: mem,
      eldP99Ms: wP99,
      eldMaxMs: wMax,
    })
    eldSeg.reset()
    console.log(
      `[scale] 观察 ${Date.now() - watchStart} ms | 已拿 init=${gotInit}/${instances.length}` +
      ` | 已发布=${publisher ? publisher.outSeq : 0} | RSS ${mem} MB | 事件循环延迟 p99=${wP99} ms`
    )
  }

  // ── 4) 采样与统计 ────────────────────────────────────────────
  // 主播进程晚一点采样（见 --settle-ms 的说明）：保证候选集快照不早于任何活边快照。
  if (settleMs > 0) {
    console.log(`[scale] 采样前额外等待 --settle-ms=${settleMs} ms`)
    await sleep(settleMs)
  }
  clearInterval(globalThis.__publishTimer)
  eld.disable()
  eldSeg.disable()
  const pubOutSeq = publisher ? publisher.outSeq : 0
  const cpu = process.cpuUsage(cpuStart)

  const peers = instances.filter((s) => s.role !== 'pub')
  const gotInit = peers.filter((s) => s.bootstrapRecv > 0)
  const latencies = gotInit.map((s) => s.initLatencyMs).filter((x) => x !== null)
  const afterPubLatencies = gotInit.map((s) => s.initAfterPubMs).filter((x) => x !== null && x !== undefined)

  const parentOf = new Map()
  for (const s of instances) {
    const pid = s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null
    parentOf.set(s.peerIdHex, pid)
    s.parentId = pid
  }
  const childrenCount = new Map()
  for (const [, pid] of parentOf) {
    if (!pid) continue
    childrenCount.set(pid, (childrenCount.get(pid) || 0) + 1)
  }
  const depthOf = (hex) => {
    let d = 0
    let cur = hex
    const seen = new Set()
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const p = parentOf.get(cur)
      if (!p) break
      cur = p
      d += 1
    }
    return d
  }
  const depths = instances.map((s) => depthOf(s.peerIdHex))
  // peerId -> 实例（用于把踢人事件里的 victim 补上真值：批次 / 角色 / children 数）
  const byPeerId = new Map(instances.map((s) => [s.peerIdHex, s]))
  // 把各实例的直方图合并（分布统计不能靠会被截断的明细数组）
  const mergeHist = (key) => {
    const out = {}
    for (const s of instances) {
      const h = s.room.stats[key]
      if (!h) continue
      for (const [k, v] of Object.entries(h)) out[k] = (out[k] || 0) + v
    }
    return out
  }
  const orphans = peers.filter((s) => !parentOf.get(s.peerIdHex))
  const fanouts = [...childrenCount.values()].sort((a, b) => b - a)

  // ── 步骤 4：父边成环检测（把「会不会成环」变成报告里的一个数字）────────
  //
  // 父边图 = 「每个 peer 指向它自报的上游」的有向图。
  // 沿父链走时如果回到已经访问过的节点，就是一个**有向环**。
  // （互选 = 2 元环，也会被这个检测抓到。）
  const parentCycleInfo = (() => {
    const state = new Map() // 0 未访问 / 1 在当前路径上 / 2 已完成
    const cycles = []
    for (const id of parentOf.keys()) {
      if (state.get(id) === 2) continue
      const path = []
      let cur = id
      while (cur && state.get(cur) !== 2) {
        if (state.get(cur) === 1) {
          const at = path.indexOf(cur)
          if (at >= 0) cycles.push(path.slice(at).concat(cur))
          break
        }
        state.set(cur, 1)
        path.push(cur)
        cur = parentOf.get(cur)
      }
      for (const x of path) state.set(x, 2)
    }
    let mutualPairs = 0
    for (const [id, pid] of parentOf) if (pid && parentOf.get(pid) === id) mutualPairs += 1
    return { count: cycles.length, mutualPairs, cycles }
  })()
  const parentCycleMembers = parentCycleInfo.cycles.map((cyc) =>
    cyc.map((pid) => {
      const inst = byPeerId.get(pid)
      return inst ? { idx: inst.idx, role: inst.role, batch: inst.batch } : { peerId: pid }
    })
  )

  // ── 步骤 4：孤儿成分诊断 ────────────────────────────────────────
  //
  // 上一轮只看到「45 个孤儿」，没看到它们**卡在哪**。两种可能：
  //  (A) 它们的邻居全都没有已知 hop -> 所在连通分量里没有锚点（无解）；
  //  (B) 它们的邻居里有已知 hop 的 -> 是「没选中」而不是「没法选」。
  // 这两种可能对应完全不同的修法，所以先量清楚。
  const HOP_UNKNOWN = 0xffff
  const neighborStats = (room) => {
    let knownHop = 0
    let unknownHop = 0
    let anchored = 0
    let total = 0
    for (const p of room.peers.values()) {
      total += 1
      if (p.hop !== HOP_UNKNOWN) knownHop += 1
      else unknownHop += 1
      if (p.parentId) anchored += 1
    }
    return { total, knownHop, unknownHop, anchored }
  }
  const orphanStats = orphans.map((s) => ({ s, nb: neighborStats(s.room) }))
  const orphanNoAnchor = orphanStats.filter((o) => o.nb.knownHop === 0)
  const orphanWithAnchor = orphanStats.filter((o) => o.nb.knownHop > 0)
  const orphanIsolated = orphanStats.filter((o) => o.nb.total === 0)

  const summary = {
    instances: instances.length,
    publisher: publisher ? 1 : 0,
    audience: peers.length,
    published: pubOutSeq,
    gotInit: gotInit.length,
    gotInitOfAudience: `${gotInit.length}/${peers.length}`,
    noInit: peers.length - gotInit.length,
    initEbmlOk: peers.filter((s) => s.bootstrapOk).length,
    initKeyframeStart: peers.filter((s) => s.bootstrapKeyframe).length,
    initTailEndMatches: peers.filter((s) => s.bootstrapTailEndOk).length,
    bootstrapStaleDropped: peers.reduce((n, s) => n + s.bootstrapStaleDrop, 0),
    peersWithMediaBeforeInit: peers.filter((s) => s.mediaBeforeInit > 0).length,
    initLatencyMs: {
      p50: pct(latencies, 50),
      p95: pct(latencies, 95),
      max: latencies.length ? Math.max(...latencies) : null,
    },
    // 延迟开播对照组的可比口径：开播 -> 拿到 init
    initAfterPubMs: {
      p50: pct(afterPubLatencies, 50),
      p95: pct(afterPubLatencies, 95),
      max: afterPubLatencies.length ? Math.max(...afterPubLatencies) : null,
    },
    initLatencyNote: pubStartDelayMs > 0
      ? '延迟开播模式：initLatencyMs 含等待开播的时长，不可与其它组直接比；用 initAfterPubMs'
      : 'initLatencyMs = 加入网络 -> 拿到 init',
    peersWithHoles: peers.filter((s) => s.holes > 0).length,
    totalHoles: peers.reduce((n, s) => n + s.holes, 0),
    // 二次 bootstrap（重同步）计数：发生 ≥1 次的 peer 数 / 总次数
    peersWithReboot: peers.filter((s) => s.bootstrapReboots > 0).length,
    rebootTotal: peers.reduce((n, s) => n + s.bootstrapReboots, 0),
    // 只看「只发生过一次 bootstrap」的 peer 的空洞：这部分不受重同步口径影响
    singleBootstrapPeers: peers.filter((s) => s.bootstrapRecv === 1).length,
    singleBootstrapHoles: peers.filter((s) => s.bootstrapRecv === 1).reduce((n, s) => n + s.holes, 0),
    singleBootstrapPeersWithHoles: peers.filter((s) => s.bootstrapRecv === 1 && s.holes > 0).length,
    dupSeqTotal: peers.reduce((n, s) => n + s.dupSeq, 0),
    oooSeqTotal: peers.reduce((n, s) => n + s.oooSeq, 0),
    contentMismatchTotal: peers.reduce((n, s) => n + s.contentMismatch, 0),
    orphans: orphans.length,
    // ── 步骤 4：孤儿成分（上面 A/B 两种可能的分布）──
    orphanNoAnchorCount: orphanNoAnchor.length,
    orphanWithAnchorCount: orphanWithAnchor.length,
    orphanIsolatedCount: orphanIsolated.length,
    orphanKnownHopNeighborsTotal: orphanStats.reduce((n, o) => n + o.nb.knownHop, 0),
    orphanAnchoredNeighborsTotal: orphanStats.reduce((n, o) => n + o.nb.anchored, 0),
    // 全网视角：每个 peer 的邻居里有几个已知 hop 的
    peerKnownHopNeighborsTotal: instances.reduce((n, s) => n + neighborStats(s.room).knownHop, 0),
    zeroConnPeers: peers.filter((s) => s.room.conns.size === 0).length,
    discoveredNothing: peers.filter((s) => s.room.swarm && s.room.swarm.peers.size === 0).length,
    maxDepth: Math.max(...depths),
    depthHist: depths.reduce((acc, d) => { acc[d] = (acc[d] || 0) + 1; return acc }, {}),
    maxFanout: fanouts[0] || 0,
    fanoutTop: fanouts.slice(0, 8),
    // ── 步骤 4：父边成环检测结果（0 = 本次跑批的父边森林无环）──
    parentGraphCycleCount: parentCycleInfo.count,
    parentGraphMutualPairs: parentCycleInfo.mutualPairs,
    parentGraphCycleMembers: parentCycleMembers,
    initRequestedTotal: instances.reduce((n, s) => n + s.room.stats.initRequested, 0),
    relayBootstrapSentTotal: instances.reduce((n, s) => n + s.room.stats.relayBootstrapSent, 0),
    bootstrapSentTotal: instances.reduce((n, s) => n + s.room.stats.bootstrapSent, 0),
    relayedTotal: instances.reduce((n, s) => n + s.room.stats.relayed, 0),
    bytesOutTotal: instances.reduce((n, s) => n + s.room.stats.bytesOut, 0),
    // ---- 连接层 / 应答链诊断（步骤 1 插桩）----
    attachTotal: instances.reduce((n, s) => n + s.room.stats.attachTotal, 0),
    evictedTotal: instances.reduce((n, s) => n + s.room.stats.evicted, 0),
    attachRejectedTotal: instances.reduce((n, s) => n + s.room.stats.attachRejected, 0),
    peerTimeoutsTotal: instances.reduce((n, s) => n + s.room.stats.peerTimeouts, 0),
    pendingStateOkTotal: instances.reduce((n, s) => n + s.room.stats.pendingStateOk, 0),
    pendingStateLostTotal: instances.reduce((n, s) => n + s.room.stats.pendingStateLost, 0),
    pendingNowTotal: instances.reduce((n, s) => n + s.room.stats.pendingNow, 0),
    pendingSurvivalRate: (() => {
      const ok = instances.reduce((n, s) => n + s.room.stats.pendingStateOk, 0)
      const lost = instances.reduce((n, s) => n + s.room.stats.pendingStateLost, 0)
      const tot = ok + lost
      return tot ? Number((ok / tot).toFixed(4)) : null
    })(),
    initReqRecvTotal: instances.reduce((n, s) => n + s.room.stats.initReqRecv, 0),
    initAnsPubTotal: instances.reduce((n, s) => n + s.room.stats.initAnsPub, 0),
    initAnsPubNoDataTotal: instances.reduce((n, s) => n + s.room.stats.initAnsPubNoData, 0),
    initAnsSelfTotal: instances.reduce((n, s) => n + s.room.stats.initAnsSelf, 0),
    initAnsCachedTotal: instances.reduce((n, s) => n + s.room.stats.initAnsCached, 0),
    initAnsForwardTotal: instances.reduce((n, s) => n + s.room.stats.initAnsForward, 0),
    initAnsFailTotal: instances.reduce((n, s) => n + s.room.stats.initAnsFail, 0),
    evictEventsTotal: instances.reduce((n, s) => n + s.room.evictEvents.length, 0),
    evictEventsDropped: instances.reduce((n, s) => n + s.room.evictEventsDropped, 0),
    // ---- 步骤 2：替换策略 ----
    replaceMode,
    replacesTotal: instances.reduce((n, s) => n + (s.room.stats.replaces || 0), 0),
    replacesByNewcomerTotal: instances.reduce((n, s) => n + (s.room.stats.replacesByNewcomer || 0), 0),
    replacesByAdmissionTotal: instances.reduce((n, s) => n + (s.room.stats.replacesByAdmission || 0), 0),
    replaceCooldownSkipTotal: instances.reduce((n, s) => n + (s.room.stats.replaceCooldownSkip || 0), 0),
    replaceSelfCooldownSkipTotal: instances.reduce((n, s) => n + (s.room.stats.replaceSelfCooldownSkip || 0), 0),
    replaceNoVictimTotal: instances.reduce((n, s) => n + (s.room.stats.replaceNoVictim || 0), 0),
    replaceSkipNotNeedyTotal: instances.reduce((n, s) => n + (s.room.stats.replaceSkipNotNeedy || 0), 0),
    replaceSkipNoContentTotal: instances.reduce((n, s) => n + (s.room.stats.replaceSkipNoContent || 0), 0),
    replaceVictimHasContentTotal: instances.reduce((n, s) => n + (s.room.stats.replaceVictimHasContent || 0), 0),
    pendingAttachAdmittedTotal: instances.reduce((n, s) => n + (s.room.stats.pendingAttachAdmitted || 0), 0),
    pendingAttachGraceTotal: instances.reduce((n, s) => n + (s.room.stats.pendingAttachGrace || 0), 0),
    pendingAttachSettledTotal: instances.reduce((n, s) => n + (s.room.stats.pendingAttachSettled || 0), 0),
    pendingAttachExpiredTotal: instances.reduce((n, s) => n + (s.room.stats.pendingAttachExpired || 0), 0),
    replacedCountTotal: instances.reduce((n, s) => n + (s.room.stats.replacedCount || 0), 0),
    replacementQueuedTotal: instances.reduce((n, s) => n + (s.room.stats.replacementQueued || 0), 0),
    replacementDialsTotal: instances.reduce((n, s) => n + (s.room.stats.replacementDials || 0), 0),
    replacementReturnsTotal: instances.reduce((n, s) => n + (s.room.stats.replacementReturns || 0), 0),
    // ---- 步骤 4：门控改造 + hop 约束改造 ----
    gateMode,
    hopMode,
    replaceRelaxedNoLeafTotal: instances.reduce((n, s) => n + (s.room.stats.replaceRelaxedNoLeaf || 0), 0),
    replaceRelaxedVictimTotal: instances.reduce((n, s) => n + (s.room.stats.replaceRelaxedVictim || 0), 0),
    replaceRelaxedVictimHasChildrenTotal: instances.reduce((n, s) => n + (s.room.stats.replaceRelaxedVictimHasChildren || 0), 0),
    hopMonotoneHoldTotal: instances.reduce((n, s) => n + (s.room.stats.hopMonotoneHold || 0), 0),
    hopFollowUpstreamTotal: instances.reduce((n, s) => n + (s.room.stats.hopFollowUpstream || 0), 0),
    /** 父边破边次数（我与上游不满足 child = parent + 1）—— 成环的前兆 */
    hopEdgeDesyncTotal: instances.reduce((n, s) => n + (s.room.stats.hopEdgeDesync || 0), 0),
    hopEqualSwitchTotal: instances.reduce((n, s) => n + (s.room.stats.hopEqualSwitch || 0), 0),
    dialHopRelaxedAdmitTotal: instances.reduce((n, s) => n + (s.room.stats.dialHopRelaxedAdmit || 0), 0),
    // ---- 步骤 4 第二步：祖先集合守卫（防环机制）----
    /** 祖先守卫拦下「选它就成环」的候选次数 */
    ancestorGuardBlockedTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorGuardBlocked || 0), 0),
    /** 祖先守卫主动拆掉已成环父边的次数 */
    ancestorGuardBrokenEdgeTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorGuardBrokenEdge || 0), 0),
    /** 收到过对端祖先集合的次数 */
    ancestorBloomSeenTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorBloomSeen || 0), 0),
    /** 我的祖先集合发生变化（因而需要向下游广播）的次数 */
    ancestorBloomChangedTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorBloomChanged || 0), 0),
    /** 本地可见父链里检测到环的次数 */
    parentCycleDetectedTotal: instances.reduce((n, s) => n + (s.room.stats.parentCycleDetected || 0), 0),
    // ---- 第三轮 P1：精确祖先集合 + 确定性拆环 + 转发去重 ----
    ancestorExact,
    /** 收到过对端**精确**祖先集合的次数 */
    ancestorSetSeenTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorSetSeen || 0), 0),
    /** 本地精确祖先集合变化的次数 */
    ancestorSetChangedTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorSetChanged || 0), 0),
    /** 守卫按**精确集合**拦下候选的次数（确定性判定） */
    ancestorExactBlockedTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorExactBlocked || 0), 0),
    /** 守卫按 Bloom 拦下候选的次数（概率型判定，可能含误报） */
    ancestorBloomBlockedTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorBloomBlocked || 0), 0),
    /** 自愈破边时依据是精确集合的次数 */
    ancestorExactBrokenEdgeTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorExactBrokenEdge || 0), 0),
    /** 自愈破边时依据是 Bloom 的次数 */
    ancestorBloomBrokenEdgeTotal: instances.reduce((n, s) => n + (s.room.stats.ancestorBloomBrokenEdge || 0), 0),
    /** 确定性拆环实际断边的次数（环上 peerId 最大者） */
    parentCycleBrokenTotal: instances.reduce((n, s) => n + (s.room.stats.parentCycleBroken || 0), 0),
    /** 转发去重挡下的重复序号数 */
    forwardDedupSkippedTotal: instances.reduce((n, s) => n + (s.room.stats.forwardDedupSkipped || 0), 0),
    // ---- 第四轮 P1b：父边两阶段提交 ----
    proposalMode,
    /** 发出的要约数 */
    proposalSentTotal: instances.reduce((n, s) => n + (s.room.stats.proposalSent || 0), 0),
    /** 收到的要约数 */
    proposalReceivedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalReceived || 0), 0),
    /** 作为上游接受的要约数 */
    proposalAcceptedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalAccepted || 0), 0),
    /** 作为上游拒绝的要约数 */
    proposalRejectedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRejected || 0), 0),
    /** 拒绝理由 = 会成环 */
    proposalRejectedCycleTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRejectedCycle || 0), 0),
    /** 拒绝理由 = 互选（对方让步） */
    proposalRejectedMutualTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRejectedMutual || 0), 0),
    /** 我的要约被拒的次数 */
    proposalRejectReceivedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRejectReceived || 0), 0),
    /** 陈旧 / 重复 / 乱序 / 已撤回的要约被丢弃数 */
    proposalStaleTotal: instances.reduce((n, s) => n + (s.room.stats.proposalStale || 0), 0),
    /** 我撤回自己发出的要约数（互选让步 / 超时） */
    proposalWithdrawnTotal: instances.reduce((n, s) => n + (s.room.stats.proposalWithdrawn || 0), 0),
    /** 父边真正落定的次数（收到 ACCEPT） */
    proposalCommittedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalCommitted || 0), 0),
    /** 要约超时数 */
    proposalTimeoutTotal: instances.reduce((n, s) => n + (s.room.stats.proposalTimeout || 0), 0),
    /** 因「视图稳定窗口」推迟裁决的次数 */
    proposalSettleDelayedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalSettleDelayed || 0), 0),
    // ---- 第四轮 P1c：主播协同提交 ----
    proposalRoot,
    // ---- 第四轮 P4：多父边（冗余 / 热备上游）----
    /** P4 开关状态（on = 允许每个节点在主干之外再挂一条冗余父边） */
    multiParent,
    /** 把要约**向上路由**给上游的次数 */
    proposalRoutedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRouted || 0), 0),
    /** 主播裁决的要约总数 */
    proposalRootDecidedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootDecided || 0), 0),
    /** 主播批准的父边数 */
    proposalRootApprovedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootApproved || 0), 0),
    /** 主播拒绝的父边数 */
    proposalRootRejectedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootRejected || 0), 0),
    /** 主播因「成环」拒绝的次数（回溯路径里已有提议者） */
    proposalRootRejectedCycleTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootRejectedCycle || 0), 0),
    /** 主播因「回溯链断」保守拒绝的次数 */
    proposalRootPathUnknownTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootPathUnknown || 0), 0),
    /** 中转节点把决定向下转发的次数 */
    proposalResultForwardedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalResultForwarded || 0), 0),
    // ---- 第四轮 P1c-v2：多跳路由 + 候选边集合 ----
    /** 向上路由**失败**的次数（没有上游 / 上游写不出去）—— liveness 的直接代价 */
    proposalRouteFailedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRouteFailed || 0), 0),
    /** 主播候选边集合里新增的边数（只增不删，所以它就是「候选集膨胀」的度量） */
    proposalRootCandidatesTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootCandidates || 0), 0),
    /** 主播收到撤回并**记账**的次数（不删候选边） */
    proposalRootWithdrawTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootWithdraw || 0), 0),
    /** 父边**真的换了**的次数（首次落定不算）—— 重挂载频率 */
    parentChangedTotal: instances.reduce((n, s) => n + (s.room.stats.parentChanged || 0), 0),
    /** root 模式下因「对端不支持两阶段提交」被跳过的候选数 */
    proposalRootSkippedUnsupportedTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootSkippedUnsupported || 0), 0),
    /** root 模式下「未批准直连成边」被拦下的次数（旁路必须为 0，否则真保证失效） */
    proposalRootBlockedDirectTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootBlockedDirect || 0), 0),
    /** 因 root 打开而**强制**打开两阶段提交的实例数（0 或 1；本开关默认已开两阶段提交） */
    proposalRootForcedModeTotal: instances.reduce((n, s) => n + (s.room.stats.proposalRootForcedMode || 0), 0),
    // ---- P1c-v2：INV-ROOT 第 (1) 条「活边 ⊆ 候选边」的可执行断言 ----
    /** 主播候选集里的**孩子数**（集合里有多少个节点有过候选父边） */
    proposalRootCandidateChildren: publisher ? publisher._rootApproved.size : 0,
    /** 主播候选集里的**候选边总数**（只增不删 -> 它随时间膨胀，是 liveness 的代价） */
    proposalRootCandidateEdges: publisher
      ? [...publisher._rootApproved.values()].reduce((n, s) => n + (s ? s.size : 0), 0)
      : 0,
    /**
     * 主播候选边的**完整列表** [[childHex, parentHex], ...]。
     * 有了它才能在**跨进程**层面逐条核对「活边 ⊆ 候选边」
     * （合并器拿到全局活边后逐条查表），而不是只做进程内下界。
     */
    proposalRootCandidateEdgeList: publisher
      ? [...publisher._rootApproved.entries()].flatMap(([child, set]) =>
          [...(set || [])].map((parent) => [child, parent])
        )
      : [],
    /**
     * 「活边 ⊆ 候选边」：本进程内每个 peer 的**已落定**父边，
     * 必须在主播的候选边集合里（root 模式下父边只可能由主播批准产生）。
     *
     * 范围说明：别的进程的 peer 表不在这里，所以跨进程的活边查不到 ——
     * 这个数是**下界**（只统计本进程内可见的活边）。
     */
    proposalRootLiveEdgesNotApproved: publisher
      ? instances
          .filter((s) => s.role !== 'pub' && s.room.parentPeerId)
          .reduce((n, s) => {
            const set = publisher._rootApproved.get(s.room.peerId.toString('hex'))
            const ok = set && set.has(s.room.parentPeerId.toString('hex'))
            return n + (ok ? 0 : 1)
          }, 0)
      : 0,
    // ---- P4：冗余（热备）父边 ----
    /**
     * P4：**冗余活边**的完整列表 [[childHex, parentHex], ...]。
     * 冗余边也是一条真实的上行边 -> 「活边 ⊆ 候选边」必须**同时**覆盖它，
     * 否则 P1c 的真保证在冗余边上就破了。
     * 跨进程核对由合并器拿全局活边逐条查主播候选集完成。
     */
    secondaryEdgeList: instances
      .filter((s) => s.role !== 'pub' && s.room.secondaryParentPeerId)
      .map((s) => [s.peerIdHex, s.room.secondaryParentPeerId.toString('hex')]),
    /** 冗余边**本进程内**不在主播候选集里的条数（应为 0） */
    secondaryLiveEdgesNotApproved: publisher
      ? instances
          .filter((s) => s.role !== 'pub' && s.room.secondaryParentPeerId)
          .reduce((n, s) => {
            const set = publisher._rootApproved.get(s.room.peerId.toString('hex'))
            const ok = set && set.has(s.room.secondaryParentPeerId.toString('hex'))
            return n + (ok ? 0 : 1)
          }, 0)
      : 0,
    /** 持有冗余父边的节点数 */
    secondaryParentPeers: instances.filter((s) => s.room.secondaryParentPeerId).length,
    /**
     * **主干与冗余指向同一个对端**的节点数（`secondaryAlsoPrimary`）。
     * 同一个对端既是主干又是冗余 = 冗余形同虚设（断链时没有第二条边可提升），
     * 且「冗余活边 ⊆ 候选边」的核对口径自相矛盾。必须恒为 0。
     */
    secondaryAlsoPrimaryPeers: instances.filter((s) =>
      s.room.secondaryParentPeerId && s.room.parentPeerId &&
      s.room.secondaryParentPeerId.toString('hex') === s.room.parentPeerId.toString('hex')).length,
    multiParentSecondarySentTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondarySent || 0), 0),
    multiParentSecondaryAcceptedTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryAccepted || 0), 0),
    multiParentSecondaryRejectedTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryRejected || 0), 0),
    multiParentSecondaryTimeoutTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryTimeout || 0), 0),
    multiParentSecondaryCommittedTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryCommitted || 0), 0),
    multiParentSecondaryLostTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryLost || 0), 0),
    multiParentSecondaryBrokenTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentSecondaryBroken || 0), 0),
    multiParentPromotedTotal: instances.reduce((n, s) => n + (s.room.stats.multiParentPromoted || 0), 0),
    multiParentPromotionMsMax: Math.max(0, ...instances.map((s) => s.room.stats.multiParentPromotionMsMax || 0)),
    /** 冗余边与主干撞车的拒绝次数（修复前 = 冗余边和主干边指向同一个对端） */
    multiParentSecondaryConflictPrimaryTotal: instances.reduce(
      (n, s) => n + (s.room.stats.multiParentSecondaryConflictPrimary || 0), 0),
    /** 冗余边回应「对不上目标」被拒的次数（回应串台；应为 0） */
    multiParentSecondaryTargetMismatchTotal: instances.reduce(
      (n, s) => n + (s.room.stats.multiParentSecondaryTargetMismatch || 0), 0),
    /**
     * 主干落定到与冗余相同的对端时，冗余边被丢弃的次数。
     * 正常应为 0；非 0 说明确实发生过「两条要约打同一个对端」的竞态
     * （冗余 ACCEPT 先回、主干 ACCEPT 后回）。
     */
    multiParentSecondaryDroppedByPrimaryTotal: instances.reduce(
      (n, s) => n + (s.room.stats.multiParentSecondaryDroppedByPrimary || 0), 0),
    /**
     * P4 诊断轨迹：每个节点的冗余边事件（send / commit / conflict / mismatch）。
     * 与 `rootTrace` 对齐用：只有「同一个 (提议者, 目标, 版本)」两边都有记录，
     * 才能说这条冗余活边是主播批准过的那一条。
     */
    mpTrace: instances.map((s) => ({ p: s.peerIdHex, e: s.room._mpTrace || [] })),
    /** 主播裁决轨迹（approve / reject-cycle / stale-*） */
    rootTrace: publisher ? publisher._rootTrace || [] : [],
    /** 恢复事件数（对照 = 重新选举恢复；实验 = 本地提升恢复）—— 两组同一口径 */
    parentRecoveryCountTotal: instances.reduce((n, s) => n + (s.room.stats.parentRecoveryCount || 0), 0),
    parentRecoveryMsMax: Math.max(0, ...instances.map((s) => s.room.stats.parentRecoveryMsMax || 0)),
    parentRecoveryMsTotal: instances.reduce((n, s) => n + (s.room.stats.parentRecoveryMsTotal || 0), 0),
    // ---- 步骤 3：候选容量信号 ----
    capacitySignal,
    candCapacityItemsWithRoomTotal: instances.reduce((n, s) => n + (s.room.stats.candCapacityItemsWithRoom || 0), 0),
    candFreeSlotsUnknownTotal: instances.reduce((n, s) => n + (s.room.stats.candFreeSlotsUnknown || 0), 0),
    candCapacityItemsRecvTotal: instances.reduce((n, s) => n + (s.room.stats.candCapacityItemsRecv || 0), 0),
    peerFreeSlotsReportedTotal: instances.reduce((n, s) => n + (s.room.stats.peerFreeSlotsReported || 0), 0),
    dialPreferFreeTotal: instances.reduce((n, s) => n + (s.room.stats.dialPreferFree || 0), 0),
    dialFallbackFullTotal: instances.reduce((n, s) => n + (s.room.stats.dialFallbackFull || 0), 0),
    candRoomBlockedByHopTotal: instances.reduce((n, s) => n + (s.room.stats.candRoomBlockedByHop || 0), 0),
    // 不可截断的分布统计
    evictHopHist: mergeHist('evictHopHist'),
    evictKindHist: mergeHist('evictKindHist'),
    evictWithInitTotal: instances.reduce((n, s) => n + (s.room.stats.evictWithInit || 0), 0),
    evictWithMediaTotal: instances.reduce((n, s) => n + (s.room.stats.evictWithMedia || 0), 0),
    evictLeafTotal: instances.reduce((n, s) => n + (s.room.stats.evictLeaf || 0), 0),
    evictHasChildrenTotal: instances.reduce((n, s) => n + (s.room.stats.evictHasChildren || 0), 0),
    evictInPubTreeTotal: instances.reduce((n, s) => n + (s.room.stats.evictInPubTree || 0), 0),
    evictMeanAgeMs: (() => {
      const tot = instances.reduce((n, s) => n + (s.room.stats.evictAgeMsTotal || 0), 0)
      const cnt = instances.reduce((n, s) => n + s.room.stats.evicted, 0)
      return cnt ? Math.round(tot / cnt) : null
    })(),
    closedByReason: mergeHist('closedByReason'),
    pendingLostByReason: mergeHist('pendingLostByReason'),
    // 不变量自检（插桩口径自洽性）：每次接入最终要么拿到状态、要么掉线、要么还在待定
    invariantAttach: (() => {
      const a = instances.reduce((n, s) => n + s.room.stats.attachTotal, 0)
      const ok = instances.reduce((n, s) => n + s.room.stats.pendingStateOk, 0)
      const lost = instances.reduce((n, s) => n + s.room.stats.pendingStateLost, 0)
      const now = instances.reduce((n, s) => n + s.room.stats.pendingNow, 0)
      return { attachTotal: a, pendingStateOk: ok, pendingStateLost: lost, pendingNow: now, balanced: a === ok + lost + now }
    })(),
    // 不变量自检：每个收到的 wantInit 请求恰好落到一种应答分支
    invariantInitReq: (() => {
      const req = instances.reduce((n, s) => n + s.room.stats.initReqRecv, 0)
      const ans = instances.reduce((n, s) => n + s.room.stats.initAnsPub + s.room.stats.initAnsPubNoData +
        s.room.stats.initAnsSelf + s.room.stats.initAnsCached + s.room.stats.initAnsForward + s.room.stats.initAnsFail, 0)
      return { initReqRecv: req, initAnsTotal: ans, balanced: req === ans }
    })(),
    // 不变量自检：父边森林**无环**（步骤 4 的 hop 改造验收条件）
    // 判定要求：既没有有向环，也没有互选对（二元环）；
    // 破边次数（hopEdgeDesync）与守卫拦下次数**单独报出**，不混进判定 ——
    // 「破边发生过但没成环」是设计预期内的中间状态。
    invariantNoCycle: (() => {
      const desync = instances.reduce((n, s) => n + (s.room.stats.hopEdgeDesync || 0), 0)
      const guardBlocked = instances.reduce((n, s) => n + (s.room.stats.ancestorGuardBlocked || 0), 0)
      const broken = instances.reduce((n, s) => n + (s.room.stats.ancestorGuardBrokenEdge || 0), 0)
      const detected = instances.reduce((n, s) => n + (s.room.stats.parentCycleDetected || 0), 0)
      const exactBlocked = instances.reduce((n, s) => n + (s.room.stats.ancestorExactBlocked || 0), 0)
      const bloomBlocked = instances.reduce((n, s) => n + (s.room.stats.ancestorBloomBlocked || 0), 0)
      const exactBroken = instances.reduce((n, s) => n + (s.room.stats.ancestorExactBrokenEdge || 0), 0)
      const bloomBroken = instances.reduce((n, s) => n + (s.room.stats.ancestorBloomBrokenEdge || 0), 0)
      const cycleBroken = instances.reduce((n, s) => n + (s.room.stats.parentCycleBroken || 0), 0)
      return {
        parentGraphCycleCount: parentCycleInfo.count,
        mutualPairs: parentCycleInfo.mutualPairs,
        hopEdgeDesync: desync,
        ancestorGuardBlocked: guardBlocked,
        ancestorGuardBrokenEdge: broken,
        parentCycleDetected: detected,
        ancestorExactBlocked: exactBlocked,
        ancestorBloomBlocked: bloomBlocked,
        ancestorExactBrokenEdge: exactBroken,
        ancestorBloomBrokenEdge: bloomBroken,
        parentCycleBroken: cycleBroken,
        balanced: parentCycleInfo.count === 0 && parentCycleInfo.mutualPairs === 0,
      }
    })(),
    cpuSeconds: Math.round((cpu.user + cpu.system) / 1e6),
    // monitorEventLoopDelay 的直方图单位是纳秒，这里统一换算成毫秒
    eventLoopDelayMs: {
      mean: Number((eld.mean / 1e6).toFixed(1)),
      p50: Number((eld.percentile(50) / 1e6).toFixed(1)),
      p99: Number((eld.percentile(99) / 1e6).toFixed(1)),
      max: Number((eld.max / 1e6).toFixed(1)),
    },
    batchEld: batches.map((b) => ({
      batch: b.batch,
      tookMs: b.tookMs,
      rssMB: b.rssMB,
      eldP99Ms: b.eldP99Ms,
      eldMaxMs: b.eldMaxMs,
    })),
    watchEld: watchSamples,
    rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
  }

  // 判定阈值
  const checks = [
    { name: '所有观众都拿到 init（bootstrap）', ok: summary.noInit === 0, detail: `${summary.gotInit}/${peers.length}` },
    { name: 'bootstrap 以 EBML 头开头', ok: summary.initEbmlOk === summary.gotInit, detail: `${summary.initEbmlOk}/${summary.gotInit}` },
    { name: 'bootstrap 尾段从关键帧 Cluster 开始', ok: summary.initKeyframeStart === summary.gotInit, detail: `${summary.initKeyframeStart}/${summary.gotInit}` },
    { name: 'bootstrap 尾段末字节 == 水位线那片末字节', ok: summary.initTailEndMatches === summary.gotInit, detail: `${summary.initTailEndMatches}/${summary.gotInit}` },
    { name: 'init 之后分片无空洞', ok: summary.totalHoles === 0, detail: `holes=${summary.totalHoles}` },
    { name: '只发生过一次 bootstrap 的 peer 无空洞', ok: summary.singleBootstrapHoles === 0, detail: `peers=${summary.singleBootstrapPeers} holes=${summary.singleBootstrapHoles}` },
    { name: '收到的分片内容与主播逐片一致', ok: summary.contentMismatchTotal === 0, detail: `mismatch=${summary.contentMismatchTotal}` },
    { name: '无重复/乱序分片', ok: summary.dupSeqTotal === 0, detail: `dup=${summary.dupSeqTotal}` },
    { name: '无孤儿 peer（都在树上）', ok: summary.orphans === 0, detail: `orphans=${summary.orphans}` },
    {
      name: 'init 请求延迟 < 4s 缺口超时',
      ok: pubStartDelayMs > 0
        ? (summary.initAfterPubMs.max || 0) < 4000
        : (summary.initLatencyMs.max || 0) < 4000,
      detail: pubStartDelayMs > 0
        ? `max(开播后)=${summary.initAfterPubMs.max} ms`
        : `max=${summary.initLatencyMs.max} ms`,
    },
    {
      name: '父边森林无环（步骤 4 hop 改造验收条件）',
      ok: summary.invariantNoCycle.balanced,
      detail: `cycles=${summary.parentGraphCycleCount} mutual=${summary.parentGraphMutualPairs} hopEdgeDesync=${summary.invariantNoCycle.hopEdgeDesync}`,
    },
    {
      // 祖先守卫的**可观测性**判定（不是「守卫一定拦住了什么」）：
      //  - 无环、无互选、无本地父链环检测 —— 结构不变量的硬要求；
      //  - 守卫开着时，必须**真的拿到过**祖先集合数据（bloomSeen>0），
      //    否则「没成环」可能只是因为「守卫根本没数据可用」，
      //    那样就不能说守卫生效了（这才是这一项有意义的判据）。
      //  - blocked / broken 是观测计数（拦下 / 自愈破边的次数），不作为通过条件：
      //    「没遇到闭环风险」和「遇到了但被拦住」都算好结果。
      name: '祖先集合守卫有数据可用且未观测到成环',
      ok: summary.invariantNoCycle.balanced
        && summary.invariantNoCycle.parentCycleDetected === 0
        && (ancestorGuard
          ? (ancestorExact ? summary.ancestorSetSeenTotal > 0 : summary.ancestorBloomSeenTotal > 0)
          : true),
      detail: `blocked=${summary.invariantNoCycle.ancestorGuardBlocked}(exact=${summary.invariantNoCycle.ancestorExactBlocked},bloom=${summary.invariantNoCycle.ancestorBloomBlocked}) broken=${summary.invariantNoCycle.ancestorGuardBrokenEdge}(exact=${summary.invariantNoCycle.ancestorExactBrokenEdge},bloom=${summary.invariantNoCycle.ancestorBloomBrokenEdge}) cycleBroken=${summary.invariantNoCycle.parentCycleBroken} detected=${summary.invariantNoCycle.parentCycleDetected} setSeen=${summary.ancestorSetSeenTotal} bloomSeen=${summary.ancestorBloomSeenTotal} guard=${ancestorGuard ? 'on' : 'off'} exact=${ancestorExact ? 'on' : 'off'}`,
    },
    {
      // 第四轮 P1b：两阶段提交的**可观测性**判定。
      //  - 父边必须真的走过「双方同意」通道（proposalCommitted > 0），
      //    否则「没成环」可能只是因为「根本没走两阶段提交」；
      //  - parentCycleDetected 单独列出：它是「运行期观测到瞬时父链环」的读数，
      //    **不作为这一项的通过条件**（分项结论见报告），
      //    但必须出现在 detail 里 —— 不能因为「最终森林无环」就把它藏起来。
      name: '父边两阶段提交生效（父边由双方同意落定）',
      ok: proposalMode ? summary.proposalCommittedTotal > 0 : true,
      detail: `mode=${proposalMode ? 'on' : 'off'} sent=${summary.proposalSentTotal} recv=${summary.proposalReceivedTotal} accepted=${summary.proposalAcceptedTotal} rejected=${summary.proposalRejectedTotal}(cycle=${summary.proposalRejectedCycleTotal},mutual=${summary.proposalRejectedMutualTotal}) committed=${summary.proposalCommittedTotal} stale=${summary.proposalStaleTotal} withdrawn=${summary.proposalWithdrawnTotal} timeout=${summary.proposalTimeoutTotal} settleDelayed=${summary.proposalSettleDelayedTotal} cycleDetected=${summary.invariantNoCycle.parentCycleDetected}`,
    },
    {
      // P1c：主播协同提交的**可观测性**判定。
      //  - root 模式下，父边落定必须真的走过主播裁决（rootApproved > 0）；
      //  - 主播因成环拒绝的次数单独列出（这是「事前挡住」而不是「事后拆掉」）。
      name: '主播协同提交生效（父边由主播裁决）',
      ok: proposalRoot ? summary.proposalRootApprovedTotal > 0 : true,
      detail: `root=${proposalRoot ? 'on' : 'off'} decided=${summary.proposalRootDecidedTotal} approved=${summary.proposalRootApprovedTotal} rejected=${summary.proposalRootRejectedTotal}(cycle=${summary.proposalRootRejectedCycleTotal},pathUnknown=${summary.proposalRootPathUnknownTotal}) routed=${summary.proposalRoutedTotal} forwarded=${summary.proposalResultForwardedTotal} cycleDetected=${summary.invariantNoCycle.parentCycleDetected}`,
    },
    {
      // P1c-v2：INV-ROOT 第 (1) 条「活边 ⊆ 候选边」的可执行断言。
      // 范围 = **本进程内可见**的活边（跨进程活边不在本进程的 peer 表里，
      // 所以这个数是下界；完整的跨进程核对在报告的合并分析里做）。
      name: 'root 模式下所有活边都经主播批准（活边 ⊆ 候选边）',
      ok: proposalRoot ? summary.proposalRootLiveEdgesNotApproved === 0 : true,
      detail: `root=${proposalRoot ? 'on' : 'off'} liveEdgesNotApproved=${summary.proposalRootLiveEdgesNotApproved} candidateChildren=${summary.proposalRootCandidateChildren} candidateEdges=${summary.proposalRootCandidateEdges} candidatesAdded=${summary.proposalRootCandidatesTotal} withdraw=${summary.proposalRootWithdrawTotal} routeFailed=${summary.proposalRouteFailedTotal} parentChanged=${summary.parentChangedTotal} skippedUnsupported=${summary.proposalRootSkippedUnsupportedTotal} blockedDirect=${summary.proposalRootBlockedDirectTotal}`,
    },
    {
      // P4：**冗余（热备）父边同样是真实的上行边**，
      // 所以它也必须满足 P1c 的「活边 ⊆ 候选边」——
      // 如果冗余边可以绕过主播批准就落定，P1c 的真保证在冗余边上就破了。
      // 范围同上一项：仅本进程内可见的冗余活边（下界）；跨进程核对在合并分析里做。
      // 多父边关闭时该项自动为真（没有冗余边）。
      name: 'root 模式下冗余父边同样经主播批准',
      ok: proposalRoot && multiParent ? summary.secondaryLiveEdgesNotApproved === 0 : true,
      detail: `root=${proposalRoot ? 'on' : 'off'} multiParent=${multiParent ? 'on' : 'off'} secondaryPeers=${summary.secondaryParentPeers} secondaryEdges=${summary.secondaryEdgeList.length} secondaryNotApproved=${summary.secondaryLiveEdgesNotApproved} sent=${summary.multiParentSecondarySentTotal} accepted=${summary.multiParentSecondaryAcceptedTotal} rejected=${summary.multiParentSecondaryRejectedTotal} committed=${summary.multiParentSecondaryCommittedTotal} timeout=${summary.multiParentSecondaryTimeoutTotal} lost=${summary.multiParentSecondaryLostTotal} broken=${summary.multiParentSecondaryBrokenTotal}`,
    },
    {
      // P4：**同一个对端不能既是主干又是冗余**。
      // 成因：冗余要约与主干要约同时在飞且打同一个对端时，
      // 若冗余的 ACCEPT 先回、主干的 ACCEPT 后回，
      // 就会出现「parent == secondaryParent」。修复后主干落定会丢弃冗余边。
      name: '主干与冗余不指向同一个对端（secondaryAlsoPrimary = 0）',
      ok: multiParent ? summary.secondaryAlsoPrimaryPeers === 0 : true,
      detail: `multiParent=${multiParent ? 'on' : 'off'} alsoPrimary=${summary.secondaryAlsoPrimaryPeers} droppedByPrimary=${summary.multiParentSecondaryDroppedByPrimaryTotal}`,
    },
  ]

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      peerCount,
      instances: instances.length,
      roomId,
      bootstrap,
      portRange: [portBase, portBase + peerCount - 1],
      batchSize,
      batchGapMs,
      staggerMs,
      runMs,
      // 共同停止时刻 / 采样前等待 / 本进程**实际**观察期长度：
      // 跨进程核对「活边 ⊆ 候选边」时，必须能看出各进程是不是同一时刻采的样。
      stopAt,
      settleMs,
      watchMs: watchEnd - watchStart,
      pubStartDelayMs,
      cacheMaxAgeMs: cacheMaxAgeMs > 0 ? cacheMaxAgeMs : 5000,
      replaceMode,
      capacitySignal,
      gateMode,
      hopMode,
      ancestorGuard,
      ancestorExact,
      proposalMode,
      proposalRoot,
      multiParent,
      gate,
      chunkSize,
      publishInterval,
      webmFile,
      fileBytes,
      totalChunks,
      scope: '同机 N 实例组网（同一 IP / 同一 NAT），单 Node 进程共享事件循环，非跨 NAT',
    },
    batches,
    summary,
    checks,
    perPeer: instances.map((s) => ({
      idx: s.idx,
      role: s.role,
      peerId: s.peerIdHex,
      batch: s.batch,
      parent: parentOf.get(s.peerIdHex),
      /** P4：冗余（热备）父边的对端 peerId（null = 没有冗余边） */
      secondaryParent: s.room.secondaryParentPeerId ? s.room.secondaryParentPeerId.toString('hex') : null,
      /** P4：冗余边因「与主干同对端」被丢弃的次数（正常应为 0） */
      secondaryDroppedByPrimary: s.room.stats.multiParentSecondaryDroppedByPrimary || 0,
      children: childrenCount.get(s.peerIdHex) || 0,
      conns: s.room.conns.size,
      selfSeq: s.room.selfSeq,
      lastSeq: s.lastSeq,
      firstSeq: s.firstSeq,
      mediaCount: s.mediaCount,
      bootstrapRecv: s.bootstrapRecv,
      bootstrapReboots: s.bootstrapReboots,
      bootstrapWatermark: s.bootstrapWatermark,
      bootstrapOk: s.bootstrapOk,
      bootstrapKeyframe: s.bootstrapKeyframe,
      bootstrapTailEndOk: s.bootstrapTailEndOk,
      bootstrapStaleDrop: s.bootstrapStaleDrop,
      mediaBeforeInit: s.mediaBeforeInit,
      selfSeqAtBootstrap: s.selfSeqAtBootstrap,
      initLatencyMs: s.initLatencyMs,
      initAfterPubMs: s.initAfterPubMs,
      holes: s.holes,
      holeSamples: s.holeSamples,
      dupSeq: s.dupSeq,
      oooSeq: s.oooSeq,
      contentMismatch: s.contentMismatch,
      gaps: s.room.stats.gaps,
      reqSent: s.reqSent,
      reqRecv: s.reqRecv,
      fillRecv: s.fillRecv,
      initRequested: s.room.stats.initRequested,
      relayBootstrapSent: s.room.stats.relayBootstrapSent,
      bootstrapSent: s.room.stats.bootstrapSent,
      relayed: s.room.stats.relayed,
      // 发现层诊断
      discoveredPeers: s.room.swarm ? s.room.swarm.peers.size : 0,
      swarmConns: s.room.swarm ? s.room.swarm.connections.size : 0,
      dhtQueries: s.room.dht && s.room.dht.stats ? s.room.dht.stats.queries : 0,
      swarmDialAttempted: s.room.swarm && s.room.swarm.stats ? s.room.swarm.stats.connects.client.attempted : 0,
      swarmDialOpened: s.room.swarm && s.room.swarm.stats ? s.room.swarm.stats.connects.client.opened : 0,
      candDials: s.room.stats.candidateDials,
      candOk: s.room.stats.candidateDialOk,
      candFail: s.room.stats.candidateDialFail,
      candidatesRecv: s.room.stats.candidatesRecv,
      // ---- 连接层 / 应答链诊断（步骤 1 插桩）----
      peerTimeouts: s.room.stats.peerTimeouts,
      attachTotal: s.room.stats.attachTotal,
      evicted: s.room.stats.evicted,
      attachRejected: s.room.stats.attachRejected,
      pendingStateOk: s.room.stats.pendingStateOk,
      pendingStateLost: s.room.stats.pendingStateLost,
      pendingNow: s.room.stats.pendingNow,
      initReqRecv: s.room.stats.initReqRecv,
      initAnsPub: s.room.stats.initAnsPub,
      initAnsPubNoData: s.room.stats.initAnsPubNoData,
      initAnsSelf: s.room.stats.initAnsSelf,
      initAnsCached: s.room.stats.initAnsCached,
      initAnsForward: s.room.stats.initAnsForward,
      initAnsFail: s.room.stats.initAnsFail,
      evictEventsDropped: s.room.evictEventsDropped,
      // ---- 步骤 2：替换策略 ----
      replaces: s.room.stats.replaces || 0,
      replacesByNewcomer: s.room.stats.replacesByNewcomer || 0,
      replacesByAdmission: s.room.stats.replacesByAdmission || 0,
      replaceCooldownSkip: s.room.stats.replaceCooldownSkip || 0,
      replaceSelfCooldownSkip: s.room.stats.replaceSelfCooldownSkip || 0,
      replaceNoVictim: s.room.stats.replaceNoVictim || 0,
      replaceSkipNotNeedy: s.room.stats.replaceSkipNotNeedy || 0,
      replaceSkipNoContent: s.room.stats.replaceSkipNoContent || 0,
      replaceVictimHasContent: s.room.stats.replaceVictimHasContent || 0,
      pendingAttachAdmitted: s.room.stats.pendingAttachAdmitted || 0,
      pendingAttachGrace: s.room.stats.pendingAttachGrace || 0,
      pendingAttachSettled: s.room.stats.pendingAttachSettled || 0,
      pendingAttachExpired: s.room.stats.pendingAttachExpired || 0,
      replacedCount: s.room.stats.replacedCount || 0,
      replacementQueued: s.room.stats.replacementQueued || 0,
      replacementDials: s.room.stats.replacementDials || 0,
      replacementReturns: s.room.stats.replacementReturns || 0,
      // 步骤 3：候选容量信号
      candCapacityItemsWithRoom: s.room.stats.candCapacityItemsWithRoom || 0,
      candFreeSlotsUnknown: s.room.stats.candFreeSlotsUnknown || 0,
      candCapacityItemsRecv: s.room.stats.candCapacityItemsRecv || 0,
      peerFreeSlotsReported: s.room.stats.peerFreeSlotsReported || 0,
      dialPreferFree: s.room.stats.dialPreferFree || 0,
      dialFallbackFull: s.room.stats.dialFallbackFull || 0,
      candRoomBlockedByHop: s.room.stats.candRoomBlockedByHop || 0,
      // ── 步骤 4：门控 + hop 约束 ──
      replaceRelaxedNoLeaf: s.room.stats.replaceRelaxedNoLeaf || 0,
      replaceRelaxedVictim: s.room.stats.replaceRelaxedVictim || 0,
      replaceRelaxedVictimHasChildren: s.room.stats.replaceRelaxedVictimHasChildren || 0,
      hopMonotoneHold: s.room.stats.hopMonotoneHold || 0,
      hopFollowUpstream: s.room.stats.hopFollowUpstream || 0,
      hopEdgeDesync: s.room.stats.hopEdgeDesync || 0,
      hopEqualSwitch: s.room.stats.hopEqualSwitch || 0,
      dialHopRelaxedAdmit: s.room.stats.dialHopRelaxedAdmit || 0,
      // ── 父边要约链路（**逐 peer**，每个 peer 一个独立 room）──
      // 这是「孤儿 peer 为什么没拿到父边」归因的关键证据：
      // 要约发不出去（sent 高 / timeout 高）= 时延/路由问题；
      // 要约被拒（rejected / mutual / cycle 高）= 选举逻辑问题。
      proposalSent: s.room.stats.proposalSent || 0,
      proposalReceived: s.room.stats.proposalReceived || 0,
      proposalAccepted: s.room.stats.proposalAccepted || 0,
      proposalRejected: s.room.stats.proposalRejected || 0,
      proposalRejectedCycle: s.room.stats.proposalRejectedCycle || 0,
      proposalRejectedMutual: s.room.stats.proposalRejectedMutual || 0,
      proposalRejectReceived: s.room.stats.proposalRejectReceived || 0,
      proposalCommitted: s.room.stats.proposalCommitted || 0,
      proposalTimeout: s.room.stats.proposalTimeout || 0,
      proposalStale: s.room.stats.proposalStale || 0,
      proposalWithdrawn: s.room.stats.proposalWithdrawn || 0,
      proposalSettleDelayed: s.room.stats.proposalSettleDelayed || 0,
      proposalRouteFailed: s.room.stats.proposalRouteFailed || 0,
      ancestorGuardBlocked: s.room.stats.ancestorGuardBlocked || 0,
      ancestorExactBlocked: s.room.stats.ancestorExactBlocked || 0,
      ancestorBloomBlocked: s.room.stats.ancestorBloomBlocked || 0,
      parentCycleDetected: s.room.stats.parentCycleDetected || 0,
      // 邻居成分（孤儿卡在哪用）
      neighborTotal: neighborStats(s.room).total,
      neighborKnownHop: neighborStats(s.room).knownHop,
      neighborUnknownHop: neighborStats(s.room).unknownHop,
      neighborAnchored: neighborStats(s.room).anchored,
      // 踢人事件明细（附带测试台侧的真值：被踢者的 children 数 / 批次）
      evictEvents: s.room.evictEvents.map((ev) => ({
        ...ev,
        victimBatch: ev.peerId ? (byPeerId.get(ev.peerId) || {}).batch ?? null : null,
        victimChildrenTrue: ev.peerId ? childrenCount.get(ev.peerId) || 0 : null,
        victimRoleTrue: ev.peerId ? (byPeerId.get(ev.peerId) || {}).role ?? null : null,
      })),
    })),
  }

  console.log('\n[scale] ===== 汇总 =====')
  console.log(JSON.stringify(summary, null, 2))
  console.log('\n[scale] ===== 判定 =====')
  let failed = 0
  for (const c of checks) {
    if (!c.ok) failed += 1
    console.log(`${c.ok ? '✓' : '✗'} ${c.name}  —— ${c.detail}`)
  }

  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
    console.log(`[scale] 报告已写入: ${outFile}`)
  }

  for (const s of instances) {
    try { s.room.stop() } catch (_) {}
  }
  await sleep(500)
  console.log(`[scale] 判定结果：${checks.length - failed}/${checks.length} 通过`)
  process.exit(failed === 0 ? 0 : 1)
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[scale] 失败:', err)
    process.exit(1)
  })
}

// 供单元测试复用校验逻辑
module.exports = { inspectBootstrap, findClusterStart, clusterHasKeyframe, sliceChunks, sha256 }
