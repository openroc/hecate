//
// 渲染层：本地视频轮播播放器
//
// 支撑「不开摄像头、改为轮播本地视频目录」这条直播源。
// 设计文档：docs/playlist-broadcast.zh-CN.md（§5 / §6）
//
// 三条硬约束（都是实测出来的，改之前先想清楚）：
//
//  1. **MediaRecorder 与 MediaElementSource 整个直播只创建一次。**
//     切文件只改 `video.src`。重建 recorder 会打断 WebM 分片连续性，观众端花屏
//     （实测事实 P3）。所以这里 start() 一次建好，之后再切多少个文件都不重建。
//
//  2. **解码器元素绝不 muted、绝不 volume = 0。**
//     `muted` 和 `volume=0` 都会把整场直播的声音掐掉（实测事实 P7）。
//     主播本机想静音，靠**不把音频节点连到 ac.destination**，而不是动解码器。
//
//  3. **canvas 绘制循环由 Worker 定时器驱动，不用 requestAnimationFrame。**
//     窗口转后台后 rAF 从 57.6 fps 掉到 22.1 fps，Worker 定时器稳在 30.1 fps
//     （实测事实 P8 / P9）。窗口真正 hidden 时也一样。
//
// 画面链路：解码器 <video> ──drawImage──▶ canvas ──captureStream(30)──▶ 视频轨
// 声音链路：解码器 <video> ──MediaElementSource──▶ node ──▶ MediaStreamAudioDestinationNode ──▶ 音轨
//

const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 720
const DEFAULT_FPS = 30

/**
 * Worker 唯一的职责：按固定间隔喊一声「该画了」。
 * 用 setInterval 而不是 rAF —— rAF 在窗口不可见时会被节流。
 */
const WORKER_SOURCE = `
let timer = null
self.onmessage = (e) => {
  const data = e.data || {}
  if (data.cmd === 'start') {
    if (timer) clearInterval(timer)
    const fps = data.fps || 30
    timer = setInterval(() => self.postMessage({ cmd: 'tick' }), Math.round(1000 / fps))
  } else if (data.cmd === 'stop') {
    if (timer) clearInterval(timer)
    timer = null
  }
}
`

/**
 * 把源画面等比缩放内切（letterbox）到目标画布。
 * @returns {boolean} 是否真的画了（源还没准备好时返回 false，保持黑帧）
 */
function drawLetterbox(ctx, video, width, height) {
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false
    const scale = Math.min(width / video.videoWidth, height / video.videoHeight)
    const dw = Math.round(video.videoWidth * scale)
    const dh = Math.round(video.videoHeight * scale)
    const dx = Math.round((width - dw) / 2)
    const dy = Math.round((height - dh) / 2)
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(video, dx, dy, dw, dh)
    return true
}

/**
 * 本地视频轮播播放器。
 *
 * 用法：
 *   const player = new PlaylistPlayer()
 *   player.onFileChange((name, index, total) => ...)
 *   player.onError((code, detail) => ...)
 *   player.load(files)          // files: [{ id, name, path, size }]
 *   const stream = await player.start()   // 交给 new MediaRecorder(stream, ...)
 *   ... 播完自动切下一个 ...
 *   player.stop()
 */
