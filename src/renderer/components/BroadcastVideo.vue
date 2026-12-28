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

        <!--
          源选择：摄像头 / 本地轮播（互斥）。

          为什么放在工具条里、而且只有开播前能切：MediaRecorder 在
          recorder.start() 时就绑定了轨道集合，没有 replaceTrack 这类 API，
          换源只能停掉重建 recorder —— 那会打断分片的连续性，观众端会花屏。
          轮播源**完全不调用 getUserMedia**，所以用它开播不需要摄像头权限。
        -->
        <div v-if="mode === 'server' && !isBroadcast" class="stage-source">
          <button
            type="button"
            class="stage-btn stage-src-btn"
            :class="{ 'is-on': sourceMode === 'camera' }"
            :title="t('bv.sourceCamera')"
            @click="setSourceMode('camera')"
          >
            <AppIcon name="camera" size="sm" />
          </button>
          <button
            type="button"
            class="stage-btn stage-src-btn"
            :class="{ 'is-on': sourceMode === 'playlist' }"
            :title="t('bv.sourcePlaylist')"
            @click="setSourceMode('playlist')"
          >
            <AppIcon name="play" size="sm" />
          </button>
        </div>

        <!--
          主播端：开播前选摄像头。

          为什么直播中不让换：MediaRecorder 在 recorder.start() 时就绑定了轨道集合，
          没有 replaceTrack 这类 API。换设备只能停掉重建 recorder，那会打断 WebM
          分片的连续性，观众端的 SourceBuffer 会花屏/报错。所以这里只在**未开播**时显示。

          为什么点开才去拿 label：Chromium 在摄像头权限授予前不给 label（枚举得到设备，
          但认不出是哪个）。要拿到 label 就得先开一次流，那会点亮摄像头指示灯——
          所以不无条件探测，等用户真的要用这个下拉框时再探。
        -->
        <label
          v-if="mode === 'server' && !isBroadcast && sourceMode === 'camera'"
          class="stage-device"
          :title="t('bv.camera')"
          @mousedown="ensureCameraLabels"
          @focusin="ensureCameraLabels"
        >
          <AppIcon name="camera" size="sm" />
          <select
            class="device-select"
            :value="cameraDeviceId"
            :disabled="cameras.length === 0"
            @change="onCameraChange"
          >
            <option value="">{{ t('bv.cameraAuto') }}</option>
            <option v-for="c in cameraOptions" :key="c.deviceId" :value="c.deviceId">{{ c.name }}</option>
          </select>
        </label>

        <!-- 直播中显示实际在用的摄像头（可能与用户所选不同：降级回默认时） -->
        <span v-if="mode === 'server' && isBroadcast && cameraName" class="stage-chip">
          {{ cameraName }}
        </span>

        <!-- 直播中显示正在播的文件（轮播源） -->
        <span v-if="mode === 'server' && isBroadcast && playlistNowPlaying" class="stage-chip">
          {{ playlistNowPlaying }}
        </span>

        <span v-if="roomId" class="stage-chip">{{ roomId }}</span>
      </div>

      <!--
        本地轮播的目录面板：只在主播端、开播前、选了「本地轮播」时出现。
        路径可以手填，也可以点「浏览」让主进程弹目录选择框。
      -->
      <div v-if="mode === 'server' && !isBroadcast && sourceMode === 'playlist'" class="pl-panel">
        <div class="pl-title">{{ t('bv.playlistTitle') }}</div>
        <div class="pl-row">
          <input
            class="pl-input"
            type="text"
            :value="playlistDir"
            :placeholder="t('bv.playlistDirPlaceholder')"
            @change="onPlaylistDirInput"
            @keyup.enter="onPlaylistDirInput"
          />
          <button type="button" class="pl-btn" @click="pickPlaylistDir">
            {{ t('bv.playlistBrowse') }}
          </button>
        </div>
        <div class="pl-list">
          <div v-if="!playlistDir" class="pl-hint">{{ t('bv.playlistNoDir') }}</div>
          <div v-else-if="!playlistFiles.length" class="pl-hint">{{ t('bv.playlistEmpty') }}</div>
          <template v-else>
            <div v-for="f in playlistFiles.slice(0, 8)" :key="f.id" class="pl-file">
              <span class="pl-file-name">{{ f.name }}</span>
              <span class="pl-file-size">{{ formatSize(f.size) }}</span>
            </div>
            <div class="pl-hint">{{ t('bv.playlistCount', { n: playlistFiles.length }) }}</div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<script>

import {
    tryGetUserMediaStream,
    listVideoInputs,
    probeVideoInputs,
    buildVideoConstraint,
    pickBroadcastMimeType,
    buildWsUri,
} from "../lib/media.js"

