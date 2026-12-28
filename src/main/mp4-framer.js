'use strict';
//
// 主进程：fMP4（分片 MP4）分帧器
//
// 为什么需要它
// ------------
// 广播链路从 WebM/VP9 切到 MP4/H.264 之后，MediaRecorder 产出的就是 fMP4：
// `ftyp, moov, moof, mdat, moof, mdat, ...`。但 MediaRecorder 的**分片边界
// 不落在 moof 边界上**：
//
//   - Windows / Chromium 156 与 159：第 1 片只有 36 B（只有 ftyp），
//     第 2 片才是 moov（1216 B）。也就是「初始化段」横跨两片。
//   - macOS / Chrome 150：第 1 片是 ftyp+moov（1233 B），之后每片是 moof+mdat。
//
// 观众端的 SourceBuffer 用 `mode = "sequence"`：第一个 append 必须是**初始化段**
// （ftyp + moov），否则解析器拿不到轨道信息，直接报
// `Initialization segment misses expected aac track` 之类。
//
// 所以这里按**盒子边界**重新分帧：
//   - init 段 = ftyp + moov（等 moov 完整到齐才给得出）；
//   - media 段 = 一个 moof 加上它后面那个 mdat（按 moof 边界切，观众那边
//     每次 append 拿到的都是一个完整 fragment）。
//
// 与 WebMFramer 的接口保持一致（push / initSegment / keyframeTail /
// lateJoinTail），这样上层的房间逻辑可以按容器类型统一调用。
//
// 不动 src/main/webm.js —— 那是 WebM 那条路的实现，由并行分支维护。
//

/** ftyp 盒子的类型名 */
const FTYP = 'ftyp'
/** moov 盒子的类型名（真正的初始化段在这里） */
const MOOV = 'moov'
/** moof 盒子的类型名（一个 fragment 的头） */
const MOOF = 'moof'
/** mdat 盒子的类型名（fragment 的数据） */
const MDAT = 'mdat'
/** 文件末尾的索引盒，直播流里没有意义，忽略 */
const MFRA = 'mfra'

/**
 * tfhd 的 flags 里的 sample_is_non_sync_sample 位。
 * 置上表示这个 traf 里的 sample 全都不是关键帧。
 */
const TFHD_SAMPLE_IS_NON_SYNC = 0x00010000

/**
 * sample_flags 里的 is_non_sync_sample 位（与 tfhd 的是同一位）。
 */
const SAMPLE_FLAG_IS_NON_SYNC = 0x00010000

/**
 * 在一个盒子里按类型找子盒子。
 * @param {Buffer} buf
 * @param {number} start 内容起点
 * @param {number} end 内容终点
 * @param {string} type
 * @returns {Array<{start:number,end:number}>} 内容区间（不含盒头）
 */
function findChildren(buf, start, end, type) {
  const out = []
  let off = start
  while (off + 8 <= end) {
    const head = readBoxHeader(buf, off)
    if (!head) break
    if (head.type === type) {
      out.push({ start: off + head.hdr, end: off + head.size })
    }
    off += head.size
  }
  return out
}

/**
 * 从 moov 里解析「轨道 ID → 处理器类型（vide / soun）」。
 *
 * 不解析就没法知道哪个 traf 是视频轨 —— Chromium 的 MediaRecorder 每个
 * fragment 里会放两条 traf（视频 + 音频），关键帧只看视频那条。
 * @param {Buffer} moov 完整的 moov 盒
 * @returns {Map<number,string>}
 */
function parseTrackHandlers(moov) {
  const map = new Map()
  const head = readBoxHeader(moov, 0)
  const contentStart = head ? head.hdr : 8
  for (const trak of findChildren(moov, contentStart, moov.length, 'trak')) {
    // tkhd → track_ID
    let trackId = null
    for (const tkhd of findChildren(moov, trak.start, trak.end, 'tkhd')) {
      const version = moov[tkhd.start]
      const idOff = version === 1 ? 20 : 12
      if (tkhd.start + idOff + 4 <= tkhd.end) {
        trackId = moov.readUInt32BE(tkhd.start + idOff)
      }
      break
    }
    if (trackId === null) continue
    // mdia → hdlr → handler_type
    for (const mdia of findChildren(moov, trak.start, trak.end, 'mdia')) {
      for (const hdlr of findChildren(moov, mdia.start, mdia.end, 'hdlr')) {
        // version(1) flags(3) pre_defined(4) handler_type(4)
        if (hdlr.start + 8 + 4 <= hdlr.end) {
          map.set(trackId, moov.toString('latin1', hdlr.start + 8, hdlr.start + 12))
        }
        break
      }
      break
    }
  }
  return map
}

