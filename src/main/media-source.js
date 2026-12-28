'use strict'

//
// 主进程：本地视频目录枚举 + `hecate-media://` 文件协议
//
// 这个模块支撑「不开摄像头、改为轮播本地视频目录」这条直播源。
// 设计文档：docs/playlist-broadcast.zh-CN.md（§4）
//
// 三条硬约束（都来自实测，改动前先想清楚）：
//
//  1. **URL 里永远不含文件系统路径。**
//     协议 URL 形如 `hecate-media://f/<id>`，`<id>` 是主进程内部的自增计数，
//     真实绝对路径只存在本模块的 id 表里。这样一来目录穿越、`..` 序列、
//     软链接 / junction 逃逸在**结构上**就不可能发生 —— 不是靠黑名单过滤。
//
//  2. **必须支持 Range。**
//     电影文件动辄 2 GB 以上，Chromium 的媒体栈要能 seek，而且不能把整个文件
//     读进内存。没有 Range 的话，一次请求就能把 2.3 GB 塞进渲染层。
//
//  3. **`registerSchemesAsPrivileged` 必须在 app ready 之前调用。**
//     所以本模块必须在 `src/main/index.js` 的**模块级**被 require
//     （index.js 的 app.whenReady() 在模块级代码之后才跑）。
//
// 不用 `file://`：file:// 给渲染层的是不透明 origin，会污染 canvas，
// canvas.captureStream() 的结果就没法重新编码（实测事实 P2）。
// 也不关 `webSecurity`。
//

const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const { Readable } = require('stream')

const { protocol, ipcMain, dialog, BrowserWindow } = require('electron')

const { logger } = require('./log')

/** 自定义协议名。渲染层用 `hecate-media://f/<id>` 取文件。 */
const SCHEME = 'hecate-media'

/**
 * 必须在 app ready 之前调用，否则 Electron 抛错。
 * 放在模块顶层 = 本文件被 require 的那一刻就生效。
 */
protocol.registerSchemesAsPrivileged([
    {
        scheme: SCHEME,
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
            bypassCSP: true,
            corsEnabled: true,
        },
    },
])

// ---------------------------------------------------------------------------
// 目录枚举
// ---------------------------------------------------------------------------

/** 视频扩展名白名单（首版不含 mkv 之外的冷门容器，避免踩解码器的坑） */
const VIDEO_EXTENSIONS = new Set([
    'mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'flv', 'wmv', 'mpg', 'mpeg', 'ts', 'm2ts',
])

/**
 * id -> 文件记录。
 * 只存在主进程里；渲染层拿到的只有不透明 id。
 */
const fileTable = new Map()

/**
 * 绝对路径 -> id。
 * 同一个目录重复枚举时靠它复用 id（否则正在播放的 URL 会在重新枚举后失效）。
 */
const pathIndex = new Map()

/** 当前 id 表对应的目录（换目录就清表） */
let currentDir = ''

/** id 自增序号，转 base36 让 id 短一点 */
let idSeq = 0

function nextId() {
    idSeq += 1
    return 'm' + idSeq.toString(36)
}

/**
 * 自然排序：`第2部` 排在 `第10部` 前面。
 * 用 Intl 的 numeric 排序，不自己写数字解析（那堆前导零、罗马数字的坑不值当）。
 */
