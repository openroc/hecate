'use strict'
//
// P2P 转发链的确定性测试（不依赖 DHT / 网络）。
//
// 用内存管道把三个 P2PRoom 直连成一条链：
//
//     pub ── mid ── leaf          （pub 与 leaf 之间没有直接连接）
//
// 这样就能确定性地验证「观众之间互相转发」这条路径：
//   1. leaf 只能通过 mid 拿到数据（pub 不直接连 leaf）
//   2. mid 认 pub 为上游、leaf 认 mid 为上游（树形：一个上游 + 多个下游）
//   3. 包序号在转发链上原样保留（leaf 看到的 seq 与 pub 分配的 seq 一致）
//   4. 中间丢一个包 -> leaf 发现缺口 -> 向 mid 要 -> mid 从缓存补发
//   5. 重复/过期包被识别为 stale，不会污染连续性
//
// 运行：node scripts/p2p-relay-test.js
//

const { EventEmitter } = require('events')
const crypto = require('crypto')
const {
  P2PRoom,
  FRAME_STATE,
  FRAME_CANDIDATES,
  MAX_PEERS,
  MAX_PEERS_GRACE,
  HARD_PEER_LIMIT,
  CANDIDATE_ENTRY_LEN,
  CANDIDATE_ENTRY_LEN_EXT,
  FRAME_FLAG_CAND_CAPACITY,
} = require('../src/main/p2p')

/** 一条假的连接：write 会把字节投递给对端 */
class FakeConn extends EventEmitter {
  constructor(name) {
    super()
    this.name = name
    this.peer = null
    this.destroyed = false
    this.written = 0
    /** 对端的 hyperswarm publicKey（真实连接上由 hyperswarm 填） */
    this.remotePublicKey = null
    /** 要丢掉的帧类型（用来模拟「旧版本 peer 不支持某个帧」） */
    this.dropTypes = new Set()
  }

  link(other) {
    this.peer = other
    other.peer = this
  }

