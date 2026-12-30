//
// peer 带宽统计：把主进程给的**累计字节**变成「最近若干秒的速率」。
//
// 为什么差分放在渲染层：
//  - 主进程只负责「数了多少字节」（P2P 的每条 hyperswarm 连接 / WS 的每个客户端），
//    它不知道界面显示的是哪个时间窗；
//  - 时间基准只有一处（渲染层的采样时间戳），避免两边各算一套口径对不上。
//
// 口径与出/收流码率保持一致：
//  - 窗口 = 最近 6 秒；
//  - **排除最老的一片**（那片跨在窗口边界上，算进来会把速率压低）；
//  - 窗口跨度不足 1.5 秒 => 不给数（宁可不显示，也不给一个假的）。
//

export const PEER_RATE_WINDOW_MS = 6000
export const PEER_RATE_MIN_SPAN_MS = 1500

/**
 * 由累计字节样本算速率。
 *
 * @param {Array<{t:number, bytesIn:number, bytesOut:number}>} samples 按时间升序
 * @param {number} [windowMs] 统计窗口（毫秒）
 * @returns {{inBps:number|null, outBps:number|null}} 没有足够样本时为 null
 */
export function computePeerRates(samples, windowMs = PEER_RATE_WINDOW_MS) {
  if (!Array.isArray(samples) || samples.length < 2) return { inBps: null, outBps: null }
  const last = samples[samples.length - 1]
  const cutoff = last.t - windowMs
  // 落在窗口内的第一片
  let idx = samples.findIndex((s) => s.t >= cutoff)
  if (idx < 0) idx = 0
  // 排除最老的一片
  const startIdx = idx + 1 < samples.length ? idx + 1 : idx
  const first = samples[startIdx]
  const span = last.t - first.t
  if (span < PEER_RATE_MIN_SPAN_MS) return { inBps: null, outBps: null }
  const secs = span / 1000
  // 单位是 bit/s（跟码率 chip 的口径一致，格式化函数直接复用）
  return {
    inBps: Math.max(0, ((last.bytesIn - first.bytesIn) * 8) / secs),
    outBps: Math.max(0, ((last.bytesOut - first.bytesOut) * 8) / secs),
  }
}

/**
 * 把一次采样并进某个 peer 的历史里（顺手把窗口外的旧片剪掉）。
 *
 * @param {Object<string, Array>} history 以 peer 标识为键的历史表
 * @param {string} key peer 标识
 * @param {{t:number, bytesIn:number, bytesOut:number}} sample
 * @param {number} [keepMs] 历史保留时长（毫秒）
 */
export function pushPeerSample(history, key, sample, keepMs = 20000) {
  if (!history || !key) return history
  const list = history[key] || []
  list.push({
    t: sample.t,
    bytesIn: Number(sample.bytesIn) || 0,
    bytesOut: Number(sample.bytesOut) || 0,
  })
  const cutoff = sample.t - keepMs
  while (list.length > 2 && list[0].t < cutoff) list.shift()
  history[key] = list
  return history
}

/**
 * 累计字节数可能因为对端重连而归零（新的连接 = 新的计数器）。
 * 这种情况下速率算出来会变成负数 -> 视为「重新开始」，不给数。
 */
export function isCounterReset(prev, next) {
  if (!prev) return false
  return next.bytesIn < prev.bytesIn || next.bytesOut < prev.bytesOut
}
