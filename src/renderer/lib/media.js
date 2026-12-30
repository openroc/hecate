//
// 渲染层媒体工具
//

function _getSupportedMimeTypes() {
  const _codecTypes = [
    'video/webm',
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8.0',
    'video/webm;codecs=vp9.0',
    'video/webm;codecs=h264',
    'video/webm;codecs=avc1',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,vp9,opus',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=h264,vp9,opus',
    'video/x-matroska;codecs=avc1',
    'audio/webm',
    'audio/webm;codecs=opus',
  ]
  return _codecTypes.filter((mimeType) => {
    return MediaRecorder.isTypeSupported(mimeType)
  })
}

/**
 * get media devices by given type
 *
 * @param {string} type videoinput, audioinput, audiooutput
 */
async function _getMediaDevicesByType(type) {
  var rc = []
  if (!navigator.mediaDevices?.enumerateDevices) {
    console.error('enumerateDevices() not supported.')
    return rc
  }

  const devs = await navigator.mediaDevices.enumerateDevices()

  if (type === 'all') {
    rc = devs
  } else {
    for (var dev of devs) {
      if (dev.kind === type) rc.push(dev)
    }
  }

  return rc
}

/**
 * get user media stream
 *
 * @param {object} constraints
 */
async function _getUserMediaStream(constraints) {
  let stream
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints)
  } catch (e) {
    stream = null
    console.error('getUserMedia error:', e)
  }
  return stream
}

/**
 * 取流，**不吞错误**。
 *
 * 为什么单独有一个版本：选摄像头要区分失败原因——
 *  - OverconstrainedError / NotFoundError：用户选的设备没了（拔了 / ID 失效）→ 可以退回系统默认
 *  - NotAllowedError：系统层面禁用了摄像头 → 退回默认也没用，得提示用户去改系统设置
 * `_getUserMediaStream` 把错误吃掉了，只剩一个 null，区分不了。
 *
 * @param {object} constraints
 * @returns {Promise<{stream:MediaStream|null, error:Error|null}>}
 */
async function _tryGetUserMediaStream(constraints) {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints)
    return { stream, error: null }
  } catch (e) {
    return { stream: null, error: e }
  }
}

/**
 * 列出摄像头（videoinput）。
 *
 * 注意两点：
 *  1. videoinput **没有** 'default' / 'communications' 这类伪 deviceId
 *     （那两个只有 audioinput / audiooutput 才有），别照抄音频的过滤逻辑。
 *  2. label 在权限授予前是空串，这里原样返回，由 UI 决定怎么显示。
 *
 * @returns {Promise<Array<{deviceId:string, label:string}>>}
 */
async function _listVideoInputs() {
  const out = []
  try {
    const devs = await _getMediaDevicesByType('videoinput')
    for (const dev of devs) {
      if (!dev || !dev.deviceId) continue
      out.push({ deviceId: dev.deviceId, label: dev.label || '' })
    }
  } catch (e) {
    console.error('enumerate videoinput failed:', e)
  }
  return out
}

/**
 * 拿到带 label 的摄像头列表。
 *
 * Chromium 只有在摄像头权限已授予后才给 label，否则 label 是空串
 * （设备本身还是能枚举到，只是认不出是哪个）。
 * 所以：先枚举，若所有 label 都为空，就开一个**短命**的流拿授权，
 * 随即停掉轨道，再枚举一次。
 *
 * 注意：这个函数会真的点亮摄像头指示灯，所以只在需要展示 label 时才调
 * （例如用户点开设备下拉框），不要在页面加载时无条件调用。
 *
 * @returns {Promise<Array<{deviceId:string, label:string}>>}
 */
async function _probeVideoInputs() {
  let list = await _listVideoInputs()
  if (list.length === 0) return list
  if (list.some((d) => d.label)) return list

  // 权限还没拿到：开一个短命流去换授权
  const { stream } = await _tryGetUserMediaStream({ video: true })
  if (stream) {
    stream.getTracks().forEach((t) => {
      try { t.stop() } catch (e) { /* ignore */ }
    })
  }
  list = await _listVideoInputs()
  return list
}

/**
 * 列出音频输出设备（audiooutput）。
 *
 * 和摄像头不一样：Chromium 对 audiooutput **不要求权限**，
 * label（设备名）直接就能枚举到（实测 Electron 45.8.2 / Chromium 156：
 * 13 个输出设备，label 全部非空），所以可以无条件调用。
 *
 * 列表里含 'default' / 'communications' 这类伪 deviceId ——
 * 那是系统默认输出和「通信设备」两个入口，不是真实硬件，但对用户有意义，
 * 所以原样保留。
 *
 * @returns {Promise<Array<{deviceId:string, label:string}>>}
 */
