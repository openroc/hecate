'use strict'
//
// 观众端弹幕（chat）的协议层：载荷编解码 + 校验 + 限流 + 去重。
//
// 为什么要单独一个文件：p2p.js 已经 6392 行 / 293 KB，
// 再往里塞一套独立协议（编码、限流、三套去重表）会把「媒体传输」
// 和「弹幕传输」两套语义搅在一起。这个文件**不依赖 p2p.js**，
// 通过回调 ctx 拿到它需要的一切（peerId / 上游 / 下游 / 写帧 / 投递）。
//
// ── 协议 ────────────────────────────────────────────────────────────────
//
// 帧类型 FRAME_CHAT = 0x0b。
// （0x07 已经被 FRAME_REPLACE 占用，0x08–0x0a 是 PROPOSE 三兄弟，
//   所以下一个可用值是 0x0b。0x06 是 FRAME_CANDIDATES。）
//
// ── 能力位（混版本兼容） ────────────────────────────────────────────────
//
// 新节点在 **STATE / 保活帧的 flags bit6（0x40）** 里声明「我支持弹幕帧」。
// 发送侧据此**只对声明支持的对端发弹幕帧**：
//
//   · 老版本（0.3.7）永远不会发这一位 -> 新节点不往它身上发 0x0b
//   · 老版本收到 0x0b 会静默丢弃（它的帧分发是一条没有 else 的 if 链），
//     既不显示也不转发 -> 所以混版本房间里，弹幕会在老节点处断
//
// 这样混版本时的表现从「消息莫名其妙丢了」变成「明确知道这条发不出去」：
// 房间里一个支持弹幕的对端都没有时，publish 直接回 error='unsupported'，
// 界面提示「房间内没有支持弹幕的节点」。
//
// 载荷（固定头 28 字节 + 昵称 + 正文）：
//   offset  0..7    originId(8)   发送者 peerId
//   offset  8..15   msgId(8)      发送者随机生成的消息号
//   offset 16..23   sentAt(8)     u64 BE 发送时刻（ms）
//   offset 24       ttl(1)        剩余跳数
//   offset 25       nickLen(1)
//   offset 26..27   textLen(2)    u16 BE
//   offset 28..     nickname(nickLen) + text(textLen)
//
// 关键约束：**帧头 seq 固定为 0**。
// 弹幕不占用媒体序号（selfSeq / recvHigh / outSeq / _fwdSeen / 补发缓存一律不碰），
// 也就不会触发 FRAME_REQ、不进补发缓存 —— 弹幕丢了就丢了，不影响直播画面。
//
// 去重键 = `originId:msgId`（16 字节的 hex 串）。
//
// ── 转发语义 ────────────────────────────────────────────────────────────
//
// 树形拓扑：每个节点有「上游」（this.parent）和「下游」（peer.parentId == 自己）。
// 弹幕从发送点沿树**向上**冒到根，再从根**向下**扇出到所有分支。
// 于是每个中间节点要做两件事：
//   · 向上转发（如果这条是从下游收到的）
//   · 向下扇出（如果这条是从上游收到的，或者是从下游收到的但本节点还没扇出过）
//
// 三套去重表各管一件事，**不能合并**：
//   delivered —— 「这条要不要在界面上呈现」。回程帧已经被呈现过 -> 抑制。
//   upSent    —— 「这条要不要再往上游发」。防止沿树来回弹。
//   downSent  —— 「这条要不要再往下游扇」。防止同一节点反复扇出。
//
// 注意一个容易踩的坑：**上行时不能占用 downSent**。
// 发送点先上行（不占 down 槽），消息绕一圈从上游回来时，
// 它仍要能向下扇出 —— 否则发送点自己的子树永远收不到这条弹幕。
//
// ── 已知限制（必须如实写进文档，不能吹） ────────────────────────────────
//
//  1. 弹幕互通依赖**树已连通**：主播没开播时房间角色仍是 peer，
//     弹幕只能冒到「当前树根」（可能是某个观众），不保证到主播。
//  2. 下游判定是**严格**的：peer.parentId 为空的 peer 不会被扇到
//     （比媒体链路的 _pushTargets() 更保守）。
//  3. 父边断裂时，断裂点以下的子树收不到这条弹幕（上行路径断了）。
//  4. 全屏下不能打字（输入条在全屏时隐藏，沿用 .pl-panel 的先例）。
//  5. 混版本房间：老版本节点（0.3.7）不认识 0x0b，会静默丢弃。
//     新节点靠能力位**不往它身上发**，所以弹幕链路在老节点处断，
//     但画面链路完全不受影响（弹幕帧 seq 恒为 0，不参与媒体序号体系）。
//     房间里全是老节点时，发送会明确回 'unsupported'。
//

