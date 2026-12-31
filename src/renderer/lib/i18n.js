/**
 * 极简 i18n（不引第三方依赖）。
 *
 * 为什么自己写：
 *  - 这个应用只有两套界面文案，为它引入 vue-i18n 会白搭一份打包体积和配置；
 *  - 语言切换是纯渲染层状态，不该走 DHT 那套「保存后重启生效」的 env 优先级体系
 *    （applyToEnv 会写 process.env，语言不适合）。
 *
 * 约定：
 *  - 默认语言是**英文**（en）；没有保存记录、保存值非法都回落到 en。
 *  - 持久化在 localStorage（Chromium 的 localStorage 落在 Electron 的 userData
 *    目录里），因此重启应用后仍然保留；切换**立即生效**，不需要重启。
 *  - t() 内部会读 state.lang（响应式），所以模板里直接写 {{ t('key') }}
 *    就能在语言切换时自动重渲染。
 */
import { reactive } from 'vue'

/** localStorage 里的键 */
const STORAGE_KEY = 'hecate.lang'

/** 默认语言：英文 */
export const DEFAULT_LANG = 'en'

/** 可选语言（设置页里按这个顺序展示） */
export const LANGS = [
    { code: 'en', label: 'English' },
    { code: 'zh', label: '中文' },
]

/**
 * 文案字典。
 * key 用点分命名空间；值里的 {{name}} 是占位符。
 */
