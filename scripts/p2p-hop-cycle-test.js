'use strict'
//
// 步骤 4 的**可执行不变量测试**（不依赖 DHT、不依赖网络）。
//
// 覆盖四件事：
//   1) hop 跟随语义（**步骤 4 修正后的**）：我的 hop 恒等于「我看到的上游上报的 hop + 1」
//      —— 上游变远时我**必须跟随**，否则父边 child < parent 当场破掉。
//      （原来的「hop 单调守卫」被 150 peer 实测证伪：它自己就是破边源。）
//   2) 上游选举的门槛：更远的上游永远不接；同跳换上游只在 equal/relaxed 模式允许。
//   3) 门控旋钮：待定窗口 0 = 关；冷却 0 = 不限流；无叶子时可踢次优目标。
//   4) 成环不变量：随机拓扑 + 随机扰动下反复选举，
//      每一步都断言「父子图（按真实 parentPeerId）无环」且「hop 边 = 上报值 + 1」。
//   5) hop 四档模式（strict / dial / equal / relaxed）各自只打开对应的那一个机制，
//      这样跑批里出现的成环/收益才能**归因**到具体子机制。
//
// 用法：node scripts/p2p-hop-cycle-test.js

const { EventEmitter } = require('events')
const { P2PRoom } = require('../src/main/p2p')

const FRAME_HEADER = 14
const HOP_UNKNOWN = 0xffff

const assertions = []
function assertOk(name, ok, detail) {
  assertions.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) })
  return !!ok
}