const crypto = require('crypto')

/** 弹幕帧类型 */
const FRAME_CHAT = 0x0b

/** 正文上限：100 字符 / 400 字节 */
const CHAT_TEXT_MAX_CHARS = 100
const CHAT_TEXT_MAX_BYTES = 400
/** 昵称上限：24 字符 / 64 字节 */
const CHAT_NICK_MAX_CHARS = 24
const CHAT_NICK_MAX_BYTES = 64
/** 整条载荷上限（防呆：超了直接丢） */
const CHAT_PAYLOAD_MAX = 1024
/** 固定头长度：originId(8) + msgId(8) + sentAt(8) + ttl(1) + nickLen(1) + textLen(2) */
const CHAT_HEADER_LEN = 28

/** 默认 TTL（跳数）。够深也不至于绕死；到 0 就丢。 */
const CHAT_TTL_DEFAULT = 64

/** 限流：同一个 origin，10 秒窗口内最多 5 条（桶容量 = 5，允许突发 5） */
const CHAT_RATE_MAX = 5
const CHAT_RATE_WINDOW_MS = 10000

/** 去重表容量（LRU） */
const CHAT_LRU_MAX = 512
/** 限流桶表容量（LRU） */
const CHAT_RATE_BUCKETS_MAX = 256

/**
 * 去掉控制字符（保留普通文本和换行/制表）。
 *
 * 为什么要清洗：弹幕是**别的节点**发过来的字符串，
 * 即使渲染层用 Vue 插值（不解析 HTML）转义了尖括号，
 * 控制字符（尤其 U+2028/2029 之外的 C0）也不该进 DOM。
 *
 * 顺带剥掉 U+FFFD：对端发来的字节如果不是合法 UTF-8，
 * Buffer.toString('utf8') 会把它变成 U+FFFD 替换字符，
 * 直接上屏就是一堆「豆腐块」，所以这里一并清掉。
 */
function stripControls(raw) {
  return String(raw == null ? '' : raw).replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/g,
    ''
  )
}

/**
 * 清洗 + 截断：同时按「字符数」和「UTF-8 字节数」两个口径收口。
 *
 * 按字节截断时不能直接切 Buffer —— 可能把一个多字节字符切成两半，
 * 那样解出来的文本里会出现 U+FFFD。这里改成「按字符逐个砍」，
 * 砍到字节数达标为止。
 */
function clampText(raw, maxChars, maxBytes) {
  const chars = Array.from(stripControls(raw).trim())
  if (chars.length > maxChars) chars.length = maxChars
  let s = chars.join('')
  while (chars.length > 0 && Buffer.byteLength(s, 'utf8') > maxBytes) {
    chars.pop()
    s = chars.join('')
  }
  return s
}

/**
 * 编码一条弹幕。
 * @returns {Buffer|null} 载荷；正文为空或超限时返回 null
 */
function encodeChat({ originId, msgId, sentAt, ttl, nickname, text }) {
  const body = clampText(text, CHAT_TEXT_MAX_CHARS, CHAT_TEXT_MAX_BYTES)
  if (!body) return null
  const nick = clampText(nickname, CHAT_NICK_MAX_CHARS, CHAT_NICK_MAX_BYTES)
  const origin = Buffer.from(originId || [])
  const msg = Buffer.from(msgId || [])
  if (origin.length !== 8 || msg.length !== 8) return null
  const nickBuf = Buffer.from(nick, 'utf8')
  const textBuf = Buffer.from(body, 'utf8')
  const payload = Buffer.alloc(CHAT_HEADER_LEN + nickBuf.length + textBuf.length)
  origin.copy(payload, 0)
  msg.copy(payload, 8)
  payload.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(Number(sentAt) || 0))), 16)
  payload[24] = Math.max(0, Math.min(255, Number(ttl) || 0))
  payload[25] = nickBuf.length
  payload.writeUInt16BE(textBuf.length, 26)
  nickBuf.copy(payload, CHAT_HEADER_LEN)
  textBuf.copy(payload, CHAT_HEADER_LEN + nickBuf.length)
  if (payload.byteLength > CHAT_PAYLOAD_MAX) return null
  return payload
}