/**
 * 读 tfhd 的 track_ID 与 default_sample_flags。
 * @returns {{trackId:number, defaultFlags:number|null}|null}
 */
function readTfhd(traf) {
  for (const tfhd of findChildren(traf.buf, traf.start, traf.end, 'tfhd')) {
    const buf = traf.buf
    const version = buf[tfhd.start]
    const flags = buf.readUIntBE(tfhd.start + 1, 3)
    let off = tfhd.start + 4
    if (off + 4 > tfhd.end) return null
    const trackId = buf.readUInt32BE(off)
    off += 4
    if (flags & 0x000001) off += 8 // base_data_offset
    if (flags & 0x000002) off += 4 // sample_description_index
    if (flags & 0x000008) off += 4 // default_sample_duration
    if (flags & 0x000010) off += 4 // default_sample_size
    let defaultFlags = null
    if (flags & 0x000020) {
      if (off + 4 <= tfhd.end) defaultFlags = buf.readUInt32BE(off)
    }
    return { trackId, defaultFlags, version }
  }
  return null
}

/**
 * 读 trun 的 first_sample_flags（没有就是 null）。
 * @returns {{firstFlags:number|null, samples:number}|null}
 */
function readTrun(traf) {
  for (const trun of findChildren(traf.buf, traf.start, traf.end, 'trun')) {
    const buf = traf.buf
    const flags = buf.readUIntBE(trun.start + 1, 3)
    if (trun.start + 8 > trun.end) return null
    const samples = buf.readUInt32BE(trun.start + 4)
    let firstFlags = null
    if (flags & 0x000004) {
      if (trun.start + 12 <= trun.end) firstFlags = buf.readUInt32BE(trun.start + 8)
    }
    return { firstFlags, samples }
  }
  return null
}

/**
 * 读一个顶层盒子的头。
 * @param {Buffer} buf
 * @param {number} off
 * @returns {{type:string,size:number,hdr:number}|null} null = 头还不完整
 */
function readBoxHeader(buf, off) {
  if (off + 8 > buf.length) return null
  const size = buf.readUInt32BE(off)
  const type = buf.toString('latin1', off + 4, off + 8)
  let hdr = 8
  let total = size
  if (size === 1) {
    // 64 位长度
    if (off + 16 > buf.length) return null
    const big = buf.readBigUInt64BE(off + 8)
    total = Number(big)
    hdr = 16
  } else if (size === 0) {
    // 长度到文件末尾
    total = buf.length - off
  }
  if (total < hdr) return null
  return { type, size: total, hdr }
}

/**
 * 判断一个 fragment 的第一个视频 sample 是不是关键帧。
 *
 * 依据（ISO/IEC 14496-12）：
 *   - 视频轨的 traf → trun 的 first_sample_flags，或 tfhd 的 default_sample_flags，
 *     里面的 is_non_sync_sample 位（0x00010000）没置上就说明是同步 sample。
 *   - 判不出来就按「不是关键帧」处理（保守：宁可不给尾段，也不给观众一段花屏）。
 *
 * 需要 moov 里的「轨道 ID → 处理器类型」映射才能认出哪条 traf 是视频轨
 * （Chromium 每个 fragment 里有 vide + soun 两条 traf）。
 */
function detectKeyframe(moof, trackHandlers) {
  const head = readBoxHeader(moof, 0)
  const contentStart = head ? head.hdr : 8
  const trafList = findChildren(moof, contentStart, moof.length, 'traf')
  for (const traf of trafList) {
    const holder = { buf: moof, start: traf.start, end: traf.end }
    const tfhd = readTfhd(holder)
    if (!tfhd) continue
    const handler = trackHandlers.get(tfhd.trackId)
    if (handler !== 'vide') continue

    const trun = readTrun(holder)
    let flags = null
    if (trun && trun.firstFlags !== null) flags = trun.firstFlags
    else if (tfhd.defaultFlags !== null) flags = tfhd.defaultFlags
    if (flags === null) return false
    return (flags & SAMPLE_FLAG_IS_NON_SYNC) === 0
  }
  return false
}

class Mp4Framer {
  constructor() {
    /** @type {Buffer} 还没解析完的字节 */
    this.buf = Buffer.alloc(0)
    /** 已经拿到的绝对字节偏移（用于 base 对齐，和 WebMFramer 同一套语义） */
    this.base = 0
    /** @type {Buffer|null} ftyp 盒子 */
    this._ftyp = null
    /** @type {Buffer|null} moov 盒子 */
    this._moov = null
    /** @type {Array<{bytes:Buffer,keyframe:boolean}>} 已切好的 media 段 */
    this.segments = []
    /** @type {Array<{type:string,start:number,end:number}>} 顶层盒子清单 */
    this.boxes = []
    this.warnings = []
    /** 正在攒的 media 段（moof + 后续 mdat） */
    this._current = null
    /** 轨道 ID → 处理器类型（vide / soun），moov 到齐后才有 */
    this._trackHandlers = new Map()
  }

