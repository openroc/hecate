'use strict'
//
// 极简 Matroska(WebM) 帧解析器 —— 只处理直播流需要的部分：
//
//  1. 切出初始化段（EBML 头 + Segment 头 + Info + Tracks）
//  2. 定位每个 Cluster 的起止偏移
//  3. 标记「含关键帧」的 Cluster
//
// 为什么需要它：MediaRecorder 的分片边界不落在 Cluster 边界上
// （实测第 2 片以 `43 c3 82` 开头，第 4 片甚至把 Cluster ID `1f 43 b6 75`
// 劈成两半）。迟到加入的观众如果先收到初始化段、再收到"从 Cluster
// 中间开始"的分片，Chromium 的 WebM 解析器还停在"等待 Cluster"状态，
// 会直接报解码错误（video error code 3）。
// 所以主进程必须按 Cluster 边界重新分帧：迟到者收到
// 「初始化段 + 从关键帧 Cluster 开始的连续字节」。
//

const ID = {
  EBML: 0x1a45dfa3,
  SEGMENT: 0x18538067,
  CLUSTER: 0x1f43b675,
  INFO: 0x1549a966,
  TRACKS: 0x1654ae6b,
  CUES: 0x1c53bb6b,
  TAGS: 0x1254c367,
  CHAPTERS: 0x1043a770,
  ATTACHMENTS: 0x1941a469,
  TIMECODE: 0xe7,
  SIMPLEBLOCK: 0xa3,
  BLOCKGROUP: 0xa0,
  BLOCK: 0xa1,
  PREVSIZE: 0xab,
  POSITION: 0xa7,
  CRC32: 0xbf,
  VOID: 0xec,
  SILENTTRACKS: 0x5854,
  ENCRYPTEDBLOCK: 0xaf,
}

/** Cluster 的合法子元素 */
const CLUSTER_CHILDREN = new Set([
  ID.TIMECODE,
  ID.SIMPLEBLOCK,
  ID.BLOCKGROUP,
  ID.PREVSIZE,
  ID.POSITION,
  ID.CRC32,
  ID.VOID,
  ID.SILENTTRACKS,
  ID.ENCRYPTEDBLOCK,
])

/** 读 EBML 元素 ID（长度由前导零决定，ID 含标记位） */
function readId(buf, pos) {
  if (pos < 0 || pos >= buf.length) return null
  const first = buf[pos]
  let len = 0
  for (let i = 0; i < 4; i++) {
    if (first & (0x80 >> i)) {
      len = i + 1
      break
    }
  }
  if (len === 0) return null
  if (pos + len > buf.length) return null
  return { id: buf.readUIntBE(pos, len), length: len }
}

/** 读 EBML 元素长度（长度字段前导零决定字节数；全 1 表示未知长度） */
function readSize(buf, pos) {
  if (pos < 0 || pos >= buf.length) return null
  const first = buf[pos]
  let len = 0
  for (let i = 0; i < 8; i++) {
    if (first & (0x80 >> i)) {
      len = i + 1
      break
    }
  }
  if (len === 0) return null
  if (pos + len > buf.length) return null
  let value = first & (0xff >> len)
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i]
  const unknown = value === Math.pow(2, 7 * len) - 1
  return { value, unknown, length: len }
}

class WebMFramer {
  constructor() {
    /** 未消费的字节 */
    this.buf = Buffer.alloc(0)
    /** this.buf[0] 对应的绝对流偏移 */
    this.base = 0
    /** 解析层：0=顶层, 1=Segment 子元素, 2=Cluster 子元素 */
    this.level = 0
    /** 解析游标（相对 this.buf 的偏移） */
    this.pos = 0
    /** 已结束的 Cluster：{ start, end, keyframe }，start/end 为绝对偏移 */
    this.clusters = []
    /** 正在解析的 Cluster */
    this.current = null
    /** 初始化段（EBML 头 + Segment 头 + Info + Tracks） */
    this.init = null
    /** 解析告警 */
    this.warnings = []
  }

