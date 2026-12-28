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
        this.localAudio = false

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

        // 自动播放策略可能让 AudioContext 处于 suspended —— 那时音轨是静音的。
        // 尽力恢复一次；用户手势后再恢复一次（见 resumeAudio）。
        try {
            await ac.resume()
        } catch (err) {
            /* 恢复失败不致命：等用户手势 */
        }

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
     * 恢复 AudioContext（自动播放策略拦截时，等一次用户手势再调）。
     */
    async resumeAudio() {
        if (!this.ac) return false
        try {
            await this.ac.resume()
            return this.ac.state === 'running'
        } catch (err) {
            return false
        }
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
            trackStates: this.stream ? this.stream.getTracks().map((t) => ({ kind: t.kind, state: t.readyState })) : [],
        }
    }
}

export default PlaylistPlayer
