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
const { P2PRoom } = require('../src/main/p2p')

/** 一条假的连接：write 会把字节投递给对端 */
class FakeConn extends EventEmitter {
  constructor(name) {
    super()
    this.name = name
    this.peer = null
    this.destroyed = false
    this.written = 0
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

let failures = 0
function check(name, ok, detail) {
  if (ok) {
    console.log(`  [ok]   ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    failures += 1
    console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/** 建一个不连 DHT 的房间（只测协议与转发逻辑） */
function makeRoom(roomId, label, role) {
  const room = new P2PRoom(roomId, {
    bootstrap: [],
    dhtPort: 0,
    firewalled: false,
    role,
  })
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
  const hub = makeRoom('cap#k1', 'cap')
  const peers = []
  for (let i = 0; i < 10; i++) {
    const c = new FakeConn('p' + i)
    hub._attach(c, { id: Buffer.from(String(i).padStart(16, '0'), 'hex') })
    peers.push(c)
  }
  check('连接数被限制在 7', hub.conns.size === 7, `conns=${hub.conns.size}`)
  check('多余的连接被主动断开', peers.filter((c) => c.destroyed).length >= 3,
    `destroyed=${peers.filter((c) => c.destroyed).length}`)

  console.log('\n== 结果 ==')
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
