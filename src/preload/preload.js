/**
 * Electron preload 脚本。
 *
 * 约束（Electron 20+ / 45）：
 *  - 必须保持 CommonJS；
 *  - 不得 require 渲染层依赖（2022 版本里 require('vue') 会直接让 preload 失败）；
 *  - 这里只暴露 electron 提供的 API。
 *
 * 说明：webPreferences.sandbox = false，因此这里可以读到 process.argv，
 * 用 additionalArguments 把服务配置传进来，避免渲染层硬编码。
 *
 * P2P 直播相关：渲染层不直接碰 hyperswarm，全部经主进程 P2PHub 中转：
 *   发送：p2pPublish(roomId, ArrayBuffer) -> ipcRenderer.invoke('p2p:publish')
 *   接收：p2pOnMedia(cb) 注册回调，主进程用 'P2P_MEDIA' 事件推过来
 */
const { contextBridge, ipcRenderer } = require('electron')

function readArg(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : fallback
}

const wsHost = readArg('--hecate-ws-host=', '127.0.0.1')
const wsPort = Number.parseInt(readArg('--hecate-ws-port=', '7777'), 10)
const p2pEnabled = readArg('--hecate-p2p=', '1') === '1'
const autoRoomId = readArg('--hecate-room-id=', '')
const autoJoinRoomId = readArg('--hecate-join-room-id=', '')
const autoBroadcast = readArg('--hecate-auto-broadcast=', '0') === '1'

/** 已注册的媒体回调（渲染层可以注册多个，按 roomId 自行过滤） */
const mediaListeners = new Set()
/** 已注册的「流重置」回调（bootstrap 兜底包到达时，渲染层要重建 MediaSource） */
const resetListeners = new Set()

ipcRenderer.on('P2P_MEDIA', (_event, payload) => {
  if (!payload || !payload.data) return
  const raw = payload.data
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  // 复制成独立 ArrayBuffer，避免把整个底层 Buffer 的内存带过去
  const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
  for (const cb of mediaListeners) {
    try {
      cb({ roomId: payload.roomId, data: ab })
    } catch (err) {
      console.warn('p2p media listener failed', err)
    }
  }
})

ipcRenderer.on('P2P_RESET', (_event, payload) => {
  for (const cb of resetListeners) {
    try {
      cb({ roomId: payload && payload.roomId })
    } catch (err) {
      console.warn('p2p reset listener failed', err)
    }
  }
})

contextBridge.exposeInMainWorld('main', {
  /** 走主进程 IPC 广播一路（保留接口） */
  broadcastVideo: (event, data) => ipcRenderer.invoke('broadcastVideo', event, data),
  /** WebSocket 服务地址 */
  wsHost,
  wsPort,
  /** P2P 直播是否可用 */
  p2pEnabled,
  /** 自动化钩子：固定房间号 / 自动加入 / 自动开播 */
  autoRoomId,
  autoJoinRoomId,
  autoBroadcast,
  /** 加入 P2P 房间（订阅 + 允许被同 topic 的 peer 找到） */
  p2pJoin: (roomId) => ipcRenderer.invoke('p2p:join', { roomId }),
  /** 离开 P2P 房间 */
  p2pLeave: (roomId) => ipcRenderer.invoke('p2p:leave', { roomId }),
  /** 广播一个媒体分片到同房间的所有 peer */
  p2pPublish: (roomId, data) => ipcRenderer.invoke('p2p:publish', { roomId, data }),
  /** 房间诊断信息（NAT 地址、peer 数、framer 状态等） */
  p2pDiagnostics: (roomId) => ipcRenderer.invoke('p2p:diagnostics', { roomId }),
  /** 当前使用的 bootstrap（公网/自建）及其 IP，供界面显示 */
  p2pBootstrapInfo: () => ipcRenderer.invoke('p2p:bootstrapInfo'),
  /** 注册远端媒体回调；返回后可用 p2pOffMedia 取消全部 */
  p2pOnMedia: (cb) => {
    mediaListeners.add(cb)
    return true
  },
  /** 取消所有媒体回调 */
  p2pOffMedia: () => {
    mediaListeners.clear()
    return true
  },
  /** 注册「流重置」回调：bootstrap 兜底包到达时，渲染层需要重建 MediaSource */
  p2pOnReset: (cb) => {
    resetListeners.add(cb)
    return true
  },
  /** 取消所有「流重置」回调 */
  p2pOffReset: () => {
    resetListeners.clear()
    return true
  },
})

ipcRenderer.on('BROADCAST_DATA', async (event, data) => {
  console.log('BROADCAST_DATA', data && data.seq)
})
