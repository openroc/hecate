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
 *
 * 弹幕（观众端聊天）同样走主进程：
 *   发送：p2pSendChat(roomId, nickname, text) -> ipcRenderer.invoke('p2p:chat')
 *   接收：p2pOnChat(cb) 注册回调，主进程用 'P2P_CHAT' 事件推过来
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

/**
 * 已注册的媒体回调。
 * 用 Map 而不是 Set：注册时返回一个 id，组件卸载时按 id 精确注销。
 * 否则「切页面导致组件重建」会留下僵尸回调（旧组件继续收数据、内存泄漏）。
 */
const mediaListeners = new Map()
/** 已注册的「流重置」回调（bootstrap 兜底包到达时，渲染层要重建 MediaSource） */
const resetListeners = new Map()
/** 已注册的弹幕回调（观众端聊天） */
const chatListeners = new Map()
/** 已注册的窗口状态回调（最大化 / 还原） */
const windowStateListeners = new Map()
let listenerSeq = 0

ipcRenderer.on('WINDOW_STATE', (_event, payload) => {
    for (const cb of windowStateListeners.values()) {
        try {
            cb({ isMaximized: !!(payload && payload.isMaximized) })
        } catch (err) {
            console.warn('window state listener failed', err)
        }
    }
})

ipcRenderer.on('P2P_MEDIA', (_event, payload) => {
  if (!payload || !payload.data) return
  const raw = payload.data
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  // 复制成独立 ArrayBuffer，避免把整个底层 Buffer 的内存带过去
  const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
  for (const cb of mediaListeners.values()) {
    try {
      cb({ roomId: payload.roomId, data: ab })
    } catch (err) {
      console.warn('p2p media listener failed', err)
    }
  }
})

ipcRenderer.on('P2P_RESET', (_event, payload) => {
  for (const cb of resetListeners.values()) {
    try {
      cb({ roomId: payload && payload.roomId })
    } catch (err) {
      console.warn('p2p reset listener failed', err)
    }
  }
})