const DICT = {
    en: {
        // ---------------------------------------------------------- 顶栏
        'top.settings': 'Settings',
        'top.settingsTitle': 'Settings',
        'win.minimize': 'Minimize',
        'win.maximize': 'Maximize',
        'win.restore': 'Restore',
        'win.close': 'Close',

        // ---------------------------------------------------------- 关于
        'about.title': 'About hecate',
        'about.sub': 'A peer-to-peer live-streaming prototype: no streaming server, the media fragments travel directly between the peers of the same room.',
        'about.version': 'Version',
        'about.runtime': 'Runtime',
        'about.platform': 'Platform',
        'about.stack': 'Built with',
        'about.license': 'License',
        'about.source': 'Source',
        'about.note': 'The version shown here is read from the running application, so it always matches the installed package.',
        'about.close': 'Back',

        // ---------------------------------------------------------- 首页
        'home.title': 'Choose your role',
        'home.sub': 'You can only be in one role at a time: after creating a room you cannot join another one, and vice versa.',
        'home.rolePublish': 'Create a room',
        'home.rolePublishDesc': 'Generate a room code and stream your camera',
        'home.roleWatch': 'Join a room',
        'home.roleWatchDesc': 'Enter a room code to watch someone else streaming',
        'home.note': 'Bootstrap nodes and port can be adjusted in Settings (top right)',

        // ---------------------------------------------------------- 房间
        'room.back': 'Back to home',
        'room.code': 'Room code',
        'room.copy': 'Copy invite link',
        'room.peers': '{n} connection(s)',
        'room.waitingPeers': 'Waiting for viewers',
        'room.start': 'Start streaming',
        'room.stop': 'Stop streaming',
        'room.end': 'End and return',
        'room.join': 'Join',
        'room.leave': 'Leave room',
        'room.codeHint': 'Room codes are 6 alphanumeric characters; you can also paste a hecate:// link directly',

        // ---------------------------------------------------------- 设置
        'settings.title': 'Settings',
        'settings.sub': 'Settings are stored in your user data directory and take effect after the app restarts.',
        'setting.lang.name': 'Interface language',
        'setting.lang.desc': 'Switching the language applies immediately — no restart needed.',
        'theme.name': 'Theme',
        'theme.desc': 'Light, dark, or follow the system setting. Switching applies immediately — no restart needed.',
        'theme.light': 'Light',
        'theme.dark': 'Dark',
        'theme.system': 'Follow system',
        'theme.now': 'Currently showing: {mode}',
        'setting.bootstrap.name': 'Bootstrap node address',
        'setting.bootstrap.desc': 'Leave empty to use the default public bootstrap nodes ({hint}). For a self-hosted node enter IP:port; separate several entries with commas.',
        'setting.bootstrap.ph': 'Empty = default public nodes',
        'setting.dhtPort.name': 'Local DHT port',
        'setting.dhtPort.desc': 'Leave empty to allocate one automatically. Machines on the same LAN must each use a different port.',
        'setting.dhtPort.ph': 'Empty = automatic',
        'setting.firewalled.name': 'Declare this machine is firewalled',
        'setting.firewalled.desc': 'Keep off for direct LAN connections. Turn it on for real public NAT so hyperdht can use hole punching / relay.',
        'setting.firewalled.on': 'On',
        'setting.firewalled.off': 'Off',
        'setting.effective.name': 'Effective values',
        'effective.bootstrap': 'Bootstrap:',
        'effective.defaultPublic': 'Default public nodes',
        'effective.dhtPort': 'DHT port:',
        'effective.auto': 'Automatic',
        'effective.firewalled': 'Firewalled:',
        'effective.overridden': 'Overridden by launch arguments:',
        'effective.file': 'Settings file:',
        'effective.readFailed': '(read failed)',
        'settings.save': 'Save',
        'settings.relaunch': 'Restart to apply',
        'settings.back': 'Back',

        // ---------------------------------------------------------- 提示条
        'toast.copyFailed': 'Copy failed: {msg}',
        'toast.copied': 'Invite link copied: {link}',
        'toast.needRoomCode': 'Enter a room code',
        'toast.unsupportedSettings': 'This version does not support the settings feature',
        'toast.readFailed': 'Failed to read settings',
        'toast.saveFailed': 'Failed to save settings',
        'toast.saved': 'Saved. Settings take effect after the app restarts — restart now to apply them immediately.',
        'toast.genericError': 'Something went wrong',

        // ---------------------------------------------------------- 引导节点
        'boot.readFailed': 'Read failed',
        'boot.reading': 'Reading…',
        'boot.customUnconfigured': 'Custom · not configured',
        'boot.public': 'Public',
        'boot.custom': 'Custom · {node}',
        'boot.publicCount': 'Public · {n} node(s)',
        'boot.detailFailed': 'Bootstrap: read failed ({err})',
        'boot.detailReading': 'Bootstrap: reading…',
        'boot.detail': 'Bootstrap ({mode}): {nodes}',
        'boot.modeCustom': 'Custom',
        'boot.modePublic': 'Public',
        'boot.notConfigured': 'not configured',
        'boot.dhtNotStarted': '· DHT not started',
        'boot.unknown': 'unknown',
        'boot.externalAddr': '· External address {addr}',
        'boot.bootstrapped': '· Connected to a bootstrap node',
        'boot.bootstrapping': '· Bootstrapping…',
        'boot.firewalled': '· firewalled',
        'boot.routing': '· Routing table: {n} node(s): {list}',
        // 顶栏胶囊：模式 + 状态（四态分开，别把「未启动」显示成「连不上」）
        'boot.short': '{mode} · {state}',
        'boot.stateIdle': 'Not started',
        'boot.stateStarting': 'Bootstrapping…',
        'boot.stateLive': 'Connected',
        'boot.stateFailed': 'Failed',
        'boot.failedTimeout':
            '· Bootstrap failed: no bootstrap node after {s}s (check the network / firewall UDP 49737)',
        'boot.failedError': '· Bootstrap failed: {err}',
        'boot.failedGeneric': '· Bootstrap failed',

        // ---------------------------------------------------------- 状态
        'watch.playing': 'Playing the live stream',
        'watch.receiving': 'Media received, waiting to play…',
        'watch.buffering': 'Connected, waiting for stream data…',
        'watch.joining': 'Joining room…',
        'watch.waitingSignal': 'Waiting for signal',
        'transport.p2p': 'P2P direct',
        'transport.ws': 'WebSocket fallback',

        // ---------------------------------------------------------- 来源
        'source.external': 'From launch arguments',
        'source.settings': 'From the settings page',
        'source.config': 'From hecate.config.json',
        'source.default': 'Default value',

        // ---------------------------------------------------------- 视频区
        'bv.startingCamera': 'Starting camera…',
        'bv.cameraOff': 'Camera is off',
        'bv.joining': 'Joining room…',
        'bv.connectedWaiting': 'Connected, waiting for stream data…',
        'bv.waitingStart': 'Waiting for the stream to start…',
        'bv.unmute': 'Unmute',
        'bv.mute': 'Mute',
        'bv.restore': 'Restore',
        'bv.maximize': 'Maximize',
        'bv.camera': 'Camera',
        'bv.cameraAuto': 'System default',
        'bv.cameraUnnamed': 'Camera {n}',
        'bv.sourceCamera': 'Camera',
        'bv.sourcePlaylist': 'Local playlist',
        'bv.sourceLocked': 'Source is locked while streaming',
        'bv.playlistTitle': 'Broadcast a folder of local videos',
        'bv.playlistDir': 'Folder',
        'bv.playlistBrowse': 'Browse…',
        'bv.playlistDirPlaceholder': 'e.g. S:/share',
        'bv.playlistEmpty': 'This folder has no playable videos',
        'bv.playlistCount': '{n} files',
        'bv.playlistNoDir': 'Pick a folder first',
        'bv.playlistNowPlaying': 'Now playing: {name}',
        'bv.playlistSkip': 'Skip',
        'bv.playlistLiveTitle': 'Playlist control',
        'bv.playlistPickHint': 'Click a file to jump · Skip plays the next one',
        'bv.playlistUse': 'Use this folder',
        'bv.playlistSilent': 'Silent: audio track not decodable',
        'bv.playlistSilentTip': 'This file has no decodable audio track (AC-3 / DTS and similar codecs are not supported by this Electron build), so the live stream is silent — viewers hear nothing either. Transcode the audio to AAC stereo to fix it.',
        // 码率（三条分开标：实测 / 实测 / 配置值）
        'bv.bitrateOutLabel': 'Out',
        'bv.bitrateInLabel': 'In',
        'bv.bitrateSrcLabel': 'Source',
        'bv.bitrateOutFull': 'Outbound bitrate (measured from the recorder chunks): {rate}',
        'bv.bitrateInFull': 'Inbound bitrate (measured from received chunks): {rate}',
        'bv.bitrateTargetFull': 'Encoder target (configured, not measured): video {video} + audio {audio}',
        'bv.bitrateSourceFull': 'Source bitrate (measured from decoded bytes): video {video}, audio {audio}',
        'bv.bitrateRes': 'Resolution: {width}×{height} @ {fps} fps',
        // 注意：这里显示的是**配置的目标容器/编码**，不是对实际输出码流的探测结果
        'bv.bitrateCodec': 'Container / codec (configured target): {codec}',
        'bv.bitrateUnknown': 'unknown',
        // ---------------------------------------------------------- peer 列表
        'bv.peersChip': 'Peers {count}',
        'bv.peersTitle': 'Connected peers and per-peer bandwidth',
        'bv.peerEmpty': 'No peer connected yet',
        'bv.peerSelf': 'this node',
        'bv.peerUp': 'sent',
        'bv.peerDown': 'received',
        'bv.peerTotal': 'total',
        'bv.peerTransport': 'transport',
        'bv.peerTransportP2p': 'P2P',
        'bv.peerTransportWs': 'WebSocket',
        'bv.peerRolePub': 'broadcaster',
        'bv.peerRolePeer': 'viewer',
        'bv.peerPending': 'handshaking',
        'bv.peerRateUnknown': 'no traffic',
        'bv.peerRatePending': 'measuring…',
        // ---------------------------------------------------------- 弹幕（观众端聊天）
        'chat.open': 'Say something…',
        'chat.close': 'Close',
        'chat.send': 'Send',
        'chat.sending': 'Sending…',
        'chat.inputPlaceholder': 'Type a message (Enter to send)',
        'chat.nickPlaceholder': 'Nickname',
        'chat.wsUnsupported': 'Chat is not available in WebSocket mode (P2P only)',
        'chat.notReady': 'Chat is not available yet — join a room first',
        'chat.rateLimited': 'You are sending too fast — slow down a moment',
        'chat.noCapablePeer': 'No node in this room supports chat (others may be on an older version)',
        'chat.sendFailed': 'Message could not be sent',
        'chat.danmakuHide': 'Hide danmaku',
        'chat.danmakuShow': 'Show danmaku',
        'bv.localMonitor': 'Local monitor (listen on this machine)',
        'bv.localMonitorOn': 'Local monitor: on',
        'bv.localMonitorOff': 'Local monitor: off',
        'bv.audioOutput': 'Output device',
        'bv.audioOutputAuto': 'System default',

        // ---------------------------------------------------------- 错误
        'err.roomEmptyCreate': 'Room code is empty — create a room first',
        'err.noDevices': 'Could not access the camera/microphone devices',
        'err.roomEmptyJoin': 'Room code is empty — enter one first',
        'err.bootstrapHostMissing': 'Bootstrap node "{value}" is missing a host address',
        'err.bootstrapPortInvalid': 'Bootstrap node "{value}" has an invalid port',
        'err.dhtPortInvalid': 'Invalid local DHT port (expected 0-65535; 0 means automatic)',
        'err.p2pBootstrapInfoUnsupported': 'This version does not support p2pBootstrapInfo',
        'err.cameraFallback': 'The selected camera is unavailable — switched to the system default',
        'err.cameraDenied': 'Camera access was denied (check Windows privacy settings)',
        'err.cameraGone': 'The selected camera was disconnected — switched to the system default',
        'err.audioOutputGone': 'The selected output device was disconnected — switched to the system default',
        'err.playlistEmpty': 'That folder has no playable videos',
        'err.playlistDirFailed': 'Could not read that folder',
        'err.playlistFailed': 'Could not start the playlist player',
        'err.playlistAllFailed': 'Every video in that folder failed to decode',
        'err.playlistAutoplay': 'Autoplay was blocked — click the picture once',
        'err.playlistFileFailed': 'A video in the playlist failed to decode',
        'err.playlistSwitchFailed': 'Could not switch to that video',
        'err.playlistNoAudio': 'That file has no decodable audio track (AC-3 / DTS and similar codecs are not supported by this build) — the broadcast is silent',
    },
    zh: {
        // ---------------------------------------------------------- 顶栏
        'top.settings': '设置',
        'top.settingsTitle': '设置',
        'win.minimize': '最小化',
        'win.maximize': '最大化',
        'win.restore': '还原',
        'win.close': '关闭',

        // ---------------------------------------------------------- 关于
        'about.title': '关于 hecate',
        'about.sub': '一个点对点直播原型：没有流媒体服务器，媒体分片在同房间的节点之间直传。',
        'about.version': '版本',
        'about.runtime': '运行时',
        'about.platform': '平台',
        'about.stack': '技术栈',
        'about.license': '许可证',
        'about.source': '源码',
        'about.note': '此处显示的版本号取自正在运行的程序，因此始终与实际安装的安装包一致。',
        'about.close': '返回',

        // ---------------------------------------------------------- 首页
        'home.title': '选择你的角色',
        'home.sub': '同一个时间只能处于一种身份：创建直播间后不能再加入别的直播间，反之亦然。',
        'home.rolePublish': '创建直播间',
        'home.rolePublishDesc': '生成房间码并采集摄像头推流',
        'home.roleWatch': '加入直播间',
        'home.roleWatchDesc': '输入房间码观看别人的直播',
        'home.note': '引导节点与端口可在右上角设置中调整',

        // ---------------------------------------------------------- 房间
        'room.back': '返回首页',
        'room.code': '房间码',
        'room.copy': '复制邀请链接',
        'room.peers': '{n} 个连接',
        'room.waitingPeers': '等待观众接入',
        'room.start': '开始直播',
        'room.stop': '停止直播',
        'room.end': '结束并返回',
        'room.join': '加入',
        'room.leave': '离开直播间',
        'room.codeHint': '房间码形如 6 位字母数字，也可直接粘贴 hecate:// 链接',

        // ---------------------------------------------------------- 设置
        'settings.title': '设置',
        'settings.sub': '设置保存在用户数据目录，保存后重启应用生效。',
        'setting.lang.name': '界面语言',
        'setting.lang.desc': '切换语言立即生效，无需重启。',
        'theme.name': '主题',
        'theme.desc': '可选择浅色、深色或跟随系统，切换立即生效，无需重启。',
        'theme.light': '浅色',
        'theme.dark': '深色',
        'theme.system': '跟随系统',
        'theme.now': '当前显示：{mode}',
        'setting.bootstrap.name': '引导节点地址',
        'setting.bootstrap.desc': '留空则使用默认公网引导节点（{hint}）。自建节点填 IP:端口，多个用逗号分隔。',
        'setting.bootstrap.ph': '留空 = 默认公网节点',
        'setting.dhtPort.name': '本机 DHT 端口',
        'setting.dhtPort.desc': '留空表示自动分配。同一局域网内的多台机器必须各用不同端口。',
        'setting.dhtPort.ph': '留空 = 自动',
        'setting.firewalled.name': '声明本机被防火墙挡住',
        'setting.firewalled.desc': '局域网直连时保持关闭。真正跨公网 NAT 时打开，让 hyperdht 走打洞 / 中继。',
        'setting.firewalled.on': '已开启',
        'setting.firewalled.off': '已关闭',
        'setting.effective.name': '当前生效值',
        'effective.bootstrap': '引导节点：',
        'effective.defaultPublic': '默认公网节点',
        'effective.dhtPort': 'DHT 端口：',
        'effective.auto': '自动',
        'effective.firewalled': '防火墙声明：',
        'effective.overridden': '被启动参数覆盖：',
        'effective.file': '配置文件：',
        'effective.readFailed': '(读取失败)',
        'settings.save': '保存',
        'settings.relaunch': '重启应用生效',
        'settings.back': '返回',

        // ---------------------------------------------------------- 提示条
        'toast.copyFailed': '复制失败：{msg}',
        'toast.copied': '已复制邀请链接 {link}',
        'toast.needRoomCode': '请输入房间码',
        'toast.unsupportedSettings': '当前版本不支持设置功能',
        'toast.readFailed': '读取设置失败',
        'toast.saveFailed': '保存失败',
        'toast.saved': '已保存。设置在应用重启后生效，需要立即生效请重启应用。',
        'toast.genericError': '出错了',

        // ---------------------------------------------------------- 引导节点
        'boot.readFailed': '读取失败',
        'boot.reading': '读取中…',
        'boot.customUnconfigured': '自建 · 未配置',
        'boot.public': '公网',
        'boot.custom': '自建 · {node}',
        'boot.publicCount': '公网 · {n} 个节点',
        'boot.detailFailed': '引导节点：读取失败（{err}）',
        'boot.detailReading': '引导节点：读取中…',
        'boot.detail': '引导节点（{mode}）：{nodes}',
        'boot.modeCustom': '自建',
        'boot.modePublic': '公网',
        'boot.notConfigured': '未配置',
        'boot.dhtNotStarted': '· DHT 未启动',
        'boot.unknown': '未知',
        'boot.externalAddr': '· 对外地址 {addr}',
        'boot.bootstrapped': '· 已连上引导节点',
        'boot.bootstrapping': '· 正在引导…',
        'boot.firewalled': '· firewalled',
        'boot.routing': '· 路由表 {n} 节点：{list}',
        // 顶栏胶囊：模式 + 状态（四态分开，别把「未启动」显示成「连不上」）
        'boot.short': '{mode} · {state}',
        'boot.stateIdle': '未启动',
        'boot.stateStarting': '引导中…',
        'boot.stateLive': '已连接',
        'boot.stateFailed': '引导失败',
        'boot.failedTimeout': '· 引导失败：{s} 秒内没连上引导节点（检查网络 / 防火墙 UDP 49737）',
        'boot.failedError': '· 引导失败：{err}',
        'boot.failedGeneric': '· 引导失败',

        // ---------------------------------------------------------- 状态
        'watch.playing': '正在播放直播',
        'watch.receiving': '已收到媒体，等待播放…',
        'watch.buffering': '已连接，等待直播数据…',
        'watch.joining': '正在加入房间…',
        'watch.waitingSignal': '等待信号',
        'transport.p2p': 'P2P 直连',
        'transport.ws': 'WebSocket 回退',

        // ---------------------------------------------------------- 来源
        'source.external': '来自启动参数',
        'source.settings': '来自设置页',
        'source.config': '来自 hecate.config.json',
        'source.default': '默认值',

        // ---------------------------------------------------------- 视频区
        'bv.startingCamera': '正在启动摄像头…',
        'bv.cameraOff': '摄像头未开启',
        'bv.joining': '正在加入房间…',
        'bv.connectedWaiting': '已连接，等待直播数据…',
        'bv.waitingStart': '等待直播开始…',
        'bv.unmute': '取消静音',
        'bv.mute': '静音',
        'bv.restore': '还原',
        'bv.maximize': '最大化',
        'bv.camera': '摄像头',
        'bv.cameraAuto': '系统默认',
        'bv.cameraUnnamed': '摄像头 {n}',
        'bv.sourceCamera': '摄像头',
        'bv.sourcePlaylist': '本地轮播',
        'bv.sourceLocked': '直播中不能切换源',
        'bv.playlistTitle': '轮播本地视频目录',
        'bv.playlistDir': '目录',
        'bv.playlistBrowse': '浏览…',
        'bv.playlistDirPlaceholder': '例如 S:/share',
        'bv.playlistEmpty': '这个目录里没有可播的视频',
        'bv.playlistCount': '共 {n} 个文件',
        'bv.playlistNoDir': '先选一个目录',
        'bv.playlistNowPlaying': '正在播：{name}',
        'bv.playlistSkip': '跳过',
        'bv.playlistLiveTitle': '轮播控制',
        'bv.playlistPickHint': '点文件直接跳转，「跳过」播下一个',
        'bv.playlistUse': '用这个目录',
        'bv.playlistSilent': '静音：音轨无法解码',
        'bv.playlistSilentTip': '这个文件没有可解码的音轨（AC-3 / DTS 等编码这个 Electron 版本解不了），直播流是静音的 —— 观众端也一点声音都没有。把音轨转成 AAC 立体声即可解决。',
        // 码率（三条分开标：实测 / 实测 / 配置值）
        'bv.bitrateOutLabel': '出流',
        'bv.bitrateInLabel': '收流',
        'bv.bitrateSrcLabel': '源码率',
        'bv.bitrateOutFull': '出流码率（按录制分片实测）：{rate}',
        'bv.bitrateInFull': '收流码率（按收到的分片实测）：{rate}',
        'bv.bitrateTargetFull': '编码器目标码率（配置值，非实测）：视频 {video} + 音频 {audio}',
        'bv.bitrateSourceFull': '源码率（按解码字节实测）：视频 {video}，音频 {audio}',
        'bv.bitrateRes': '分辨率：{width}×{height} @ {fps} fps',
        // 注意：这里显示的是**配置的目标容器/编码**，不是对实际输出码流的探测结果
        'bv.bitrateCodec': '容器 / 编码格式（配置目标）：{codec}',
        'bv.bitrateUnknown': '未知',
        // ---------------------------------------------------------- peer 列表
        'bv.peersChip': '节点 {count}',
        'bv.peersTitle': '已连接的节点与每个节点的带宽统计',
        'bv.peerEmpty': '还没有连上任何节点',
        'bv.peerSelf': '本机',
        'bv.peerUp': '发出',
        'bv.peerDown': '收到',
        'bv.peerTotal': '累计',
        'bv.peerTransport': '链路',
        'bv.peerTransportP2p': 'P2P',
        'bv.peerTransportWs': 'WebSocket',
        'bv.peerRolePub': '主播',
        'bv.peerRolePeer': '观众',
        'bv.peerPending': '握手中',
        'bv.peerRateUnknown': '无流量',
        'bv.peerRatePending': '测量中…',
        // ---------------------------------------------------------- 弹幕（观众端聊天）
        'chat.open': '说点什么…',
        'chat.close': '收起',
        'chat.send': '发送',
        'chat.sending': '发送中…',
        'chat.inputPlaceholder': '输入内容（回车发送）',
        'chat.nickPlaceholder': '昵称',
        'chat.wsUnsupported': 'WebSocket 模式不支持弹幕（仅 P2P 链路支持）',
        'chat.notReady': '暂不支持弹幕 —— 还没进房间',
        'chat.rateLimited': '发言太快了，稍等一下',
        'chat.noCapablePeer': '房间内没有支持弹幕的节点（其他人可能用的是旧版本）',
        'chat.sendFailed': '发送失败',
        'chat.danmakuHide': '关闭弹幕',
        'chat.danmakuShow': '开启弹幕',
        'bv.localMonitor': '本机监听（在本机听轮播声音）',
        'bv.localMonitorOn': '本机监听：已开启',
        'bv.localMonitorOff': '本机监听：已关闭',
        'bv.audioOutput': '输出设备',
        'bv.audioOutputAuto': '系统默认',

        // ---------------------------------------------------------- 错误
        'err.roomEmptyCreate': '房间码为空，请先创建直播间',
        'err.noDevices': '无法获取摄像头/麦克风设备',
        'err.roomEmptyJoin': '房间码为空，请先输入',
        'err.bootstrapHostMissing': '引导节点「{value}」缺少主机地址',
        'err.bootstrapPortInvalid': '引导节点「{value}」的端口无效',
        'err.dhtPortInvalid': '本机 DHT 端口无效（应为 0~65535，0 表示自动）',
        'err.p2pBootstrapInfoUnsupported': '当前版本不支持 p2pBootstrapInfo',
        'err.cameraFallback': '所选摄像头不可用，已回退到系统默认',
        'err.cameraDenied': '摄像头权限被拒绝（请检查 Windows 隐私设置）',
        'err.cameraGone': '所选摄像头已断开，已回退到系统默认',
        'err.audioOutputGone': '所选输出设备已断开，已回退到系统默认',
        'err.playlistEmpty': '该目录里没有可播的视频',
        'err.playlistDirFailed': '目录读取失败',
        'err.playlistFailed': '轮播播放器启动失败',
        'err.playlistAllFailed': '目录里的视频全部解码失败',
        'err.playlistAutoplay': '浏览器拦截了自动播放，请点一下画面',
        'err.playlistFileFailed': '播放列表里有一个视频解码失败',
        'err.playlistSwitchFailed': '没能切到那个视频',
        'err.playlistNoAudio': '该文件没有可解码的音轨（这个版本解不了 AC-3 / DTS 等编码）—— 本场直播是静音的',
    },
}