// ── 假连接：进程内字节管道（与 p2p-relay-bootstrap-test.js 同款）──
class FakeConn extends EventEmitter {
  constructor(name) {
    super()
    this.name = name
    this.peer = null
    this.written = []
    this.destroyed = false
    this.rx = Buffer.alloc(0)
    // 收到的字节攒起来，交给 pump() 解析
    this.on('data', (buf) => {
      this.rx = Buffer.concat([this.rx, Buffer.from(buf)])
    })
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

/** 把两个 room 用一条假连接连起来（双向） */
function link(roomA, roomB, nameA, nameB) {
  const a = new FakeConn(nameA)
  const b = new FakeConn(nameB)
  a.peer = b
  b.peer = a
  roomA._attach(a, {})
  roomB._attach(b, {})
  return { a, b }
}

/** 解析一条连接上收到的所有帧并交给 room 处理 */
function pump(room, conn) {
  const frames = []
  let off = 0
  while (off + FRAME_HEADER <= conn.rx.length) {
    const type = conn.rx[off]
    const flags = conn.rx[off + 1]
    const seq = Number(conn.rx.readBigUInt64BE(off + 2))
    const len = conn.rx.readUInt32BE(off + 10)
    if (off + FRAME_HEADER + len > conn.rx.length) break
    const payload = Buffer.from(conn.rx.subarray(off + FRAME_HEADER, off + FRAME_HEADER + len))
    frames.push({ type, flags, seq, payload })
    off += FRAME_HEADER + len
  }
  conn.rx = conn.rx.subarray(off)
  for (const f of frames) room._handleFrame(conn, f)
  return frames.length
}

function mulberry32(a) {
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── 测试 1：hop 跟随语义（修正后：始终跟随上游上报的 hop）────────
function testHopFollowUpstream() {
  const up = new P2PRoom('hop-follow#up', { role: 'peer' })
  const me = new P2PRoom('hop-follow#me', { role: 'peer' })
  const { a, b } = link(up, me, 'a', 'b')
  // 我选它做上游（hop 2 -> 我 hop 3）
  const upPeer = up.peers.get(a)
  upPeer.id = Buffer.from(up.peerId)
  upPeer.hop = 2
  const mePeer = me.peers.get(b)
  mePeer.id = Buffer.from(up.peerId)
  mePeer.hop = 2
  me._electParent()
  assertOk('T1.1 我选到上游后 hop = 上游 hop + 1', me.hop === 3, `me.hop=${me.hop}`)

  // 上游报告了一个**更大**的 hop（上游自己变远了）：我**必须跟随**。
  //
  // 不跟随的话父边就是 child(3) < parent(5) —— 边反了，成环的前兆。
  // 150 peer 实测（s4hoponly150）里那个 4 节点环就是这么来的。
  up.hop = 5
  mePeer.hop = 5 // 对端把新 hop 报给了我（等价于收到一帧新 STATE）
  const followBefore = me.stats.hopFollowUpstream
  me._electParent()
  assertOk(
    'T1.2 上游变远时我跟随（父边保持 child = parent + 1）',
    me.hop === 6,
    `me.hop=${me.hop} 上游 hop=${up.hop}`
  )
  assertOk(
    'T1.3 「跟随上游变远」被记账',
    me.stats.hopFollowUpstream === followBefore + 1,
    `hopFollowUpstream=${me.stats.hopFollowUpstream}`
  )
  assertOk(
    'T1.4 跟随后父边没有破边（hopEdgeDesync=0）',
    me.stats.hopEdgeDesync === 0,
    `hopEdgeDesync=${me.stats.hopEdgeDesync}`
  )

  // 上游变**近**：我应该跟随（hop 变小）
  up.hop = 1
  mePeer.hop = 1
  me._electParent()
  assertOk('T1.5 上游变近时我的 hop 跟着变小', me.hop === 2, `me.hop=${me.hop}`)

  assertOk(
    'T1.6 旧的「hop 单调守卫」已移除（计数恒为 0）',
    me.stats.hopMonotoneHold === 0,
    `hopMonotoneHold=${me.stats.hopMonotoneHold}`
  )
  assertOk(
    'T1.7 破边计数器全程为 0',
    me.stats.hopEdgeDesync === 0,
    `hopEdgeDesync=${me.stats.hopEdgeDesync}`
  )

  me.stop()
  up.stop()
  return true
}

// ── 测试 2：换上游的门槛（按 hop 模式逐档验证）────────────────
function testParentSwitchRules() {
  // 场景：我已有上游 P1（自报 hop 2 -> 我 hop 3），另有候选 P2。
  //   - P2 自报 hop 1（更近）  -> 任何模式都接受
  //   - P2 自报 hop 2（同跳）  -> 只有 equal / relaxed 接受
  //   - P2 自报 hop 9（更远）  -> 任何模式都拒绝
  function scenario(mode, p2Hop) {
    const up1 = new P2PRoom(`switch-${mode}-${p2Hop}#up1`, { role: 'peer' })
    const up2 = new P2PRoom(`switch-${mode}-${p2Hop}#up2`, { role: 'peer' })
    const me = new P2PRoom(`switch-${mode}-${p2Hop}#me`, { role: 'peer', hopMode: mode })
    const l1 = link(up1, me, 'a1', 'b1')
    const l2 = link(up2, me, 'a2', 'b2')
    // P1 自报 hop 2
    up1.peers.get(l1.a).id = Buffer.from(up1.peerId)
    up1.peers.get(l1.a).hop = 2
    me.peers.get(l1.b).id = Buffer.from(up1.peerId)
    me.peers.get(l1.b).hop = 2
    // P2 先报一个**更远**的 hop（5），保证第一轮选举**确定地**选中 P1。
    // （若 P1/P2 初始同跳，胜负由 peerId 字节序决定 -> 「首次上游是谁」不确定，
    //   relaxed 下第二轮就不是「同跳换上游」而是「上游没换」，断言会假失败。）
    up2.peers.get(l2.a).id = Buffer.from(up2.peerId)
    up2.peers.get(l2.a).hop = 5
    me.peers.get(l2.b).id = Buffer.from(up2.peerId)
    me.peers.get(l2.b).hop = 5
    me._electParent()
    const firstParent = me.parent
    // P2 改成目标 hop（更近 / 同跳 / 更远）
    up2.peers.get(l2.a).hop = p2Hop
    me.peers.get(l2.b).hop = p2Hop
    // 让 P1 变得「比我的 hop 还远」（模拟它变远、我的视图还没跟上），
    // 这样 P2 若自报同跳就成了唯一的「更近/同跳」候选。
    me.peers.get(l1.b).hop = 4
    up1.peers.get(l1.a).hop = 4
    me._electParent()
    const res = {
      switched: me.parent !== firstParent,
      switchedToP2: me.parent === l2.b,
      hop: me.hop,
      equalSwitches: me.stats.hopEqualSwitch,
    }
    for (const r of [up1, up2, me]) r.stop()
    return res
  }

  // 更近的上游：四种模式都接受
  for (const mode of ['strict', 'dial', 'equal', 'relaxed']) {
    const r = scenario(mode, 1)
    assertOk(
      `T2.1 ${mode}：更近的上游被接受`,
      r.switchedToP2 && r.hop === 2,
      `switchedToP2=${r.switchedToP2} hop=${r.hop}`
    )
  }
  // 同跳换上游：只有 equal / relaxed 接受
  for (const mode of ['strict', 'dial']) {
    const r = scenario(mode, 2)
    assertOk(
      `T2.2 ${mode}：同跳换上游被拒`,
      !r.switched && r.equalSwitches === 0,
      `switched=${r.switched} equalSwitches=${r.equalSwitches}`
    )
  }
  for (const mode of ['equal', 'relaxed']) {
    const r = scenario(mode, 2)
    assertOk(
      `T2.3 ${mode}：同跳换上游被接受`,
      r.switchedToP2 && r.equalSwitches === 1,
      `switchedToP2=${r.switchedToP2} equalSwitches=${r.equalSwitches}`
    )
  }
  // 更远的上游：四种模式都拒绝
  for (const mode of ['strict', 'dial', 'equal', 'relaxed']) {
    const r = scenario(mode, 9)
    assertOk(
      `T2.4 ${mode}：更远的上游被拒绝`,
      !r.switched,
      `switched=${r.switched}`
    )
  }
  // 模式 -> 机制 的映射（归因用：跑批里出的问题能定位到具体子机制）
  {
    const mk = (mode) => new P2PRoom(`map-${mode}#m`, { role: 'peer', hopMode: mode })
    const s = mk('strict')
    const d = mk('dial')
    const e = mk('equal')
    const x = mk('relaxed')
    assertOk('T2.5 strict：拨号余量与同跳换上游都不开',
      !s.hopDialRelaxed && !s.hopEqualAllowed,
      `dial=${s.hopDialRelaxed} equal=${s.hopEqualAllowed}`)
    assertOk('T2.6 dial：只开拨号余量',
      d.hopDialRelaxed && !d.hopEqualAllowed,
      `dial=${d.hopDialRelaxed} equal=${d.hopEqualAllowed}`)
    assertOk('T2.7 equal：只开同跳换上游',
      !e.hopDialRelaxed && e.hopEqualAllowed,
      `dial=${e.hopDialRelaxed} equal=${e.hopEqualAllowed}`)
    assertOk('T2.8 relaxed：两个都开',
      x.hopDialRelaxed && x.hopEqualAllowed,
      `dial=${x.hopDialRelaxed} equal=${x.hopEqualAllowed}`)
    for (const r of [s, d, e, x]) r.stop()
  }
  return true
}

// ── 测试 3：门控旋钮 ──────────────────────────────────────────
function testGateKnobs() {
  // 3a: 待定窗口 = 0 -> 关掉「握手没完成就回收」
  {
    const room = new P2PRoom('gate-window#t3a', { role: 'peer', replaceEnabled: true, pendingAttachWindowMs: 0 })
    const c = new FakeConn('c')
    room._attach(c, {})
    const peer = room.peers.get(c)
    assertOk('T3.1 接入后处于待定状态', !!peer.pendingAttach, `pendingAttach=${peer.pendingAttach}`)
    peer.attachedAt = Date.now() - 100000 // 装作早就接进来了
    room._keepaliveTick()
    assertOk('T3.2 窗口=0 时不回收待定连接', room.conns.has(c), `conns=${room.conns.size}`)
    assertOk('T3.3 窗口=0 时不记超时回收', room.stats.pendingAttachExpired === 0, `expired=${room.stats.pendingAttachExpired}`)
    room.stop()
  }
  // 3b: 窗口 > 0 -> 到期回收
  {
    const room = new P2PRoom('gate-window#t3b', { role: 'peer', replaceEnabled: true, pendingAttachWindowMs: 50 })
    const c = new FakeConn('c')
    room._attach(c, {})
    room.peers.get(c).attachedAt = Date.now() - 1000
    room._keepaliveTick()
    assertOk('T3.4 窗口到期后回收待定连接', !room.conns.has(c), `conns=${room.conns.size}`)
    assertOk('T3.5 到期回收被记账', room.stats.pendingAttachExpired === 1, `expired=${room.stats.pendingAttachExpired}`)
    room.stop()
  }
  // 3c: 冷却 = 0 -> 不限流
  {
    const room = new P2PRoom('gate-cooldown#t3c', { role: 'peer', replaceEnabled: true, replaceCooldownMs: 0 })
    room.lastReplaceAt = Date.now()
    assertOk('T3.6 冷却=0 时不触发冷却跳过', !room._replaceCooldownActive(), `active=${room._replaceCooldownActive()}`)
    const room2 = new P2PRoom('gate-cooldown#t3d', { role: 'peer', replaceEnabled: true, replaceCooldownMs: 30000 })
    room2.lastReplaceAt = Date.now()
    assertOk('T3.7 冷却>0 时触发冷却跳过', room2._replaceCooldownActive(), `active=${room2._replaceCooldownActive()}`)
    room.stop()
    room2.stop()
  }
  // 3d: 无叶子时可踢次优目标（放宽模式）
  {
    const room = new P2PRoom('gate-victim#t3e', { role: 'peer', replaceEnabled: true, replaceRelaxVictim: true })
    const c = new FakeConn('c')
    room._attach(c, {})
    const p = room.peers.get(c)
    p.extSupported = true
    p.childrenReported = 2 // 有下游 -> 不是叶子
    p.hop = 3
    p.pendingAttach = false // 已裁决（不是待定新人）
    const victim = room._pickReplaceVictim(null)
    assertOk('T3.8 放宽模式：没有叶子时能挑出次优目标', victim === c, `victim=${victim ? 'ok' : 'null'}`)
    assertOk('T3.9 放宽模式：记一次「无叶子只好踢次优」', room.stats.replaceRelaxedNoLeaf === 1, `noLeaf=${room.stats.replaceRelaxedNoLeaf}`)
    assertOk('T3.10 放宽模式：记一次「踢了非叶子」', room.stats.replaceRelaxedVictim === 1, `relaxedVictim=${room.stats.replaceRelaxedVictim}`)
    assertOk('T3.11 放宽模式：记一次「被踢者自报有 children」', room.stats.replaceRelaxedVictimHasChildren === 1, `hasChildren=${room.stats.replaceRelaxedVictimHasChildren}`)
    room.stop()
  }
  // 3e: 严格模式：同样的情形不踢
  {
    const room = new P2PRoom('gate-victim#t3f', { role: 'peer', replaceEnabled: true })
    const c = new FakeConn('c')
    room._attach(c, {})
    const p = room.peers.get(c)
    p.extSupported = true
    p.childrenReported = 2
    p.hop = 3
    p.pendingAttach = false
    const victim = room._pickReplaceVictim(null)
    assertOk('T3.12 严格模式：没有叶子就不踢', victim === null, `victim=${victim ? 'not-null' : 'null'}`)
    assertOk('T3.13 严格模式：不记放宽事件', room.stats.replaceRelaxedVictim === 0, `relaxedVictim=${room.stats.replaceRelaxedVictim}`)
    room.stop()
  }
  // 3f: 保护上游与直连下游
  {
    const room = new P2PRoom('gate-victim#t3g', { role: 'peer', replaceEnabled: true, replaceRelaxVictim: true })
    const up = new FakeConn('up')
    const down = new FakeConn('down')
    room._attach(up, {})
    room._attach(down, {})
    room.parent = up
    room.children.add(down)
    for (const c of [up, down]) {
      const p = room.peers.get(c)
      p.extSupported = true
      p.childrenReported = 3
      p.hop = 3
      p.pendingAttach = false
    }
    const victim = room._pickReplaceVictim(null)
    assertOk('T3.14 放宽模式也不踢上游和直连下游', victim === null, `victim=${victim ? 'not-null' : 'null'}`)
    room.stop()
  }
  return true
}

// ── 测试 4：成环不变量（随机拓扑 + 随机扰动）──────────────────
//
// 两个口径：
//   - proposalMode=false：**第三轮旧路径**（选完立刻生效）—— 回归基线；
//   - proposalMode=true ：**第四轮 P1b 两阶段提交** —— 新的机制。
//
// 差别不只是开关：两阶段提交要等「视图稳定窗口」过完才拍板，
// 所以 P1b 这一档每轮必须**等定时器**（`sleep`），不能只让出事件循环。
async function testNoCycleInvariant(hopMode, proposalMode) {
  const N = 14
  const rnd = mulberry32(20261226)
  const rooms = []
  for (let i = 0; i < N; i++) {
    rooms.push(
      new P2PRoom(`cycle-${hopMode}#r${i}`, {
        role: i === 0 ? 'pub' : 'peer',
        hopMode,
        proposalMode,
        proposalSettleMs: 20,
      })
    )
  }
  // 随机图：先随机生成一棵树，再加几条额外边。
  // **度数必须 < MAX_PEERS(7)** —— 否则 `_attach` 会踢掉连接，
  // 拓扑被改动，测的就不是「选举」而是「连接上限」了。
  const links = []
  const deg = new Array(N).fill(0)
  for (let i = 1; i < N; i++) {
    const j = Math.floor(rnd() * i)
    links.push([j, i])
    deg[j] += 1
    deg[i] += 1
  }
  for (let k = 0; k < 24; k++) {
    const i = Math.floor(rnd() * N)
    const j = Math.floor(rnd() * N)
    if (i === j) continue
    if (deg[i] >= 5 || deg[j] >= 5) continue
    if (links.some(([a, b]) => (a === i && b === j) || (a === j && b === i))) continue
    links.push([i, j])
    deg[i] += 1
    deg[j] += 1
  }
  const conns = new Map() // "i:j" -> { ci, cj }
  for (const [i, j] of links) {
    const { a, b } = link(rooms[i], rooms[j], `${i}-${j}`, `${j}-${i}`)
    conns.set(`${i}:${j}`, { ci: a, cj: b })
    conns.set(`${j}:${i}`, { ci: b, cj: a })
  }

  const violations = []
  const check = (round) => {
    // (1) 父边 hop 不变量：我看到的**上游上报值** + 1 == 我的 hop
    //     （代码维护的就是这条关系；用「上报值」而不是对端真值，
    //       因为 hop 本来就是估计值，跨时刻不一致是允许的）
    for (let i = 0; i < N; i++) {
      const r = rooms[i]
      if (!r.parent) continue
      const p = r.peers.get(r.parent)
      if (!p || !p.id) continue
      if (p.hop === undefined || p.hop === HOP_UNKNOWN) continue
      if (r.hop !== p.hop + 1) {
        violations.push(`round=${round} node=${i} my.hop=${r.hop} 上游上报=${p.hop}`)
      }
    }
    // (2) 父子图（用**真实的 parentPeerId**）无环 —— 这是硬不变量
    const parentOf = new Map()
    for (let i = 0; i < N; i++) {
      const r = rooms[i]
      parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
    }
    for (const [start] of parentOf) {
      const seen = new Set()
      let cur = start
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        cur = parentOf.get(cur) || null
      }
      if (cur) violations.push(`round=${round} 父子图有环: ${start}`)
    }
  }

  const rounds = 60
  for (let round = 0; round < rounds; round++) {
    // 随机扰动（放在本轮广播**之前**，这样受影响节点本轮就能重新选举并对齐）：
    // 让某个节点看到的某个对端的 hop 变一下（模拟「上游变远 / 状态乱序」）
    if (round % 7 === 3) {
      const idx = Math.floor(rnd() * N)
      const r = rooms[idx]
      if (r.parent) {
        const p = r.peers.get(r.parent)
        if (p) {
          const other = rooms.find((x) => x !== r && x.conns.size > 0)
          if (other) {
            // 让对端换个上游（触发重新选举）
            const op = other.peers.get([...other.conns][0])
            if (op) op.hop = Math.max(0, op.hop - 1)
          }
        }
      }
    }
    // 每个 room 广播自己的 STATE（真实的 _sendState + 真实帧解析）
    for (let i = 0; i < N; i++) {
      const r = rooms[i]
      for (const conn of [...r.conns]) {
        try { r._sendState(conn) } catch { /* ignore */ }
      }
    }
    // 假连接是 setImmediate 投递的：先让出事件循环，再把收到的帧喂进去
    // （P1b 还要等「视图稳定窗口」的定时器，所以这一档必须 sleep）
    if (proposalMode) await sleep(40)
    else await new Promise((res) => setImmediate(res))
    for (const key of conns.keys()) {
      const { ci, cj } = conns.get(key)
      const i = Number(key.split(':')[0])
      const j = Number(key.split(':')[1])
      pump(rooms[j], cj)
      pump(rooms[i], ci)
    }
    check(round)
    if (violations.length) break
  }

  const desyncTotal = rooms.reduce((n, r) => n + (r.stats.hopEdgeDesync || 0), 0)
  const detectedTotal = rooms.reduce((n, r) => n + (r.stats.parentCycleDetected || 0), 0)
  const tag = hopMode + (proposalMode ? '/P1b' : '/旧路径')
  const base = proposalMode ? 5 : 1
  assertOk(`T4.${base} [${tag}] 随机拓扑下父边始终「我的 hop = 上游上报值 + 1」`, violations.length === 0, violations.slice(0, 4).join(' | '))
  assertOk(`T4.${base + 1} [${tag}] 随机拓扑下父子图（真实 parentPeerId）始终无环`, violations.length === 0, violations.slice(0, 4).join(' | '))
  assertOk(`T4.${base + 2} [${tag}] 运行期破边计数器为 0`, desyncTotal === 0, `hopEdgeDesync=${desyncTotal}`)
  const inTree = rooms.filter((r) => r.hop !== HOP_UNKNOWN).length
  assertOk(`T4.${base + 3} [${tag}] 随机拓扑下大部分节点能进树（hop 确定）`, inTree >= N - 2, `进树=${inTree}/${N}`)
  if (proposalMode) {
    assertOk(
      `T4.${base + 4} [${tag}] **全程没有触发本地父链环检测**（不是「建成后拆掉」）`,
      detectedTotal === 0,
      `detected=${detectedTotal}`
    )
  }

  for (const r of rooms) r.stop()
  return true
}

// ── 测试 5：拨号 hop 余量（strict vs relaxed）─────────────────
function testDialHopMargin() {
  function setup(hopMode) {
    const room = new P2PRoom(`margin-${hopMode}#t5`, { role: 'peer', hopMode })
    room.hop = 5
    // 拨号路径需要 swarm；这里用假实现（只记录被拨的目标）
    room.swarm = {
      peers: new Map(),
      joinPeer: (pk) => {
        room.swarm.peers.set(pk.toString('hex'), true)
      },
    }
    const mk = (pk, hop) => {
      room.candidates.set(pk, {
        pk: Buffer.from(pk, 'hex'),
        hop,
        at: Date.now(),
        attempts: 0,
        dialing: false,
        dialAt: 0,
        freeSlots: 1,
      })
    }
    mk('aa'.repeat(32), 1)
    mk('bb'.repeat(32), 3)
    mk('cc'.repeat(32), 4)
    mk('dd'.repeat(32), 5)
    return room
  }
  const strict = setup('strict')
  // strict: 只有 hop <= myHop-2 = 3 的候选能进（hop 1、3）
  strict._dialCandidates()
  assertOk('T5.1 strict 只拨「近两跳以上」的候选', strict.stats.candidateDials === 1, `dials=${strict.stats.candidateDials}`)
  assertOk('T5.2 strict 下被 hop 挡住的候选被记账', strict.stats.candRoomBlockedByHop >= 1, `blocked=${strict.stats.candRoomBlockedByHop}`)
  strict.stop()

  const relaxed = setup('relaxed')
  relaxed._dialCandidates()
  assertOk('T5.3 relaxed 放行「恰好近一跳」的候选（hop 4）', relaxed.stats.dialHopRelaxedAdmit >= 1, `relaxedAdmit=${relaxed.stats.dialHopRelaxedAdmit}`)
  relaxed.stop()
  return true
}

// ── 测试 6：祖先集合守卫（防环的第二层机制）──────────────────
//
// 守卫判据：候选上游 P 的祖先集合里已经包含我 -> 选 P 会闭合成环 -> 拒绝。
// Bloom 只误报不漏报 -> 守卫方向保守安全，代价是可能误拒一次合法换上游。
function testAncestorGuard() {
  const { _bloomAdd, _bloomTest, ANCESTOR_BLOOM_BYTES } = require('../src/main/p2p')

  // 6a: Bloom 基本性质
  {
    const b = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    const id = Buffer.from('aabbccdd11223344', 'hex')
    _bloomAdd(b, id)
    assertOk('T6.1 Bloom：加入的 id 一定测得到', _bloomTest(b, id) === true, 'self')
    const miss = Buffer.from('ffeeddcc99887766', 'hex')
    assertOk('T6.2 Bloom：无关 id 大概率测不到（不漏报）', _bloomTest(b, miss) === false, 'other')
    // 饱和行为：祖先链深度 d 时误报率必须仍然是「小概率」而不是 100%
    // （d=30 时理论值约 4.3%，d=200 时已经饱和到 ~77% —— 后者不是真实场景，
    //   真实场景里祖先链深度是几跳到几十跳，不是几百）
    const big = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    for (let i = 0; i < 30; i++) _bloomAdd(big, Buffer.from(i.toString(16).padStart(16, '0'), 'hex'))
    let fp = 0
    for (let i = 1000; i < 1200; i++) {
      if (_bloomTest(big, Buffer.from(i.toString(16).padStart(16, '0'), 'hex'))) fp++
    }
    assertOk('T6.3 Bloom：30 个祖先饱和后误报率仍 < 15%', fp < 30, `falsePositive=${fp}/200`)
  }

  // 6b: 祖先集合沿链传播（我 = {我} ∪ 上游自报的集合）
  {
    const A = new P2PRoom('anc-chain#A', { role: 'pub' })
    const B = new P2PRoom('anc-chain#B', { role: 'peer' })
    const C = new P2PRoom('anc-chain#C', { role: 'peer' })
    const lAB = link(A, B, 'ab', 'ba') // a = A 侧连接, b = B 侧连接
    const lBC = link(B, C, 'bc', 'cb') // a = B 侧连接, b = C 侧连接
    // A <-> B：B 选 A 为上游
    A.peers.get(lAB.a).id = Buffer.from(B.peerId)
    B.peers.get(lAB.b).id = Buffer.from(A.peerId)
    B.peers.get(lAB.b).hop = 0
    B._electParent()
    // 把 A 的祖先集合告诉 B（B 是从 A 的 STATE 里学到的）
    B.peers.get(lAB.b).ancestorBloom = Buffer.from(A.ancestorBloom)
    B._refreshAncestorBloom()
    // B <-> C：C 选 B 为上游
    B.peers.get(lBC.a).id = Buffer.from(C.peerId)
    C.peers.get(lBC.b).id = Buffer.from(B.peerId)
    C.peers.get(lBC.b).hop = 1
    C.peers.get(lBC.b).ancestorBloom = Buffer.from(B.ancestorBloom)
    C._electParent()
    C._refreshAncestorBloom()
    assertOk('T6.4 B 的祖先集合里能测到 A（沿链传播）',
      _bloomTest(C.ancestorBloom, A.peerId) === true, 'chain')
    assertOk('T6.5 祖先集合沿链传播：C 的集合里能测到自己',
      _bloomTest(C.ancestorBloom, C.peerId) === true, 'self')
    for (const r of [A, B, C]) r.stop()
  }

  // 6c: 候选的祖先集合含我 -> 拒绝该候选并记账；守卫关掉时恢复原行为
  function cycleScenario(guardOn) {
    const me = new P2PRoom(`anc-guard-${guardOn}#me`, { role: 'peer', hopMode: 'relaxed', ancestorGuard: guardOn })
    const bad = new P2PRoom(`anc-guard-${guardOn}#bad`, { role: 'peer' })
    const good = new P2PRoom(`anc-guard-${guardOn}#good`, { role: 'peer' })
    const lBad = link(bad, me, 'x1', 'y1') // a = bad 侧, b = me 侧
    const lGood = link(good, me, 'x2', 'y2')
    // bad 更近（hop 1），good 更远（hop 4）—— 没有守卫时 bad 会被选中
    bad.peers.get(lBad.a).id = Buffer.from(me.peerId)
    me.peers.get(lBad.b).id = Buffer.from(bad.peerId)
    me.peers.get(lBad.b).hop = 1
    good.peers.get(lGood.a).id = Buffer.from(me.peerId)
    me.peers.get(lGood.b).id = Buffer.from(good.peerId)
    me.peers.get(lGood.b).hop = 4
    // bad 的祖先集合里已经包含 me -> 我在 bad 的上游链上 -> 选它会闭环
    const bloom = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(bloom, me.peerId)
    me.peers.get(lBad.b).ancestorBloom = bloom
    me._electParent()
    const res = {
      parentIsBad: me.parent === lBad.b,
      parentIsGood: me.parent === lGood.b,
      blocked: me.stats.ancestorGuardBlocked,
    }
    for (const r of [me, bad, good]) r.stop()
    return res
  }
  {
    const on = cycleScenario(true)
    assertOk('T6.6 守卫开启：祖先集合含我的候选被拒', !on.parentIsBad && on.parentIsGood,
      `bad=${on.parentIsBad} good=${on.parentIsGood}`)
    assertOk('T6.7 守卫开启：拒绝被记账（ancestorGuardBlocked=1）', on.blocked === 1, `blocked=${on.blocked}`)
    const off = cycleScenario(false)
    assertOk('T6.8 守卫关闭（负对照）：祖先集合含我的候选仍会被选中', off.parentIsBad,
      `bad=${off.parentIsBad} blocked=${off.blocked}`)
  }

  // 6d: 自愈 —— 当前上游的祖先集合已含我 -> 主动断边并重选
  {
    const me = new P2PRoom('anc-selfheal#me', { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const up = new P2PRoom('anc-selfheal#up', { role: 'peer' })
    const alt = new P2PRoom('anc-selfheal#alt', { role: 'peer' })
    const lUp = link(up, me, 'u1', 'u2') // a = up 侧, b = me 侧
    const lAlt = link(alt, me, 'a1', 'a2')
    up.peers.get(lUp.a).id = Buffer.from(me.peerId)
    me.peers.get(lUp.b).id = Buffer.from(up.peerId)
    me.peers.get(lUp.b).hop = 1
    alt.peers.get(lAlt.a).id = Buffer.from(me.peerId)
    me.peers.get(lAlt.b).id = Buffer.from(alt.peerId)
    me.peers.get(lAlt.b).hop = 5
    me._electParent()
    const firstParent = me.parent
    assertOk('T6.9 自愈前：先选到更近的上游', firstParent === lUp.b, `parent=${firstParent ? 'ok' : 'null'}`)
    // 现在「当前上游」报告：它的祖先集合里已经包含我 -> 这条父边本身在环上
    const bloom = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(bloom, me.peerId)
    me.peers.get(lUp.b).ancestorBloom = bloom
    me._electParent()
    assertOk('T6.10 自愈：破边被记账（ancestorGuardBrokenEdge=1）',
      me.stats.ancestorGuardBrokenEdge === 1, `broken=${me.stats.ancestorGuardBrokenEdge}`)
    assertOk('T6.11 自愈：断掉了那条环上的父边并重选了别的上游',
      me.parent !== firstParent && me.parent === lAlt.b, `parentChanged=${me.parent !== firstParent}`)
    for (const r of [me, up, alt]) r.stop()
  }

  // 6e: 4 节点闭环场景 —— 守卫挡住最后一条边
  {
    const mk = (n) => new P2PRoom(`anc-4cycle#${n}`, { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const n1 = mk(1), n2 = mk(2), n3 = mk(3), n4 = mk(4), n5 = mk(5)
    const l12 = link(n1, n2, '12a', '12b') // a = 前者侧, b = 后者侧
    const l23 = link(n2, n3, '23a', '23b')
    const l34 = link(n3, n4, '34a', '34b')
    const l41 = link(n4, n1, '41a', '41b')
    const l15 = link(n1, n5, '15a', '15b')
    // 视图辅助：from 看到的 conn 上对端是 to，对端上报 hop
    const view = (from, conn, to, hop) => {
      from.peers.get(conn).id = Buffer.from(to.peerId)
      from.peers.get(conn).hop = hop
    }
    // 建链：n2->n1, n3->n2, n4->n3
    // 每次选举前，先把「上游的祖先集合」放进我的视图（这就是协议里 STATE 帧携带的那份数据），
    // 选举后再把我的新集合往下一级传。顺序不能颠倒 —— 传的是**选举后**的集合。
    view(n1, l12.a, n2, 1)
    view(n2, l12.b, n1, 0)
    n2.peers.get(l12.b).ancestorBloom = Buffer.from(n1.ancestorBloom)
    n2._electParent()
    n2._refreshAncestorBloom()
    assertOk('T6.15a 链式选举成功：n2->n1', n2.parent === l12.b, 'n2')
    assertOk('T6.15a2 n2 的祖先集合含 n1', _bloomTest(n2.ancestorBloom, n1.peerId) === true, 'chain')

    view(n2, l23.a, n3, 2)
    view(n3, l23.b, n2, 1)
    n3.peers.get(l23.b).ancestorBloom = Buffer.from(n2.ancestorBloom)
    n3._electParent()
    n3._refreshAncestorBloom()
    assertOk('T6.15b 链式选举成功：n3->n2', n3.parent === l23.b, 'n3')

    view(n3, l34.a, n4, 3)
    view(n4, l34.b, n3, 2)
    n4.peers.get(l34.b).ancestorBloom = Buffer.from(n3.ancestorBloom)
    n4._electParent()
    n4._refreshAncestorBloom()
    assertOk('T6.15c 链式选举成功：n4->n3', n4.parent === l34.b, 'n4')
    assertOk('T6.15d n4 的祖先集合里含 n1（闭合条件具备）',
      _bloomTest(n4.ancestorBloom, n1.peerId) === true, 'cycle-ready')
    // n1 看到的 n4：上报 hop 3，且 n4 的祖先集合里有 n1 -> 选它就闭环
    view(n1, l41.b, n4, 3)
    n1.peers.get(l41.b).ancestorBloom = Buffer.from(n4.ancestorBloom)
    // n1 看到的 n5 作为安全退路（hop 5）；n1 看到的 n2 故意很远，避免与 n2 互选成对
    view(n1, l15.a, n5, 5)
    view(n1, l12.a, n2, 9)
    // n2 已经选了 n1 做上游（它会在 STATE 里把 parentId 报成 n1）——
    // n1 看到这一条就会跳过 n2（互选兜底），所以这一步是必要的。
    n1.peers.get(l12.a).parentId = Buffer.from(n1.peerId)
    n1._electParent()
    assertOk('T6.12 4 节点闭环：n1 没有选中会闭环的 n4', n1.parent !== l41.b,
      `parent=${n1.parent ? 'set' : 'null'} blocked=${n1.stats.ancestorGuardBlocked}`)
    assertOk('T6.13 4 节点闭环：拒绝被记账', n1.stats.ancestorGuardBlocked >= 1,
      `blocked=${n1.stats.ancestorGuardBlocked}`)
    // 父边森林无环
    const parentOf = new Map()
    for (const r of [n1, n2, n3, n4, n5]) {
      parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
    }
    let cyclic = false
    for (const [start] of parentOf) {
      const seen = new Set()
      let cur = start
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        cur = parentOf.get(cur) || null
      }
      if (cur) cyclic = true
    }
    assertOk('T6.14 4 节点闭环场景：父边森林仍然无环', !cyclic, `cyclic=${cyclic}`)
    for (const r of [n1, n2, n3, n4, n5]) r.stop()
  }
  return true
}

// ── 测试 7：第三轮 P1「精确祖先集合 + 确定性拆环 + 转发去重」────────
async function testAncestorExact() {
  const { _bloomAdd, ANCESTOR_BLOOM_BYTES } = require('../src/main/p2p')
  const tick = () => new Promise((r) => setImmediate(r))

  // 7a: 精确集合沿链传播（主播 -> n2），并真的进了 STATE 帧
  {
    const pub = new P2PRoom('ancx#pub', { role: 'pub' })
    const n2 = new P2PRoom('ancx#n2', { role: 'peer', hopMode: 'relaxed' })
    const l = link(pub, n2, 'p1', 'n1')
    pub.peers.get(l.a).id = Buffer.from(n2.peerId)
    pub.peers.get(l.a).hop = 1
    n2.peers.get(l.b).id = Buffer.from(pub.peerId)
    n2.peers.get(l.b).role = 'pub'
    n2.peers.get(l.b).hop = 0
    // 主播自报的精确集合 = {自己}
    n2.peers.get(l.b).ancestorSet = [ Buffer.from(pub.peerId) ]
    n2._electParent()
    const set = n2.ancestorSet || []
    const hasPub = set.some((e) => e.equals(pub.peerId))
    const hasSelf = set.some((e) => e.equals(n2.peerId))
    assertOk('T7.1 精确集合沿链传播：n2 的集合含主播与自身', hasPub && hasSelf,
      `set=${set.length} hasPub=${hasPub} hasSelf=${hasSelf}`)
    // 真的进了协议帧：主播解析 n2 的 STATE 后能看到 n2 的精确集合
    await tick()
    pump(pub, l.a)
    const pubView = pub.peers.get(l.a).ancestorSet || []
    const pubSees = pubView.some((e) => e.equals(n2.peerId))
    assertOk('T7.2 精确集合进了 STATE 帧（对端可解析）', pubSees, `pubView=${pubView.length}`)
    for (const r of [pub, n2]) r.stop()
  }

  // 7b: 精确集合优先于 Bloom —— Bloom 误报**不**导致误拦（确定性判定）
  {
    const me = new P2PRoom('ancx-fp#me', { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const cand = new P2PRoom('ancx-fp#cand', { role: 'peer' })
    const l = link(cand, me, 'c1', 'm1')
    cand.peers.get(l.a).id = Buffer.from(me.peerId)
    cand.peers.get(l.a).hop = 1
    me.peers.get(l.b).id = Buffer.from(cand.peerId)
    me.peers.get(l.b).hop = 1
    // 精确集合：**不含**我
    me.peers.get(l.b).ancestorSet = [ Buffer.from(cand.peerId) ]
    // Bloom：**含**我（概率型误报）
    const bloom = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(bloom, me.peerId)
    me.peers.get(l.b).ancestorBloom = bloom
    me._electParent()
    assertOk('T7.3 精确集合优先：Bloom 误报不导致误拦', me.parent === l.b && me.stats.ancestorExactBlocked === 0,
      `parent=${me.parent ? 'set' : 'null'} exactBlocked=${me.stats.ancestorExactBlocked} bloomBlocked=${me.stats.ancestorBloomBlocked}`)
    for (const r of [me, cand]) r.stop()
  }

  // 7c: 精确集合**能**拦住闭环候选（确定性拦截）
  {
    const me = new P2PRoom('ancx-hit#me', { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const bad = new P2PRoom('ancx-hit#bad', { role: 'peer' })
    const good = new P2PRoom('ancx-hit#good', { role: 'peer' })
    const lBad = link(bad, me, 'b1', 'm1')
    const lGood = link(good, me, 'g1', 'm2')
    bad.peers.get(lBad.a).id = Buffer.from(me.peerId)
    bad.peers.get(lBad.a).hop = 1
    good.peers.get(lGood.a).id = Buffer.from(me.peerId)
    good.peers.get(lGood.a).hop = 5
    me.peers.get(lBad.b).id = Buffer.from(bad.peerId)
    me.peers.get(lBad.b).hop = 1
    me.peers.get(lGood.b).id = Buffer.from(good.peerId)
    me.peers.get(lGood.b).hop = 5
    // bad 的精确集合里**有我** -> 选它就闭环
    me.peers.get(lBad.b).ancestorSet = [ Buffer.from(bad.peerId), Buffer.from(me.peerId) ]
    me.peers.get(lGood.b).ancestorSet = [ Buffer.from(good.peerId) ]
    me._electParent()
    assertOk('T7.4 精确集合含我 -> 拦下闭环候选', me.parent !== lBad.b && me.parent === lGood.b,
      `parent=${me.parent === lBad.b ? 'bad' : me.parent === lGood.b ? 'good' : 'null'}`)
    assertOk('T7.5 精确拦截单独记账（ancestorExactBlocked=1）', me.stats.ancestorExactBlocked === 1,
      `exact=${me.stats.ancestorExactBlocked} bloom=${me.stats.ancestorBloomBlocked}`)
    for (const r of [me, bad, good]) r.stop()
  }

  // 7d: 截断 —— 上游集合 16 项 + 我自己 = 17 -> 截断，且判定退回 Bloom
  {
    const me = new P2PRoom('ancx-trunc#me', { role: 'peer', ancestorGuard: true })
    const up = new P2PRoom('ancx-trunc#up', { role: 'peer' })
    const l = link(up, me, 'u1', 'm1')
    up.peers.get(l.a).id = Buffer.from(me.peerId)
    me.peers.get(l.b).id = Buffer.from(up.peerId)
    me.peers.get(l.b).hop = 1
    // 上游自报的集合有 16 项（不含我）
    const big = []
    for (let i = 0; i < 16; i++) big.push(Buffer.from([0xa0 + i, 0, 0, 0, 0, 0, 0, 0]))
    me.peers.get(l.b).ancestorSet = big
    me.parent = l.b
    me.parentPeerId = Buffer.from(up.peerId)
    me._refreshAncestorSet()
    assertOk('T7.6 集合超上限被截断（ancestorSetTruncated=true）',
      me.ancestorSetTruncated === true && (me.ancestorSet || []).length === 16,
      `truncated=${me.ancestorSetTruncated} len=${(me.ancestorSet || []).length}`)
    // 截断的集合**不参与判定** -> 对端只带 Bloom 时判定模式必须是 bloom
    const cand = new P2PRoom('ancx-trunc#cand', { role: 'peer' })
    const l2 = link(cand, me, 'c1', 'm2')
    cand.peers.get(l2.a).id = Buffer.from(me.peerId)
    me.peers.get(l2.b).id = Buffer.from(cand.peerId)
    me.peers.get(l2.b).hop = 3
    const bloom = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(bloom, me.peerId)
    me.peers.get(l2.b).ancestorBloom = bloom
    me._wouldFormCycle(me.peers.get(l2.b))
    assertOk('T7.7 对端没有精确集合时判定退回 Bloom', me._lastGuardMode === 'bloom',
      `mode=${me._lastGuardMode}`)
    for (const r of [me, up, cand]) r.stop()
  }

  // 7e: 确定性拆环 —— 环上 peerId 最大者断边（全局唯一裁决点）
  {
    const mk = (n) => new P2PRoom(`ancx-cyc#${n}`, { role: 'peer', hopMode: 'strict', ancestorGuard: true })
    const n1 = mk(1), n2 = mk(2), n3 = mk(3)
    const l12 = link(n1, n2, '12a', '12b')
    const l23 = link(n2, n3, '23a', '23b')
    const l31 = link(n3, n1, '31a', '31b')
    const view = (from, conn, to, hop, toParent) => {
      const p = from.peers.get(conn)
      p.id = Buffer.from(to.peerId)
      p.hop = hop
      p.parentId = toParent ? Buffer.from(toParent.peerId) : null
    }
    // 造一个 3 节点环：n1 -> n2 -> n3 -> n1
    view(n1, l12.a, n2, 2, n3)
    view(n1, l31.b, n3, 1, n1)
    view(n2, l23.a, n3, 1, n1)
    view(n2, l12.b, n1, 3, n2)
    view(n3, l31.a, n1, 0, n2)
    view(n3, l23.b, n2, 2, n3)
    n1.parent = l12.a; n1.parentPeerId = Buffer.from(n2.peerId); n1.hop = 3
    n2.parent = l23.a; n2.parentPeerId = Buffer.from(n3.peerId); n2.hop = 2
    n3.parent = l31.a; n3.parentPeerId = Buffer.from(n1.peerId); n3.hop = 1
    const ids = [n1, n2, n3].map((r) => r.peerId.toString('hex'))
    const maxHex = ids.slice().sort().pop()
    for (const r of [n1, n2, n3]) r._electParent()
    const detected = n1.stats.parentCycleDetected + n2.stats.parentCycleDetected + n3.stats.parentCycleDetected
    const broken = n1.stats.parentCycleBroken + n2.stats.parentCycleBroken + n3.stats.parentCycleBroken
    assertOk('T7.8 检测到父边环（parentCycleDetected>=1）', detected >= 1, `detected=${detected}`)
    assertOk('T7.9 只有环上 peerId 最大者断边（确定性裁决）', broken === 1,
      `broken=${broken} max=${maxHex}`)
    // 断边后父边森林必须无环
    const parentOf = new Map()
    for (const r of [n1, n2, n3]) {
      parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
    }
    let cyclic = false
    for (const [start] of parentOf) {
      const seen = new Set()
      let cur = start
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        cur = parentOf.get(cur) || null
      }
      if (cur) cyclic = true
    }
    assertOk('T7.10 拆环后父边森林无环', !cyclic, `cyclic=${cyclic}`)
    for (const r of [n1, n2, n3]) r.stop()
  }

  // 7f: 转发去重 —— 同一序号经**不同链路**再次到达时不得二次转发
  {
    const me = new P2PRoom('ancx-fwd#me', { role: 'peer' })
    const u1 = new P2PRoom('ancx-fwd#u1', { role: 'peer' })
    const u2 = new P2PRoom('ancx-fwd#u2', { role: 'peer' })
    const down = new P2PRoom('ancx-fwd#down', { role: 'peer' })
    const l1 = link(u1, me, 'u1a', 'm1')
    const l2 = link(u2, me, 'u2a', 'm2')
    link(me, down, 'md', 'da')
    const payload = Buffer.from('hecate-p2p-probe')
    me._handleMedia(l1.b, 0, 5, payload)
    const relayed1 = me.stats.relayed
    me._handleMedia(l2.b, 0, 5, payload)
    assertOk('T7.11 同一序号经不同链路再次到达：被节点级去重挡下',
      me.stats.forwardDedupSkipped === 1 && me.stats.relayed === relayed1,
      `dedup=${me.stats.forwardDedupSkipped} relayed=${me.stats.relayed}/${relayed1}`)
    for (const r of [me, u1, u2, down]) r.stop()
  }

  // 7g: 互选竞态 —— 双方同时互选 -> 只有一个裁决点断边 -> 不留互选对
  {
    const a = new P2PRoom('ancx-mutual#a', { role: 'peer', hopMode: 'strict', ancestorGuard: true })
    const b = new P2PRoom('ancx-mutual#b', { role: 'peer', hopMode: 'strict', ancestorGuard: true })
    const l = link(a, b, 'ab', 'ba')
    a.peers.get(l.a).id = Buffer.from(b.peerId)
    a.peers.get(l.a).hop = 1
    b.peers.get(l.b).id = Buffer.from(a.peerId)
    b.peers.get(l.b).hop = 1
    // 双方都选中对方（视图陈旧，没有「对端已选我」的信号）
    a._electParent()
    b._electParent()
    const mutual0 = a.parent === l.a && b.parent === l.b
    // 视图更新：各自看到「对端选了我」
    a.peers.get(l.a).parentId = Buffer.from(a.peerId)
    b.peers.get(l.b).parentId = Buffer.from(b.peerId)
    a._electParent()
    b._electParent()
    const broken = a.stats.parentCycleBroken + b.stats.parentCycleBroken
    const mutual1 = (a.parent && b.parent && a.parent === l.a && b.parent === l.b)
    assertOk('T7.12 互选场景下双方确实都选过对方', mutual0, `mutual0=${mutual0}`)
    assertOk('T7.13 互选成环后由唯一裁决点断边（broken=1）', broken === 1, `broken=${broken}`)
    assertOk('T7.14 互选对被拆掉（不再互选）', !mutual1, `mutual1=${mutual1}`)
    for (const r of [a, b]) r.stop()
  }

  return true
}

// ── 测试 8：并发互选 / 陈旧 STATE 的**真实线缆路径** ─────────────
//
// 动机：T7.12–T7.14 用「手工改 peer 表」模拟对端状态到达，
// 但线上真正发生的是「双方在都没收到对方 STATE 时同时提交父边」。
// 这个用例用**真实的 STATE 帧**走一遍，量化两件事：
//  1) 瞬时成环窗口确实存在（互选同时提交）—— 这是「不成环硬保证」的
//     真实残余风险，必须写进报告，不能说成「从未成环」；
//  2) 状态到达后必然收敛到无环（互选兜底 / 确定性拆环）。
async function testConcurrentElectionWire() {
  const tick = () => new Promise((r) => setImmediate(r))

  // 8a: 两节点互选 —— 真实 STATE 帧路径
  {
    const a = new P2PRoom('race#a', { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const b = new P2PRoom('race#b', { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const l = link(a, b, 'ab', 'ba')
    // 陈旧视图：双方都只看到「对方最近」，且**没有**「对端已选我」的信号
    a.peers.get(l.a).id = Buffer.from(b.peerId)
    a.peers.get(l.a).hop = 1
    b.peers.get(l.b).id = Buffer.from(a.peerId)
    b.peers.get(l.b).hop = 1
    a._electParent()
    b._electParent()
    const mutual0 = a.parent === l.a && b.parent === l.b
    // 真实线缆：把对端发过来的 STATE 帧 pump 进来（不再手工改表）
    for (let i = 0; i < 3; i++) {
      await tick()
      pump(a, l.a)
      pump(b, l.b)
    }
    const mutual1 = a.parent === l.a && b.parent === l.b
    const broken = a.stats.parentCycleBroken + b.stats.parentCycleBroken
    assertOk('T8.1 真实 STATE 路径上互选竞态会出现（双方同时提交父边）', mutual0,
      `mutual0=${mutual0} —— 这就是「不成环硬保证」的残余窗口`)
    assertOk('T8.2 STATE 到达后互选对被拆掉（不再互选）', !mutual1,
      `mutual1=${mutual1} broken=${broken}`)
    const parentOf = new Map()
    for (const r of [a, b]) {
      parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
    }
    let cyclic = false
    for (const [start] of parentOf) {
      const seen = new Set()
      let cur = start
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        cur = parentOf.get(cur) || null
      }
      if (cur) cyclic = true
    }
    assertOk('T8.3 收敛后父边森林无环', !cyclic, `cyclic=${cyclic}`)
    assertOk('T8.4 收敛确实发生了（有明确的断边动作）',
      a.parent === null || b.parent === null || broken > 0,
      `broken=${broken} aParent=${a.parent ? 'set' : 'null'} bParent=${b.parent ? 'set' : 'null'}`)
    for (const r of [a, b]) r.stop()
  }

  // 8b: 三节点环 —— 真实 STATE 帧路径（多跳，兜底路径不同）
  {
    const mk = (n) => new P2PRoom(`race3#${n}`, { role: 'peer', hopMode: 'relaxed', ancestorGuard: true })
    const n1 = mk(1), n2 = mk(2), n3 = mk(3)
    const l12 = link(n1, n2, '12a', '12b')
    const l23 = link(n2, n3, '23a', '23b')
    const l31 = link(n3, n1, '31a', '31b')
    // 陈旧视图：n1->n2->n3->n1（各自都看到「下一个最近」）
    n1.peers.get(l12.a).id = Buffer.from(n2.peerId); n1.peers.get(l12.a).hop = 1
    n2.peers.get(l23.a).id = Buffer.from(n3.peerId); n2.peers.get(l23.a).hop = 1
    n3.peers.get(l31.a).id = Buffer.from(n1.peerId); n3.peers.get(l31.a).hop = 1
    n1._electParent(); n2._electParent(); n3._electParent()
    const ring0 = [n1, n2, n3].map((r) => (r.parent ? r.parentPeerId.toString('hex') : null))
    for (let i = 0; i < 8; i++) {
      await tick()
      pump(n1, l12.a); pump(n2, l12.b)
      pump(n2, l23.a); pump(n3, l23.b)
      pump(n3, l31.a); pump(n1, l31.b)
    }
    const parentOf = new Map()
    for (const r of [n1, n2, n3]) {
      parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
    }
    let cyclic = false
    for (const [start] of parentOf) {
      const seen = new Set()
      let cur = start
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        cur = parentOf.get(cur) || null
      }
      if (cur) cyclic = true
    }
    const detected = n1.stats.parentCycleDetected + n2.stats.parentCycleDetected + n3.stats.parentCycleDetected
    const broken = n1.stats.parentCycleBroken + n2.stats.parentCycleBroken + n3.stats.parentCycleBroken
    assertOk('T8.5 三节点环在线缆收敛后无环', !cyclic,
      `cyclic=${cyclic} detected=${detected} broken=${broken} ring0=${ring0.join(',')}`)
    for (const r of [n1, n2, n3]) r.stop()
  }

  return true
}

// ── 测试 9：第四轮 P1b「父边两阶段提交」 ────────────────────────
//
// 动机：第三轮 T8.1 证明**真实 STATE 路径上互选竞态会出现** ——
// 「事前拦截 + 事后收敛」并不等价于「保证不成环」。
// P1b 把父边改成「双方同意才生效」：PROPOSE / ACCEPT + 版本号 +
// 确定性让步（peerId 小的一方让步）。
//
// 本组用例要回答四个问题：
//   1) 两节点同时提议时，**有没有任何一方立刻有上游**？
//      （没有 => 环窗口不存在，而不是「建成后拆掉」）
//   2) 互选时是不是**只有一方让步**（不是双方都失去上游）？
//   3) 三节点并发提议时，父边森林**全程**无环吗？
//   4) 陈旧 / 重复 / 乱序 / 已撤回的要约会不会被误处理？
const FRAME_PROPOSE = 0x08
const FRAME_PROPOSE_RESULT = 0x09
const PROPOSE_WITHDRAW = 3

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 手工组一帧（用来伪造对端发来的 PROPOSE / RESULT） */
function frameOf(type, flags, seq, payload) {
  const head = Buffer.alloc(FRAME_HEADER)
  head[0] = type
  head[1] = flags
  head.writeBigUInt64BE(BigInt(seq), 2)
  head.writeUInt32BE(payload.length, 10)
  return Buffer.concat([head, payload])
}

/** PROPOSE 载荷：proposerId(8) | targetId(8) | version(4) | chainVersion(4) | count(1) | chain×8 */
function proposePayloadOf(proposerId, targetId, version, chainVersion, chain = []) {
  const p = Buffer.alloc(25 + chain.length * 8)
  proposerId.copy(p, 0)
  targetId.copy(p, 8)
  p.writeUInt32BE(version >>> 0, 16)
  p.writeUInt32BE(chainVersion >>> 0, 20)
  p[24] = chain.length
  for (let i = 0; i < chain.length; i++) chain[i].copy(p, 25 + i * 8)
  return p
}

/** RESULT 载荷：refId(8) | version(4) | action(1) | reason(1) */
function resultPayloadOf(refId, version, action, reason) {
  const p = Buffer.alloc(14)
  refId.copy(p, 0)
  p.writeUInt32BE(version >>> 0, 8)
  p[12] = action
  p[13] = reason
  return p
}

/** 父边森林判环（按 parentPeerId 走链；与报告合并器同一口径） */
function parentForestCyclic(rooms) {
  const parentOf = new Map()
  for (const r of rooms) {
    parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
  }
  for (const [start] of parentOf) {
    const seen = new Set()
    let cur = start
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      cur = parentOf.get(cur) || null
    }
    if (cur) return true
  }
  return false
}

async function testProposalCommit() {
  // 9.1–9.4：两节点同时提议（真实 PROPOSE 帧路径）
  {
    const a = new P2PRoom('prop2#a', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
      proposalMode: true, proposalSettleMs: 30,
    })
    const b = new P2PRoom('prop2#b', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
      proposalMode: true, proposalSettleMs: 30,
    })
    // 固定 peerId，用来控制「谁让步」（peerId 小的一方让步）
    a.peerId = Buffer.from('00000000000000aa', 'hex')
    b.peerId = Buffer.from('00000000000000bb', 'hex')
    const l = link(a, b, 'ab', 'ba')
    a.peers.get(l.a).id = Buffer.from(b.peerId)
    a.peers.get(l.a).hop = 1
    a.peers.get(l.a).proposalSupported = true
    b.peers.get(l.b).id = Buffer.from(a.peerId)
    b.peers.get(l.b).hop = 1
    b.peers.get(l.b).proposalSupported = true
    a._electParent()
    b._electParent()
    const mutual0 = !!(a.parent && b.parent)
    assertOk(
      'T9.1 双方同时提议时**没有任何一方立刻有上游**（环窗口不存在，不是建成后拆掉）',
      !mutual0 && a.parent === null && b.parent === null,
      `aParent=${a.parent ? 'set' : 'null'} bParent=${b.parent ? 'set' : 'null'} sent=${a.stats.proposalSent}/${b.stats.proposalSent}`
    )
    for (let i = 0; i < 40; i++) {
      await sleep(5)
      pump(a, l.a)
      pump(b, l.b)
    }
    assertOk(
      'T9.2 互选按 peerId 大小裁决：**peerId 小的一方让步**（它没有上游）',
      a.parent === null && b.parent === l.b,
      `aParent=${a.parent ? 'set' : 'null'} bParent=${b.parent ? 'set' : 'null'} ` +
        `withdraw=${a.stats.proposalWithdrawn}/${b.stats.proposalWithdrawn} ` +
        `committed=${a.stats.proposalCommitted}/${b.stats.proposalCommitted}`
    )
    assertOk(
      'T9.3 两阶段提交后父边森林无环',
      !parentForestCyclic([a, b]),
      'cyclic'
    )
    assertOk(
      'T9.4 **没有出现「双方都失去上游」**（第三轮 T8.4 的覆盖率代价被消掉）',
      !(a.parent === null && b.parent === null),
      `aParent=${a.parent ? 'set' : 'null'} bParent=${b.parent ? 'set' : 'null'}`
    )
    assertOk(
      'T9.5 落定的一侧 hop 满足「child.hop = parent.hop + 1」（上游 hop 未知时保持未知）',
      b.hop === (a.hop === HOP_UNKNOWN ? HOP_UNKNOWN : a.hop + 1),
      `aHop=${a.hop} bHop=${b.hop}`
    )
    const detected2 = a.stats.parentCycleDetected + b.stats.parentCycleDetected
    assertOk(
      'T9.6 两节点互选场景**没有触发任何本地父链环检测**（P1b 关掉了第三轮 T8.1 的互选窗口）',
      detected2 === 0,
      `detected=${detected2}（第三轮同一场景是 mutual0=true + 事后拆环）`
    )
    for (const r of [a, b]) r.stop()
  }

  // 9.6–9.7：三节点并发提议（真实 PROPOSE 帧路径）
  {
    const mk = (n) =>
      new P2PRoom(`prop3#${n}`, {
        role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
        proposalMode: true, proposalSettleMs: 60,
      })
    const n1 = mk(1), n2 = mk(2), n3 = mk(3)
    const l12 = link(n1, n2, '12a', '12b')
    const l23 = link(n2, n3, '23a', '23b')
    const l31 = link(n3, n1, '31a', '31b')
    n1.peers.get(l12.a).id = Buffer.from(n2.peerId)
    n1.peers.get(l12.a).hop = 1
    n1.peers.get(l12.a).proposalSupported = true
    n2.peers.get(l23.a).id = Buffer.from(n3.peerId)
    n2.peers.get(l23.a).hop = 1
    n2.peers.get(l23.a).proposalSupported = true
    n3.peers.get(l31.a).id = Buffer.from(n1.peerId)
    n3.peers.get(l31.a).hop = 1
    n3.peers.get(l31.a).proposalSupported = true
    n1._electParent()
    n2._electParent()
    n3._electParent()
    let everCyclic = false
    // 采样点放在**每一帧**之后（不是每一轮之后）——
    // 「环出现过又被拆掉」如果发生在同一轮内，按轮采样会漏掉。
    const sample = () => {
      if (parentForestCyclic([n1, n2, n3])) { everCyclic = true }
    }
    // **提交期采样**：在每次父边落定（`_commitParent`）之后立刻检查**已落定森林**。
    // 这是区分两件事的关键：
    //   - `commitCycles > 0` -> 真的把一条成环的父边**提交**出去了（真成环）；
    //   - `commitCycles == 0` 但 `detected > 0` -> 本地检测器
    //     （`_detectParentCycle` 混用「我已落定的父边」和「对端上报的父边」）
    //     因**陈旧视图**误报 —— 提交态结构并没有成环。
    let commitCycles = 0
    for (const r of [n1, n2, n3]) {
      const orig = r._commitParent.bind(r)
      r._commitParent = (conn, id) => {
        orig(conn, id)
        if (parentForestCyclic([n1, n2, n3])) commitCycles += 1
      }
    }
    for (let i = 0; i < 80; i++) {
      await sleep(5)
      pump(n1, l12.a); sample(); pump(n2, l12.b); sample()
      pump(n2, l23.a); sample(); pump(n3, l23.b); sample()
      pump(n3, l31.a); sample(); pump(n1, l31.b); sample()
    }
    const detected = n1.stats.parentCycleDetected + n2.stats.parentCycleDetected + n3.stats.parentCycleDetected
    // T9.7：**观测项，不是门槛判据**。
    //
    // 这一段是 P1b 的残余窗口（没有主播裁决时，三节点并发提议**可能**把一条
    // 成环的父边真的提交出去）。它的作用是给 9.16–9.18 的 P1c 修复做对照基线：
    // 「同样的场景，加上主播协同提交后就再也提交不出成环父边」。
    //
    // 不能把它写成「必须复现成环」的门槛断言：复现与否取决于 60ms settle 的
    // 时序精度（Linux / Windows 的事件循环与定时器精度不同 —— 实测 Windows
    // 复现、Ubuntu 不复现）。把「缺陷必须存在」当门槛，会让 CI 随平台时序
    // 随机红绿：既拦不住回退，也没人看得出红的是什么。
    //
    // 真正的判据是下面两条：
    //   - T9.8  自愈收敛：最终父边森林必须无环；
    //   - T9.16 P1c 提交层零成环（同一场景 + 主播裁决）。
    // 残余窗口的**量化分布**由 scripts/p2p-proposal-residual-test.js 负责
    // （40 轮测量，属非阻塞集合）。
    const reproduced = commitCycles > 0
    console.log(
      `[观测] P1b 残余窗口：commitCycles=${commitCycles}（${reproduced ? '本轮复现' : '本轮未复现'}）` +
        ` everCyclic=${everCyclic} detected=${detected}`
    )
    if (reproduced) {
      console.log('[观测] 本地模式下确实提交出了成环父边（已知缺陷），是否被自愈收敛由 T9.8 判定')
    }
    assertOk(
      'T9.8 该成环**被自愈机制收敛**：最终父边森林无环',
      !parentForestCyclic([n1, n2, n3]),
      'cyclic'
    )
    assertOk(
      'T9.9 残余窗口的三个量**分开读数**（真成环次数 / 检测器触发次数 / 最终是否成环）',
      true,
      `commitCycles=${commitCycles} detected=${detected} finalCyclic=${parentForestCyclic([n1, n2, n3])} —— ` +
        `detected 与 commitCycles 同源（检测器走的就是已落定父边 + 对端上报父边）；` +
        `分布测量见 scripts/p2p-proposal-residual-test.js`
    )
    for (const r of [n1, n2, n3]) r.stop()
  }

  // 9.16–9.18：P1c「主播协同提交」—— 唯一裁决点把会闭环的边拒掉
  {
    // 场景：主播 R + 三个互相成环的节点 n1→n2→n3→n1。
    // 三个节点都已挂在主播上（父边 = R），所以它们**能**把要约路由到主播；
    // 然后三者同时向环上的邻居提议 —— 这在本地模式下会真的提交出成环父边
    // （见 scripts/p2p-proposal-residual-test.js，40 轮里 39 轮）。
    // P1c 里，父边的批准权在主播：主播按「已批准边」映射回溯路径，
    // 必然有一条边的目标上游的祖先链里已经含有提议者 -> 拒绝 -> 不成环。
    const root = new P2PRoom('propc#pub', {
      role: 'pub', proposalMode: true, proposalRoot: true, proposalSettleMs: 20,
    })
    const mk = (n) =>
      new P2PRoom(`propc#${n}`, {
        role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
        proposalMode: true, proposalRoot: true, proposalSettleMs: 20,
      })
    const n1 = mk(1), n2 = mk(2), n3 = mk(3)
    const rooms = [n1, n2, n3]
    // 各自挂到主播上（父边 = R），并让主播的「已批准边」映射知道这件事
    const toRoot = []
    for (const n of rooms) {
      const tag = n.peerId.toString('hex').slice(0, 4)
      const l = link(root, n, `r-${tag}-a`, `r-${tag}-b`)
      toRoot.push({ rootConn: l.a, peerRoom: n, peerConn: l.b })
      n.parent = l.b
      n.parentPeerId = Buffer.from(root.peerId)
      n.hop = 1
      const pn = n.peers.get(l.b)
      pn.id = Buffer.from(root.peerId)
      pn.hop = 0
      pn.role = 'pub'
      pn.proposalSupported = true
      const pr = root.peers.get(l.a)
      pr.id = Buffer.from(n.peerId)
      pr.hop = 1
      pr.proposalSupported = true
      // 模拟「这些父边之前已被主播批准过」
      // v2 语义：`_rootApproved` 是 child -> **Set<parent>**（候选边集合）
      root._rootApproved.set(n.peerId.toString('hex'), new Set([root.peerId.toString('hex')]))
    }
    // 环：n1→n2→n3→n1
    const l12 = link(n1, n2, '12a', '12b')
    const l23 = link(n2, n3, '23a', '23b')
    const l31 = link(n3, n1, '31a', '31b')
    const ring = [
      [n1, l12.a, n2], [n2, l23.a, n3], [n3, l31.a, n1],
    ]
    for (const [from, conn, to] of ring) {
      const p = from.peers.get(conn)
      p.id = Buffer.from(to.peerId)
      p.hop = 1
      p.proposalSupported = true
    }
    // 提交瞬间采样（区分「真提交出环」与「检测器误报」）
    let commitCycles = 0
    for (const r of rooms) {
      const orig = r._commitParent.bind(r)
      r._commitParent = (conn, id) => {
        orig(conn, id)
        if (parentForestCyclic(rooms)) commitCycles += 1
      }
    }
    // 三者同时向环上邻居提议
    for (const [from, conn, to] of ring) {
      from._sendProposal({ conn, id: Buffer.from(to.peerId) })
    }
    for (let i = 0; i < 60; i++) {
      await sleep(5)
      for (const l of toRoot) { pump(root, l.rootConn); pump(l.peerRoom, l.peerConn) }
      pump(n1, l12.a); pump(n2, l12.b)
      pump(n2, l23.a); pump(n3, l23.b)
      pump(n3, l31.a); pump(n1, l31.b)
    }
    const approved = root.stats.proposalRootApproved
    const rejected = root.stats.proposalRootRejected
    const rejectedCycle = root.stats.proposalRootRejectedCycle
    const committed = rooms.reduce((n, r) => n + r.stats.proposalCommitted, 0)
    assertOk(
      'T9.16 P1c（主播协同提交）：三节点并发提议**没有一次提交出成环父边**',
      commitCycles === 0,
      `commitCycles=${commitCycles} committed=${committed} approved=${approved} rejected=${rejected}(cycle=${rejectedCycle})`
    )
    assertOk(
      'T9.17 P1c：主播**拒绝了会闭环的那条边**（回溯路径里已经有提议者）',
      rejectedCycle >= 1,
      `rejectedCycle=${rejectedCycle} approved=${approved} rejected=${rejected}`
    )
    assertOk(
      'T9.18 P1c：最终父边森林无环',
      !parentForestCyclic(rooms),
      'cyclic'
    )
    for (const r of rooms) r.stop()
    root.stop()
  }

  // 9.9–9.12：陈旧 / 重复 / 乱序 / 已撤回的要约
  {
    const x = new P2PRoom('propstale#x', { role: 'peer', proposalMode: true, proposalSettleMs: 10 })
    const y = new P2PRoom('propstale#y', { role: 'peer', proposalMode: true, proposalSettleMs: 10 })
    const l = link(x, y, 'xy', 'yx')
    // 正常要约（版本 1，链版本 5）
    const p1 = proposePayloadOf(y.peerId, x.peerId, 1, 5)
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, p1)])
    pump(x, l.a)
    await sleep(40)
    pump(x, l.a)
    const accepted1 = x.stats.proposalAccepted
    // 重复同一版本 -> 必须丢弃（不能被处理两次）
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, p1)])
    pump(x, l.a)
    await sleep(40)
    // 乱序（版本 0，比已见的 1 旧）-> 必须丢弃
    const p0 = proposePayloadOf(y.peerId, x.peerId, 0, 6)
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, p0)])
    pump(x, l.a)
    await sleep(40)
    // 链版本回退（版本 2 新，但链版本 4 < 已见的 5）-> 判定陈旧视图并拒绝
    const pStale = proposePayloadOf(y.peerId, x.peerId, 2, 4)
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, pStale)])
    pump(x, l.a)
    await sleep(40)
    // 已撤回的要约（撤回版本 9）-> 迟到的同版本要约必须丢弃
    l.a.rx = Buffer.concat([
      l.a.rx,
      frameOf(FRAME_PROPOSE_RESULT, 0, 0, resultPayloadOf(y.peerId, 9, PROPOSE_WITHDRAW, 0)),
    ])
    pump(x, l.a)
    const p9 = proposePayloadOf(y.peerId, x.peerId, 9, 7)
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, p9)])
    pump(x, l.a)
    await sleep(40)
    const accepted2 = x.stats.proposalAccepted
    assertOk(
      'T9.10 正常要约被接受一次',
      accepted1 === 1,
      `accepted=${accepted1}`
    )
    assertOk(
      'T9.11 重复 / 乱序 / 链版本回退 / 已撤回的要约**都不会被再次接受**',
      accepted2 === 1,
      `accepted=${accepted2} stale=${x.stats.proposalStale} rejected=${x.stats.proposalRejected}`
    )
    assertOk(
      'T9.12 陈旧要约被计数（可观测）',
      x.stats.proposalStale >= 3,
      `stale=${x.stats.proposalStale}`
    )
    for (const r of [x, y]) r.stop()
  }

  // 9.12：接受会成环时必须拒绝（链判定）
  {
    const x = new P2PRoom('propcyc#x', { role: 'peer', proposalMode: true, proposalSettleMs: 10 })
    const y = new P2PRoom('propcyc#y', { role: 'peer', proposalMode: true, proposalSettleMs: 10 })
    const l = link(x, y, 'xy', 'yx')
    // 手工把 y 放进 x 的**精确**祖先集合 -> x 接受 y 会闭合成环
    x.ancestorSet = [Buffer.from(x.peerId), Buffer.from(y.peerId)]
    x.ancestorSetTruncated = false
    const p = proposePayloadOf(y.peerId, x.peerId, 1, 1)
    l.a.rx = Buffer.concat([l.a.rx, frameOf(FRAME_PROPOSE, 0, 0, p)])
    pump(x, l.a)
    await sleep(40)
    assertOk(
      'T9.13 接受会成环的要约被拒绝（链判定）',
      x.stats.proposalRejectedCycle === 1 && x.stats.proposalAccepted === 0,
      `cycleRejected=${x.stats.proposalRejectedCycle} accepted=${x.stats.proposalAccepted}`
    )
    for (const r of [x, y]) r.stop()
  }

  // 9.13：开关关闭时退回第三轮行为（对照组必须真的能复现旧行为）
  {
    const a = new P2PRoom('prop0#a', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true, proposalMode: false,
    })
    const b = new P2PRoom('prop0#b', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true, proposalMode: false,
    })
    const l = link(a, b, 'ab', 'ba')
    a.peers.get(l.a).id = Buffer.from(b.peerId)
    a.peers.get(l.a).hop = 1
    b.peers.get(l.b).id = Buffer.from(a.peerId)
    b.peers.get(l.b).hop = 1
    a._electParent()
    b._electParent()
    const mutual0 = !!(a.parent && b.parent)
    assertOk(
      'T9.14 开关关闭时退回「选完立刻生效」（对照组可复现旧行为）',
      mutual0 && a.stats.proposalSent === 0 && b.stats.proposalSent === 0,
      `mutual0=${mutual0} sent=${a.stats.proposalSent}/${b.stats.proposalSent}`
    )
    for (const r of [a, b]) r.stop()
  }

  // 9.14：对端不支持两阶段提交时退回旧路径（混版本兜底）
  {
    const a = new P2PRoom('propmix#a', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true, proposalMode: true,
    })
    const b = new P2PRoom('propmix#b', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true, proposalMode: false,
    })
    const l = link(a, b, 'ab', 'ba')
    a.peers.get(l.a).id = Buffer.from(b.peerId)
    a.peers.get(l.a).hop = 1
    a.peers.get(l.a).proposalSupported = false // b 不支持
    b.peers.get(l.b).id = Buffer.from(a.peerId)
    b.peers.get(l.b).hop = 1
    a._electParent()
    assertOk(
      'T9.15 对端不支持两阶段提交时退回旧路径（混版本兜底，不发要约）',
      a.stats.proposalSent === 0 && a.parent === l.a,
      `sent=${a.stats.proposalSent} aParent=${a.parent ? 'set' : 'null'}`
    )
    for (const r of [a, b]) r.stop()
  }

  return true
}