  write(buf) {
    if (this.destroyed) throw new Error('conn destroyed')
    this.written += buf.length
    // 异步投递，模拟真实网络
    setImmediate(() => {
      if (this.destroyed || !this.peer || this.peer.destroyed) return
      if (this.dropTypes.has(buf[0])) return // 模拟「这类帧被丢弃」
      this.peer.emit('data', Buffer.from(buf))
    })
    return true
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 轮询等待某个条件成立（比固定 sleep 更抗 CI 负载抖动）。
 * @param {() => boolean} fn 条件
 * @param {number} timeoutMs 最长等待
 * @returns {Promise<boolean>} 是否在超时前成立
 */
async function waitUntil(fn, timeoutMs = 2000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (fn()) return true
    if (Date.now() >= deadline) return false
    await sleep(stepMs)
  }
}

let failures = 0
let total = 0
function check(name, ok, detail) {
  total += 1
  if (ok) {
    console.log(`  [ok]   ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    failures += 1
    console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/** 建一个不连 DHT 的房间（只测协议与转发逻辑） */
function makeRoom(roomId, label, role, extra) {
  const room = new P2PRoom(roomId, Object.assign({
    bootstrap: [],
    dhtPort: 0,
    firewalled: false,
    role,
  }, extra || {}))
  room.label = label
  return room
}

function connect(a, b, labelA, labelB) {
  const ca = new FakeConn(labelA)
  const cb = new FakeConn(labelB)
  ca.link(cb)
  a._attach(ca, { id: Buffer.from(labelA.padEnd(16, '0').slice(0, 16), 'hex') })
  b._attach(cb, { id: Buffer.from(labelB.padEnd(16, '0').slice(0, 16), 'hex') })
  return [ca, cb]
}

/**
 * 带 publicKey 的连接：候选交换靠 hyperswarm 的 publicKey（32 字节）定位对端。
 * 真实连接上这个 key 来自 hyperswarm（出站是 peerInfo.publicKey，入站是 conn.remotePublicKey）。
 */
function connectWithKeys(a, b, labelA, labelB, pkA, pkB) {
  const ca = new FakeConn(labelA)
  const cb = new FakeConn(labelB)
  ca.link(cb)
  ca.remotePublicKey = pkB
  cb.remotePublicKey = pkA
  a._attach(ca, { id: Buffer.from(labelA.padEnd(16, '0').slice(0, 16), 'hex'), publicKey: pkB })
  b._attach(cb, { id: Buffer.from(labelB.padEnd(16, '0').slice(0, 16), 'hex'), publicKey: pkA })
  return [ca, cb]
}

/** 假的 swarm：只记录 joinPeer / leavePeer 调用（拨号走 hyperswarm 的连接管理） */
function makeFakeSwarm() {
  const calls = { join: [], leave: [] }
  return {
    calls,
    peers: new Map(),
    keyPair: { publicKey: crypto.randomBytes(32) },
    connections: new Set(),
    joinPeer(pk) {
      calls.join.push(Buffer.from(pk).toString('hex'))
    },
    leavePeer(pk) {
      calls.leave.push(Buffer.from(pk).toString('hex'))
    },
    flush() {},
    leave: async () => {},
  }
}

/** 造一个候选条目 */
function cand(pk, hop, relation) {
  return {
    pk,
    appPeerId: crypto.randomBytes(8),
    hop,
    role: 0,
    relation: relation === undefined ? 1 : relation,
  }
}

async function main() {
  console.log('== P2P 转发链测试（pub -> mid -> leaf，pub 与 leaf 无直连） ==')

  const pub = makeRoom('room#secret', 'pub', 'pub')
  const mid = makeRoom('room#secret', 'mid', 'peer')
  const leaf = makeRoom('room#secret', 'leaf', 'peer')

  const received = { mid: [], leaf: [] }
  pub.on('media', () => {})
  mid.on('media', (m) => received.mid.push(m))
  leaf.on('media', (m) => received.leaf.push(m))

  // pub <-> mid, mid <-> leaf
  const [, pubMidB] = connect(pub, mid, 'pub', 'mid')
  const [, midLeafB] = connect(mid, leaf, 'mid', 'leaf')
  await sleep(120) // 让 STATE 交换完成

  console.log('\n-- 1. 上游选举 --')
  check('mid 的上游是 pub', mid.parent === pubMidB, `parent=${mid.parent ? mid.parent.name : 'null'}`)
  check('leaf 的上游是 mid', leaf.parent === midLeafB, `parent=${leaf.parent ? leaf.parent.name : 'null'}`)
  check('mid 有 1 个下游（leaf）', mid.children.size === 1, `children=${mid.children.size}`)
  check('leaf 没有下游', leaf.children.size === 0, `children=${leaf.children.size}`)

  console.log('\n-- 2. 经中继转发 --')
  const payload = Buffer.from('HELLO-P2P-RELAY-' + 'x'.repeat(100))
  const res = pub.publishMedia(payload)
  check('pub 分配了包序号 1', res.seq === 1, `seq=${res.seq}`)
  await sleep(150)
  check('mid 收到 1 包', received.mid.length === 1, `got=${received.mid.length}`)
  check('leaf 经 mid 收到 1 包', received.leaf.length === 1, `got=${received.leaf.length}`)
  check(
    'leaf 收到的包序号与 pub 分配的一致',
    received.leaf[0] && received.leaf[0].seq === res.seq,
    `leafSeq=${received.leaf[0] ? received.leaf[0].seq : 'none'}`
  )
  check(
    'leaf 收到的字节与 pub 发出的一致',
    received.leaf[0] && Buffer.compare(Buffer.from(received.leaf[0].payload), payload) === 0
  )
  check('mid 转发计数 > 0', mid.stats.relayed > 0, `relayed=${mid.stats.relayed}`)

  console.log('\n-- 3. 连续多个包 + 序号连续 --')
  for (let i = 0; i < 5; i++) {
    pub.publishMedia(Buffer.from('chunk-' + i))
  }
  await sleep(200)
  const leafSeqs = received.leaf.map((m) => m.seq)
  check(
    'leaf 收到的序号连续 1..6',
    leafSeqs.join(',') === '1,2,3,4,5,6',
    `seqs=${leafSeqs.join(',')}`
  )
  check('leaf 连续序号推进到 6', leaf.selfSeq === 6, `selfSeq=${leaf.selfSeq}`)

  console.log('\n-- 4. 中间丢包 -> 缺口 -> 补发 --')
  // 让 mid 丢掉下一包（模拟中继丢包）：临时把它的转发函数换掉
  const origForward = mid._forward.bind(mid)
  mid._forward = () => {}
  pub.publishMedia(Buffer.from('LOST-1')) // seq=7，mid 收到但不往 leaf 转
  await sleep(120)
  check('leaf 还没收到丢掉的包', received.leaf.length === 6, `got=${received.leaf.length}`)
  check('mid 自己收到了这一包', received.mid.length === 7, `midGot=${received.mid.length}`)
  // 恢复转发
  mid._forward = origForward
  // 再发一包：leaf 会发现「7 跳过了」，从而定位缺口并向上游要
  pub.publishMedia(Buffer.from('AFTER-GAP')) // seq=8
  await sleep(400)
  check('leaf 检测到缺口', leaf.stats.gaps > 0, `gaps=${leaf.stats.gaps}`)
  await sleep(1200) // 等 leaf 发 REQ、mid 从缓存补发
  check(
    '缺口补齐后 leaf 收到该包',
    received.leaf.length === 8 && received.leaf[7].seq === 8,
    `got=${received.leaf.length} lastSeq=${received.leaf[received.leaf.length - 1].seq}`
  )
  check('leaf 连续序号推进到 8', leaf.selfSeq === 8, `selfSeq=${leaf.selfSeq}`)
  check('mid 记录了补发', mid.stats.filled > 0 || leaf.stats.filled > 0,
    `midFilled=${mid.stats.filled} leafFilled=${leaf.stats.filled}`)

  console.log('\n-- 5. 过期/重复包被识别 --')
  const staleBefore = leaf.stats.stale
  const seqBefore = leaf.selfSeq
  // 直接把一个旧包塞给 leaf（模拟重复包）
  leaf._handleMedia(null, 0, 3, Buffer.from('dup'))
  check('重复包被计为 stale', leaf.stats.stale === staleBefore + 1, `stale=${leaf.stats.stale}`)
  check('重复包没有推进连续性', leaf.selfSeq === seqBefore, `selfSeq=${leaf.selfSeq}`)

  console.log('\n-- 6. 房间密钥影响 topic --')
  const roomA = new P2PRoom('live#k1', { bootstrap: [] })
  const roomB = new P2PRoom('live#k2', { bootstrap: [] })
  const roomC = new P2PRoom('live', { bootstrap: [] })
  const roomD = new P2PRoom('live', { bootstrap: [], secret: 'k1' })
  check('不同密钥 -> 不同 topic', !roomA.topic.equals(roomB.topic))
  check('相同密钥 -> 相同 topic', roomA.topic.equals(roomD.topic))
  check('无密钥时 topic 与旧行为一致', roomC.topic.equals(require('crypto').createHash('sha256').update('live').digest()))

  console.log('\n-- 7. 迟到的旧 bootstrap 不能让连续序号倒退 --')
  const seqBeforeBoot = leaf.selfSeq
  const mediaBeforeBoot = received.leaf.length
  // 一个序号更旧的 bootstrap（来自过期的上游）
  leaf._handleMedia(null, 2 /* FLAG_BOOTSTRAP */, seqBeforeBoot - 1, Buffer.from('old-bootstrap'))
  check('旧 bootstrap 被忽略（连续序号不变）', leaf.selfSeq === seqBeforeBoot, `selfSeq=${leaf.selfSeq}`)
  check('旧 bootstrap 没有交给渲染层', received.leaf.length === mediaBeforeBoot,
    `got=${received.leaf.length}`)

  console.log('\n-- 8. 每房间连接数上限 --')
  // 8.1 替换策略（默认）：上限是「MAX_PEERS + 1 个宽限槽位」= HARD_PEER_LIMIT。
  //     满员后多出来的那一条**先进宽限槽位待定**（等对端状态到了再裁决踢谁），
  //     超出硬上限的连接直接拒接（_destroySoon 延迟 80ms 断开）。
  const hub = makeRoom('cap#k1', 'cap')
  const peers = []
  for (let i = 0; i < 10; i++) {
    const c = new FakeConn('p' + i)
    hub._attach(c, { id: Buffer.from(String(i).padStart(16, '0'), 'hex') })
    peers.push(c)
  }
  check(
    '连接数不超过硬上限',
    hub.conns.size <= HARD_PEER_LIMIT,
    `conns=${hub.conns.size} hard=${HARD_PEER_LIMIT}`
  )
  check(
    '宽限槽位最多占 1 条',
    hub.conns.size === MAX_PEERS + MAX_PEERS_GRACE,
    `conns=${hub.conns.size}`
  )
  // 等 _destroySoon 的 80ms 延迟真正断开（轮询等待，别写死 sleep，抗 CI 负载抖动）
  const destroyedOk = await waitUntil(() => peers.filter((c) => c.destroyed).length >= 2, 3000)
  const destroyed = peers.filter((c) => c.destroyed).length
  check('超出硬上限的连接被拒接断开', destroyedOk && destroyed >= 2, `destroyed=${destroyed}`)
  check('拒接后连接数仍不超过硬上限', hub.conns.size <= HARD_PEER_LIMIT, `conns=${hub.conns.size}`)

  // 8.2 对照组（replaceEnabled=false，替换策略之前的老行为）：
  //     一到 MAX_PEERS 就立刻踢掉一个「既不是上游也不是下游」的连接。
  const hubOld = makeRoom('capold#k1', 'capold', 'peer', { replaceEnabled: false })
  const peersOld = []
  for (let i = 0; i < 10; i++) {
    const c = new FakeConn('q' + i)
    hubOld._attach(c, { id: Buffer.from(String(i).padStart(16, '0'), 'hex') })
    peersOld.push(c)
  }
  check('老模式：连接数被限制在 MAX_PEERS', hubOld.conns.size === MAX_PEERS, `conns=${hubOld.conns.size}`)
  check(
    '老模式：多余的连接被主动断开',
    peersOld.filter((c) => c.destroyed).length >= 3,
    `destroyed=${peersOld.filter((c) => c.destroyed).length}`
  )

  console.log('\n-- 9. keep alive：保活应答 + 包序号同步 --')
  // 9.1 双方互发 PING / PONG
  const ka = makeRoom('ka#k1', 'ka', 'peer', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  const kb = makeRoom('ka#k1', 'kb', 'peer', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  const [kaConn] = connect(ka, kb, 'ka', 'kb')
  await sleep(400)
  check('ka 发出了保活请求', ka.stats.pingOut >= 1, `pingOut=${ka.stats.pingOut}`)
  check('kb 收到了保活请求', kb.stats.pingIn >= 1, `pingIn=${kb.stats.pingIn}`)
  check('kb 回了保活应答', kb.stats.pongOut >= 1, `pongOut=${kb.stats.pongOut}`)
  check('ka 收到了保活应答', ka.stats.pongIn >= 1, `pongIn=${ka.stats.pongIn}`)
  check('ka 记录了对端支持保活', ka.peers.get(kaConn).pongSeen === true)
  check('kb 也把 ka 记成支持保活的对端', kb.peers.get(kb.conns.values().next().value).pongSeen === true)

  // 9.2 STATE 被整段丢弃时，包序号/角色/hop 仍然通过保活同步过来
  const kc = makeRoom('kc#k1', 'kc', 'pub', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  const kd = makeRoom('kc#k1', 'kd', 'peer', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  kc.selfSeq = 42 // 假装主播已经发到 42 号包
  const cc = new FakeConn('kc')
  const cd = new FakeConn('kd')
  cc.link(cd)
  cc.dropTypes.add(FRAME_STATE) // 双向丢弃 STATE：模拟「只有保活能带状态」
  cd.dropTypes.add(FRAME_STATE)
  kc._attach(cc, { id: Buffer.from('11'.repeat(8), 'hex') })
  kd._attach(cd, { id: Buffer.from('22'.repeat(8), 'hex') })
  await sleep(400)
  const kdPeer = kd.peers.get(cd)
  check('STATE 全被丢弃时，保活仍把包序号同步过来', !!kdPeer && kdPeer.seq === 42,
    `seq=${kdPeer ? kdPeer.seq : 'none'}`)
  check('保活同时同步了角色（pub）', !!kdPeer && kdPeer.role === 'pub',
    `role=${kdPeer ? kdPeer.role : 'none'}`)
  check('保活同时同步了 hop（主播=0）', !!kdPeer && kdPeer.hop === 0,
    `hop=${kdPeer ? kdPeer.hop : 'none'}`)
  check('靠保活同步来的状态完成了上游选举', kd.parent === cd,
    `parent=${kd.parent ? kd.parent.name : 'null'}`)
  check('选举出的 hop 是上游 hop + 1', kd.hop === 1, `hop=${kd.hop}`)

  // 9.3 不回保活的（旧版本）peer 不会被超时回收
  const ke = makeRoom('ke#k1', 'ke', 'peer', { keepaliveIntervalMs: 50, peerTimeoutMs: 200 })
  const silent = new FakeConn('silent')
  ke._attach(silent, { id: Buffer.from('33'.repeat(8), 'hex') })
  await sleep(700)
  check('不回保活的（旧版本）peer 不会被超时回收', !silent.destroyed, `destroyed=${silent.destroyed}`)
  check('没有误记超时回收', ke.stats.peerTimeouts === 0, `peerTimeouts=${ke.stats.peerTimeouts}`)

  // 9.4 回应过保活、随后失联的连接会被超时回收
  const kf = makeRoom('kf#k1', 'kf', 'peer', { keepaliveIntervalMs: 50, peerTimeoutMs: 200 })
  const dead = new FakeConn('dead')
  kf._attach(dead, { id: Buffer.from('44'.repeat(8), 'hex') })
  const deadPeer = kf.peers.get(dead)
  deadPeer.pongSeen = true // 模拟「之前回应过保活」
  deadPeer.pingAt = Date.now() - 5000
  deadPeer.at = Date.now() - 5000
  await sleep(400)
  check('回应过保活但随后失联的连接被回收', dead.destroyed === true, `destroyed=${dead.destroyed}`)
  check('超时回收被记账', kf.stats.peerTimeouts === 1, `peerTimeouts=${kf.stats.peerTimeouts}`)

  // 9.5 包序号同步的用途：下游卡住不动时，上游按它报上来的序号主动补齐
  const km = makeRoom('km#k1', 'km', 'pub', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  const kn = makeRoom('km#k1', 'kn', 'peer', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  km.publishMedia(Buffer.from('m1'))
  km.publishMedia(Buffer.from('m2'))
  km.publishMedia(Buffer.from('m3'))
  connect(km, kn, 'km', 'kn')
  kn.selfSeq = 1 // 假装只收到 1 号包（2、3 没收到）
  kn.cache.clear()
  await sleep(700)
  check('上游按对端同步来的包序号主动补齐', km.stats.proactiveFill >= 2, `proactiveFill=${km.stats.proactiveFill}`)
  check('补的正是缺的那两片（2、3）', kn.fillSeqs.has(2) && kn.fillSeqs.has(3),
    `fillSeqs=${[...kn.fillSeqs].join(',')}`)
  check('下游靠主动补齐追上了连续序号', kn.selfSeq === 3, `selfSeq=${kn.selfSeq}`)
  check('下游确实收到了补发帧', kn.stats.fillRecv >= 2, `fillRecv=${kn.stats.fillRecv}`)

  // 9.6 下游报的是 bootstrap 水位线（seqKind=1）时，不拿它算补发区间
  const km2 = makeRoom('km2#k1', 'km2', 'pub', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  const kn2 = makeRoom('km2#k1', 'kn2', 'peer', { keepaliveIntervalMs: 60, peerTimeoutMs: 600 })
  km2.publishMedia(Buffer.from('m1'))
  km2.publishMedia(Buffer.from('m2'))
  km2.publishMedia(Buffer.from('m3'))
  connect(km2, kn2, 'km2', 'kn2')
  kn2.selfSeq = 1 // 序号停在 1
  kn2.seqHasHoles = true // 但这个序号来自 bootstrap 水位线，其下有洞
  await sleep(700)
  check('bootstrap 水位线不会被当成「卡住的连续序号」', km2.stats.proactiveFill === 0,
    `proactiveFill=${km2.stats.proactiveFill}`)
  check('bootstrap 水位线的下游不会收到补发帧', kn2.fillSeqs.size === 0,
    `fillSeqs=${[...kn2.fillSeqs].join(',')}`)

  console.log('\n-- 10. 候选人交换：peer 之间交换「已建立媒体关系的 peer」 --')

  // 10.1 候选帧的编解码
  const cr = makeRoom('cand#k1', 'cr', 'peer')
  const pkA = crypto.randomBytes(32)
  // 步骤 3：条目长度由**帧头 flags bit0** 决定，编解码都靠同一个 flags
  const crFlags = cr._candidateFrameFlags()
  const crEntryLen = crFlags & FRAME_FLAG_CAND_CAPACITY ? CANDIDATE_ENTRY_LEN_EXT : CANDIDATE_ENTRY_LEN
  const enc = cr._encodeCandidates([cand(pkA, 3, 1)])
  check(
    `候选载荷长度 = 1 + 条目长度（flags=0x${crFlags.toString(16)} -> ${crEntryLen} 字节）`,
    enc.length === 1 + crEntryLen,
    `len=${enc.length}`
  )
  const dec = cr._parseCandidates(enc, crFlags)
  check(
    '候选条目往返一致（publicKey / hop / relation）',
    !!dec && dec.length === 1 && dec[0].pk.equals(pkA) && dec[0].hop === 3 && dec[0].relation === 1
  )
  check(
    '候选条目带上 appPeerId（8 字节）',
    !!dec && dec[0].appPeerId.length === 8
  )
  check('长度不足的候选帧被整帧丢弃', cr._parseCandidates(Buffer.alloc(10), crFlags) === null)
  check('count 与实际长度不符时整帧丢弃', cr._parseCandidates(enc.subarray(0, 30), crFlags) === null)
  // 一帧最多 8 个候选（协议上限），超了整帧丢弃
  const overCount = Buffer.alloc(1 + 9 * crEntryLen)
  overCount[0] = 9
  check('count 超过单帧上限（8）时整帧丢弃', cr._parseCandidates(overCount, crFlags) === null)
  // 帧头 flags 决定条目长度：用错的 flags 解析必须整帧丢弃（长度对不上）
  check(
    '帧头 flags 决定条目长度（用错的 flags 整帧丢弃）',
    cr._parseCandidates(enc, crFlags ^ FRAME_FLAG_CAND_CAPACITY) === null
  )

  // 10.2 非法载荷不崩、且不入池
  const bad = makeRoom('candbad#k1', 'candbad', 'peer')
  bad.swarm = makeFakeSwarm()
  bad._handleCandidates(null, Buffer.alloc(7), bad._candidateFrameFlags())
  check('非法长度的候选帧被拒收', bad.stats.candidatesRejected === 1, `rejected=${bad.stats.candidatesRejected}`)
  check('非法候选帧不会进池', bad.candidates.size === 0)

  // 10.3 收到候选 -> 进池；重复收到 -> 不重复进池
  const pool = makeRoom('candpool#k1', 'candpool', 'peer')
  pool.swarm = makeFakeSwarm()
  pool.hop = 5
  const pkDup = crypto.randomBytes(32)
  pool._handleCandidates(null, pool._encodeCandidates([cand(pkDup, 1, 1)]), pool._candidateFrameFlags())
  check('收到的候选进了候选池', pool.candidates.size === 1, `pool=${pool.candidates.size}`)
  pool._handleCandidates(null, pool._encodeCandidates([cand(pkDup, 1, 1)]), pool._candidateFrameFlags())
  check('重复的候选不重复进池', pool.candidates.size === 1, `pool=${pool.candidates.size}`)
  check('重复候选被记账', pool.stats.candidatesDup === 1, `dup=${pool.stats.candidatesDup}`)

  // 10.4 已经连上的 peer 不再进候选池
  const known = makeRoom('candknown#k1', 'candknown', 'peer')
  known.swarm = makeFakeSwarm()
  known.hop = 5
  const pkKnown = crypto.randomBytes(32)
  const kc2 = new FakeConn('kc')
  kc2.remotePublicKey = pkKnown
  known._attach(kc2, { id: Buffer.alloc(8, 1), publicKey: pkKnown })
  known._handleCandidates(null, known._encodeCandidates([cand(pkKnown, 1, 1)]), known._candidateFrameFlags())
  check('已经连上的 peer 不进候选池', known.candidates.size === 0, `pool=${known.candidates.size}`)
  check('已连接的候选被记账', known.stats.candidatesKnown === 1, `known=${known.stats.candidatesKnown}`)

  // 10.5 拨号门控：只拨「自报 hop 严格小于我的 hop」的候选
  const dial = makeRoom('canddial#k1', 'canddial', 'peer')
  dial.swarm = makeFakeSwarm()
  dial.hop = 5
  const pkNear = crypto.randomBytes(32)
  const pkFar = crypto.randomBytes(32)
  dial._handleCandidates(null, dial._encodeCandidates([cand(pkNear, 1, 1), cand(pkFar, 9, 2)]), dial._candidateFrameFlags())
  check('只拨「更靠近主播」的候选', dial.swarm.calls.join.length === 1, `join=${dial.swarm.calls.join.length}`)
  check(
    '拨的是 hop 更小的那个',
    dial.swarm.calls.join[0] === pkNear.toString('hex'),
    `joined=${dial.swarm.calls.join[0] === pkNear.toString('hex') ? 'near' : 'far'}`
  )
  check('拨号被记账', dial.stats.candidateDials === 1, `dials=${dial.stats.candidateDials}`)
  check('拨号走 hyperswarm 的连接管理（joinPeer）', typeof dial.swarm.calls.join[0] === 'string')

  // 10.6 连接数到上限时不拨号（否则新连接会被立刻踢掉，白抖一轮拓扑）
  // 上限口径随替换策略变化：replace 模式封到硬上限 HARD_PEER_LIMIT，老模式封到 MAX_PEERS
  const capped = makeRoom('candcap#k1', 'candcap', 'peer')
  capped.swarm = makeFakeSwarm()
  capped.hop = 5
  for (let i = 0; i < HARD_PEER_LIMIT; i++) {
    capped._attach(new FakeConn('c' + i), { id: Buffer.alloc(8, i + 1) })
  }
  capped._handleCandidates(
    null,
    capped._encodeCandidates([cand(crypto.randomBytes(32), 1, 1)]),
    capped._candidateFrameFlags()
  )
  check('连接数到上限时不拨号', capped.swarm.calls.join.length === 0, `join=${capped.swarm.calls.join.length}`)
  check('连接数不超过硬上限', capped.conns.size <= HARD_PEER_LIMIT, `conns=${capped.conns.size}`)

  // 10.6b 对照组：老模式（replaceEnabled = false）按 MAX_PEERS 封顶
  const cappedOld = makeRoom('candcapold#k1', 'candcapold', 'peer', { replaceEnabled: false })
  cappedOld.swarm = makeFakeSwarm()
  cappedOld.hop = 5
  for (let i = 0; i < MAX_PEERS; i++) {
    cappedOld._attach(new FakeConn('o' + i), { id: Buffer.alloc(8, i + 1) })
  }
  cappedOld._handleCandidates(
    null,
    cappedOld._encodeCandidates([cand(crypto.randomBytes(32), 1, 1)]),
    cappedOld._candidateFrameFlags()
  )
  check(
    '老模式下连接数到 MAX_PEERS 时不拨号',
    cappedOld.swarm.calls.join.length === 0,
    `join=${cappedOld.swarm.calls.join.length}`
  )
  check('老模式连接数仍受 MAX_PEERS 约束', cappedOld.conns.size === MAX_PEERS, `conns=${cappedOld.conns.size}`)

  // 10.7 拨号超时算失败，撤掉 explicit 标记；同一候选最多拨 2 次
  const retry = makeRoom('candretry#k1', 'candretry', 'peer')
  retry.swarm = makeFakeSwarm()
  retry.hop = 5
  const pkRetry = crypto.randomBytes(32)
  retry._handleCandidates(null, retry._encodeCandidates([cand(pkRetry, 1, 1)]), retry._candidateFrameFlags())
  const rc = [...retry.candidates.values()][0]
  rc.dialAt = Date.now() - 60000 // 模拟拨号超时
  retry._dialCandidates()
  check('拨号超时被记为失败', retry.stats.candidateDialFail === 1, `fail=${retry.stats.candidateDialFail}`)
  check('超时后撤掉 hyperswarm 的 explicit 标记', retry.swarm.calls.leave.includes(pkRetry.toString('hex')))
  retry._dialCandidates()
  retry._dialCandidates()
  check('同一候选最多拨 2 次', retry.swarm.calls.join.length === 2, `join=${retry.swarm.calls.join.length}`)

  // 10.8 过期候选被淘汰
  const exp = makeRoom('candexp#k1', 'candexp', 'peer')
  exp.swarm = makeFakeSwarm()
  exp.hop = 5
  const pkExp = crypto.randomBytes(32)
  exp._handleCandidates(null, exp._encodeCandidates([cand(pkExp, 1, 1)]), exp._candidateFrameFlags())
  const ec = [...exp.candidates.values()][0]
  ec.at = Date.now() - 120000 // 超过 TTL
  exp._dialCandidates()
  check('过期候选被淘汰', exp.candidates.size === 0, `pool=${exp.candidates.size}`)
  check('过期被记账', exp.stats.candidatesExpired === 1, `expired=${exp.stats.candidatesExpired}`)
  check('过期候选触发 leavePeer', exp.swarm.calls.leave.includes(pkExp.toString('hex')))

  // 10.9 候选连上 -> 出池 + 记账 + 撤掉 explicit 标记
  const conn = makeRoom('candconn#k1', 'candconn', 'peer')
  conn.swarm = makeFakeSwarm()
  conn.hop = 5
  const pkConn = crypto.randomBytes(32)
  conn._handleCandidates(null, conn._encodeCandidates([cand(pkConn, 1, 1)]), conn._candidateFrameFlags())
  const cc2 = new FakeConn('cc2')
  cc2.remotePublicKey = pkConn
  conn._onConnection(cc2, { id: Buffer.alloc(8, 9), publicKey: pkConn })
  check('候选连上后出池', conn.candidates.size === 0, `pool=${conn.candidates.size}`)
  check('候选连上被记账', conn.stats.candidatesConnected === 1, `connected=${conn.stats.candidatesConnected}`)
  check('连上后撤掉 explicit 标记', conn.swarm.calls.leave.includes(pkConn.toString('hex')))
  check('连上后不会突破连接上限', conn.conns.size <= MAX_PEERS, `conns=${conn.conns.size}`)

  // 10.10 收到的候选**不会被转发**（防放大），而且不会变成我自己的媒体关系
  const P = makeRoom('candpub#k1', 'candpub', 'pub')
  const A = makeRoom('candpub#k1', 'candA', 'peer')
  const B = makeRoom('candpub#k1', 'candB', 'peer')
  const Cc = makeRoom('candpub#k1', 'candC', 'peer')
  const pkP = crypto.randomBytes(32)
  const pkB = crypto.randomBytes(32)
  const pkC = crypto.randomBytes(32)
  const pkX = crypto.randomBytes(32)
  const [, paA] = connectWithKeys(P, A, 'p', 'a', pkP, crypto.randomBytes(32))
  const [abA] = connectWithKeys(A, B, 'a', 'b', crypto.randomBytes(32), pkB)
  const [acA] = connectWithKeys(A, Cc, 'a', 'c', crypto.randomBytes(32), pkC)
  await sleep(150)
  check('A 认主播为上游', A.parent === paA, `parent=${A.parent ? A.parent.name : 'null'}`)
  // B 告诉 A：X 可以当候选
  A._handleCandidates(abA, A._encodeCandidates([cand(pkX, 1, 1)]), A._candidateFrameFlags())
  // 记录 A 发出去的候选帧（按连接分开存，才能检查「没把对端自己通告回去」）
  // 同时记下帧头 flags —— 条目长度由它决定，解析时必须用同一个
  const sentByConn = new Map()
  const origWrite = A._writeFrame.bind(A)
  A._writeFrame = (conn2, type, flags, seq, payload) => {
    if (type === FRAME_CANDIDATES) sentByConn.set(conn2, { payload, flags })
    return origWrite(conn2, type, flags, seq, payload)
  }
  A._sendCandidates()
  A._writeFrame = origWrite
  const sentPks = []
  for (const f of sentByConn.values()) {
    const items = A._parseCandidates(f.payload, f.flags)
    if (items) for (const it of items) sentPks.push(it.pk.toString('hex'))
  }
  const frameToC = sentByConn.get(acA)
  const toCItems = frameToC ? A._parseCandidates(frameToC.payload, frameToC.flags) : null
  const pksToC = toCItems ? toCItems.map((it) => it.pk.toString('hex')) : []
  check('A 确实通告了自己的媒体关系 peer', sentByConn.size > 0 && sentPks.length > 0, `frames=${sentByConn.size}`)
  check(
    '通告里不含「收到的候选」（不转发，防放大）',
    !sentPks.includes(pkX.toString('hex')),
    `sent=${sentPks.join(',')}`
  )
  check(
    '收到的候选不会变成自己的媒体关系 peer',
    !A._relationCandidates().some((it) => it.pk.equals(pkX))
  )
  check(
    '发给某 peer 的通告里不含这个 peer 自己',
    !pksToC.includes(pkC.toString('hex')),
    `toC=${pksToC.join(',')}`
  )
  check('收到候选后连接数没有超上限', A.conns.size <= MAX_PEERS, `conns=${A.conns.size}`)

  // 10.11 候选连上的连接确实能参与上游选举（不只是多了一条传输层连接）
  const elect = makeRoom('candelect#k1', 'candelect', 'peer')
  elect.swarm = makeFakeSwarm()
  elect.hop = 5
  const pkElect = crypto.randomBytes(32)
  elect._handleCandidates(null, elect._encodeCandidates([cand(pkElect, 1, 1)]), elect._candidateFrameFlags())
  const el = new FakeConn('el')
  el.remotePublicKey = pkElect
  elect._onConnection(el, { id: Buffer.alloc(8, 9), publicKey: pkElect })
  const elPeer = elect.peers.get(el)
  elPeer.id = Buffer.alloc(8, 9)
  elPeer.hop = 1 // 对端更靠近主播
  elect._electParent()
  check('候选连上的连接被选为上游', elect.parent === el, `parent=${elect.parent ? elect.parent.name : 'null'}`)
  check(
    '候选来源的上游被记账',
    elect.stats.candidateUpstream === 1,
    `upstream=${elect.stats.candidateUpstream}`
  )
  check('该连接被标记为候选来源', elPeer.wasCandidate === true)
  // 10.11b 更严格的口径：这条上游**是我主动拨号**建起来的
  check('该连接被标记为主动拨号', elPeer.dialedByMe === true)
  check(
    '主动拨的上游被记账',
    elect.stats.dialedUpstream === 1,
    `dialedUpstream=${elect.stats.dialedUpstream}`
  )
  // 10.11c 拨号记账恒等式：发起 = 成功 + 失败 + 在途
  check(
    '拨号记账恒等式成立（dials = ok + fail + pending）',
    elect.stats.candidateDials ===
      elect.stats.candidateDialOk + elect.stats.candidateDialFail + elect.stats.candidateDialPending,
    `dials=${elect.stats.candidateDials} ok=${elect.stats.candidateDialOk} ` +
      `fail=${elect.stats.candidateDialFail} pending=${elect.stats.candidateDialPending}`
  )

  console.log('\n== 结果 ==')
  console.log(`断言 ${total} 条，失败 ${failures} 条`)
  if (failures === 0) {
    console.log('全部通过')
  } else {
    console.log(`失败 ${failures} 项`)
  }
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