/**
 * 解码一条弹幕。
 * @returns {object|null} 非法 / 超限 / 正文为空时返回 null
 */
function decodeChat(buf) {
  if (!buf || buf.length < CHAT_HEADER_LEN) return null
  if (buf.length > CHAT_PAYLOAD_MAX) return null
  const nickLen = buf[25]
  const textLen = buf.readUInt16BE(26)
  if (buf.length < CHAT_HEADER_LEN + nickLen + textLen) return null
  const originId = Buffer.from(buf.subarray(0, 8))
  const msgId = Buffer.from(buf.subarray(8, 16))
  const sentAt = Number(buf.readBigUInt64BE(16))
  const ttl = buf[24]
  // 接收侧**也要**收口长度：昵称/正文长度只在对端「发送时」被限过，
  // 而对端可能是恶意或跑偏的老版本实现 —— 它完全可以塞一个 900 字节的昵称进来。
  // 所以这里复用 clampText（同样是去控制字符 + 按字符/字节双口径截断），
  // 保证渲染层拿到的永远是「24 字符 / 100 字符」以内的字符串。
  const nickname = clampText(
    buf.subarray(28, 28 + nickLen).toString('utf8'),
    CHAT_NICK_MAX_CHARS,
    CHAT_NICK_MAX_BYTES
  )
  const text = clampText(
    buf.subarray(28 + nickLen, 28 + nickLen + textLen).toString('utf8'),
    CHAT_TEXT_MAX_CHARS,
    CHAT_TEXT_MAX_BYTES
  )
  if (!text) return null
  return {
    originId,
    msgId,
    sentAt,
    ttl,
    nickname,
    text,
    key: originId.toString('hex') + ':' + msgId.toString('hex'),
  }
}

/** 复制一份载荷并改写 TTL（转发时递减） */
function withTtl(payload, ttl) {
  const out = Buffer.from(payload)
  out[24] = Math.max(0, Math.min(255, Math.floor(ttl))) & 0xff
  return out
}

/** 有界集合（LRU）：超过容量就淘汰最早插入的那个 */
class LruSet {
  constructor(max) {
    this.max = max > 0 ? max : 1
    this.map = new Map()
  }

  has(key) {
    return this.map.has(key)
  }

  add(key) {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, 1)
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      this.map.delete(oldest)
    }
  }

  get size() {
    return this.map.size
  }
}

/**
 * 每个 origin 一个令牌桶：桶容量 5，每 10 秒回填 5 个令牌。
 *
 * 之所以按 origin 分桶而不是全局：一个大房间里有几百个观众，
 * 全局限速会让**一个人**刷屏就把所有人堵死。
 */
class ChatRateLimiter {
  constructor() {
    this.buckets = new Map()
  }

  allow(originKey, now) {
    const t = Number(now) || Date.now()
    let b = this.buckets.get(originKey)
    if (!b) {
      b = { tokens: CHAT_RATE_MAX, at: t }
      this.buckets.set(originKey, b)
    } else {
      const elapsed = t - b.at
      if (elapsed > 0) {
        b.tokens = Math.min(CHAT_RATE_MAX, b.tokens + (elapsed * CHAT_RATE_MAX) / CHAT_RATE_WINDOW_MS)
        b.at = t
      }
    }
    if (b.tokens < 1) return false
    b.tokens -= 1
    this._prune(t)
    return true
  }

  /** 丢掉长时间没动过的桶，避免 map 无限长 */
  _prune(now) {
    if (this.buckets.size <= CHAT_RATE_BUCKETS_MAX) return
    for (const [k, v] of this.buckets) {
      if (now - v.at > CHAT_RATE_WINDOW_MS) this.buckets.delete(k)
      if (this.buckets.size <= CHAT_RATE_BUCKETS_MAX) break
    }
  }
}

