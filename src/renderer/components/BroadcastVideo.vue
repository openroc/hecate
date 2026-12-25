<template>
  <div :id="bvid" class="bv">
    <!--
      视频舞台：主播端显示本地摄像头预览，观众端显示远端流。
      两种模式共用同一个 <video> 元素：
        - server：srcObject = 本地 MediaStream（预览）
        - client：src = MediaSource 的 object URL（远端流）
    -->
    <div class="stage" :class="{ 'is-max': maximized }">
      <video
        ref="video"
        playsinline
        autoplay
        :muted="muted"
        @click="toggleMute"
        @playing="onVideoPlaying"
      ></video>

      <!-- 空状态：还没开播 / 还没收到流 -->
      <div v-if="showEmpty" class="stage-empty">
        <AppIcon :name="mode === 'server' ? 'video-off' : 'video'" size="lg" />
        <span>{{ emptyText }}</span>
      </div>

      <!-- 画面浮层工具条 -->
      <div class="stage-bar">
        <button
          v-if="mode === 'client'"
          type="button"
          class="stage-btn"
          :class="{ 'is-off': muted }"
          :title="muted ? t('bv.unmute') : t('bv.mute')"
          @click="toggleMute"
        >
          <AppIcon :name="muted ? 'volume-off' : 'volume'" size="sm" />
        </button>
        <button
          type="button"
          class="stage-btn"
          :title="maximized ? t('bv.restore') : t('bv.maximize')"
          @click="$emit('toggle-max')"
        >
          <AppIcon :name="maximized ? 'minimize' : 'maximize'" size="sm" />
        </button>
        <span v-if="roomId" class="stage-chip">{{ roomId }}</span>
      </div>
    </div>
  </div>
</template>

<script>

import {
    getUserMediaStream,
    pickBroadcastMimeType,
    buildWsUri,
} from "../lib/media.js"

import { t } from "../lib/i18n.js"

import AppIcon from './AppIcon.vue'


