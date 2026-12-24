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
 * 录制端与播放端必须使用同一个 MIME 串，否则 SourceBuffer 解不出音轨。
 * 候选顺序固定，保证主控端与观众端算出同一个结果。
 */
const BROADCAST_MIME_CANDIDATES = [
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
  _pickBroadcastMimeType as pickBroadcastMimeType,
  _buildWsUri as buildWsUri,
}
