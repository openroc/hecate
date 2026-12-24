<template>
    <div :id="bvid" class="broadcast-video">

        <div class="container">
            <div class="row">
                <div class="col col-lg-12 autoshow">
                    <div class="text-start">
                        <button type="button" class="btn btn-primary" @click="openBroadcast()"
                            :disabled="isBroadcast">开启直播</button>
                        <button type="button" class="btn btn-primary" @click="closeBroadcast()"
                            :disabled="!isBroadcast">关闭直播</button>
                        <span>{{ roomId }}</span> <span>{{ status }}</span>
                    </div>
                </div>
            </div>
            <div class="row">

                <div class="col col-lg-6 dash">
                    <video ref="video" playsinline autoplay muted></video>
                </div>
                <div class="col col-lg-6 dash">
                    <div>

                    </div>
                </div>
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


export default {
    //
    name: 'BroadcastVideo',
    //
    props: {
        uid: String,
    },
    //
    methods: {
        // =============================================================
        // common
        // =============================================================
        //
        setRoomId(id) {
            this.roomId = id
        },
        //
        setId(id) {
            console.log('set current bv id to', id)
            this.bvid = id
        },
        //
        setClientMode() {
            console.log('set client mode')
            this.btcss = "hidden"
            this.mode = "client"
        },
        setServerMode() {
            console.log('set server mode')
            this.btcss = "visible"
            this.mode = "server"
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
                    return
                }
                console.log('p2p joined', self.roomId, JSON.stringify(res && res.diagnostics))
                self.p2pJoined = true
            }).catch((e) => {
                console.warn('p2p join error', e)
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
                alert('empty room id, please open broadcast room firstly!')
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
                alert('无法获取摄像头/麦克风设备')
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
                alert('empty room id, please input it!')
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
        },
        handleDataPushed() {
            const self = this
            if (!self.isJoinRoom) return
            if (self.datalist.length === 0) return

            const blobs = self.datalist
            self.datalist = []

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
            self.status = "receiving"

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
    data() {
        return {
            mimeType: pickBroadcastMimeType(),
            bvid: "",
            mode: "",
            btcss: "visible",
            status: "idle",
            isBroadcast: false,
            count: 0,
            roomId: "",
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

        // 订阅远端 P2P 媒体（同一页面里主控端与客户端共用这个渲染进程，
        // 所以按 roomId 过滤）
        if (window.main && window.main.p2pOnMedia) {
            window.main.p2pOnMedia((payload) => {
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
            window.main.p2pOnReset((payload) => {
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
    },
}
</script>

<!-- Add "scoped" attribute to limit CSS to this component only -->
<style scoped>
.dash {
    border: 1px #ccc dashed;
}

.autoshow {
    visibility: v-bind(btcss);
}
</style>