export class PlaylistPlayer {
    constructor(options = {}) {
        this.width = options.width || DEFAULT_WIDTH
        this.height = options.height || DEFAULT_HEIGHT
        this.fps = options.fps || DEFAULT_FPS
        this.scheme = options.scheme || 'hecate-media'
        /** 单个文件加载超时（毫秒）：坏文件既不报 error 也不 ready 时的兜底 */
        this.loadTimeout = options.loadTimeout || 15000

        /** @type {Array<{id:string,name:string,path:string,size:number}>} */
        this.files = []
        /** 当前正在播的文件下标；-1 = 还没开始 */
        this.index = -1

        this.started = false
        this.stopped = false

        /** 主播本机是否出声（默认不出声：电影声音只进直播流） */
        this.localAudio = !!options.localAudio
        /** 本机监听的输出设备 deviceId（'' = 系统默认） */
        this.sinkDeviceId = options.sinkDeviceId || ''
        /** 当前文件的音轨能不能解码：true/false/null（还没测） */
        this.currentHasAudio = null
        /**
         * 源码率（实测）：按解码器字节计数推出来的码率。
         * 结构 {videoBps, audioBps, totalBps, width, height, fps, sampleSeconds}；
         * 测不出来时整个字段是 null（不下结论）。
         */
        this.bitrate = null
        /** 码率采样定时器 */
        this._brTimer = null
        /** 采样基线：上一次采样时的字节计数 / 媒体时间 / 已呈现帧数 */
        this._brBase = null
        /** rVFC 统计到的已呈现帧数（用来算真实帧率） */
        this._brFrames = 0
        /**
         * 最近几次采样的原始增量（用来做时间加权平均）。
         * 每项 {vBytes, aBytes, dt, frames}：这一段媒体时间内多解了多少字节。
         * 视频是 VBR 的，1 秒窗口的读数会跟着关键帧忽高忽低，
         * 所以显示的是**最近 ~6 秒的时间加权均值**，不是某一秒的瞬时值。
         */
        this._brHistory = []

        /** @type {MediaStream|null} 交给 MediaRecorder 的那条合成流 */
        this.stream = null
        /** @type {HTMLVideoElement|null} 解码器（隐藏） */
        this.video = null
        /** @type {HTMLCanvasElement|null} 舞台画布 */
        this.canvas = null
        this.ctx = null
        /** @type {AudioContext|null} */
        this.ac = null
        this.sourceNode = null
        this.destinationNode = null
        this.monitorGain = null
        /** @type {Worker|null} */
        this.worker = null
        this.workerUrl = ''

        this._fileChangeCbs = []
        this._errorCbs = []
        /** 连续解码失败计数：用来判断「全部文件都坏了」 */
        this._failStreak = 0
        /** 正在切换中（避免 ended 与 skip 叠加触发两次切源） */
        this._switching = false
    }

    // ------------------------------------------------------------------
    // 事件
    // ------------------------------------------------------------------

    /**
     * 当前文件变了。
     * @param {(name:string, index:number, total:number) => void} cb
     */
    onFileChange(cb) {
        if (typeof cb !== 'function') return () => {}
        this._fileChangeCbs.push(cb)
        return () => {
            const i = this._fileChangeCbs.indexOf(cb)
            if (i >= 0) this._fileChangeCbs.splice(i, 1)
        }
    }

    /**
     * 出错了。
     * @param {(code:string, detail:object) => void} cb
     */
    onError(cb) {
        if (typeof cb !== 'function') return () => {}
        this._errorCbs.push(cb)
        return () => {
            const i = this._errorCbs.indexOf(cb)
            if (i >= 0) this._errorCbs.splice(i, 1)
        }
    }

    _emitFileChange(file, index, total) {
        for (const cb of this._fileChangeCbs.slice()) {
            try {
                cb(file.name, index, total)
            } catch (err) {
                console.warn('playlist onFileChange failed', err)
            }
        }
    }

    _emitError(code, detail) {
        for (const cb of this._errorCbs.slice()) {
            try {
                cb(code, detail || {})
            } catch (err) {
                console.warn('playlist onError failed', err)
            }
        }
    }

    // ------------------------------------------------------------------
    // 生命周期
    // ------------------------------------------------------------------

    /**
     * 装入文件列表（来自主进程 media:listDirectory 的结果）。
     * @param {Array<{id:string,name:string,path:string,size:number}>} files
     */
    load(files) {
        this.files = Array.isArray(files) ? files.slice() : []
        this.index = -1
        this._failStreak = 0
        return this.files.length
    }

    /**
     * 建图、建音频图，开始播放第一个文件。
     * @returns {Promise<MediaStream>} 交给 new MediaRecorder(stream, ...)
     */
    async start() {
        if (this.started) return this.stream
        if (!this.files.length) {
            this._emitError('playlistEmpty', {})
            throw new Error('playlist: no files loaded')
        }
        this.stopped = false

        // --- 画布 ---------------------------------------------------
        const canvas = document.createElement('canvas')
        canvas.width = this.width
        canvas.height = this.height
        const ctx = canvas.getContext('2d', { alpha: false })
        if (!ctx) throw new Error('playlist: 2d context unavailable')
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, this.width, this.height)
        this.canvas = canvas
        this.ctx = ctx