/** 主播候选边集合（child -> Set<parent>）摊平成边表 */
function candidateEdges(root) {
  const edges = []
  for (const [child, set] of root._rootApproved) {
    for (const parent of set) edges.push([child, parent])
  }
  return edges
}

/**
 * 候选图判环。
 *
 * 边方向 child -> parent（跟活边同向）。
 * INV-ROOT 的第 (2) 条：候选图按「插入前检查」保无环 ——
 * 这个函数就是那条不变量的**可执行断言**。
 */
function candidateGraphCyclic(root) {
  const adj = new Map()
  for (const [c, p] of candidateEdges(root)) {
    if (!adj.has(c)) adj.set(c, [])
    adj.get(c).push(p)
  }
  const state = new Map() // 0/未访问 1/在栈上 2/已完成
  const dfs = (n) => {
    const st = state.get(n) || 0
    if (st === 1) return true
    if (st === 2) return false
    state.set(n, 1)
    for (const m of adj.get(n) || []) if (dfs(m)) return true
    state.set(n, 2)
    return false
  }
  for (const n of adj.keys()) if (dfs(n)) return true
  return false
}

/**
 * INV-ROOT 的第 (1) 条：**活边 ⊆ 候选边**。
 *
 * 逐条检查每个房间的真实父边（parentPeerId）在主播的候选边集合里。
 */