ipcRenderer.on('P2P_CHAT', (_event, payload) => {
  if (!payload) return
  for (const cb of chatListeners.values()) {
    try {
      cb({
        roomId: payload.roomId,
        id: payload.id,
        nickname: payload.nickname || '',
        text: payload.text || '',
        sentAt: payload.sentAt || 0,
        originId: payload.originId || '',
      })
    } catch (err) {
      console.warn('p2p chat listener failed', err)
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
  /**
   * 房间里连着的节点 + 每个节点的累计收发字节（peer 面板用）。
   * 只给累计字节；速率由渲染层做差分。
   */
  peerStats: (roomId) => ipcRenderer.invoke('peer:stats', { roomId }),
  /** 当前使用的 bootstrap（公网/自建）及其 IP，供界面显示 */
  p2pBootstrapInfo: () => ipcRenderer.invoke('p2p:bootstrapInfo'),
  /** 读取设置（保存值 + 本次运行实际生效值） */
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  // ------------------------------------------------------------------
  // 本地视频轮播源（不开摄像头，轮播本地目录里的视频）
  // ------------------------------------------------------------------
  /** 弹出目录选择框；用户取消返回 { ok:false, cancelled:true } */
  mediaPickDirectory: () => ipcRenderer.invoke('media:pickDirectory'),
  /** 枚举目录下的视频文件，返回带不透明 id 的列表 */
  mediaListDirectory: (dir) => ipcRenderer.invoke('media:listDirectory', { dir }),
  /** 保存设置（保存后需重启应用才生效） */
  settingsSave: (settings) => ipcRenderer.invoke('settings:save', { settings }),
  /** 重启应用 */
  appRelaunch: () => ipcRenderer.invoke('app:relaunch'),
  /** 应用版本信息（About 页面用；版本号取自主进程 app.getVersion()） */
  appVersion: () => ipcRenderer.invoke('app:version'),
  /** 写剪贴板 */
  clipboardWrite: (text) => ipcRenderer.invoke('app:clipboardWrite', { text }),
  /**
   * 设置窗口底色（跟随界面主题：无边框窗口缩放时不露白底）。
   * @param {string} pref 用户选的偏好值：'light' | 'dark' | 'system'
   * @param {string} resolved 实际生效的值：'light' | 'dark'
   */
  setWindowBackground: (pref, resolved) => ipcRenderer.invoke('app:setBackground', { pref, resolved }),
  // ------------------------------------------------------------------
  // 窗口控制（无边框窗口：自绘最小化 / 最大化 / 关闭 + 自绘缩放边）
  // ------------------------------------------------------------------
  /** 最小化 */
  winMinimize: () => ipcRenderer.invoke('win:minimize'),
  /** 最大化 / 还原切换 */
  winToggleMaximize: () => ipcRenderer.invoke('win:toggle-maximize'),
  /** 关闭 */
  winClose: () => ipcRenderer.invoke('win:close'),
  /** 当前窗口状态（isMaximized） */
  winState: () => ipcRenderer.invoke('win:state'),
  /** 开始缩放：{ edge, x, y }（edge: n/s/e/w/ne/nw/se/sw，x/y 是屏幕坐标） */
  winResizeStart: (payload) => ipcRenderer.invoke('win:resize-start', payload),
  /** 缩放中：{ x, y } 屏幕坐标 */
  winResizeMove: (payload) => ipcRenderer.invoke('win:resize-move', payload),
  /** 结束缩放 */
  winResizeEnd: () => ipcRenderer.invoke('win:resize-end'),
  /** 注册窗口状态回调（最大化 / 还原）；返回 id，用 winOffState(id) 注销 */
  winOnState: (cb) => {
    const id = ++listenerSeq
    windowStateListeners.set(id, cb)
    return id
  },
  /** 取消窗口状态回调 */
  winOffState: (id) => {
    if (id === undefined || id === null) windowStateListeners.clear()
    else windowStateListeners.delete(id)
    return true
  },
  /** 注册远端媒体回调；返回一个 id，用 p2pOffMedia(id) 精确注销 */
  p2pOnMedia: (cb) => {
    const id = ++listenerSeq
    mediaListeners.set(id, cb)
    return id
  },
  /** 取消媒体回调：给 id 就只取消那一个，不给就全清 */
  p2pOffMedia: (id) => {
    if (id === undefined || id === null) mediaListeners.clear()
    else mediaListeners.delete(id)
    return true
  },
  /** 注册「流重置」回调：bootstrap 兜底包到达时，渲染层需要重建 MediaSource */
  p2pOnReset: (cb) => {
    const id = ++listenerSeq
    resetListeners.set(id, cb)
    return id
  },
  /** 取消「流重置」回调：给 id 就只取消那一个，不给就全清 */
  p2pOffReset: (id) => {
    if (id === undefined || id === null) resetListeners.clear()
    else resetListeners.delete(id)
    return true
  },
  // ------------------------------------------------------------------
  // 观众端弹幕（chat）
  // ------------------------------------------------------------------
  /**
   * 发一条弹幕。
   * 只走 P2P 链路：WS 回退链路的观众->服务器方向是死路，
   * 所以 WS 模式下这一条会返回不支持。
   */
  p2pSendChat: (roomId, nickname, text) =>
    ipcRenderer.invoke('p2p:chat', { roomId, nickname, text }),
  /** 注册弹幕回调；返回一个 id，用 p2pOffChat(id) 精确注销 */
  p2pOnChat: (cb) => {
    const id = ++listenerSeq
    chatListeners.set(id, cb)
    return id
  },
  /** 取消弹幕回调：给 id 就只取消那一个，不给就全清 */
  p2pOffChat: (id) => {
    if (id === undefined || id === null) chatListeners.clear()
    else chatListeners.delete(id)
    return true
  },
})

ipcRenderer.on('BROADCAST_DATA', async (event, data) => {
  console.log('BROADCAST_DATA', data && data.seq)
})