/**
 * 响应式语言状态。
 * 用 reactive 而不是普通变量：模板里的 t() 读的是 state.lang，
 * 切换语言会让所有依赖它的渲染函数重新执行。
 */
const state = reactive({ lang: DEFAULT_LANG })

/** 合法语言代码集合 */
const VALID = new Set(LANGS.map((l) => l.code))

/**
 * 读出已保存的语言（没有保存记录 / 值非法 → 默认英文）。
 * @returns {string}
 */
function readStoredLang() {
    try {
        const v = window.localStorage.getItem(STORAGE_KEY)
        if (v && VALID.has(v)) return v
    } catch (e) {
        // 隐私模式 / 存储不可用：忽略，用默认语言
    }
    return DEFAULT_LANG
}

/**
 * 初始化语言状态（在应用挂载前调用一次）。
 * @returns {string} 实际生效的语言
 */
export function initLang() {
    state.lang = readStoredLang()
    applyDocLang()
    return state.lang
}

/** 把 <html lang="..."> 同步成当前语言 */
function applyDocLang() {
    try {
        document.documentElement.setAttribute('lang', state.lang === 'zh' ? 'zh-CN' : 'en')
    } catch (e) {
        // 忽略
    }
}

/**
 * 切换语言：立即生效并持久化。
 * @param {string} code 'en' | 'zh'
 * @returns {string} 实际生效的语言
 */