// 本地视频轮播播放器（不开摄像头，轮播本地目录里的视频）
import { PlaylistPlayer } from "../lib/playlist.js"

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
        // 摄像头选择（主播端）
        //
        // =============================================================
        //
        /**
         * 枚举摄像头列表（不点亮摄像头）。
         * 只在页面进入时做一次；label 拿不到时留给 ensureCameraLabels 兜底。
         */
        async loadCameras() {
            if (this.mode !== 'server') return
            const list = await listVideoInputs()
            this.cameras = list
            this.applySavedCamera(list)
        },
        /**
         * 用户真正要用下拉框时再来拿 label。
         *
         * Chromium 在摄像头权限授予前只给 deviceId、不给 label，
         * 拿 label 必须开一次流（会点亮摄像头指示灯），所以延迟到这里做。
         */
        async ensureCameraLabels() {
            if (this.mode !== 'server') return
            if (this.cameraLabelsProbed) return
            if (!this.cameras.length) {
                // 连设备都没枚举到，先再枚举一次
                await this.loadCameras()
                if (!this.cameras.length) return
            }
            if (this.cameras.some((c) => c.label)) {
                this.cameraLabelsProbed = true
                return
            }
            const list = await probeVideoInputs()
            this.cameras = list
            this.cameraLabelsProbed = true
            this.applySavedCamera(list)
        },
        /**
         * 恢复上次的选择：先按 deviceId 精确匹配，再按 label 兜底
         * （deviceId 可能因为换 USB 口 / 驱动更新而变，label 相对稳定）。
         */
        applySavedCamera(list) {
            const saved = this.loadCameraPreference()
            if (!saved.deviceId && !saved.label) return
            if (saved.deviceId && list.some((c) => c.deviceId === saved.deviceId)) {
                this.cameraDeviceId = saved.deviceId
                return
            }
            if (saved.label) {
                const byLabel = list.find((c) => c.label === saved.label)
                if (byLabel) {
                    this.cameraDeviceId = byLabel.deviceId
                }
            }
        },
        /** 用户换了选择：记下来（下次进房沿用） */
        onCameraChange(e) {
            const id = e && e.target ? e.target.value : ''
            this.cameraDeviceId = id || ''
            const dev = this.cameras.find((c) => c.deviceId === this.cameraDeviceId)
            this.saveCameraPreference({ deviceId: this.cameraDeviceId, label: dev ? dev.label : '' })
        },
        /** 设备热插拔：重新枚举，当前选中的设备没了就退回「系统默认」 */
        async onDeviceChange() {
            if (this.mode !== 'server') return
            const list = await listVideoInputs()
            this.cameras = list
            if (this.cameraDeviceId && !list.some((c) => c.deviceId === this.cameraDeviceId)) {
                this.cameraDeviceId = ''
                this.saveCameraPreference({ deviceId: '', label: '' })
                this.$emit('error', 'err.cameraGone')
            }
        },
        /** 读上次的选择（localStorage：和语言选择一样，机器本地、立即生效） */
        loadCameraPreference() {
            try {
                return {
                    deviceId: window.localStorage.getItem('hecate.cameraDeviceId') || '',
                    label: window.localStorage.getItem('hecate.cameraLabel') || '',
                }
            } catch (e) {
                return { deviceId: '', label: '' }
            }
        },
        /** 存这次的选择 */
        saveCameraPreference(pref) {
            try {
                window.localStorage.setItem('hecate.cameraDeviceId', pref.deviceId || '')
                window.localStorage.setItem('hecate.cameraLabel', pref.label || '')
            } catch (e) {
                /* localStorage 不可用时忽略：只是不记忆而已 */
            }
        },
        // =============================================================
        // 直播源：摄像头 / 本地轮播
        // =============================================================
        //
        // 切源只在开播前允许（见模板里的注释：MediaRecorder 一旦 start 就绑定了轨道集合）。
        //
        setSourceMode(mode) {
            if (this.isBroadcast) return
            if (this.sourceMode === mode) return
            this.sourceMode = mode
            console.log('source mode ->', mode)
            if (mode === 'playlist' && !this.playlistDir) {
                // 预填上次用的目录
                const saved = this.loadPlaylistDirPref()
                if (saved) this.applyPlaylistDir(saved)
            }
        },
        /** 读上次用的轮播目录（localStorage：机器本地、立即生效） */
        loadPlaylistDirPref() {
            try {
                return window.localStorage.getItem('hecate.playlistDir') || ''
            } catch (e) {
                return ''
            }
        },
        savePlaylistDirPref(dir) {
            try {
                window.localStorage.setItem('hecate.playlistDir', dir || '')
            } catch (e) {
                /* localStorage 不可用时忽略：只是不记忆而已 */
            }
        },
        /** 「浏览」按钮：主进程弹目录选择框 */
        async pickPlaylistDir() {
            if (!window.main || !window.main.mediaPickDirectory) {
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            let res
            try {
                res = await window.main.mediaPickDirectory()
            } catch (e) {
                console.warn('mediaPickDirectory failed', e)
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            if (!res || !res.ok) {
                if (res && res.cancelled) return // 用户取消，不是错误
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            this.applyPlaylistDir(res.dir)
        },
        /** 路径输入框：回车或失焦 */
        onPlaylistDirInput(e) {
            const v = e && e.target ? e.target.value : this.playlistDir
            this.applyPlaylistDir(String(v || '').trim())
        },
        /** 枚举目录里的视频（走主进程的 media:listDirectory） */
        async applyPlaylistDir(dir) {
            if (!dir) {
                this.playlistDir = ''
                this.playlistFiles = []
                return
            }
            let listing
            try {
                listing = window.main && window.main.mediaListDirectory
                    ? await window.main.mediaListDirectory(dir)
                    : { ok: false, error: 'mediaListDirectory unavailable' }
            } catch (e) {
                console.warn('mediaListDirectory failed', e)
                listing = { ok: false, error: String((e && e.message) || e) }
            }
            if (!listing || !listing.ok) {
                this.playlistDir = dir
                this.playlistFiles = []
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            this.playlistDir = listing.dir || dir
            this.playlistFiles = listing.files || []
            this.savePlaylistDirPref(this.playlistDir)
            console.log('playlist dir', this.playlistDir, 'files', this.playlistFiles.length)
        },
        /** 起一个轮播源：返回合成好的 MediaStream，失败返回 null */
        async startPlaylistSource() {
            const self = this
            if (!self.playlistFiles.length) {
                self.$emit('error', 'err.playlistEmpty')
                return null
            }

            const player = new PlaylistPlayer({ width: 1280, height: 720, fps: 30 })
            player.onFileChange((name, index, total) => {
                self.playlistNowPlaying = t('bv.playlistNowPlaying', { name })
                console.log('playlist file ->', index + 1 + '/' + total, name)
            })
            player.onError((code, detail) => {
                console.warn('playlist error', code, detail)
                // playlist.js 的错误码统一映射到 err.* 键
                const key = 'err.' + String(code || '')
                if (code === 'playlistFileFailed') {
                    // 单个文件坏了就跳过，不打断整场
                    console.warn('skip broken file, continue playlist')
                    return
                }
                self.$emit('error', key)
            })
            player.load(self.playlistFiles)

            let stream
            try {
                stream = await player.start()
            } catch (e) {
                console.warn('playlist start failed', e)
                try { player.stop() } catch (e2) { /* ignore */ }
                self.$emit('error', 'err.playlistFailed')
                return null
            }
            self.playlistPlayer = player
            self.playlistNowPlaying = ''
            console.log('HE:PL source=playlist files=' + self.playlistFiles.length)
            return stream
        },
        /** 收尾：停掉轮播播放器 */
        stopPlaylistSource() {
            const player = this.playlistPlayer
            this.playlistPlayer = null
            this.playlistNowPlaying = ''
            if (!player) return
            try {
                player.stop()
            } catch (e) {
                console.warn('playlist stop failed', e)
            }
        },
        /** 文件大小显示 */
        formatSize(bytes) {
            const n = Number(bytes) || 0
            if (n < 1024) return n + ' B'
            if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
            if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
            return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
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

            let stream
            // 码率按源区分：256 kb/s 是给摄像头预览选的，用在 1280×720 的片子上会很难看
            let videoBitsPerSecond = 256000

            if (self.sourceMode === "playlist") {
                // 本地轮播：**完全不调用 getUserMedia**，所以用它开播不需要摄像头权限
                stream = await self.startPlaylistSource()
                if (!stream) {
                    self.status = "idle"
                    return
                }
                videoBitsPerSecond = 1500000
            } else {
                const audioConstraint = { echoCancellation: { exact: false } }
                // 用用户选的摄像头（deviceId 精确匹配）；没选就由系统挑默认设备
                let attempt = await tryGetUserMediaStream({
                    audio: audioConstraint,
                    video: buildVideoConstraint(self.cameraDeviceId),
                })

                // 指定的摄像头不可用（被拔了 / deviceId 失效）→ 退回系统默认再试一次
                if (!attempt.stream && self.cameraDeviceId) {
                    console.warn('selected camera unavailable, fallback to default:', attempt.error && attempt.error.name)
                    attempt = await tryGetUserMediaStream({
                        audio: audioConstraint,
                        video: buildVideoConstraint(''),
                    })
                    if (attempt.stream) {
                        self.$emit('error', 'err.cameraFallback')
                    }
                }

                stream = attempt.stream
                if (!stream) {
                    self.status = "idle"
                    const errName = attempt.error && attempt.error.name
                    if (errName === 'NotAllowedError' || errName === 'SecurityError') {
                        // 系统层面禁用/拒绝权限：退回默认也没用，提示去改系统设置
                        self.$emit('error', 'err.cameraDenied')
                    } else {
                        self.$emit('error', 'err.noDevices')
                    }
                    return
                }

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
                    // 实际用到的设备名（降级回默认时可能与用户所选不同，直播中要显示真实值）
                    self.cameraName = (vt && vt.label) || (vs && vs.deviceId) || ''
                } catch (e) {
                    console.warn('HE:CAM probe failed', e)
                }
            }

            self.stream = stream

            const video = self.$refs.video
            if (video) {
                video.srcObject = stream
                const p = video.play()
                if (p && p.catch) p.catch((e) => console.warn('preview play rejected', e))
            }

            const recorder = new MediaRecorder(stream, {
                mimeType: self.mimeType,
                videoBitsPerSecond: videoBitsPerSecond,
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
            // 轮播源：解码器元素与 AudioContext 要一起释放
            this.stopPlaylistSource()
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
        /**
         * 下拉框里的摄像头选项。
         *
         * 显示名优先用设备自己的 label（用户认得出来）；
         * label 拿不到（权限未授予）时退化成「摄像头 1 / 摄像头 2」这类序号名。
         * 同名设备靠 deviceId 区分，所以这里不把 label 当唯一标识。
         */
        cameraOptions() {
            return this.cameras.map((c, i) => ({
                deviceId: c.deviceId,
                name: c.label || t('bv.cameraUnnamed', { n: i + 1 }),
            }))
        },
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
            // 摄像头选择（主播端）
            cameras: [],
            cameraDeviceId: "",
            cameraName: "",
            cameraLabelsProbed: false,
            // 直播源：摄像头 / 本地轮播（互斥）
            sourceMode: "camera",
            // 本地轮播（主播端）
            playlistDir: "",
            playlistFiles: [],
            playlistPlayer: null,
            playlistNowPlaying: "",
            playlistBusy: false,
        }
    },
    mounted() {
        console.log('on mounted', this.uid, 'mimeType =', this.mimeType)
        this.setId(`bv_${this.uid}`)
        window.addEventListener('focus', this.onWindowFocus)

        // 主播端：枚举摄像头 + 监听热插拔
        if (this.mode === 'server') {
            this.loadCameras()
            if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
                navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange)
            }
        }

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
        if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
            navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange)
        }
        this.stopStuckWatch()
        this.stopTransport()
        this.cleanupMediaSource()
        this.stopPlaylistSource()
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

/* 源切换（摄像头 / 本地轮播）：与工具条里的按钮同一层级 */
.stage-source {
    display: flex;
    align-items: center;
    gap: 6px;
}

.stage-src-btn.is-on {
    background: rgba(47, 91, 255, 0.55);
    border-color: rgba(255, 255, 255, 0.45);
}

/* 本地轮播的目录面板：浮在舞台底部工具条之上 */
.pl-panel {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 56px;
    max-width: 520px;
    padding: 12px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
    color: var(--ink);
}

.pl-title {
    font-size: 12.5px;
    font-weight: 600;
    margin-bottom: 8px;
}

.pl-row {
    display: flex;
    gap: 8px;
    align-items: center;
}

.pl-input {
    flex: 1;
    min-width: 0;
    height: 30px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid var(--border-strong);
    background: var(--bg);
    color: var(--ink);
    font-size: 12.5px;
    outline: none;
}

.pl-input:focus {
    border-color: var(--accent);
}

.pl-btn {
    height: 30px;
    padding: 0 12px;
    border-radius: 8px;
    border: 1px solid var(--border-strong);
    background: var(--bg);
    color: var(--ink);
    font-size: 12.5px;
    cursor: pointer;
    white-space: nowrap;
}

.pl-btn:hover {
    background: var(--accent-soft);
    border-color: var(--accent);
}

.pl-list {
    margin-top: 8px;
    max-height: 132px;
    overflow-y: auto;
}

.pl-hint {
    font-size: 12px;
    color: var(--muted);
    padding: 3px 0;
}

.pl-file {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
    padding: 2px 0;
    color: var(--ink);
}

.pl-file-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pl-file-size {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--faint);
}
</style>