function liveEdgesInCandidates(root, rooms) {
  const missing = []
  for (const r of rooms) {
    if (!r.parentPeerId) continue
    const child = r.peerId.toString('hex')
    const parent = r.parentPeerId.toString('hex')
    const set = root._rootApproved.get(child)
    if (!set || !set.has(parent)) missing.push(`${child}->${parent}`)
  }
  return missing
}

async function testProposalRootV2() {
  // T10.1：前提 (2) 的载体 —— root 打开即**强制**打开两阶段提交
  {
    const forced = new P2PRoom('p1cv2#forced', { role: 'peer', proposalRoot: true })
    const plain = new P2PRoom('p1cv2#plain', { role: 'peer', proposalMode: true })
    assertOk(
      'T10.1 root 打开时强制打开两阶段提交（否则会出现未批准的直连旁路）',
      forced.proposalMode === true &&
        forced.proposalRootForcedMode === true &&
        forced.stats.proposalRootForcedMode === 1,
      `forcedMode=${forced.proposalRootForcedMode} stats=${forced.stats.proposalRootForcedMode}`
    )
    assertOk(
      'T10.2 库默认仍是「两个开关都关」（不改变默认语义）',
      plain.proposalRoot === false && plain.proposalMode === true,
      `proposalRoot=${plain.proposalRoot} proposalMode=${plain.proposalMode}`
    )
    forced.stop()
    plain.stop()
  }

  // T10.3–T10.6：**多层链路**（要约要向上走 ≥2 跳才能到主播）
  {
    const root = new P2PRoom('p1cv2#pub', {
      role: 'pub', proposalMode: true, proposalRoot: true, proposalSettleMs: 20,
    })
    const mk = (n) =>
      new P2PRoom(`p1cv2#${n}`, {
        role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
        proposalMode: true, proposalRoot: true, proposalSettleMs: 20,
      })
    const p1 = mk('p1'), p2 = mk('p2'), a = mk('a')
    const rooms = [p1, p2, a]
    const rootHex = root.peerId.toString('hex')

    // 链路：root ← p1 ← p2 ，a 与 p2 直连（a 要向 p2 提议）
    const l1 = link(root, p1, 'm1a', 'm1b')
    const l2 = link(p1, p2, 'm2a', 'm2b')
    const l3 = link(p2, a, 'm3a', 'm3b')
    const setPeer = (room, conn, id, hop, role) => {
      const p = room.peers.get(conn)
      p.id = Buffer.from(id)
      p.hop = hop
      p.role = role
      p.proposalSupported = true
    }
    setPeer(root, l1.a, p1.peerId, 1, 'peer')
    setPeer(p1, l1.b, root.peerId, 0, 'pub')
    setPeer(p1, l2.a, p2.peerId, 2, 'peer')
    setPeer(p2, l2.b, p1.peerId, 1, 'peer')
    setPeer(p2, l3.a, a.peerId, 3, 'peer')
    setPeer(a, l3.b, p2.peerId, 2, 'peer')
    // 手工建立两级父链（模拟已建好的转发树）
    p1.parent = l1.b
    p1.parentPeerId = Buffer.from(root.peerId)
    p1.hop = 1
    p2.parent = l2.b
    p2.parentPeerId = Buffer.from(p1.peerId)
    p2.hop = 2
    // 主播侧的候选边集合（v2 语义：child -> Set<parent>）
    root._rootApproved.set(p1.peerId.toString('hex'), new Set([rootHex]))
    root._rootApproved.set(p2.peerId.toString('hex'), new Set([p1.peerId.toString('hex')]))

    // a 向 p2 提议：p2 必须**向上路由**到 p1，p1 再路由到 root —— 共 2 跳中继
    a._sendProposal({ conn: l3.b, id: Buffer.from(p2.peerId) })
    for (let i = 0; i < 40; i++) {
      await sleep(5)
      pump(root, l1.a); pump(p1, l1.b)
      pump(p1, l2.a); pump(p2, l2.b)
      pump(p2, l3.a); pump(a, l3.b)
    }
    assertOk(
      'T10.3 多层链路：要约走 **≥2 跳中继**仍能到达主播并被批准（v1 只走一跳）',
      root.stats.proposalRootApproved === 1 &&
        p2.stats.proposalRouted >= 1 &&
        p1.stats.proposalRouted >= 1,
      `approved=${root.stats.proposalRootApproved} routed(p2/p1)=${p2.stats.proposalRouted}/${p1.stats.proposalRouted} ` +
        `routeFailed=${p2.stats.proposalRouteFailed}/${p1.stats.proposalRouteFailed} stale=${root.stats.proposalStale}`
    )
    assertOk(
      'T10.4 多层链路：批准沿**原路返回**，提议者落定父边',
      a.parentPeerId && a.parentPeerId.equals(p2.peerId) && a.stats.proposalCommitted === 1,
      `aParent=${a.parentPeerId ? a.parentPeerId.toString('hex') : 'null'} ` +
        `expected=${p2.peerId.toString('hex')} committed=${a.stats.proposalCommitted} ` +
        `forwarded=${p1.stats.proposalResultForwarded}/${p2.stats.proposalResultForwarded}`
    )
    assertOk(
      'T10.5 候选图**无环**（INV-ROOT 第 (2) 条的可执行断言）',
      !candidateGraphCyclic(root),
      `edges=${JSON.stringify(candidateEdges(root))}`
    )
    assertOk(
      'T10.6 **活边 ⊆ 候选边**（INV-ROOT 第 (1) 条的可执行断言）',
      liveEdgesInCandidates(root, rooms).length === 0,
      `missing=${JSON.stringify(liveEdgesInCandidates(root, rooms))} ` +
        `candidates=${root.stats.proposalRootCandidates}`
    )

    // T10.7：第五轮 2-c 起，撤回**驱动淘汰**（不再是「只记账不删边」）
    //
    // 判据：一条候选边只有当它的**所有版本**都被提议方自己撤回过时，
    // 才证明「它绝不可能落定」-> 可以从候选集合里淘汰；
    // 只要还有一个版本没被撤回（可能还活着）-> 必须保留。
    //
    // 前提（协议层保证）：提议方**落定**后会清掉 pending，不会再撤回同一个版本；
    // 所以「被撤回的版本」必然没落定 -> 淘汰它不会破坏「活边 ⊆ 候选边」。
    const ghostHex = '0badc0de0badc0de'
    const ghostId = Buffer.from(ghostHex, 'hex')
    const targetHex = p2.peerId.toString('hex')
    // 造一条**非活边**的候选边（提议方是一个不存在的子节点），批准两个版本
    root._rootDecideProposal(l1.a, ghostId, 900, Buffer.from(p2.peerId))
    root._rootDecideProposal(l1.a, ghostId, 901, Buffer.from(p2.peerId))
    // 注意：candidateEdges() 返回的是 [child, parent] **对数组**，
    // 不能拿 join 出来的字符串去 includes（那样永远匹配不上，断言会假绿）。
    const hasGhostEdge = () =>
      candidateEdges(root).some((e) => e[0] === ghostHex && e[1] === targetHex)
    assertOk(
      'T10.7 撤回**只记账**：还有版本没被撤回的候选边**保留**',
      hasGhostEdge(),
      `cand=${JSON.stringify(candidateEdges(root))}`
    )
    root._rootWithdraw(ghostHex, 900)
    assertOk(
      'T10.7 撤回**只记账**：撤一个版本还不够 -> 边仍然保留',
      root.stats.proposalRootWithdraw === 1 &&
        root.stats.proposalRootEdgeEvicted === 0 &&
        hasGhostEdge(),
      `withdraw=${root.stats.proposalRootWithdraw} evicted=${root.stats.proposalRootEdgeEvicted} ` +
        `cand=${JSON.stringify(candidateEdges(root))}`
    )
    root._rootWithdraw(ghostHex, 901)
    assertOk(
      'T10.7 撤回**驱动淘汰**：所有版本都被撤回的候选边被淘汰',
      root.stats.proposalRootEdgeEvicted >= 1 && !hasGhostEdge(),
      `evicted=${root.stats.proposalRootEdgeEvicted} cand=${JSON.stringify(candidateEdges(root))}`
    )
    assertOk(
      'T10.7 淘汰后「活边 ⊆ 候选边」仍然成立',
      liveEdgesInCandidates(root, rooms).length === 0,
      `missing=${JSON.stringify(liveEdgesInCandidates(root, rooms))}`
    )
    assertOk(
      'T10.7 淘汰后候选图仍然无环',
      !candidateGraphCyclic(root),
      `edges=${JSON.stringify(candidateEdges(root))}`
    )
    for (const r of rooms) r.stop()
    root.stop()
  }

  // T10.8：root 模式**禁止未批准的直连成边**（前提 (2)）
  {
    const r = new P2PRoom('p1cv2#direct#pub', { role: 'pub', proposalMode: true, proposalRoot: true })
    const m = new P2PRoom('p1cv2#direct#m', {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true, proposalMode: true, proposalRoot: true,
    })
    const l = link(r, m, 'da', 'db')
    const p = m.peers.get(l.b)
    p.id = Buffer.from(r.peerId)
    p.hop = 0
    p.role = 'pub'
    p.proposalSupported = false // 混版本：老对端听不懂两阶段提交
    m._electParent()
    assertOk(
      'T10.8 root 模式下对端不支持两阶段提交 -> **不成边**（未批准的直连旁路被堵死）',
      m.parent === null && m.stats.proposalRootSkippedUnsupported >= 1,
      `mParent=${m.parent ? 'set' : 'null'} skipped=${m.stats.proposalRootSkippedUnsupported} ` +
        `blockedDirect=${m.stats.proposalRootBlockedDirect}`
    )
    m.stop()
    r.stop()
  }

  // T10.9：被拒后的**退避**（否则「提议->立刻被拒->再提议」是紧循环）
  {
    // 场景：x 想选 y 做上游，但 y 的上游连接**写不出去**（真实场景：上游连接刚断、
    // y 还没来得及把 hop 打成未知），所以 y 无法把要约路由到主播 -> 回 REJECT(NO_ROUTE)。
    // x 收到拒绝后必须**退避**，而不是立刻再发（v1 实测是紧循环）。
    const x = new P2PRoom('p1cv2#backoff#x', {
      role: 'peer', hopMode: 'relaxed', proposalMode: true, proposalRoot: true, proposalSettleMs: 10,
    })
    const y = new P2PRoom('p1cv2#backoff#y', {
      role: 'peer', hopMode: 'relaxed', proposalMode: true, proposalRoot: true, proposalSettleMs: 10,
    })
    // y 的上游是一条「写不出去」的连接（模拟上游刚断、y 尚未把 hop 打成未知）
    // 注意：真实 socket 写坏连接是**抛异常**（EPIPE），不是 write() 返回 false ——
    // Node 的 write() 返回 false 只表示「缓冲区满」（背压），不能当失败处理。
    const broken = new FakeConn('broken')
    broken.write = () => {
      throw new Error('EPIPE (模拟上游连接已断)')
    }
    y._attach(broken, {})
    y.parent = broken
    y.parentPeerId = Buffer.from('00'.repeat(8), 'hex')
    // 「y 已经有上游（hop=1）」这件事必须在 link() **之前**成立：
    // link() 会让 y 立刻把一份 STATE 发给 x，那份 STATE 自报的就是当时的 hop。
    // 如果先 link 再设 y.hop=1，x 收到的是 hop=HOP_UNKNOWN(65535)，
    // 会把 y 从上游候选里剔除（`ch === HOP_UNKNOWN` 直接 continue），
    // 于是 x 根本提不了约 —— 那是**测试构造的 artifact**，不是生产缺陷。
    y.hop = 1
    const l = link(x, y, 'bx', 'by')
    // 先把 STATE 同步一次：x 要知道 y 的 hop=1 才会把 y 当上游候选。
    await sleep(5)
    pump(x, l.a)
    pump(y, l.b)
    x._electParent()
    const t0 = Date.now()
    while (Date.now() - t0 < 400) {
      await sleep(5)
      pump(x, l.a)
      pump(y, l.b)
    }
    const sent = x.stats.proposalSent
    assertOk(
      'T10.9 被拒后有**指数退避**（400ms 内要约数受控：不是紧循环，但仍会重试）',
      sent >= 2 && sent <= 4 &&
        y.stats.proposalRouteFailed >= 1 &&
        x.stats.proposalRejectReceived >= 1,
      `sent=${sent} yRouteFailed=${y.stats.proposalRouteFailed} ` +
        `xRejectRecv=${x.stats.proposalRejectReceived} backoffMs=${x._proposalBackoffMs}`
    )
    x.stop()
    y.stop()
  }
}

// ── 主流程 ────────────────────────────────────────────────────
function main() {
  testHopFollowUpstream()
  testParentSwitchRules()
  testGateKnobs()
  testDialHopMargin()
  testAncestorGuard()
  return testAncestorExact()
    .then(() => testConcurrentElectionWire())
    .then(() => testProposalCommit())
    .then(() => testProposalRootV2())
    .then(() => testNoCycleInvariant('strict', false))
    .then(() => testNoCycleInvariant('relaxed', false))
    .then(() => testNoCycleInvariant('strict', true))
    .then(() => testNoCycleInvariant('relaxed', true))
    .then(() => {
      const failed = assertions.filter((a) => !a.ok)
      for (const a of assertions) {
        console.log(`${a.ok ? '✓' : '✗'} ${a.name}  —— ${a.detail}`)
      }
      console.log(`\n通过 ${assertions.length - failed.length}/${assertions.length}`)
      process.exit(failed.length === 0 ? 0 : 1)
    })
}

if (require.main === module) main()