        // --- 解码器（隐藏） ------------------------------------------
        const video = document.createElement('video')
        // crossorigin=anonymous：让响应的 ACAO:* 生效，canvas 才不会被污染
        video.crossOrigin = 'anonymous'
        video.preload = 'auto'
        video.playsInline = true
        // 绝不 muted、绝不 volume=0（实测事实 P7：那样会掐掉整场直播的声音）
        video.muted = false
        video.volume = 1
        // 必须挂在 DOM 上：脱离文档的 <video> 在 Chromium 里解码不可靠
        video.setAttribute('data-hecate-playlist-decoder', '1')
        video.style.cssText = 'position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none;'
        document.body.appendChild(video)
        this.video = video

        video.addEventListener('ended', () => {
            if (this.stopped) return
            this.next()
        })

        // --- 音频图 ---------------------------------------------------
        const AudioCtor = window.AudioContext || window.webkitAudioContext
        if (!AudioCtor) throw new Error('playlist: AudioContext unavailable')
        const ac = new AudioCtor()
        this.ac = ac
        // createMediaElementSource 只能对一个元素调用一次 —— 所以解码器元素
        // 必须整个直播期保持同一个实例（约束 1）。
        const sourceNode = ac.createMediaElementSource(video)
        const destinationNode = ac.createMediaStreamDestination()
        sourceNode.connect(destinationNode)
        // 本机监听走一条增益为 0 的支路：想出声时把增益打开即可，
        // 不需要碰解码器元素的 muted / volume（约束 2）。
        const monitorGain = ac.createGain()
        monitorGain.gain.value = this.localAudio ? 1 : 0
        sourceNode.connect(monitorGain)
        monitorGain.connect(ac.destination)
        this.sourceNode = sourceNode
        this.destinationNode = destinationNode
        this.monitorGain = monitorGain

        // 指定本机监听的输出设备（Chromium 110+ / Electron 45 支持 AudioContext.setSinkId）。
        // 注意它只改 ac.destination 的落点 —— 上面那条进直播的 destinationNode 音轨不受影响。
        await this._applySink()

        // 自动播放策略可能让 AudioContext 处于 suspended —— 那时音轨是静音的。
        // 尽力恢复一次；用户手势后再恢复一次（见 resumeAudio）。
        // 注意：没有用户手势时 ac.resume() 的 promise 可能永远不落地，
        // 所以必须有超时兜底，不能把开播卡在这儿。
        await this._resumeWithTimeout(1500)

        // --- 画布采集 + Worker 绘制循环 -------------------------------
        const canvasStream = canvas.captureStream(this.fps)
        const worker = new Worker(URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' })))
        this.worker = worker
        this.workerUrl = worker.url || ''
        worker.onmessage = (e) => {
            if (!e.data || e.data.cmd !== 'tick') return
            this._paint()
        }
        worker.postMessage({ cmd: 'start', fps: this.fps })

        // --- 合成流 ---------------------------------------------------
        this.stream = new MediaStream([
            ...canvasStream.getVideoTracks(),
            ...destinationNode.stream.getAudioTracks(),
        ])

        this.started = true

        // 源码率计量（实测值，见 _sampleBitrate 的注释）
        this._startBitrateMeter()

        // 第一个文件
        await this.playFile(0)

        return this.stream
    }

