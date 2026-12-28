'use strict';
//
// 主进程：容器无关的直播分帧器
//
// 背景
// ----
// 广播链路现在有两种容器：
//   - WebM/VP9（旧的摄像头链路）：src/main/webm.js 的 WebMFramer
//   - MP4/H.264（新的轮播链路）：src/main/mp4-framer.js 的 Mp4Framer
//
// 上层（WebSocket 房间的迟到观众补发、P2P 中继的自产 bootstrap）只关心
// 三件事：初始化段、从关键帧开始的尾段、以及「这段流是不是我能处理的」。
// 这些在两种容器里语义相同，但**字节格式完全不同**，所以上层不能写死
// WebM 的魔数校验 —— 之前 p2p.js 里写死的 `EBML_MAGIC` / `CLUSTER_MAGIC`
// 检查会让 MP4 流直接被判成「不是 WebM」而关掉中继 framer。
//
// 这里按**魔数自动判别容器**，对外暴露统一的接口：
//
//   push(chunk)          喂进一块录制分片
//   initSegment          初始化段（WebM: EBML 头 + Segment 头；MP4: ftyp + moov）
//   keyframeTail()       从关键帧开始的尾段（没有就 null）
//   lateJoinTail()       最近的尾段（不要求关键帧）
//   takeSegments()       已切好的媒体段（只有 MP4 有；WebM 走原来的整段转发）
//   bootstrap()          { init, tail } 或 null —— 容器感知的合法性校验
//
// 不动 src/main/webm.js —— 那是 WebM 那条路的实现，由并行分支维护。
//

const { WebMFramer } = require('./webm')
const { Mp4Framer } = require('./mp4-framer')

/** WebM 的 EBML 头魔数 */
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
/** WebM 的 Cluster 魔数 */
const CLUSTER_MAGIC = Buffer.from([0x1f, 0x43, 0xb6, 0x75])

/**
 * 判断一段字节是哪种容器。
 * @param {Buffer} buf
 * @returns {string} 'webm' | 'mp4' | ''（还认不出来）
 */
function detectContainer(buf) {
  if (!buf || buf.length < 4) return ''
  if (buf.readUInt32BE(0) === EBML_MAGIC.readUInt32BE(0)) return 'webm'
  if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return 'mp4'
  return ''
}

class ContainerFramer {
  constructor() {
    /** @type {string} '' | 'webm' | 'mp4' */
    this.kind = ''
    /** @type {WebMFramer|Mp4Framer|null} */
    this.impl = null
    /** 头还没攒够时的缓冲 */
    this._head = Buffer.alloc(0)
  }

  /**
   * 喂进一块录制分片。
   * @param {Buffer} chunk
   */
  push(chunk) {
    if (!chunk || chunk.length === 0) return
    if (this.impl) {
      this.impl.push(chunk)
      return
    }
    // 还没认出容器：先攒头
    this._head = Buffer.concat([this._head, chunk])
    const kind = detectContainer(this._head)
    if (!kind) {
      // 头还不够（< 8 字节）就继续攒；攒到 8 字节还认不出来 → 放弃
      if (this._head.length >= 8) {
        this._head = Buffer.alloc(0)
        this.kind = 'unknown'
      }
      return
    }
    this.kind = kind
    this.impl = kind === 'mp4' ? new Mp4Framer() : new WebMFramer()
    const head = this._head
    this._head = Buffer.alloc(0)
    this.impl.push(head)
  }

  /** @returns {Buffer|null} */
  get initSegment() {
    if (!this.impl) return null
    return this.impl.initSegment
  }

  /** @returns {Buffer|null} */
  keyframeTail() {
    if (!this.impl || typeof this.impl.keyframeTail !== 'function') return null
    return this.impl.keyframeTail()
  }

  /** @returns {Buffer|null} */
  lateJoinTail() {
    if (!this.impl || typeof this.impl.lateJoinTail !== 'function') return null
    return this.impl.lateJoinTail()
  }

  /**
   * 迟到观众补发用的尾段。
   *
   * WebM 保持原样（lateJoinTail：没有关键帧时退化到普通 Cluster），
   * MP4 用 keyframeTail：fragment 的第一个 sample 必须是同步 sample，
   * 否则观众会看到一段花屏（而不是等下一个关键帧）。
   * @returns {Buffer|null}
   */
  joinTail() {
    if (this.kind === 'mp4') return this.keyframeTail()
    return this.lateJoinTail()
  }

  /** @returns {Array<{bytes:Buffer,keyframe:boolean}>} */
  takeSegments() {
    if (!this.impl || typeof this.impl.takeSegments !== 'function') return []
    return this.impl.takeSegments()
  }

  /**
   * 诊断用的分段统计（不消费队列）。
   *
   * WebM 的分段单位是 Cluster，MP4 的分段单位是 fragment（moof+mdat），
   * 两者的关键帧判定方式不同，但「段数 / 关键帧段数」这两个口径是一样的。
   * @returns {{kind:string, segments:number, keyframes:number}}
   */
  stats() {
    const impl = this.impl
    const segs =
      impl && Array.isArray(impl.clusters)
        ? impl.clusters
        : impl && Array.isArray(impl.segments)
          ? impl.segments
          : []
    return {
      kind: this.kind,
      segments: segs.length,
      keyframes: segs.filter((s) => s && s.keyframe).length
    }
  }

  /**
   * 自产 bootstrap 用的「初始化段 + 尾段」。
   *
   * 合法性校验按容器走：
   *   - WebM：初始化段以 EBML 头开头，尾段以 Cluster 头开头
   *   - MP4 ：初始化段以 ftyp 开头，尾段以 moof 开头
   * 校验不过就返回 null —— 与原来的 WebM 行为一致（宁可不给，也不给一段
   * 接不上的流）。
   *
   * @returns {{init:Buffer,tail:Buffer}|null}
   */
  bootstrap() {
    if (!this.impl) return null
    const init = this.initSegment
    const tail = this.keyframeTail()
    if (!init || !tail) return null
    if (this.kind === 'mp4') {
      if (init.length < 8 || init.toString('latin1', 4, 8) !== 'ftyp') return null
      if (tail.length < 8 || tail.toString('latin1', 4, 8) !== 'moof') return null
    } else {
      if (init.length < 4 || !init.subarray(0, 4).equals(EBML_MAGIC)) return null
      if (tail.length < 4 || !tail.subarray(0, 4).equals(CLUSTER_MAGIC)) return null
    }
    return { init, tail }
  }
}

module.exports = { ContainerFramer, detectContainer, EBML_MAGIC, CLUSTER_MAGIC }