async function _listAudioOutputs() {
  const out = []
  try {
    const devs = await _getMediaDevicesByType('audiooutput')
    for (const dev of devs) {
      if (!dev || !dev.deviceId) continue
      out.push({ deviceId: dev.deviceId, label: dev.label || dev.deviceId })
    }
  } catch (e) {
    console.error('enumerate audiooutput failed:', e)
  }
  return out
}

/**
 * 组装视频采集约束。
 *
 * @param {string} deviceId 摄像头 deviceId；空串 = 不指定，由系统挑默认设备
 * @returns {object} MediaTrackConstraints
 */
function _buildVideoConstraint(deviceId) {
  const video = { width: 600, height: 300 }
  if (deviceId) {
    // exact：必须精确匹配这台设备。匹配不上会抛 OverconstrainedError，
    // 由调用方决定要不要退回默认设备。
    video.deviceId = { exact: deviceId }
  }
  return video
}

/**
 * 录制端与播放端必须使用同一个 MIME 串，否则 SourceBuffer 解不出音轨。
 * 候选顺序固定，保证主控端与观众端算出同一个结果。
 *
 * MP4/H.264 排在最前：实测（docs/playlist-broadcast.zh-CN.md §13）
 *   - WebM/VP9 在 Chromium 156 与独立 Chrome 159 上，**录制器冷启动那一轮必然卡死**
 *     （产物里视频轨开头有大空档且横跨 cluster 边界，判据 38 样本零反例）；
 *   - MP4/H.264 走硬件编码（负载从 renderer 搬到 gpu-process），
 *     Windows 上 18 轮全部正常播放，产物是 moov 在头的分片 MP4（fMP4）。
 *
 * 注意：macOS 的 Chrome 把 **Opus** 写进 MP4（Windows 写 AAC），
 * 所以这一行在 macOS 上与实际产物对不上 —— 那是信令层的问题（要把主播
 * 实际用的 mime 告诉观众端），已记在文档 §10。
 */
const BROADCAST_MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42001f,mp4a.40.2',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
]

function _recorderSupports(mimeType) {
  return typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mimeType)
}

function _sourceSupports(mimeType) {
  return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mimeType)
}

/**
 * 选一个 MediaRecorder 与 MediaSource 都支持的 WebM MIME。
 * @returns {string}
 */
function _pickBroadcastMimeType() {
  for (const mimeType of BROADCAST_MIME_CANDIDATES) {
    if (_recorderSupports(mimeType) && _sourceSupports(mimeType)) return mimeType
  }
  // 退一步：只要 MediaRecorder 支持就行，播放端再降级
  for (const mimeType of BROADCAST_MIME_CANDIDATES) {
    if (_recorderSupports(mimeType)) return mimeType
  }
  return 'video/webm'
}

/**
 * 解析 WebSocket 服务地址。
 * 优先用 preload 注入的主进程配置，其次用当前页面 host，最后回落到 127.0.0.1。
 */
function _resolveWsHost() {
  const fromPreload = typeof window !== 'undefined' ? window.main && window.main.wsHost : null
  if (fromPreload) return fromPreload
  if (typeof location !== 'undefined' && location.hostname) return location.hostname
  return '127.0.0.1'
}

function _resolveWsPort() {
  const fromPreload = typeof window !== 'undefined' ? window.main && window.main.wsPort : null
  const port = Number.parseInt(fromPreload, 10)
  return Number.isFinite(port) && port > 0 ? port : 7777
}

/**
 * 组装 WebSocket 地址：ws://host:port/<uid>/<roomId>/
 */
function _buildWsUri(uid, roomId) {
  const host = _resolveWsHost()
  const port = _resolveWsPort()
  return `ws://${host}:${port}/${uid}/${roomId}/`
}

export {
  _getSupportedMimeTypes as getSupportedMimeTypes,
  _getMediaDevicesByType as getMediaDevicesByType,
  _getUserMediaStream as getUserMediaStream,
  _tryGetUserMediaStream as tryGetUserMediaStream,
  _listVideoInputs as listVideoInputs,
  _probeVideoInputs as probeVideoInputs,
  _listAudioOutputs as listAudioOutputs,
  _buildVideoConstraint as buildVideoConstraint,
  _pickBroadcastMimeType as pickBroadcastMimeType,
  _buildWsUri as buildWsUri,
}