export default {
    //
    name: 'BroadcastVideo',
    //
    components: {
        AppIcon,
    },
    //
    props: {
        uid: String,
        /**
         * 房间模式：
         *  - server：主播端（自己采集并推流）
         *  - client：观众端（只收流）
         *
         * 以前这里是 setServerMode()/setClientMode() 两个方法在 mounted 里调用，
         * 但现在整个应用同时只会存在一个身份（创建 / 加入互斥），
         * 所以改成 prop，切换身份时组件会被重建，状态更干净。
         */
        mode: {
            type: String,
            default: 'server',
        },
        /** 房间码（父组件通过 ref 调用 setRoomId 也会同步过来） */
        roomId: {
            type: String,
            default: '',
        },
        /** 是否静音（观众端默认不静音，主播预览必须静音避免啸叫） */
        muted: {
            type: Boolean,
            default: true,
        },
        /** 是否处于最大化状态 */
        maximized: {
            type: Boolean,
            default: false,
        },
    },
    //
    methods: {
        /** 翻译（模板里直接用） */
        t,
        // =============================================================
        // common
        // =============================================================
        //
        setRoomId(id) {
            // 房间码是 prop，不能直接改；通知父组件更新
            this.$emit('update:roomId', id)
        },
        //
        setId(id) {
            console.log('set current bv id to', id)
            this.bvid = id
        },
        // =============================================================
        // transport (P2P 优先，WebSocket 回退)
        // =============================================================
        //
        p2pAvailable() {
            return !!(window.main && window.main.p2pEnabled && window.main.p2pJoin)
        },
        //
        // 统一入口：优先走 P2P（hyperswarm 直连），不可用时回退到 WebSocket。
        //
        startTransport() {
            this.stopTransport()
            if (!this.roomId) {
                console.warn('empty room id, skip transport')
                return
            }
            if (this.p2pAvailable()) {
                this.startP2PClient()
            } else {
                this.startWSClient()
            }
        },
        stopTransport() {
            this.stopP2PClient()
            this.stopWSClient()
            this.transport = 'none'
        },
        //
        // P2P 客户端：加入 topic 房间，主进程把远端分片经 'P2P_MEDIA' 事件推回来。
        //
        startP2PClient() {
            const self = this
            self.transport = 'p2p'
            window.main.p2pJoin(self.roomId).then((res) => {
                if (res && res.ok === false) {
                    console.warn('p2p join failed', res.error)
                    self.status = 'idle'
                    self.$emit('error', res.error)
                    return
                }
                console.log('p2p joined', self.roomId, JSON.stringify(res && res.diagnostics))
                self.p2pJoined = true
                self.$emit('joined', res && res.diagnostics)
            }).catch((e) => {
                console.warn('p2p join error', e)
                self.$emit('error', String((e && e.message) || e))
            })
        },
        stopP2PClient() {
            const self = this
            if (!self.p2pJoined) return
            self.p2pJoined = false
            try {
                window.main.p2pLeave(self.roomId).catch(() => {})
            } catch (e) {
                console.warn('p2p leave failed', e)
            }
        },
        // =============================================================
        // websocket client
        // =============================================================
        //
        startWSClient() {
            this.stopWSClient()
            this.transport = 'ws'

            if (!this.roomId) {
                console.warn('empty room id, skip ws connect')
                return
            }

            this.wssuri = buildWsUri(this.uid, this.roomId)

            const self = this
            const ws = new WebSocket(self.wssuri)
            ws.binaryType = 'blob'
            self.ws = ws

            ws.onopen = () => {
                console.log('ws client connected!', self.wssuri)
            }

            ws.onmessage = (message) => {
                if (self.mode !== "client") return
                const blob = message.data instanceof Blob ? message.data : new Blob([message.data])
                self.datalist.push(blob)
                self.handleDataPushed()
            }

            ws.onerror = (e) => {
                console.warn('ws client error', self.wssuri, e)
            }

            ws.onclose = () => {
                console.log('ws client closed', self.wssuri)
            }
        },
        stopWSClient() {
            if (!this.ws) return
            try {
                this.ws.close()
            } catch (e) {
                console.warn('ws close failed', e)
            }
            this.ws = null
        },
        // =============================================================
        // server mode
        // =============================================================
        //
        async openBroadcast() {
            console.log('openBroadcast ...')
            if (this.roomId == "") {
                this.$emit('error', 'err.roomEmptyCreate')
                return
            }
            if (this.mode !== "server") {
                console.warn('openBroadcast only works in server mode')
                return
            }

            const self = this
            self.status = "opening"

            const stream = await getUserMediaStream({
                audio: { echoCancellation: { exact: false }, },
                video: { width: 600, height: 300, }
            })

            if (!stream) {
                self.status = "idle"
                self.$emit('error', 'err.noDevices')
                return
            }

            self.stream = stream

            // 记录真实采集轨道（设备 label / 分辨率 / 帧率），便于确认用的是真摄像头
            try {
                const vt = stream.getVideoTracks()[0]
                const at = stream.getAudioTracks()[0]
                const vs = vt ? vt.getSettings() : null
                console.log(
                    'HE:CAM video label=' + (vt ? vt.label : 'none') +
                    ' deviceId=' + (vs ? vs.deviceId : 'none') +
                    ' size=' + (vs ? vs.width + 'x' + vs.height : 'none') +
                    ' fps=' + (vs ? vs.frameRate : 'none') +
                    ' audio label=' + (at ? at.label : 'none')
                )
            } catch (e) {
                console.warn('HE:CAM probe failed', e)
            }

            const video = self.$refs.video
            if (video) {
                video.srcObject = stream
                const p = video.play()
                if (p && p.catch) p.catch((e) => console.warn('preview play rejected', e))
            }

            const recorder = new MediaRecorder(stream, {
                mimeType: self.mimeType,
                videoBitsPerSecond: 256000, // 256kb/s
                audioBitsPerSecond: 128000, // 128kb/s
            });

            self.mediaRecorder = recorder
            self.recorderStopping = false

            recorder.ondataavailable = (event) => self.handleDataAvailable(event)
            recorder.onstop = (event) => self.handleRecorderStopped(event)
            recorder.onerror = (event) => console.warn('mediaRecorder error', event)

            recorder.start(300)

            self.isBroadcast = true
            self.status = "broadcasting"

            self.startStuckWatch()
        },
        closeBroadcast() {
            console.log('closeBroadcast ...')
            if (!this.mediaRecorder && !this.isBroadcast) {
                return Promise.resolve()
            }

            this.status = "closing"
            this.isBroadcast = false

            const recorder = this.mediaRecorder
            // 注意：不要在这里把 mediaRecorder 置空，否则 stop() 触发的最后一段数据会被丢掉
            this.mediaRecorder = null
            this.recorderStopping = true

            const done = new Promise((resolve) => {
                this.closeResolver = resolve
            })

            if (recorder && recorder.state !== 'inactive') {
                recorder.stop()
            } else {
                this.recorderStopping = false
                this.maybeFinishClose()
            }

            return done
        },
        handleRecorderStopped() {
            this.recorderStopping = false

            if (this.stream) {
                this.stream.getTracks().forEach((t) => t.stop())
                this.stream = null
            }
            const video = this.$refs.video
            if (video) {
                video.srcObject = null
            }

            this.stopStuckWatch()
            this.status = "idle"

            this.maybeFinishClose()
        },
        maybeFinishClose() {
            if (this.closeResolver && !this.recorderStopping && this.pendingSends === 0) {
                const resolve = this.closeResolver
                this.closeResolver = null
                resolve()
            }
        },
        handleDataAvailable(event) {
            if (!event.data || event.data.size === 0) return

            const self = this
            self.count += 1
            self.pendingSends += 1

            event.data.arrayBuffer().then((ab) => {
                if (self.transport === 'p2p') {
                    // P2P：交给主进程直接写到 hyperswarm 的 peer 连接上
                    window.main.p2pPublish(self.roomId, ab).then((res) => {
                        if (res && res.ok === false) {
                            console.warn('p2p publish failed', res.error)
                        }
                    }).catch((e) => {
                        console.warn('p2p publish error', e)
                    }).finally(() => {
                        self.pendingSends -= 1
                        self.maybeFinishClose()
                    })
                    return
                }
                try {
                    if (self.ws && self.ws.readyState === WebSocket.OPEN) {
                        self.ws.send(ab)
                    } else {
                        console.warn('ws is not open, drop chunk', self.count)
                    }
                } catch (e) {
                    console.warn('ws send failed', e)
                } finally {
                    self.pendingSends -= 1
                    self.maybeFinishClose()
                }
            })
        },
        // =============================================================
        // client mode
        // =============================================================
        joinBroadcast() {
            console.log('joinBroadcast ...')

            if (this.roomId == "") {
                this.$emit('error', 'err.roomEmptyJoin')
                this.isJoinRoom = false
                return
            }
            if (this.mode !== "client") {
                console.warn('joinBroadcast only works in client mode')
                return
            }

            this.isJoinRoom = true
            this.status = "joining"

            this.setupMediaSource()
            this.startStuckWatch()
        },
        leaveBroadcast() {
            console.log('leaveBroadcast ...')
            this.stopTransport()
            this.cleanupMediaSource()
            this.stopStuckWatch()
            this.isJoinRoom = false
            this.status = "idle"
        },
        setupMediaSource() {
            // 注意：这里必须保留已经收到的数据块。
            // 初始化段（EBML header）通常在加入房间之前就到了，
            // 一旦被清掉，SourceBuffer 只收到后续分片，解码必然失败。
            this.cleanupMediaSource(true)

            const self = this
            const mediaSource = new MediaSource()
            self.mediaSource = mediaSource
            mediaSource.addEventListener('sourceopen', self.sourceOpen)

            const video = self.$refs.video
            if (!video) return

            video.srcObject = null
            video.removeAttribute('src')

            // 必须先挂 src 再等 sourceopen，顺序反了会死锁
            self.objectUrl = URL.createObjectURL(mediaSource)
            video.src = self.objectUrl
        },
        cleanupMediaSource(keepPendingData = false) {            const self = this

            if (self.sourceBuffer) {
                try {
                    self.sourceBuffer.removeEventListener('updateend', self.onUpdateEnd)
                    if (self.sourceBuffer.updating) self.sourceBuffer.abort()
                } catch (e) {
                    console.warn('sourceBuffer teardown failed', e)
                }
            }
            self.sourceBuffer = null
            self.pendingQueue = []
            self.mediaErrorLogged = false
            if (!keepPendingData) {
                self.datalist = []
            }

            if (self.objectUrl) {
                URL.revokeObjectURL(self.objectUrl)
                self.objectUrl = ""
            }

            if (self.mediaSource) {
                try {
                    if (self.mediaSource.readyState === 'open') self.mediaSource.endOfStream()
                } catch (e) {
                    console.warn('endOfStream failed', e)
                }
                self.mediaSource = null
            }

            const video = self.$refs.video
            if (video) {
                video.removeAttribute('src')
                try {
                    video.load()
                } catch (e) {
                    console.warn('video load failed', e)
                }
            }
        },
        // 主播发来兜底包（init 段 + 关键帧尾巴）时，之前的流要作废重建
        resetMediaSource() {
            const self = this
            console.log('resetMediaSource')
            self.cleanupMediaSource(false)
            self.setupMediaSource()
            // 重建通道后回到「缓冲中」，等新的分片到达
            self.status = 'buffering'
        },
        handleDataPushed() {
            const self = this
            if (!self.isJoinRoom) return
            if (self.datalist.length === 0) return

            const blobs = self.datalist
            self.datalist = []

            // 只有真的收到非空媒体分片，才算「收到媒体」。
            // （MediaSource 打开 ≠ 收到流，此前在这里之前就报「正在接收」会误报。）
            const hasPayload = blobs.some((b) => b && b.size > 0)
            if (hasPayload && self.status !== 'playing') {
                self.status = 'receiving'
            }

            const superBuffer = new Blob(blobs, { type: 'video/webm' })
            superBuffer.arrayBuffer().then((arraybuffer) => {
                self.pendingQueue.push(arraybuffer)
                self.drainPending()
            })
        },
        drainPending() {
            const self = this
            const sb = self.sourceBuffer
            if (!sb || sb.updating) return
            if (self.pendingQueue.length === 0) return

            const video = self.$refs.video
            if (video && video.error) {
                if (!self.mediaErrorLogged) {
                    self.mediaErrorLogged = true
                    console.error('video element is in error state, stop appending. code =', video.error.code)
                }
                self.pendingQueue = []
                return
            }

            const next = self.pendingQueue.shift()
            try {
                sb.appendBuffer(next)
            } catch (e) {
                console.error('appendBuffer failed', e)
            }
        },
        sourceOpen() {
            const self = this
            const mediaSource = self.mediaSource
            if (!mediaSource) return

            if (!MediaSource.isTypeSupported(self.mimeType)) {
                console.error('unsupported mime for MediaSource', self.mimeType)
                return
            }

            const sb = mediaSource.addSourceBuffer(self.mimeType)
            sb.mode = "sequence"
            self.sourceBuffer = sb

            sb.addEventListener('updateend', self.onUpdateEnd)
            sb.addEventListener('error', (e) => console.error('sourceBuffer error', e))
            sb.addEventListener('abort', (e) => console.warn('sourceBuffer abort', e))

            console.log('sourceOpen', self.mimeType, self.roomId)
            // sourceopen 只代表 MediaSource 通道就绪，不代表收到了媒体。
            // 真正收到媒体在 handleDataPushed()，真正开始播放由 onVideoPlaying() 判定。
            self.status = "buffering"

            // 把加入房间期间已经收到的数据（含初始化段）灌进去
            self.handleDataPushed()
            self.drainPending()
        },
        onUpdateEnd() {
            const self = this
            self.drainPending()
            self.tryPlay()

            const sb = self.sourceBuffer
            if (!sb) return

            // 直播场景只清掉播放点之前的旧区间，直播边缘必须留着
            try {
                const tr = sb.buffered
                if (tr.length > 1) {
                    const video = self.$refs.video
                    const cutoff = (video ? video.currentTime : 0) - 10
                    if (cutoff > tr.start(0)) {
                        sb.remove(tr.start(0), cutoff)
                    }
                }
            } catch (e) {
                console.warn('remove old range failed', e)
            }
        },
        tryPlay() {
            const video = this.$refs.video
            if (!video) return
            if (!video.paused) return
            if (video.readyState < 2) return

            const p = video.play()
            if (p && p.catch) p.catch((e) => console.warn('play rejected', e))
        },
        // =============================================================
        // 状态语义：只有浏览器真的开始解码播放，才算「正在播放」
        // =============================================================
        //
        onVideoPlaying() {
            if (this.mode !== 'client') return
            if (this.status === 'playing') return
            console.log('client>> playing, status -> playing')
            this.status = 'playing'
        },
        // =============================================================
        // 静音切换
        // =============================================================
        //
        toggleMute() {
            // 主播端是本地预览，必须一直静音（否则啸叫），只有观众端能切
            if (this.mode !== 'client') return
            this.$emit('toggle-mute')
        },
        // =============================================================
        // stuck watch (MSE 版，不再依赖 flvPlayer)
        // =============================================================
        //
        startStuckWatch() {
            this.stopStuckWatch()

            const self = this
            let lastTime = -1
            let stuck = 0

            self.stuckTimer = setInterval(() => {
                if (self.mode !== "client") return

                const video = self.$refs.video
                const sb = self.sourceBuffer
                if (!video || !sb) return
                if (video.error) return

                let bufferedEnd = 0
                try {
                    if (sb.buffered.length) {
                        bufferedEnd = sb.buffered.end(sb.buffered.length - 1)
                    }
                } catch (e) {
                    console.warn('read buffered failed', e)
                }
                if (bufferedEnd <= 0) return

                // 播放进度日志（端到端验证时用来确认「真的在解码播放」）
                console.log(
                    `client>> playback t=${video.currentTime.toFixed(2)} buffered=${bufferedEnd.toFixed(2)} ` +
                    `ready=${video.readyState} err=${video.error ? video.error.code : 0} ` +
                    `size=${video.videoWidth}x${video.videoHeight} transport=${self.transport}`
                )

                if (video.currentTime === lastTime) {
                    stuck += 1
                    if (stuck > 3) {
                        const target = Math.max(0, bufferedEnd - 0.5)
                        console.log(`client>> 卡住，seek 到直播边缘 ${target}`)
                        try {
                            video.currentTime = target
                        } catch (e) {
                            console.warn('seek failed', e)
                        }
                        stuck = 0
                    }
                } else {
                    lastTime = video.currentTime
                    stuck = 0
                }
            }, 2000)
        },
        stopStuckWatch() {
            if (this.stuckTimer) {
                clearInterval(this.stuckTimer)
                this.stuckTimer = null
            }
        },
        onWindowFocus() {
            const video = this.$refs.video
            const sb = this.sourceBuffer
            if (!video || !sb) return
            try {
                if (sb.buffered.length) {
                    video.currentTime = Math.max(0, sb.buffered.end(sb.buffered.length - 1) - 0.5)
                }
            } catch (e) {
                console.warn('focus seek failed', e)
            }
        },
    },
    //
    computed: {
        /** 空状态提示 */
        emptyText() {
            if (this.mode === 'server') {
                if (this.status === 'broadcasting') return ''
                if (this.status === 'opening') return t('bv.startingCamera')
                return t('bv.cameraOff')
            }
            if (this.status === 'receiving' || this.status === 'playing') return ''
            if (this.status === 'joining') return t('bv.joining')
            if (this.status === 'buffering') return t('bv.connectedWaiting')
            return t('bv.waitingStart')
        },
        showEmpty() {
            if (this.mode === 'server') return this.status !== 'broadcasting'
            return !(this.status === 'receiving' || this.status === 'playing')
        },
    },
    //
    watch: {
        /** 父组件换了房间码时同步 */
        roomId(v) {
            console.log('roomId changed to', v)
        },
        /** 状态变化通知父组件（父组件靠它刷新状态文字，不能直接读 $refs） */
        status(v) {
            this.$emit('status-change', v)
        },
        /** 传输方式变化通知父组件 */
        transport(v) {
            this.$emit('transport-change', v)
        },
    },
    //
    data() {
        return {
            mimeType: pickBroadcastMimeType(),
            bvid: "",
            status: "idle",
            isBroadcast: false,
            count: 0,
            // roomId 是 prop（由父组件持有），这里不再重复声明
            stream: null,
            mediaRecorder: null,
            recorderStopping: false,
            closeResolver: null,
            pendingSends: 0,
            mediaSource: null,
            sourceBuffer: null,
            objectUrl: "",
            pendingQueue: [],
            mediaErrorLogged: false,
            ws: null,
            wssuri: "",
            transport: "none",
            p2pJoined: false,
            datalist: [],
            isJoinRoom: false,
            stuckTimer: null,
        }
    },
    mounted() {
        console.log('on mounted', this.uid, 'mimeType =', this.mimeType)
        this.setId(`bv_${this.uid}`)
        window.addEventListener('focus', this.onWindowFocus)

        // 把初始状态也推给父组件（watcher 只在「变化」时触发）
        this.$emit('status-change', this.status)
        this.$emit('transport-change', this.transport)

        // 订阅远端 P2P 媒体（同一页面里主控端与客户端共用这个渲染进程，
        // 所以按 roomId 过滤）
        //
        // 注意：注册返回 id，卸载时按 id 注销，避免组件重建后留下僵尸回调。
        if (window.main && window.main.p2pOnMedia) {
            this.mediaListenerId = window.main.p2pOnMedia((payload) => {
                const self = this
                if (self.mode !== "client") return
                if (!payload || payload.roomId !== self.roomId) return
                const blob = new Blob([payload.data], { type: 'video/webm' })
                self.datalist.push(blob)
                self.handleDataPushed()
            })
        }

        // 主播发来「init 段 + 关键帧尾巴」的兜底包时，之前那一段流要作废，
        // 否则两段流会被拼在一起，解码必然出错。
        if (window.main && window.main.p2pOnReset) {
            this.resetListenerId = window.main.p2pOnReset((payload) => {
                const self = this
                if (self.mode !== "client") return
                if (!payload || payload.roomId !== self.roomId) return
                console.log('p2p stream reset: 重建 MediaSource')
                self.resetMediaSource()
            })
        }
    },
    beforeUnmount() {
        window.removeEventListener('focus', this.onWindowFocus)
        this.stopStuckWatch()
        this.stopTransport()
        this.cleanupMediaSource()
        if (this.stream) {
            this.stream.getTracks().forEach((t) => t.stop())
            this.stream = null
        }
        if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
            try {
                this.mediaRecorder.stop()
            } catch (e) {
                // ignore
            }
        }
        // 精确注销媒体回调（否则组件重建会累积僵尸监听器）
        if (this.mediaListenerId && window.main && window.main.p2pOffMedia) {
            window.main.p2pOffMedia(this.mediaListenerId)
            this.mediaListenerId = 0
        }
        if (this.resetListenerId && window.main && window.main.p2pOffReset) {
            window.main.p2pOffReset(this.resetListenerId)
            this.resetListenerId = 0
        }
    },
}
</script>

<style scoped>
.bv {
    height: 100%;
    min-height: 0;
    display: flex;
}
</style>