  /** 追加新到的字节 */
  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    this.parse()
    this.prune()
  }

  /**
   * 读一个元素。
   * 返回 { id, unknown, contentStart, contentEnd, next }
   * 数据不够时返回 null。
   */
  readElement(index) {
    const id = readId(this.buf, index)
    if (!id) return null
    const size = readSize(this.buf, index + id.length)
    if (!size) return null
    const contentStart = index + id.length + size.length
    if (!size.unknown && contentStart + size.value > this.buf.length) return null
    return {
      id: id.id,
      unknown: size.unknown,
      contentStart,
      contentEnd: size.unknown ? -1 : contentStart + size.value,
      next: size.unknown ? -1 : contentStart + size.value,
    }
  }

  parse() {
    for (;;) {
      if (this.level === 0) {
        const el = this.readElement(this.pos)
        if (!el) return
        if (el.id === ID.EBML) {
          this.pos = el.next
          continue
        }
        if (el.id === ID.SEGMENT) {
          // 直播流的 Segment 长度未知（unknown size），进入子元素层
          this.level = 1
          this.pos = el.contentStart
          continue
        }
        if (el.unknown) return
        this.pos = el.next
        continue
      }

      if (this.level === 1) {
        const el = this.readElement(this.pos)
        if (!el) return
        if (el.id === ID.CLUSTER) {
          if (!this.init) {
            // 第一个 Cluster 之前的所有字节就是初始化段
            this.init = Buffer.from(this.buf.subarray(0, this.pos))
          }
          this.current = { start: this.base + this.pos, end: -1, keyframe: false }
          this.level = 2
          this.pos = el.contentStart
          continue
        }
        // Info / Tracks / Cues / Tags 等：按长度跳过
        if (el.unknown) {
          this.warnings.push(`segment-level element 0x${el.id.toString(16)} has unknown size`)
          return
        }
        this.pos = el.next
        continue
      }

      // level === 2：Cluster 子元素
      const el = this.readElement(this.pos)
      if (!el) return

      if (el.id === ID.CLUSTER) {
        // 当前 Cluster 到此结束，下一个 Cluster 开始
        this.current.end = this.base + this.pos
        this.clusters.push(this.current)
        this.current = null
        this.level = 1
        continue
      }

      if (el.id === ID.SIMPLEBLOCK) {
        if (el.contentEnd !== -1 && el.contentEnd <= this.buf.length) {
          const flags = this.buf[el.contentStart]
          if (flags & 0x80) this.current.keyframe = true
        }
        this.pos = el.next
        continue
      }

      if (el.id === ID.BLOCKGROUP) {
        // BlockGroup 里可能有 Block(0xA1)，同样带关键帧标志
        this.scanBlockGroup(el)
        this.pos = el.next
        continue
      }

      if (CLUSTER_CHILDREN.has(el.id)) {
        this.pos = el.next
        continue
      }

      // 不认识的元素：按长度跳过
      if (el.unknown) {
        this.warnings.push(`unknown cluster child 0x${el.id.toString(16)} with unknown size`)
        return
      }
      this.warnings.push(`unknown cluster child 0x${el.id.toString(16)} skipped`)
      this.pos = el.next
    }
  }

  /** 扫一遍 BlockGroup，找 Block 的关键帧标志 */
  scanBlockGroup(el) {
    if (el.contentEnd === -1) return
    let p = el.contentStart
    while (p < el.contentEnd) {
      const child = this.readElement(p)
      if (!child) return
      if (child.id === ID.BLOCK && child.contentEnd !== -1 && child.contentEnd <= this.buf.length) {
        if (this.buf[child.contentStart] & 0x80) this.current.keyframe = true
      }
      if (child.unknown) return
      p = child.next
    }
  }

  /** 丢掉不再需要的旧字节：保留最后一个含关键帧的 Cluster 及其后内容 */
  prune() {
    if (this.clusters.length === 0) return
    let keepFrom = -1
    for (const c of this.clusters) {
      if (c.keyframe) keepFrom = c.start
    }
    if (keepFrom < 0) return
    const cut = keepFrom - this.base
    if (cut <= 0) return
    this.buf = this.buf.subarray(cut)
    this.base = keepFrom
    this.pos -= cut
    if (this.pos < 0) this.pos = 0
    this.clusters = this.clusters.filter((c) => c.end >= keepFrom)
  }

  /** 初始化段（EBML 头 + Segment 头 + Info + Tracks） */
  get initSegment() {
    return this.init
  }

  /** 最近一个含关键帧的 Cluster 的起始偏移（绝对） */
  lastKeyframeClusterStart() {
    let start = -1
    for (const c of this.clusters) {
      if (c.keyframe) start = c.start
    }
    // 正在解析的 Cluster 也算
    if (this.current && this.current.keyframe) start = this.current.start
    return start
  }

  /** 当前（最后一个）Cluster 的起始偏移（绝对） */
  lastClusterStart() {
    if (this.current) return this.current.start
    const c = this.clusters[this.clusters.length - 1]
    return c ? c.start : -1
  }

  /**
   * 和 lateJoinTail() 一样的字节，但**没有关键帧就返回 null**，不退化到普通 Cluster。
   *
   * 中继自产 bootstrap 时必须用这个：尾段要从关键帧 Cluster 开始，
   * 否则迟到观众虽然拿到了连续字节，解码器却要一直等下一个关键帧（黑屏）。
   */
  keyframeTail() {
    const start = this.lastKeyframeClusterStart()
    if (start < 0) return null
    const index = start - this.base
    if (index < 0 || index >= this.buf.length) return null
    return Buffer.from(this.buf.subarray(index))
  }

  /**
   * 给迟到加入的观众准备的连续字节：从「最近的含关键帧的 Cluster」开始
   * 到当前已收到的字节末尾。开头一定是一个 Cluster ID。
   */
  lateJoinTail() {
    let start = this.lastKeyframeClusterStart()
    if (start < 0) start = this.lastClusterStart()
    if (start < 0) return null
    const index = start - this.base
    if (index < 0 || index >= this.buf.length) return null
    return Buffer.from(this.buf.subarray(index))
  }
}

module.exports = { WebMFramer, readId, readSize }