function compareByName(a, b) {
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * 枚举目录下的视频文件（深度 1，不递归）。
 *
 * @param {string} dir 目录路径（可以是用户手输的 `S:/share`）
 * @returns {Promise<{ok:boolean, dir?:string, files?:Array, error?:string}>}
 */
async function listDirectory(dir) {
    const raw = String(dir || '').trim()
    if (!raw) return { ok: false, error: 'empty dir' }

    const abs = path.resolve(raw)

    let stat
    try {
        stat = await fsp.stat(abs)
    } catch (err) {
        return { ok: false, error: `stat failed: ${err.code || err.message}` }
    }
    if (!stat.isDirectory()) return { ok: false, error: 'not a directory' }

    let entries
    try {
        entries = await fsp.readdir(abs, { withFileTypes: true })
    } catch (err) {
        return { ok: false, error: `readdir failed: ${err.code || err.message}` }
    }

    const candidates = []
    for (const entry of entries) {
        // 只取普通文件：目录联接（junction）和符号链接都不收
        if (!entry.isFile()) continue
        const ext = path.extname(entry.name).slice(1).toLowerCase()
        if (!VIDEO_EXTENSIONS.has(ext)) continue
        const full = path.join(abs, entry.name)
        let size = 0
        try {
            size = (await fsp.stat(full)).size
        } catch (err) {
            // 读不到大小不算致命：文件可能正被占用或已被删
            logger.warn(`media-source: stat size failed for ${full}: ${err.code || err.message}`)
        }
        candidates.push({ name: entry.name, path: full, size })
    }

    candidates.sort(compareByName)

    // 注意：**这里不清 id 表**。
    // 原设计是「换了目录就清空 id 表」，实测下来这条规则有副作用：
    // 渲染层只要再枚举一次别的目录（比如用户点「重新扫描」），正在播放的文件的
    // id 就全部失效 → 解码器立刻报错 → 整场轮播中断。
    // 所以改成：id 一旦发出就一直有效，直到显式 clearDirectory()（停止轮播时调用）。
    // id 是不透明的、只指向「用户明确列出来过」的文件，留着不会越权。
    if (abs !== currentDir) {
        currentDir = abs
    }

    const files = []
    for (const c of candidates) {
        let id = pathIndex.get(c.path)
        if (!id) {
            id = nextId()
            pathIndex.set(c.path, id)
        }
        const record = { id, name: c.name, path: c.path, size: c.size }
        fileTable.set(id, record)
        files.push({ id, name: c.name, path: c.path, size: c.size })
    }

    // 同样**不**在这里删「这次没枚举到的旧文件」的 id：
    // 那会把正在播放的文件 id 作废（渲染层枚举一次别的目录就会踩到）。
    // 要清空请显式调用 clearDirectory()（停止轮播时）。

    logger.info(`media-source: listed ${files.length} file(s) in ${abs}`)
    return { ok: true, dir: abs, files }
}

/**
 * 弹目录选择框。
 * @returns {Promise<{ok:boolean, dir?:string, cancelled?:boolean, error?:string}>}
 */
async function pickDirectory() {
    try {
        const parent = BrowserWindow.getFocusedWindow() || undefined
        const res = parent
            ? await dialog.showOpenDialog(parent, { properties: ['openDirectory'] })
            : await dialog.showOpenDialog({ properties: ['openDirectory'] })
        if (res.canceled || !res.filePaths.length) return { ok: false, cancelled: true }
        return { ok: true, dir: res.filePaths[0] }
    } catch (err) {
        return { ok: false, error: String((err && err.message) || err) }
    }
}

/**
 * 清空 id 表。
 *
 * 什么时候用：停止轮播 / 用户换目录并确认重新开播时。
 * **不要**在每次枚举时调用 —— 那会让正在播放的文件 id 当场失效。
 */
function clearDirectory() {
    fileTable.clear()
    pathIndex.clear()
    currentDir = ''
}

// ---------------------------------------------------------------------------
// `hecate-media://` 协议
// ---------------------------------------------------------------------------

function contentTypeFor(filePath) {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    switch (ext) {
        case 'mp4':
        case 'm4v':
            return 'video/mp4'
        case 'webm':
            return 'video/webm'
        case 'mkv':
            return 'video/x-matroska'
        case 'mov':
            return 'video/quicktime'
        case 'ts':
        case 'm2ts':
            return 'video/mp2t'
        default:
            return 'application/octet-stream'
    }
}

/**
 * 解析 Range 头。
 * @returns {{start:number,end:number}|null} null = 没有 Range / 语法不认识
 */
function parseRange(header, size) {
    if (!header) return null
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
    if (!m) return null

    const startStr = m[1]
    const endStr = m[2]

    let start
    let end
    if (startStr === '') {
        // 后缀范围：bytes=-N → 最后 N 字节
        const len = Number.parseInt(endStr, 10)
        if (!Number.isFinite(len) || len <= 0) return null
        start = Math.max(0, size - len)
        end = size - 1
    } else {
        start = Number.parseInt(startStr, 10)
        end = endStr === '' ? size - 1 : Number.parseInt(endStr, 10)
    }

    if (!Number.isFinite(start) || !Number.isFinite(end)) return null
    if (size <= 0) return null
    if (start >= size) return null
    if (end > size - 1) end = size - 1
    if (start > end) return null
    return { start, end }
}

/**
 * 取文件当前大小（文件可能已被删除）。
 * @returns {Promise<number>} -1 = 读不到
 */
async function currentSize(record) {
    try {
        const st = await fsp.stat(record.path)
        record.size = st.size
        return st.size
    } catch (err) {
        return -1
    }
}

/**
 * 协议请求处理。
 *
 * URL 形态：`hecate-media://f/<id>`（standard scheme → host 是 `f`，path 是 `/<id>`）
 */
async function handleMediaRequest(request) {
    const url = new URL(request.url)
    const id = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
    const record = id ? fileTable.get(id) : null

    logger.debug(
        `media-source: request url=${request.url} host=${url.host} pathname=${url.pathname} id=${id} known=${!!record}`
    )

    const cors = {
        'access-control-allow-origin': '*',
        // Content-Range / Content-Length 不是 CORS 安全响应头，
        // 不显式 expose 的话渲染层 fetch() 读不到（跨源场景）。
        'access-control-expose-headers': 'content-range, content-length, accept-ranges, content-type',
    }

    if (!record) {
        return new Response('not found', {
            status: 404,
            headers: { ...cors, 'content-type': 'text/plain; charset=utf-8' },
        })
    }

    const size = await currentSize(record)
    if (size < 0) {
        // 文件在枚举之后被删了 / 读不到了
        return new Response('gone', {
            status: 404,
            headers: { ...cors, 'content-type': 'text/plain; charset=utf-8' },
        })
    }

    const headers = {
        ...cors,
        'content-type': contentTypeFor(record.path),
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
    }

    const range = parseRange(request.headers.get('Range'), size)
    if (range) {
        const length = range.end - range.start + 1
        headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`
        headers['content-length'] = String(length)
        const stream = fs.createReadStream(record.path, { start: range.start, end: range.end })
        return new Response(Readable.toWeb(stream), { status: 206, headers })
    }

    headers['content-length'] = String(size)
    const stream = fs.createReadStream(record.path)
    return new Response(Readable.toWeb(stream), { status: 200, headers })
}

let protocolInstalled = false

/**
 * 注册协议处理器。**必须在 app ready 之后调用**
 * （protocol.handle 在 ready 前注册会抛错）。
 */
function installMediaProtocol() {
    if (protocolInstalled) return
    protocolInstalled = true
    protocol.handle(SCHEME, handleMediaRequest)
    logger.info(`media-source: protocol ${SCHEME}:// installed`)
}

// ---------------------------------------------------------------------------
// IPC（模块级注册，与 index.js 的约定一致：不在 createWindow 里重复注册）
// ---------------------------------------------------------------------------

ipcMain.handle('media:listDirectory', async (event, payload) => {
    try {
        return await listDirectory((payload && payload.dir) || '')
    } catch (err) {
        logger.error(`media:listDirectory failed: ${err && err.stack ? err.stack : err}`)
        return { ok: false, error: String((err && err.message) || err) }
    }
})

ipcMain.handle('media:pickDirectory', async () => {
    try {
        return await pickDirectory()
    } catch (err) {
        logger.error(`media:pickDirectory failed: ${err && err.stack ? err.stack : err}`)
        return { ok: false, error: String((err && err.message) || err) }
    }
})

module.exports = {
    SCHEME,
    installMediaProtocol,
    listDirectory,
    pickDirectory,
    clearDirectory,
    /** 供测试 / 探针用：把 hecate-media:// 的请求处理逻辑单独拿出来复用
     *  （普通 Chrome 里没有自定义协议，只能由 HTTP 服务转调本函数） */
    handleMediaRequest,
    /** 供测试 / 探针用：当前 id 表的规模 */
    tableSize() {
        return fileTable.size
    },
}