  /**
   * 吃进一块录制分片。
   * @param {Buffer} chunk
   */
  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    this.parse()
  }

  /**
   * 解析缓冲区里的顶层盒子。
   *
   * 只在盒子**完整到齐**时才切走；不完整的部分留在缓冲区等下一片。
   */
  parse() {
    for (;;) {
      const head = readBoxHeader(this.buf, 0)
      if (!head) return
      if (this.buf.length < head.size) return // 这个盒子还没收全

      const box = this.buf.subarray(0, head.size)
      const start = this.base
      const end = this.base + head.size
      this.boxes.push({ type: head.type, start, end })

      if (head.type === FTYP || head.type === MOOV) {
        // 初始化段的组成部分（ftyp 与 moov 分开存，最后按 ftyp+moov 的固定顺序拼）
        if (head.type === FTYP) this._ftyp = Buffer.from(box)
        else if (head.type === MOOV) {
          this._moov = Buffer.from(box)
          // moov 到齐 → 才能把「轨道 ID → 处理器类型」映射出来，
          // 之后才能认出每个 fragment 里哪条 traf 是视频轨
          try {
            this._trackHandlers = parseTrackHandlers(box)
          } catch (err) {
            this.warnings.push('moov parse failed: ' + (err && err.message))
          }
        }
      } else if (head.type === MOOF) {
        // 一个 fragment 的头：开一个新的 media 段
        this._current = { bytes: Buffer.from(box), keyframe: detectKeyframe(box, this._trackHandlers) }
      } else if (head.type === MDAT) {
        if (this._current) {
          this._current.bytes = Buffer.concat([this._current.bytes, box])
          // moof + mdat 齐了 → 这一段可以发出去
          this.segments.push(this._current)
          this._current = null
          // 只留最近几个段：补发只需要「最近的关键帧段 + 最近的段」，
          // 留着全部会一直涨内存（直播是长跑）。
          if (this.segments.length > 8) this.segments.splice(0, this.segments.length - 8)
        } else {
          // 没有 moof 的 mdat（不应该出现）：忽略，别让它污染下一段
          this.warnings.push('mdat without moof, dropped')
        }
      } else if (head.type === MFRA) {
        // 文件末尾索引：直播流里没有意义
      } else {
        // free / sidx / styp 之类：跟着当前段走（少见）
        if (this._current) this._current.bytes = Buffer.concat([this._current.bytes, box])
      }

      this.buf = this.buf.subarray(head.size)
      this.base = end
    }
  }

  /**
   * 初始化段（ftyp + moov）。moov 还没到齐时返回 null。
   * @returns {Buffer|null}
   */
  get initSegment() {
    if (!this._ftyp || !this._moov) return null
    return Buffer.concat([this._ftyp, this._moov])
  }

  /**
   * 取走已经切好的 media 段（moof + mdat）。
   * @returns {Array<{bytes:Buffer,keyframe:boolean}>}
   */
  takeSegments() {
    const out = this.segments
    this.segments = []
    return out
  }

  /**
   * 最近一个**从关键帧开始**的连续字节段。
   *
   * 返回的是「最后一个关键帧 fragment + 它后面的所有 fragment」拼起来的连续字节，
   * 而不是只给那一个关键帧 fragment —— 只给一个 fragment 的话，
   * 观众拿到的是「初始化段 + 一个 fragment」，紧接着来的直播分片在时间轴上
   * 和它对不上（MSE 里会留下一段空洞），观众会看到卡住/花屏。
   *
   * 没有关键帧就返回 null —— 与 WebMFramer.keyframeTail() 同样的语义：
   * 宁可不给，也不要给一段从中间开始的流（观众会一直黑屏）。
   * @returns {Buffer|null}
   */
  keyframeTail() {
    let start = -1
    for (let i = this.segments.length - 1; i >= 0; i--) {
      if (this.segments[i].keyframe) {
        start = i
        break
      }
    }
    if (start < 0) return null
    if (start === this.segments.length - 1) return this.segments[start].bytes
    const parts = []
    for (let i = start; i < this.segments.length; i++) parts.push(this.segments[i].bytes)
    return Buffer.concat(parts)
  }

  /**
   * 最近一个 media 段（不要求关键帧）。
   * @returns {Buffer|null}
   */
  lateJoinTail() {
    if (!this.segments.length) return null
    return this.segments[this.segments.length - 1].bytes
  }
}

module.exports = { Mp4Framer, readBoxHeader, TFHD_SAMPLE_IS_NON_SYNC }
