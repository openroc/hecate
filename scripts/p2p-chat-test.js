'use strict'
//
// 观众端弹幕（chat）验证脚本。
//
// 三段验证：
//   A) 协议单测        —— 载荷编解码、截断、清洗、限流器、LRU（不需要网络）
//   B) 内存树路由仿真  —— 用假 ctx 搭一棵真实的父子树，验证上行/下行/去重/回程抑制
//   C) 真实多 peer 组网 —— 起 N 个 P2PRoom（同机、独立 DHT 端口），
//                          验证「每人恰好 N 条」「序号体系不受影响」「不发 FRAME_REQ」
//   D) 混版本组网      —— 旧版本节点（chatCapable:false）当主播 + 新版本节点当观众，
//                          验证能力位闸门：「不发弹幕帧」「明确回 unsupported」
//
// 用法：
//   node scripts/p2p-chat-test.js
//   node scripts/p2p-chat-test.js --peers 4 --room chat4#k9 --port-base 49860 --out evidence/chat-report.json
//   node scripts/p2p-chat-test.js --unit-only          // 只跑 A 段
//   node scripts/p2p-chat-test.js --skip-mesh          // 只跑 A+B 段
//   node scripts/p2p-chat-test.js --only-mixed         // 只跑 D 段（混版本组网）
//   node scripts/p2p-chat-test.js --skip-mixed         // 跑 A+B+C，跳过 D
//
// 口径说明：
//   弹幕的**互通知依赖树已连通**（peer.parentId 指向自己的节点才是「下游」）。
//   C 段断言的是「同一棵树内」的消息计数；如果组网后出现多棵树，
//   脚本会**如实报告每棵树分别收到了多少**，不把「树不连通」粉饰成「弹幕功能失败」。
//

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const HyperDHT = require('hyperdht')

const { P2PRoom } = require('../src/main/p2p')
const chat = require('../src/main/p2p-chat')