export function setLang(code) {
    const next = VALID.has(code) ? code : DEFAULT_LANG
    state.lang = next
    try {
        window.localStorage.setItem(STORAGE_KEY, next)
    } catch (e) {
        // 存不了也不影响本次会话
    }
    applyDocLang()
    return state.lang
}

/** 当前语言（响应式） */
export function currentLang() {
    return state.lang
}

/**
 * 翻译。
 *
 * @param {string} key 文案 key
 * @param {object} [params] 占位符参数，值里用 {{name}} 引用
 * @returns {string}
 */
export function t(key, params) {
    const lang = state.lang
    const table = DICT[lang] || DICT[DEFAULT_LANG]
    let text = table[key]
    if (text === undefined) {
        // 兜底：先用默认语言，再退到 key 本身（便于发现漏翻）
        text = DICT[DEFAULT_LANG][key]
        if (text === undefined) return key
    }
    if (!params) return text
    // 占位符写作 {name}（单层花括号），{{name}} 也能兼容
    return text.replace(/\{\{?(\w+)\}?\}/g, (m, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : m
    )
}

/**
 * 翻译主进程返回的结构化错误。
 * 错误项形如 { code: 'dhtPortInvalid', value: '...' }。
 * @param {Array<{code:string, value?:string}>} errors
 * @returns {string}
 */
export function translateErrors(errors) {
    if (!Array.isArray(errors) || !errors.length) return ''
    return errors
        .map((e) => {
            if (!e || !e.code) return ''
            const params = {}
            if (e.value !== undefined && e.value !== null) params.value = e.value
            return t(e.code, params)
        })
        .filter((s) => s)
        .join('；')
}