    /**
     * 拆掉一切。
     *
     * 注意：**必须在 MediaRecorder 停完之后调用**。
     * 停轨会把录制端的轨道结束掉，提前调用会让最后一片冲不出去。
     * @param {{stopTracks?:boolean}} options stopTracks 默认 true
     */
    stop(options = {}) {
        const stopTracks = options.stopTracks !== false
        this.stopped = true
        this.started = false

        this._stopBitrateMeter()

        if (this.worker) {
            try {
                this.worker.postMessage({ cmd: 'stop' })
            } catch (err) {
                /* ignore */
            }
            this.worker.terminate()
            this.worker = null
        }
        if (this.workerUrl) {
            try {
                URL.revokeObjectURL(this.workerUrl)
            } catch (err) {
                /* ignore */
            }
            this.workerUrl = ''
        }

        if (this.video) {
            try {
                this.video.pause()
            } catch (err) {
                /* ignore */
            }
            try {
                this.video.removeAttribute('src')
                this.video.load()
            } catch (err) {
                /* ignore */
            }
            if (this.video.parentNode) this.video.parentNode.removeChild(this.video)
            this.video = null
        }

        if (this.sourceNode) {
            try {
                this.sourceNode.disconnect()
            } catch (err) {
                /* ignore */
            }
            this.sourceNode = null
        }
        if (this.monitorGain) {
            try {
                this.monitorGain.disconnect()
            } catch (err) {
                /* ignore */
            }
            this.monitorGain = null
        }
        this.destinationNode = null

        if (this.ac) {
            try {
                this.ac.close()
            } catch (err) {
                /* ignore */
            }
            this.ac = null
        }

        if (this.stream && stopTracks) {
            for (const track of this.stream.getTracks()) {
                try {
                    track.stop()
                } catch (err) {
                    /* ignore */
                }
            }
        }
        this.stream = null

        this.canvas = null
        this.ctx = null
        this._switching = false
    }

    // ------------------------------------------------------------------
    // 播放控制
    // ------------------------------------------------------------------

    /**
     * 播第 index 个文件（越界自动绕回，末尾回到开头 = 轮播）。
     * @param {number} index
     */
    async playFile(index) {
        if (this.stopped || !this.started) return
        const total = this.files.length
        if (!total) return

        const i = ((index % total) + total) % total
        const file = this.files[i]
        if (!file) return

        if (this._switching) return
        this._switching = true

        try {
            // 过渡帧：先涂黑，切换过程中画面是黑的而不是卡在上一帧
            this._paintBlack()

            const loaded = await this._loadFile(file)
            if (!loaded) {
                // 解码失败 → 跳过这个文件（不是致命错误）
                this._failStreak += 1
                this._emitError('playlistFileFailed', { name: file.name, index: i })
                if (this._failStreak >= total) {
                    this._emitError('playlistAllFailed', { total })
                    return
                }
                this._switching = false
                await this.playFile(i + 1)
                return
            }

            this._failStreak = 0
            this.index = i

            const played = await this._playCurrent()
            if (!played) {
                // 自动播放策略拒绝：提示一次，然后跳过这个文件
                this._emitError('playlistAutoplay', { name: file.name, index: i })
                this._switching = false
                await this.playFile(i + 1)
                return
            }

            this._emitFileChange(file, i, total)

            // 换了文件 → 码率基线重置，否则两次采样会跨文件算（两个文件的码率混在一起）
            this._resetBitrateBaseline()

            // 音轨能不能被解码 —— 解不了的话这一场就是静音直播，
            // 必须让用户知道（否则主播以为在直播有声，观众那边是静音）。
            const hasAudio = await this._detectAudioTrack()
            this.currentHasAudio = hasAudio
            if (hasAudio === false) {
                this._emitError('playlistNoAudio', { name: file.name, index: i })
            }
        } finally {
            this._switching = false
        }
    }

    /** 下一个文件（末尾回到开头） */
    next() {
        return this.playFile(this.index + 1)
    }

    /** 手动跳过 —— 与 next() 同义，保留独立名字给 UI 用 */
    skip() {
        return this.next()
    }

    // ------------------------------------------------------------------
    // 内部
    // ------------------------------------------------------------------