function arg(name, fallback) {
  const idx = process.argv.indexOf('--' + name)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── 断言收集 ───────────────────────────────────────────────────────────────
const assertions = []
function assertOk(name, ok, detail) {
  const row = { name: name, ok: !!ok, detail: detail == null ? '' : String(detail) }
  assertions.push(row)
  const tag = row.ok ? 'PASS' : 'FAIL'
  console.log('[chat][' + tag + '] ' + name + (row.detail ? ' -- ' + row.detail : ''))
  return row.ok
}

// ── A 段：协议单测 ──────────────────────────────────────────────────────────
function unitTests() {
  console.log('')
  console.log('=== A 段：协议单测 ===')

  const origin = crypto.randomBytes(8)
  const msgId = crypto.randomBytes(8)
  const payload = chat.encodeChat({
    originId: origin,
    msgId: msgId,
    sentAt: 1700000000000,
    ttl: chat.CHAT_TTL_DEFAULT,
    nickname: '观众甲',
    text: 'hello 世界',
  })
  assertOk('A1 encodeChat 返回载荷', !!payload, payload ? payload.length + ' B' : 'null')
  assertOk('A2 载荷长度 = 28 + nick + text', payload.length === 28 + Buffer.byteLength('观众甲') + Buffer.byteLength('hello 世界'), payload.length)

  const dec = chat.decodeChat(payload)
  assertOk('A3 decodeChat 往返：正文一致', dec && dec.text === 'hello 世界', dec && dec.text)
  assertOk('A4 decodeChat 往返：昵称一致', dec && dec.nickname === '观众甲', dec && dec.nickname)
  assertOk('A5 decodeChat 往返：originId 一致', dec && dec.originId.equals(origin))
  assertOk('A6 decodeChat 往返：msgId 一致', dec && dec.msgId.equals(msgId))
  assertOk('A7 decodeChat 往返：sentAt 一致', dec && dec.sentAt === 1700000000000, dec && dec.sentAt)
  assertOk('A8 decodeChat 往返：ttl 一致', dec && dec.ttl === chat.CHAT_TTL_DEFAULT, dec && dec.ttl)
  assertOk('A9 去重键 = originId:msgId', dec && dec.key === origin.toString('hex') + ':' + msgId.toString('hex'))

  assertOk('A10 空正文 -> null', chat.encodeChat({ originId: origin, msgId: msgId, sentAt: 1, ttl: 1, nickname: 'n', text: '   ' }) === null)
  assertOk('A11 纯控制字符正文 -> null', chat.encodeChat({ originId: origin, msgId: msgId, sentAt: 1, ttl: 1, nickname: 'n', text: '\u0001\u0002\u0003' }) === null)
  assertOk('A12 originId 长度不对 -> null', chat.encodeChat({ originId: Buffer.alloc(4), msgId: msgId, sentAt: 1, ttl: 1, nickname: 'n', text: 'x' }) === null)
  assertOk('A13 msgId 长度不对 -> null', chat.encodeChat({ originId: origin, msgId: Buffer.alloc(3), sentAt: 1, ttl: 1, nickname: 'n', text: 'x' }) === null)

  // 正文截断：100 字符
  const longChars = 'a'.repeat(300)
  const clampChars = chat.clampText(longChars, chat.CHAT_TEXT_MAX_CHARS, chat.CHAT_TEXT_MAX_BYTES)
  assertOk('A14 正文按字符截断到 100', clampChars.length === 100, clampChars.length)

  // 正文截断：400 字节（用多字节字符撞字节上限）
  const emoji = '😀'.repeat(300)
  const clampBytes = chat.clampText(emoji, chat.CHAT_TEXT_MAX_CHARS, chat.CHAT_TEXT_MAX_BYTES)
  assertOk('A15 正文按字节截断到 <=400B', Buffer.byteLength(clampBytes, 'utf8') <= 400, Buffer.byteLength(clampBytes, 'utf8') + 'B')
  assertOk('A16 字节截断不产生半个字符（无 U+FFFD）', clampBytes.indexOf('�') === -1)
  assertOk('A17 字节截断后字符数 <= 100', Array.from(clampBytes).length <= 100, Array.from(clampBytes).length)

  // 昵称截断
  const nickLong = chat.clampText('n'.repeat(100), chat.CHAT_NICK_MAX_CHARS, chat.CHAT_NICK_MAX_BYTES)
  assertOk('A18 昵称截断到 24 字符', nickLong.length === 24, nickLong.length)

  // 控制字符清洗：保留普通文本，剥掉 C0 控制字符
  const stripped = chat.stripControls('a\u0001b\u0007c')
  assertOk('A19 控制字符被剥掉', stripped === 'abc', JSON.stringify(stripped))
  assertOk('A20 保留换行/制表', chat.stripControls('a\nb\tc') === 'a\nb\tc')

  // decode 侧的清洗（别的节点发来的脏文本）
  const dirty = Buffer.from(payload)
  dirty[chat.CHAT_HEADER_LEN] = 0x01
  const decDirty = chat.decodeChat(dirty)
  assertOk('A21 decode 侧也剥控制字符', decDirty && decDirty.nickname === '众甲', decDirty && decDirty.nickname)

  // 超限载荷 -> null
  assertOk('A22 decode 超长载荷 -> null', chat.decodeChat(Buffer.alloc(chat.CHAT_PAYLOAD_MAX + 1)) === null)
  assertOk('A23 decode 截断载荷 -> null', chat.decodeChat(payload.subarray(0, payload.length - 2)) === null)
  assertOk('A24 decode 空 buffer -> null', chat.decodeChat(Buffer.alloc(0)) === null)

  // TTL 递减
  const ttl1 = chat.withTtl(payload, 3)
  assertOk('A25 withTtl 改写 ttl 字节', chat.decodeChat(ttl1).ttl === 3, chat.decodeChat(ttl1).ttl)
  assertOk('A26 withTtl 不改原载荷', chat.decodeChat(payload).ttl === chat.CHAT_TTL_DEFAULT)
  assertOk('A27 withTtl 下限钳到 0', chat.decodeChat(chat.withTtl(payload, -5)).ttl === 0)

  // 限流器：5 条/10 秒，突发 5
  const limiter = new chat.ChatRateLimiter()
  let allowed = 0
  for (let i = 0; i < 5; i++) if (limiter.allow('origin-x', 1000)) allowed += 1
  assertOk('A28 限流：前 5 条放行', allowed === 5, allowed)
  assertOk('A29 限流：第 6 条被拒', limiter.allow('origin-x', 1000) === false)
  assertOk('A30 限流：另一个 origin 不受影响', limiter.allow('origin-y', 1000) === true)
  assertOk('A31 限流：窗口过半回填 2 个令牌', limiter.allow('origin-x', 1000 + chat.CHAT_RATE_WINDOW_MS / 2) === true)
  assertOk('A32 限流：回填后仍受限（半窗口只够 2.5）', limiter.allow('origin-x', 1000 + chat.CHAT_RATE_WINDOW_MS / 2) === true)
  assertOk('A33 限流：桶耗尽后拒绝', limiter.allow('origin-x', 1000 + chat.CHAT_RATE_WINDOW_MS / 2) === false)

  // LRU 容量
  const lru = new chat.LruSet(3)
  lru.add('a')
  lru.add('b')
  lru.add('c')
  lru.add('d')
  assertOk('A34 LRU 淘汰最早项', lru.has('a') === false && lru.has('d') === true, 'size=' + lru.size)
  assertOk('A35 LRU 容量不超限', lru.size === 3, lru.size)

  // 接收侧长度收口：对端可能不守规矩（老版本 / 恶意实现），
  // 手搓一个「昵称 900 字节、正文 900 字节」的载荷塞进来，
  // decodeChat 必须把它夹回文档承诺的上限。
  const hugeNick = 'N'.repeat(600)
  const hugeText = 'T'.repeat(300)
  const rawPayload = Buffer.alloc(chat.CHAT_HEADER_LEN + Buffer.byteLength(hugeNick) + Buffer.byteLength(hugeText))
  Buffer.from(origin).copy(rawPayload, 0)
  Buffer.from(msgId).copy(rawPayload, 8)
  rawPayload.writeBigUInt64BE(1700000000000n, 16)
  rawPayload[24] = 8
  rawPayload[25] = Buffer.byteLength(hugeNick)
  rawPayload.writeUInt16BE(Buffer.byteLength(hugeText), 26)
  Buffer.from(hugeNick, 'utf8').copy(rawPayload, chat.CHAT_HEADER_LEN)
  Buffer.from(hugeText, 'utf8').copy(rawPayload, chat.CHAT_HEADER_LEN + Buffer.byteLength(hugeNick))
  const decHuge = chat.decodeChat(rawPayload)
  assertOk('A36 decode 收口：昵称不超过 24 字符', decHuge && decHuge.nickname.length <= chat.CHAT_NICK_MAX_CHARS, decHuge && decHuge.nickname.length)
  assertOk('A37 decode 收口：昵称不超过 64 字节', decHuge && Buffer.byteLength(decHuge.nickname, 'utf8') <= chat.CHAT_NICK_MAX_BYTES, decHuge && Buffer.byteLength(decHuge.nickname, 'utf8'))
  assertOk('A38 decode 收口：正文不超过 100 字符', decHuge && decHuge.text.length <= chat.CHAT_TEXT_MAX_CHARS, decHuge && decHuge.text.length)
  assertOk('A39 decode 收口：正文不超过 400 字节', decHuge && Buffer.byteLength(decHuge.text, 'utf8') <= chat.CHAT_TEXT_MAX_BYTES, decHuge && Buffer.byteLength(decHuge.text, 'utf8'))
}

// ── B 段：内存树路由仿真 ───────────────────────────────────────────────────
//
// 用**真实的 ChatRouter**，但把 ctx 换成内存里的假连接：
//   根 R -> 子 A、B；A -> 孙 C
// 目的：不用起网络就能确定性地验证「上行 / 下行扇出 / 回程抑制 / 限流」。
//
function simTests() {
  console.log('')
  console.log('=== B 段：内存树路由仿真 ===')

  const nodes = []
  let writes = 0 // 全树写帧总数（用来证明没有回环）
  function addNode(name) {
    const n = {
      name: name,
      peerId: crypto.randomBytes(8),
      parent: null, // 我这一侧的「连上游」连接
      children: [], // 我这一侧的「连下游」连接
      delivered: [],
      router: null,
      // 这个节点是否**声明支持**弹幕帧（模拟 STATE / 保活的 flags bit6）
      chatCapable: true,
    }
    n.router = new chat.ChatRouter({
      peerId: function () { return n.peerId },
      parent: function () { return n.parent },
      children: function () { return n.children.slice() },
      // 对端是否声明支持弹幕帧：conn 是「我这一侧」的连接，conn.peer 是对端节点
      supports: function (conn) {
        if (!conn || !conn.peer) return undefined
        return conn.peer.chatCapable
      },
      write: function (conn, payload) {
        // conn 是「我这一侧」的连接；conn.peer 是对端节点，
        // conn.mirror 是**对端自己那一侧**的连接对象 —— 收到帧时用它当 fromConn，
        // 这样「来自上游还是来自下游」的判定和真实 p2p.js 的口径一致
        // （真实实现里两侧各有一个 socket 对象，身份比较发生在同一侧）。
        conn.peer.router.handle(payload, conn.mirror)
        writes += 1
        return true
      },
      deliver: function (msg) { n.delivered.push(msg) },
    })
    nodes.push(n)
    return n
  }
  // 每条边建两个「单侧连接对象」：a 侧一个、b 侧一个，互为 mirror
  function link(a, b) {
    const ca = { owner: a, peer: b }
    const cb = { owner: b, peer: a }
    ca.mirror = cb
    cb.mirror = ca
    a.children.push(ca)
    b.parent = cb
    return ca
  }

  const R = addNode('R')
  const A = addNode('A')
  const B = addNode('B')
  const C = addNode('C')
  link(R, A)
  link(R, B)
  link(A, C)

  // 1) 叶子发一条 -> 树上每个节点都恰好呈现 1 次
  const res = C.router.publish('观众', 'hello tree')
  assertOk('B1 叶子发布成功', res.ok === true, res.error || res.key)
  assertOk('B2 发布者本地立刻呈现 1 条', C.delivered.length === 1, C.delivered.length)
  assertOk('B3 父节点 A 恰好呈现 1 条（回程不二次呈现）', A.delivered.length === 1, A.delivered.length)
  assertOk('B4 根 R 恰好呈现 1 条', R.delivered.length === 1, R.delivered.length)
  assertOk('B5 兄弟子树 B 恰好呈现 1 条', B.delivered.length === 1, B.delivered.length)
  assertOk('B6 全树正文一致', nodes.every((n) => n.delivered[0] && n.delivered[0].text === 'hello tree'))
  assertOk('B7 全树去重键一致', nodes.every((n) => n.delivered[0] && n.delivered[0].key === res.key))
  assertOk('B8 写帧总数有界（沿树上行 + 根扇出，没有回环）', writes <= 8, writes + ' 次写帧')
  assertOk('B9 叶子只向上写了一帧', C.router.stats.forwarded === 1, C.router.stats.forwarded)

  // 2) 根发一条 -> 覆盖所有子树
  const res2 = R.router.publish('主播', 'from root')
  assertOk('B10 根发布成功', res2.ok === true, res2.error || res2.key)
  assertOk('B11 根发布后每个节点恰好再 +1 条', nodes.every((n) => n.delivered.length === 2), nodes.map((n) => n.delivered.length).join('/'))

  // 3) 限流：同一 origin 连发 20 条 -> 只受理 5 条
  const before = nodes.map((n) => n.delivered.length)
  let okCount = 0
  let rateCount = 0
  for (let i = 0; i < 20; i++) {
    const r = A.router.publish('刷屏', 'msg ' + i)
    if (r.ok) okCount += 1
    else if (r.error === 'rate') rateCount += 1
  }
  assertOk('B12 限流：20 条里只受理 5 条', okCount === 5, okCount)
  assertOk('B13 限流：其余 15 条返回 rate', rateCount === 15, rateCount)
  assertOk('B14 限流：每个节点只多收到 5 条', nodes.every((n, i) => n.delivered.length === before[i] + 5),
    nodes.map((n, i) => n.delivered.length - before[i]).join('/'))
  const spamTotal = nodes.reduce((acc, n) => acc + n.delivered.filter((m) => m.text.indexOf('msg ') === 0).length, 0)
  assertOk('B15 限流：被拒的消息没有泄漏到树上', spamTotal === 5 * nodes.length, spamTotal + ' 条（期望 ' + 5 * nodes.length + '）')

  // 4) 纯文本：协议层不做 HTML 处理（转义在渲染层用 Vue 插值做）
  const raw = '<img src=x onerror=alert(1)><b>粗体</b>&"引号"'
  const res4 = C.router.publish('恶意', raw)
  assertOk('B16 纯文本发布成功', res4.ok === true, res4.error || '')
  const got = C.delivered[C.delivered.length - 1]
  assertOk('B17 协议层原样保留标签（不吞不改）', got.text === raw, got.text)
  assertOk('B18 树上其它节点拿到的也是同一串文本', B.delivered[B.delivered.length - 1].text === raw)

  // 5) TTL 归零的帧被丢弃
  const zeroTtl = chat.withTtl(payloadOf('x'), 0)
  const beforeDrop = R.delivered.length
  R.router.handle(zeroTtl, null)
  assertOk('B19 ttl=0 的帧被丢弃（不上屏）', R.delivered.length === beforeDrop, R.delivered.length)

  // 6) 能力位：下游里混一个「不支持弹幕」的节点（模拟 0.3.7 老节点）
  const D = addNode('D')
  D.chatCapable = false
  link(A, D)
  const dBefore = D.delivered.length
  const rBefore = R.delivered.length
  const resCap = C.router.publish('混版本', 'mixed room')
  assertOk('B20 混版本发布仍成功（其余节点照常收）', resCap.ok === true, resCap.error || resCap.key)
  assertOk('B21 不支持弹幕的下游收不到（能力位缺失 -> 不发）', D.delivered.length === dBefore, D.delivered.length)
  assertOk('B22 支持弹幕的节点照常收到', R.delivered.length === rBefore + 1, R.delivered.length)
  assertOk('B23 跳过的发送被计数', A.router.stats.skippedUnsupported >= 1, A.router.stats.skippedUnsupported)

  // 7) 房间里一个支持弹幕的对端都没有 -> 明确回 unsupported
  const E = addNode('E')
  link(D, E) // E 的上游是 D，而 D 不支持弹幕
  const resE = E.router.publish('没人', 'hello?')
  assertOk('B24 对端全不支持时回 unsupported',
    resE.ok === false && resE.error === 'unsupported', resE.error || resE.ok)
  assertOk('B25 unsupported 的消息没有落到任何节点', E.delivered.length === 0, E.delivered.length)

  // 8) 房间里没有对端 -> 不算 unsupported（消息只是没人收）
  const F = addNode('F')
  const resF = F.router.publish('一个人', 'anyone?')
  assertOk('B26 没有对端时不算失败', resF.ok === true, resF.error || resF.key)

  function payloadOf(text) {
    return chat.encodeChat({
      originId: crypto.randomBytes(8),
      msgId: crypto.randomBytes(8),
      sentAt: Date.now(),
      ttl: 1,
      nickname: 'n',
      text: text,
    })
  }
}

// ── 本地 DHT 引导节点 ───────────────────────────────────────────────────────
//
// 返回 null 表示**本环境不允许 bind UDP 端口**（受限的 CI runner 会直接报
// permission denied）。这不是断言失败：真实组网段需要开本地 UDP 端口，
// 环境不给就整段跳过并明确打出来 —— 不能让「环境不支持」记成「测试失败」，
// 也不能让它悄悄变成「跑过了」。
// 环境不允许 bind UDP 时的原因（供 main() 在汇总里如实说明）
let envSkipReason = ''

async function startLocalDht(port) {
  const dht = HyperDHT.bootstrapper(port, '127.0.0.1')
  try {
    await dht.io.bind()
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    console.log('[chat] 本环境不允许 bind UDP 端口（' + msg + '）→ 跳过真实组网段')
    envSkipReason = msg
    try { await dht.destroy() } catch (e) { /* ignore */ }
    return null
  }
  await dht.resume()
  return dht
}

// ── C 段：真实多 peer 组网 ─────────────────────────────────────────────────
async function meshTests(opts) {
  console.log('')
  console.log('=== C 段：真实多 peer 组网 ===')

  const peerCount = Math.max(4, opts.peers)
  const bootPort = opts.portBase
  const peerPortBase = opts.portBase + 1

  const dht = await startLocalDht(bootPort)
  if (!dht) return null
  console.log('[chat] 本地 DHT 引导节点已起 127.0.0.1:' + bootPort)

  const instances = []
  try {
    for (let i = 0; i < peerCount; i++) {
      const role = i === 0 ? 'pub' : 'peer'
      const room = new P2PRoom(opts.room, {
        bootstrap: [{ host: '127.0.0.1', port: bootPort }],
        role: role,
        dhtPort: peerPortBase + i,
        firewalled: false,
        ephemeral: false,
      })
      const st = {
        idx: i,
        role: role,
        room: room,
        peerIdHex: room.peerId.toString('hex'),
        chats: [],
        reqSent: 0,
        reqInit: 0, // init/引导索要（wantInit=true），与弹幕无关
        reqGap: 0, // 缺口驱动的补发索要（wantInit=false），弹幕不应该产生
        chatFramesOut: 0,
        chatFramesIn: 0,
        chatSeqBad: 0,
      }
      room.on('chat', (m) => { st.chats.push(m) })

      const origWrite = room._writeFrame.bind(room)
      room._writeFrame = function (conn, type, flags, seq, payload) {
        if (type === 0x0b) {
          st.chatFramesOut += 1
          // 弹幕帧的 seq 必须恒为 0（不占用媒体序号）
          if (Number(seq) !== 0) st.chatSeqBad += 1
        }
        return origWrite(conn, type, flags, seq, payload)
      }
      const origHandleFrame = room._handleFrame.bind(room)
      room._handleFrame = function (conn, frame) {
        if (frame.type === 0x0b) {
          st.chatFramesIn += 1
          if (Number(frame.seq) !== 0) st.chatSeqBad += 1
        }
        return origHandleFrame(conn, frame)
      }
      const origSendReq = room._sendReq.bind(room)
      room._sendReq = function (conn, wantSeq, count, wantInit) {
        st.reqSent += 1
        if (wantInit) st.reqInit += 1
        else st.reqGap += 1
        return origSendReq(conn, wantSeq, count, wantInit)
      }

      instances.push(st)
      await room.start()
      await sleep(200)
    }
    console.log('[chat] ' + peerCount + ' 个 peer 已加入 topic，等待组网稳定')

    // ── 等拓扑稳定 ──────────────────────────────────────────────────────
    const settleStart = Date.now()
    let stableSince = Date.now()
    let lastTotal = -1
    while (Date.now() - settleStart < opts.settleMs) {
      await sleep(1000)
      const total = instances.reduce((n, s) => n + s.room.conns.size, 0)
      const connected = instances.filter((s) => s.room.conns.size > 0).length
      if (total !== lastTotal) {
        lastTotal = total
        stableSince = Date.now()
      } else if (Date.now() - stableSince > 6000 && connected === peerCount) break
    }
    console.log('[chat] 组网稳定耗时 ' + (Date.now() - settleStart) + ' ms')

    // ── 拓扑快照 ────────────────────────────────────────────────────────
    const byId = new Map(instances.map((s) => [s.peerIdHex, s]))
    const rootOf = function (s) {
      const seen = new Set()
      let cur = s
      while (cur && cur.room.parentPeerId) {
        const pid = cur.room.parentPeerId.toString('hex')
        if (seen.has(pid)) return null
        seen.add(pid)
        cur = byId.get(pid)
      }
      return cur ? cur.idx : null
    }
    const treeOf = function (idx) {
      return instances.filter((s) => rootOf(s) === idx).map((s) => s.idx)
    }
    const pubTree = treeOf(0)
    console.log('[chat] 拓扑：' + instances.map((s) =>
      '#' + s.idx + '(role=' + s.role + ' parent=' + (s.room.parentPeerId ? s.room.parentPeerId.toString('hex').slice(0, 8) : 'none') +
      ' conns=' + s.room.conns.size + ' children=' + s.room.children.size + ')').join(' '))
    console.log('[chat] 以 #0 为根的树 = {' + pubTree.join(',') + '}')

    assertOk('C1 每个 peer 都有连接', instances.every((s) => s.room.conns.size > 0),
      instances.map((s) => s.room.conns.size).join('/'))
    assertOk('C2 全网是一棵树（弹幕互通的前提）', pubTree.length === peerCount,
      '树内 ' + pubTree.length + ' / ' + peerCount + '（多棵树时后续断言按树分别统计）')

    const gapReqBaseline = instances.map((s) => s.reqGap)
    console.log('[chat] 基线：init 索要 ' + instances.map((s) => '#' + s.idx + '=' + s.reqInit).join(' ') +
      '，缺口补发索要 ' + instances.map((s) => '#' + s.idx + '=' + s.reqGap).join(' '))
    const seqBefore = instances.map((s) => s.room.selfSeq)
    const gapsBefore = instances.map((s) => s.room.stats.gaps)

    // ── 用例 1：根发一条 -> 树内每个节点恰好 1 条 ─────────────────────────
    const r1 = instances[0].room.publishChat('主播', 'mesh-root-1')
    assertOk('C3 根发布成功', r1 && r1.ok === true, r1 && (r1.error || r1.key))
    await sleep(2500)
    const tree1 = pubTree
    assertOk('C4 树内每个节点恰好收到 1 条',
      tree1.every((i) => instances[i].chats.length === 1),
      tree1.map((i) => '#' + i + '=' + instances[i].chats.length).join(' '))
    assertOk('C5 树内每个节点正文一致',
      tree1.every((i) => instances[i].chats[0] && instances[i].chats[0].text === 'mesh-root-1'))
    assertOk('C6 树外节点（若存在）一条都没收到',
      instances.every((s, i) => pubTree.indexOf(i) >= 0 || s.chats.length === 0),
      instances.map((s, i) => (pubTree.indexOf(i) >= 0 ? '' : '#' + i + '=' + s.chats.length)).join(' '))

    // ── 用例 2：叶子发一条 -> 同样全树可见 ─────────────────────────────────
    const leaf = tree1.filter((i) => i !== 0).sort((a, b) => instances[b].room.children.size - instances[a].room.children.size)[0]
    assertOk('C7 选到一个叶子节点', leaf != null, leaf == null ? 'none' : '#' + leaf)
    if (leaf != null) {
      const r2 = instances[leaf].room.publishChat('观众乙', 'mesh-leaf-1')
      assertOk('C8 叶子发布成功', r2 && r2.ok === true, r2 && (r2.error || r2.key))
      await sleep(2500)
      assertOk('C9 树内每个节点恰好再 +1 条（无重复呈现）',
        tree1.every((i) => instances[i].chats.length === 2),
        tree1.map((i) => '#' + i + '=' + instances[i].chats.length).join(' '))
      assertOk('C10 叶子发的消息也到了根',
        instances[0].chats.length === 2 && instances[0].chats[1].text === 'mesh-leaf-1')
    }

    // ── 用例 3：序号隔离（弹幕不占用媒体序号、不触发补发） ────────────────
    assertOk('C11 selfSeq 完全没变（弹幕不占媒体序号）',
      instances.every((s, i) => s.room.selfSeq === seqBefore[i]),
      instances.map((s, i) => seqBefore[i] + '->' + s.room.selfSeq).join(' '))
    assertOk('C12 没有产生新的缺口（gaps 不变）',
      instances.every((s, i) => s.room.stats.gaps === gapsBefore[i]),
      instances.map((s, i) => gapsBefore[i] + '->' + s.room.stats.gaps).join(' '))
    assertOk('C13 弹幕没有制造任何媒体缺口补发索要（wantInit=false 的 FRAME_REQ 为 0）',
      instances.every((s, i) => s.reqGap === gapReqBaseline[i]),
      instances.map((s, i) => '#' + s.idx + '=' + s.reqGap + '(基线 ' + gapReqBaseline[i] + ')').join(' ') +
      '；另：init 索要 ' + instances.map((s) => '#' + s.idx + '=' + s.reqInit).join(' '))
    assertOk('C13b 媒体序号体系自始至终没被弹幕推进（selfSeq 全为 0）',
      instances.every((s) => s.room.selfSeq === 0),
      instances.map((s) => '#' + s.idx + '=' + s.room.selfSeq).join(' '))
    assertOk('C14 弹幕帧的 seq 恒为 0', instances.every((s) => s.chatSeqBad === 0),
      instances.map((s) => '#' + s.idx + '=' + s.chatSeqBad).join(' '))

    // ── 用例 4：限流（用一个没发过消息的 peer 连发 20 条） ─────────────────
    const spammer = tree1.filter((i) => i !== 0 && instances[i].chats.length === 2)[0]
    assertOk('C15 选到一个未发过消息的 peer 当刷屏者', spammer != null, spammer == null ? 'none' : '#' + spammer)
    if (spammer != null) {
      const base = instances.map((s) => s.chats.length)
      let okCount = 0
      let rateCount = 0
      for (let i = 0; i < 20; i++) {
        const r = instances[spammer].room.publishChat('刷屏', 'spam-' + i)
        if (r.ok) okCount += 1
        else if (r.error === 'rate') rateCount += 1
      }
      await sleep(3000)
      assertOk('C16 连发 20 条只受理 5 条', okCount === 5, okCount)
      assertOk('C17 其余 15 条被限流拒掉', rateCount === 15, rateCount)
      assertOk('C18 树内每个节点只多收到 5 条',
        tree1.every((i) => instances[i].chats.length === base[i] + 5),
        tree1.map((i) => '#' + i + '+' + (instances[i].chats.length - base[i])).join(' '))
    }

    // ── 用例 5：纯文本（协议层不吞标签） ───────────────────────────────────
    const raw = '<img src=x onerror=alert(1)>'
    const r5 = instances[0].room.publishChat('恶意', raw)
    assertOk('C19 纯文本发布成功', r5 && r5.ok === true, r5 && (r5.error || r5.key))
    await sleep(2500)
    assertOk('C20 树内每个节点原样收到标签串',
      tree1.every((i) => {
        const last = instances[i].chats[instances[i].chats.length - 1]
        return last && last.text === raw
      }),
      tree1.map((i) => {
        const last = instances[i].chats[instances[i].chats.length - 1]
        return '#' + i + '=' + (last ? last.text : '(none)')
      }).join(' '))

    const report = {
      generatedAt: new Date().toISOString(),
      room: opts.room,
      peerCount: peerCount,
      treeOfRoot0: pubTree,
      assertions: assertions,
      chatStats: instances.map((s) => ({
        idx: s.idx,
        role: s.role,
        peerId: s.peerIdHex,
        parent: s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null,
        conns: s.room.conns.size,
        chats: s.chats.length,
        chatFramesIn: s.chatFramesIn,
        chatFramesOut: s.chatFramesOut,
        reqSent: s.reqSent,
        selfSeq: s.room.selfSeq,
        router: s.room._chat ? s.room._chat.diagnostics() : null,
      })),
    }
    // 报告由 main() 在**所有段跑完之后**统一写盘 ——
    // 否则写出来的证据文件只覆盖到写盘那一刻（A+B+C），D 段的断言不在里面。
    return report
  } finally {
    for (const s of instances) {
      try { await s.room.stop() } catch (e) { /* ignore */ }
    }
    try { await dht.destroy() } catch (e) { /* ignore */ }
  }
}

// ── D 段：混版本组网（新节点 vs 老节点） ────────────────────────────────────
//
// 老节点用 `chatCapable: false` 精确模拟 0.3.7：
//   · 不宣告弹幕能力位（STATE / 保活 flags bit6 = 0）
//   · 收到的 0x0b 帧直接丢弃（老版本的帧分发是一条没有 else 的 if 链）
//
// 要验证的行为：
//   1. 新节点**不往老节点发**弹幕帧（能力位缺失 -> 不发）
//   2. 新节点发弹幕时明确回 unsupported（房间里有对端，但都不支持）
//   3. 媒体序号体系完全不受影响
//
async function mixedTests(opts) {
  console.log('')
  console.log('=== D 段：混版本组网（新节点 vs 老节点） ===')

  const bootPort = opts.portBase + 10
  const room = opts.room + 'x'
  const dht = await startLocalDht(bootPort)
  if (!dht) return null

  const mk = (capable, dhtPort, role) => {
    const r = new P2PRoom(room, {
      bootstrap: [{ host: '127.0.0.1', port: bootPort }],
      role: role,
      dhtPort: dhtPort,
      firewalled: false,
      ephemeral: false,
      chatCapable: capable,
    })
    const st = { room: r, chats: [], chatFramesIn: 0, chatFramesOut: 0 }
    r.on('chat', (m) => { st.chats.push(m) })
    const origHandle = r._handleFrame.bind(r)
    r._handleFrame = function (conn, frame) {
      if (frame.type === 0x0b) st.chatFramesIn += 1
      return origHandle(conn, frame)
    }
    const origWrite = r._writeFrame.bind(r)
    r._writeFrame = function (conn, type, flags, seq, payload) {
      if (type === 0x0b) st.chatFramesOut += 1
      return origWrite(conn, type, flags, seq, payload)
    }
    return st
  }

  // 拓扑必须是「旧版本主播 + 新版本观众」：
  // 只有老节点是 pub（hop=0），新节点才会把它选成上游，
  // 能力筛查（parent + children）才看得到这个对端。
  // 两个节点都是 peer 时双方 hop 都是 HOP_UNKNOWN，谁都不选对方做上游，
  // 弹幕树根本不成立（能力筛查 known=0 -> 也就不会回 unsupported）。
  const oldNode = mk(false, bootPort + 1, 'pub')
  const newNode = mk(true, bootPort + 2, 'peer')
  try {
    await oldNode.room.start()
    await newNode.room.start()

    const t0 = Date.now()
    while (Date.now() - t0 < 25000) {
      await sleep(500)
      if (oldNode.room.conns.size > 0 && newNode.room.conns.size > 0) break
    }
    await sleep(1500)
    assertOk('D1 新老两节点建立了连接',
      oldNode.room.conns.size > 0 && newNode.room.conns.size > 0,
      'old=' + oldNode.room.conns.size + ' new=' + newNode.room.conns.size)

    // 能力位的两端：老节点不宣告，新节点宣告
    const oldView = Array.from(oldNode.room.peers.values()).map((p) => p.chatSupported)
    const newView = Array.from(newNode.room.peers.values()).map((p) => p.chatSupported)
    assertOk('D2 老节点不宣告弹幕能力', oldNode.room.chatCapable === false, String(oldNode.room.chatCapable))
    assertOk('D3 新节点宣告弹幕能力', newNode.room.chatCapable === true, String(newNode.room.chatCapable))
    assertOk('D4 老节点读到新节点的能力位=true', oldView.indexOf(true) >= 0, JSON.stringify(oldView))
    assertOk('D5 新节点读到老节点的能力位=false', newView.indexOf(false) >= 0, JSON.stringify(newView))

    const seqBefore = [oldNode.room.selfSeq, newNode.room.selfSeq]
    const res = newNode.room.publishChat('混版本', 'mixed-1')
    assertOk('D6 对端都不支持时明确回 unsupported',
      res && res.ok === false && res.error === 'unsupported', res && (res.error || res.ok))
    await sleep(1500)
    assertOk('D7 老节点一个弹幕帧都没收到（能力位闸门生效）', oldNode.chatFramesIn === 0, oldNode.chatFramesIn)
    assertOk('D8 老节点没有呈现任何弹幕', oldNode.chats.length === 0, oldNode.chats.length)
    assertOk('D9 新节点也没把弹幕帧发出去', newNode.chatFramesOut === 0, newNode.chatFramesOut)
    assertOk('D10 媒体序号没被弹幕推进',
      oldNode.room.selfSeq === seqBefore[0] && newNode.room.selfSeq === seqBefore[1],
      seqBefore.join('/') + ' -> ' + oldNode.room.selfSeq + '/' + newNode.room.selfSeq)

    // 老节点收到 0x0b 时按老版本口径丢弃
    const injected = chat.encodeChat({
      originId: crypto.randomBytes(8),
      msgId: crypto.randomBytes(8),
      sentAt: Date.now(),
      ttl: 8,
      nickname: 'x',
      text: 'injected',
    })
    const anyConn = Array.from(oldNode.room.conns.keys())[0]
    if (anyConn) oldNode.room._handleChat(anyConn, injected)
    await sleep(300)
    assertOk('D11 老节点收到 0x0b 直接丢弃（不上屏）', oldNode.chats.length === 0, oldNode.chats.length)
    assertOk('D12 老节点的丢弃计数 = 1', oldNode.room.stats.chatDroppedUnsupported === 1,
      oldNode.room.stats.chatDroppedUnsupported)

    // ── 反向对照：绕过能力闸门，硬发一帧 0x0b 给老节点 ──
    //
    // 为什么要做这一步：整个能力位方案的前提是「老节点收到 0x0b 会静默丢弃」。
    // D11 只在**帧分发之后**（直接调 _handleChat）验证了丢弃，
    // 并没有证明「帧真的能通过线缆到达、而老节点的帧分发会把它当空气」。
    // 这里绕过 _writeChatFrame 的能力闸门直接写帧，验证：
    //   1. 帧**真的到了**老节点（chatFramesIn = 1）——说明不是链路问题；
    //   2. 老节点**不呈现**（chats = 0）——确实是老版本的口径；
    //   3. 丢弃计数 +1——走的是「老版本丢弃」这条路径。
    // 只有这三条同时成立，能力位闸门才是有意义的（而不是在做无用功）。
    const wirePayload = chat.encodeChat({
      originId: crypto.randomBytes(8),
      msgId: crypto.randomBytes(8),
      sentAt: Date.now(),
      ttl: 8,
      nickname: 'x',
      text: 'forced',
    })
    const inBefore = oldNode.chatFramesIn
    const dropBefore = oldNode.room.stats.chatDroppedUnsupported
    const peerConn = Array.from(newNode.room.conns.keys())[0]
    let forced = false
    if (peerConn) {
      // 故意绕过 _writeChatFrame（那是能力位闸门），直接写一帧弹幕
      newNode.room._writeFrame(peerConn, chat.FRAME_CHAT, 0, 0, wirePayload)
      forced = true
    }
    await sleep(800)
    assertOk('D13 绕过闸门硬发：帧真的到了老节点', oldNode.chatFramesIn === inBefore + 1,
      inBefore + ' -> ' + oldNode.chatFramesIn + '（forced=' + forced + '）')
    assertOk('D14 老节点收到这帧仍然不呈现', oldNode.chats.length === 0, oldNode.chats.length)
    assertOk('D15 老节点按老版本口径丢弃（计数 +1）',
      oldNode.room.stats.chatDroppedUnsupported === dropBefore + 1,
      dropBefore + ' -> ' + oldNode.room.stats.chatDroppedUnsupported)

    return {
      oldNode: {
        role: 'pub',
        chatCapable: oldNode.room.chatCapable,
        seesPeerCapability: oldView,
        chatFramesIn: oldNode.chatFramesIn,
        chatFramesOut: oldNode.chatFramesOut,
        chats: oldNode.chats.length,
        droppedUnsupported: oldNode.room.stats.chatDroppedUnsupported,
      },
      newNode: {
        role: 'peer',
        chatCapable: newNode.room.chatCapable,
        seesPeerCapability: newView,
        chatFramesIn: newNode.chatFramesIn,
        chatFramesOut: newNode.chatFramesOut,
        chats: newNode.chats.length,
        publishResult: res && res.error ? res.error : 'ok',
        router: newNode.room._chat ? newNode.room._chat.diagnostics() : null,
      },
    }
  } finally {
    try { await oldNode.room.stop() } catch (e) { /* ignore */ }
    try { await newNode.room.stop() } catch (e) { /* ignore */ }
    try { await dht.destroy() } catch (e) { /* ignore */ }
  }
}

async function main() {
  const opts = {
    peers: Number.parseInt(arg('peers', '4'), 10),
    room: arg('room', 'chat4#k9'),
    portBase: Number.parseInt(arg('port-base', '49860'), 10),
    settleMs: Number.parseInt(arg('settle-ms', '60000'), 10),
    out: arg('out', ''),
    unitOnly: process.argv.indexOf('--unit-only') >= 0,
    skipMesh: process.argv.indexOf('--skip-mesh') >= 0,
    skipMixed: process.argv.indexOf('--skip-mixed') >= 0,
    onlyMixed: process.argv.indexOf('--only-mixed') >= 0,
  }

  console.log('[chat] 弹幕验证开始 room=' + opts.room + ' peers=' + opts.peers)

  if (!opts.onlyMixed) {
    unitTests()
    simTests()
  }

  let report = null
  let mixedReport = null
  if (opts.onlyMixed) {
    console.log('')
    console.log('[chat] --only-mixed：只跑 D 段（混版本组网）')
    mixedReport = await mixedTests(opts)
  } else if (!opts.unitOnly && !opts.skipMesh) {
    report = await meshTests(opts)
    if (!opts.skipMixed) mixedReport = await mixedTests(opts)
  } else {
    console.log('')
    console.log('[chat] 已跳过 C/D 段（真实组网）')
  }

  // 证据文件在**所有段跑完之后**统一写盘：断言表取最终的完整集合，
  // 免得写出来的文件只覆盖到写盘那一刻（之前 D 段的断言就不在里面）。
  if (opts.out) {
    const out = {
      generatedAt: new Date().toISOString(),
      room: opts.room,
      peerCount: opts.peers,
      total: assertions.length,
      failed: assertions.filter((a) => !a.ok).length,
      assertions,
      mesh: report
        ? {
            treeOfRoot0: report.treeOfRoot0,
            chatStats: report.chatStats,
          }
        : null,
      mixed: mixedReport,
    }
    fs.mkdirSync(path.dirname(opts.out), { recursive: true })
    fs.writeFileSync(opts.out, JSON.stringify(out, null, 2), 'utf8')
    console.log('[chat] 报告已写入 ' + opts.out)
  }

  const failed = assertions.filter((a) => !a.ok)
  console.log('')
  console.log('=== 汇总 ===')
  if (envSkipReason) {
    console.log('[chat] 注意：真实组网段（C/D）因环境限制未执行（' + envSkipReason + '），覆盖面小于本机全量运行')
  }
  console.log('[chat] 断言总数 ' + assertions.length + '，通过 ' + (assertions.length - failed.length) + '，失败 ' + failed.length)
  if (failed.length) {
    for (const f of failed) console.log('[chat][FAIL] ' + f.name + (f.detail ? ' -- ' + f.detail : ''))
    process.exitCode = 1
    console.log('[chat] FAIL')
  } else {
    console.log('[chat] PASS')
  }
}

main().catch((err) => {
  console.error('[chat] 脚本异常：', err && err.stack ? err.stack : err)
  process.exit(1)
})