/**
 * 弹幕路由器：把「协议」和「P2P 拓扑」接在一起。
 *
 * ctx 契约（由 p2p.js 的 P2PRoom 提供）：
 *   peerId()            -> Buffer(8)      本节点 peerId
 *   parent()            -> conn|null      上游连接（没有就是树根）
 *   children()          -> conn[]         下游连接（严格口径：peer.parentId == 自己）
 *   write(conn, payload)-> boolean        写一帧（seq 固定 0）
 *   deliver(msg)        -> void           交给上层（渲染层）
 *   supports(conn)      -> true|false|undefined（可选）
 *                         对端是否**声明支持**弹幕帧：true=支持；false=不支持；
 *                         undefined=还不知道（还没收到它的 STATE / 保活）。
 *                         没有这个回调时按「支持」处理（老测试脚手架兼容）。
 */
class ChatRouter {
  constructor(ctx) {
    this.ctx = ctx
    /** 已呈现过（用来抑制回程帧的二次呈现） */
    this.delivered = new LruSet(CHAT_LRU_MAX)
    /** 已向上游转发过 */
    this.upSent = new LruSet(CHAT_LRU_MAX)
    /** 已向下游扇出过 */
    this.downSent = new LruSet(CHAT_LRU_MAX)
    /** 已计入限流的消息（同一节点只算一次，否则自己的 5 条 + 回程会被算成 10 次） */
    this.counted = new LruSet(CHAT_LRU_MAX)
    this.limiter = new ChatRateLimiter()
    this.stats = {
      sent: 0,
      delivered: 0,
      forwarded: 0,
      dropped: 0,
      rateLimited: 0,
      /** 因对端不支持弹幕（能力位缺失）而被跳过的发送次数 */
      skippedUnsupported: 0,
      /** 因为「房间里一个支持弹幕的对端都没有」而直接拒绝发送的次数 */
      unsupportedRoom: 0,
    }
  }

  /**
   * 对端是否声明支持弹幕帧（三态）。
   * @returns {true|false|undefined}
   */
  _supports(conn) {
    if (!this.ctx.supports) return true
    return this.ctx.supports(conn)
  }

  /**
   * 能不能往这条连接发弹幕帧。
   *
   * 口径：**必须明确声明支持**才算能发。
   * 「还不知道」（undefined）按不能发处理 —— 宁可少发一条，
   * 也不要出现「发了、对方根本没收到」的假象。
   */
  _canSend(conn) {
    return this._supports(conn) === true
  }

  /**
   * 这个房间里有没有「声明支持弹幕」的对端。
   * @returns {{known:number, capable:number}}
   */
  _capabilityScan() {
    let known = 0
    let capable = 0
    const consider = (conn) => {
      if (!conn) return
      const s = this._supports(conn)
      if (s === undefined) return // 还没收到它的状态：先不算
      known += 1
      if (s === true) capable += 1
    }
    consider(this.ctx.parent())
    for (const conn of this.ctx.children()) consider(conn)
    return { known: known, capable: capable }
  }

  /**
   * 发一条弹幕（本节点就是 origin）。
   * @returns {{ok:boolean, error?:string, key?:string, message?:object}}
   */
  publish(nickname, text) {
    const originId = this.ctx.peerId()
    const msgId = crypto.randomBytes(8)
    const payload = encodeChat({
      originId,
      msgId,
      sentAt: Date.now(),
      ttl: CHAT_TTL_DEFAULT,
      nickname,
      text,
    })
    if (!payload) return { ok: false, error: 'invalid' }
    // 能力位筛查：这个房间里有没有「声明支持弹幕」的对端？
    //
    // 老版本（0.3.7）收到 0x0b 会静默丢弃（它的帧分发是一条没有 else 的 if 链），
    // 既不显示也不转发 -> 混版本房间里，一条弹幕只要路过一个老节点就断了。
    // 新节点用能力位（flags bit6）声明「我支持弹幕帧」，于是**只对声明支持的对端发**。
    //
    // 判定口径：
    //   - 「已知有对端、且全都明确不支持」-> 回 unsupported（界面提示用户）
    //   - 「能力未知」（刚连上、还没收到对方的状态）-> 不算失败，消息照发
    //     （只是可能白发一次；下一次对方状态到了就准了）
    const cap = this._capabilityScan()
    if (cap.known > 0 && cap.capable === 0) {
      this.stats.unsupportedRoom += 1
      return { ok: false, error: 'unsupported' }
    }
    const originKey = originId.toString('hex')
    if (!this.limiter.allow(originKey)) {
      this.stats.rateLimited += 1
      return { ok: false, error: 'rate' }
    }
    const msg = decodeChat(payload)
    if (!msg) return { ok: false, error: 'invalid' }
    this.counted.add(msg.key)
    this.delivered.add(msg.key)
    this.stats.sent += 1

    // 向下扇给自己的下游（自己的子树立刻就能看到，不依赖上游）。
    // 注意：这一步**占用** downSent 槽，所以后面消息绕回来时不会重复扇出。
    this._fanDown(msg.key, payload, msg.ttl - 1)
    // 向上发给上游。
    const parent = this.ctx.parent()
    if (parent) {
      this.upSent.add(msg.key)
      if (!this._canSend(parent)) {
        this.stats.skippedUnsupported += 1
      } else if (this.ctx.write(parent, withTtl(payload, msg.ttl - 1))) this.stats.forwarded += 1
    }
    this.ctx.deliver(msg)
    return { ok: true, key: msg.key, message: msg }
  }