    /**
     * 把解码器指向某个文件并等待它能播。
     * **只改 src，不重建 recorder、不重建音频节点**（约束 1）。
     * @returns {Promise<boolean>} false = 解码失败
     */
    _loadFile(file) {
        const video = this.video
        if (!video) return Promise.resolve(false)

        const url = `${this.scheme}://f/${encodeURIComponent(file.id)}`

        return new Promise((resolve) => {
            let settled = false
            const finish = (ok) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                video.removeEventListener('loadeddata', onLoaded)
                video.removeEventListener('error', onError)
                resolve(ok)
            }
            const onLoaded = () => finish(true)
            const onError = () => finish(false)
            // 兜底超时：坏文件有时既不报 error 也不 ready，白等下去会卡死轮播
            const timer = setTimeout(() => finish(false), this.loadTimeout)

            video.addEventListener('loadeddata', onLoaded)
            video.addEventListener('error', onError)
            video.src = url
            video.load()
        })
    }

    /**
     * 播放当前文件。
     * 被自动播放策略拒绝时，先试着恢复 AudioContext 再重试一次。
     * @returns {Promise<boolean>}
     */
    async _playCurrent() {
        const video = this.video
        if (!video) return false
        try {
            await video.play()
            return true
        } catch (err) {
            if (this.ac && this.ac.state === 'suspended') {
                try {
                    await this.ac.resume()
                } catch (resumeErr) {
                    /* ignore */
                }
                try {
                    await video.play()
                    return true
                } catch (retryErr) {
                    return false
                }
            }
            return false
        }
    }

    /**
     * 判断当前文件的音轨能不能被解码。
     *
     * 手段：`video.captureStream()` 的音频轨数量。
     *
     * 为什么用这个：Chromium 解不了的音轨（实测 **AC-3 / Dolby Digital** —— 这个
     * Electron 45 / Chromium 156 版本压根不带 AC-3 解码器）会让元素**根本不产生
     * 音频轨**：不是「有轨但静音」，是压根没有轨。于是 WebAudio 图里没有信号，
     * 直播那条音轨是数字静音（实测 −91 dB），观众端同样一点声音都没有。
     *
     * 探针实测（同一容器、只换音轨编码，AAC 立体声 ↔ AC-3 5.1 来回切）：
     *   AAC 立体声 → captureStream 1 条音轨
     *   AC-3 5.1   → captureStream 0 条音轨
     *   切回 AAC   → 又变回 1 条（计数跟着文件刷新，不会留上一个文件的旧轨）
     *
     * @returns {Promise<boolean|null>} true=有可解码音轨，false=没有，null=测不出来
     */
    async _detectAudioTrack() {
        const video = this.video
        if (!video || typeof video.captureStream !== 'function') return null
        // 要等文件真的播起来，采集轨才会建出来；查太早会误判成「没音轨」。
        for (const waitMs of [600, 2000]) {
            await new Promise((r) => setTimeout(r, waitMs))
            const tracks = (() => {
                try {
                    return video.captureStream().getAudioTracks()
                } catch (err) {
                    // 这个平台不支持采集 —— 测不了就不下结论，别误报
                    return null
                }
            })()
            if (!tracks) return null
            if (tracks.length > 0) return true
        }
        return false
    }

    /**
     * 开始计量源码率。
     *
     * 手段：解码器的**字节计数**（Chromium 的 webkitVideoDecodedByteCount /
     * webkitAudioDecodedByteCount）——它们是「这个元素一共解了多少字节」，
     * 两次采样相减 = 这一段时间里解出来的比特数，除以这段时间的媒体时间
     * 就是码率。
     *
     * 为什么不用别的方式：
     *   - `canPlayType` 只告诉你能不能解，不给码率；
     *   - 容器头里的码率要 ffprobe 才能读，应用不带 ffmpeg；
     *   - 解码字节计数是**内容级**的：它量的是真正解出来的数据，
     *     跟你在这台机器上实际看到的画面是同一份。
     *
     * 注意：这个计数是**元素级累计**的，切文件不会归零 ——
     * 所以切文件后必须重置基线（_resetBitrateBaseline），否则一次采样会跨两个文件。
     */
    _startBitrateMeter() {
        this._stopBitrateMeter()
        this._resetBitrateBaseline()

        // 帧率：Chromium 的 requestVideoFrameCallback 每次「呈现了一帧」回调一次，
        // 拿回调次数除以媒体时间就是真实帧率（不是容器里声明的那个）。
        const video = this.video
        if (video && typeof video.requestVideoFrameCallback === 'function') {
            const onFrame = () => {
                this._brFrames += 1
                // 元素被换掉了（stop / 换文件）就不再续订
                if (this.video === video) {
                    try {
                        video.requestVideoFrameCallback(onFrame)
                    } catch (err) {
                        /* ignore */
                    }
                }
            }
            try {
                video.requestVideoFrameCallback(onFrame)
            } catch (err) {
                /* ignore */
            }
        }

        this._brTimer = setInterval(() => {
            try {
                this._sampleBitrate()
            } catch (err) {
                /* ignore：计量失败不许影响播放 */
            }
        }, 1000)
    }

    /** 停掉码率计量 */
    _stopBitrateMeter() {
        if (this._brTimer) {
            clearInterval(this._brTimer)
            this._brTimer = null
        }
        this._brBase = null
        this.bitrate = null
    }

    /** 重置采样基线（切文件时用） */
    _resetBitrateBaseline() {
        this._brBase = null
        this.bitrate = null
        // 历史窗口也要清：上一个文件的字节不能跟新文件混在一起平均
        this._brHistory = []
    }

    /**
     * 采一次码率样本。
     *
     * 分母用**媒体时间**（video.currentTime）而不是墙上时间：
     * 暂停时媒体时间不推进 → 不更新（否则会算出 0 或除零）；
     * 正常播放时媒体时间 ≈ 墙上时间，但用媒体时间更贴近「这一段内容多少比特」。
     */
    _sampleBitrate() {
        const video = this.video
        if (!video) return

        const vBytes = typeof video.webkitVideoDecodedByteCount === 'number'
            ? video.webkitVideoDecodedByteCount
            : null
        const aBytes = typeof video.webkitAudioDecodedByteCount === 'number'
            ? video.webkitAudioDecodedByteCount
            : null
        // 这个平台没有字节计数 → 测不了就不下结论（整个字段留 null）
        if (vBytes === null && aBytes === null) {
            this.bitrate = null
            return
        }

        const now = Date.now()
        const t = Number(video.currentTime) || 0
        const base = this._brBase
        if (!base) {
            this._brBase = { v: vBytes, a: aBytes, t, now, frames: this._brFrames }
            return
        }

        const dt = t - base.t
        const wall = (now - base.now) / 1000
        // 媒体时间没推进（暂停 / 卡住）→ 这次的样本没有意义，保留旧基线
        if (!(dt > 0.25) || !(wall > 0.5)) return

        const vBps = (vBytes !== null && base.v !== null)
            ? ((vBytes - base.v) * 8) / dt
            : null
        const aBps = (aBytes !== null && base.a !== null)
            ? ((aBytes - base.a) * 8) / dt
            : null

        // 存下这一段的**原始增量**，显示值用它做时间加权平均
        this._brHistory.push({
            vBytes: (vBytes !== null && base.v !== null) ? (vBytes - base.v) : 0,
            aBytes: (aBytes !== null && base.a !== null) ? (aBytes - base.a) : 0,
            dt,
            frames: this._brFrames - base.frames,
        })
        while (this._brHistory.length > 6) this._brHistory.shift()

        // 时间加权平均：把所有样本的字节加起来除以媒体时间总和。
        // （不是对每秒的码率求算术平均 —— 各段时长不一样时那会算错。）
        let vSum = 0
        let aSum = 0
        let tSum = 0
        let fSum = 0
        for (const h of this._brHistory) {
            vSum += h.vBytes
            aSum += h.aBytes
            tSum += h.dt
            fSum += h.frames
        }

        this.bitrate = {
            videoBps: tSum > 0 ? (vSum * 8) / tSum : vBps,
            audioBps: tSum > 0 ? (aSum * 8) / tSum : aBps,
            totalBps: tSum > 0 ? ((vSum + aSum) * 8) / tSum : ((vBps || 0) + (aBps || 0)),
            width: video.videoWidth || 0,
            height: video.videoHeight || 0,
            fps: tSum > 0 ? fSum / tSum : null,
            sampleSeconds: Number(tSum.toFixed(2)),
        }
        this._brBase = { v: vBytes, a: aBytes, t, now, frames: this._brFrames }
    }

    /** 画一帧（Worker 说该画了才画） */
    _paint() {
        if (!this.ctx || !this.video) return
        drawLetterbox(this.ctx, this.video, this.width, this.height)
    }

    /** 涂黑一帧（切换过渡 / 源还没准备好） */
    _paintBlack() {
        if (!this.ctx) return
        this.ctx.fillStyle = '#000'
        this.ctx.fillRect(0, 0, this.width, this.height)
    }

    /**
     * 打开 / 关闭本机出声（不动解码器元素的 muted / volume）。
     * @param {boolean} enabled
     */
    setLocalAudio(enabled) {
        this.localAudio = !!enabled
        if (this.monitorGain) {
            this.monitorGain.gain.value = this.localAudio ? 1 : 0
        }
    }

    /**
     * 指定本机监听走哪个输出设备。
     *
     * 用的是 AudioContext.setSinkId()：它只改 ac.destination 的落点，
     * 也就是 monitorGain 那条「本机监听支路」的出口。
     * 直播那条音轨（destinationNode → MediaRecorder）完全不受影响 ——
     * 实测（Electron 45.8.2）：切 sink 前后 MediaRecorder 收到的字节数一致，
     * 音轨 readyState 一直是 live。
     *
     * @param {string} deviceId '' 或 'default' = 系统默认输出
     * @returns {Promise<boolean>} 是否切成功
     */
    async setSinkDevice(deviceId) {
        this.sinkDeviceId = deviceId || ''
        return this._applySink()
    }

    /** 把当前 sinkDeviceId 真正应用到 AudioContext（带兜底） */
    async _applySink() {
        const ac = this.ac
        if (!ac || typeof ac.setSinkId !== 'function') return false
        const target = this.sinkDeviceId || 'default'
        try {
            // setSinkId() 同样是 promise，也可能永远不落地 —— 加超时兜底，不能把开播卡住
            await Promise.race([
                ac.setSinkId(target),
                new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
            ])
        } catch (err) {
            console.warn('playlist setSinkId failed:', target, err)
            // 设备多半是被拔掉了：退回系统默认，至少还有声音
            try {
                await ac.setSinkId('default')
                this.sinkDeviceId = ''
            } catch (e2) {
                /* 连默认都失败就算了 */
            }
            return false
        }
        const applied = ac.sinkId === target
        console.log('playlist sink ->', ac.sinkId, '(want ' + target + ')')
        return applied
    }

    /**
     * 恢复 AudioContext（自动播放策略拦截时，等一次用户手势再调）。
     *
     * 没有用户手势时 resume() 可能永不落地，所以同样加超时兜底。
     */
    async resumeAudio() {
        return this._resumeWithTimeout(1500)
    }

    /** 有界等待 resume()：最多等 ms 毫秒，绝不无限挂起 */
    async _resumeWithTimeout(ms) {
        const ac = this.ac
        if (!ac) return false
        try {
            await Promise.race([
                ac.resume(),
                new Promise((resolve) => setTimeout(() => resolve(null), ms)),
            ])
        } catch (err) {
            /* 恢复失败不致命：等用户手势 */
        }
        return ac.state === 'running'
    }

    /** 当前文件（没有则 null） */
    currentFile() {
        if (this.index < 0 || this.index >= this.files.length) return null
        return this.files[this.index]
    }

    /** 给探针 / 调试看的状态快照 */
    getState() {
        const video = this.video
        return {
            started: this.started,
            stopped: this.stopped,
            index: this.index,
            total: this.files.length,
            currentName: this.currentFile() ? this.currentFile().name : null,
            videoReadyState: video ? video.readyState : -1,
            videoPaused: video ? video.paused : null,
            videoWidth: video ? video.videoWidth : 0,
            videoHeight: video ? video.videoHeight : 0,
            currentTime: video ? Number(video.currentTime.toFixed(3)) : 0,
            audioState: this.ac ? this.ac.state : 'none',
            localAudio: this.localAudio,
            sinkDeviceId: this.sinkDeviceId,
            sinkId: this.ac ? (this.ac.sinkId || '') : '',
            currentHasAudio: this.currentHasAudio,
            bitrate: this.bitrate,
            trackStates: this.stream ? this.stream.getTracks().map((t) => ({ kind: t.kind, state: t.readyState })) : [],
        }
    }
}

export default PlaylistPlayer