  /**
   * 处理一条收到的弹幕帧。
   * @param {Buffer} payload 帧载荷
   * @param {object} fromConn 收到它的连接
   */
  handle(payload, fromConn) {
    const msg = decodeChat(payload)
    if (!msg) {
      this.stats.dropped += 1
      return null
    }
    if (msg.ttl <= 0) {
      this.stats.dropped += 1
      return null
    }
    // 限流：同一条消息在每个节点只计一次（否则回程会被重复计数）
    if (!this.counted.has(msg.key)) {
      this.counted.add(msg.key)
      const originKey = msg.originId.toString('hex')
      if (!this.limiter.allow(originKey)) {
        this.stats.rateLimited += 1
        this.stats.dropped += 1
        return null
      }
    }

    // 呈现：回程帧已经被呈现过 -> 抑制（但**不妨碍**继续转发）
    if (!this.delivered.has(msg.key)) {
      this.delivered.add(msg.key)
      this.stats.delivered += 1
      this.ctx.deliver(msg)
    }

    const parent = this.ctx.parent()
    const fromParent = !!parent && fromConn === parent
    // 向上转发：只有「不是从上游收到的」才上行（否则会沿树来回弹）
    if (!fromParent && parent && !this.upSent.has(msg.key)) {
      this.upSent.add(msg.key)
      if (!this._canSend(parent)) {
        this.stats.skippedUnsupported += 1
      } else if (this.ctx.write(parent, withTtl(payload, msg.ttl - 1))) this.stats.forwarded += 1
    }
    // 向下扇出：不排除来源连接 —— 排除掉的话，
    // 接收方那一侧的子树就永远收不到这条弹幕了。
    this._fanDown(msg.key, payload, msg.ttl - 1)
    return msg
  }

  /** 向下游扇出（每个消息只扇一次） */
  _fanDown(key, payload, nextTtl) {
    if (this.downSent.has(key)) return 0
    this.downSent.add(key)
    const out = withTtl(payload, nextTtl)
    let n = 0
    for (const conn of this.ctx.children()) {
      // 只往「声明支持弹幕帧」的下游发：老版本会静默丢弃，白发没有意义
      if (!this._canSend(conn)) {
        this.stats.skippedUnsupported += 1
        continue
      }
      if (this.ctx.write(conn, out)) n += 1
    }
    this.stats.forwarded += n
    return n
  }

  /** 诊断快照 */
  diagnostics() {
    return {
      ...this.stats,
      deliveredSet: this.delivered.size,
      upSet: this.upSent.size,
      downSet: this.downSent.size,
      countedSet: this.counted.size,
      buckets: this.limiter.buckets.size,
    }
  }
}

module.exports = {
  FRAME_CHAT,
  CHAT_HEADER_LEN,
  CHAT_PAYLOAD_MAX,
  CHAT_TEXT_MAX_CHARS,
  CHAT_TEXT_MAX_BYTES,
  CHAT_NICK_MAX_CHARS,
  CHAT_NICK_MAX_BYTES,
  CHAT_TTL_DEFAULT,
  CHAT_RATE_MAX,
  CHAT_RATE_WINDOW_MS,
  CHAT_LRU_MAX,
  encodeChat,
  decodeChat,
  clampText,
  stripControls,
  withTtl,
  LruSet,
  ChatRateLimiter,
  ChatRouter,
}
