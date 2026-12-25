'use strict';
// 取样截图里的像素颜色：自己解码 PNG（IHDR/IDAT + zlib inflate + unfilter），
// 拿到真实像素值，用于在没有目视手段时核对渲染结果。
//
// 用法：node scripts\pixel-probe.js <port> <x,y;x,y;...> [outPng]
//   <port>      目标实例的 CDP 端口（实例需带 --remote-debugging-port 启动）
//   <x,y;...>   要取样的像素坐标，分号分隔
//   [outPng]    可选：把这一帧截图另存为 PNG
//
// 输出：{ "size":[w,h], "samples":[{"x":..,"y":..,"rgb":[r,g,b]}] }
const http = require('http')
const fs = require('fs')
const zlib = require('zlib')
const WebSocket = require('ws')

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = ''
            res.on('data', (c) => (body += c))
            res.on('end', () => {
                try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
            })
        }).on('error', reject)
    })
}

/** 解码 PNG（8bit，colorType 2=RGB / 6=RGBA），返回 {w,h,channels,pixels} */
function decodePng(buf) {
    let pos = 8
    let ihdr = null
    const idat = []
    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos)
        const type = buf.toString('ascii', pos + 4, pos + 8)
        const data = buf.slice(pos + 8, pos + 8 + len)
        if (type === 'IHDR') {
            ihdr = {
                w: data.readUInt32BE(0),
                h: data.readUInt32BE(4),
                depth: data[8],
                color: data[9],
            }
        } else if (type === 'IDAT') {
            idat.push(data)
        } else if (type === 'IEND') break
        pos += 12 + len
    }
    if (!ihdr) throw new Error('no IHDR')
    if (ihdr.depth !== 8) throw new Error('unsupported bit depth ' + ihdr.depth)
    const channels = ihdr.color === 6 ? 4 : ihdr.color === 2 ? 3 : 0
    if (!channels) throw new Error('unsupported color type ' + ihdr.color)
    const raw = zlib.inflateSync(Buffer.concat(idat))
    const stride = ihdr.w * channels
    const out = Buffer.alloc(ihdr.h * stride)
    let prev = Buffer.alloc(stride)
    let rp = 0
    for (let y = 0; y < ihdr.h; y++) {
        const filter = raw[rp++]
        const line = raw.slice(rp, rp + stride)
        rp += stride
        const cur = Buffer.alloc(stride)
        for (let i = 0; i < stride; i++) {
            const a = i >= channels ? cur[i - channels] : 0
            const b = prev[i]
            const c = i >= channels ? prev[i - channels] : 0
            let v = line[i]
            if (filter === 1) v = (v + a) & 0xff
            else if (filter === 2) v = (v + b) & 0xff
            else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff
            else if (filter === 4) {
                const p = a + b - c
                const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
                v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
            }
            cur[i] = v
        }
        cur.copy(out, y * stride)
        prev = cur
    }
    return { w: ihdr.w, h: ihdr.h, channels, pixels: out }
}

async function main() {
    const port = process.argv[2]
    const points = (process.argv[3] || '10,10').split(';').map((s) => s.split(',').map(Number))
    const outPng = process.argv[4]
    const list = await getJson(`http://127.0.0.1:${port}/json/list`)
    const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) || list.find((t) => t.type === 'page')
    if (!page) throw new Error('找不到 page target')
    const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 })
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
    let id = 0
    const pending = new Map()
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString())
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id)
            pending.delete(msg.id)
            if (msg.error) reject(new Error(JSON.stringify(msg.error)))
            else resolve(msg.result)
        }
    })
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const mid = ++id
            pending.set(mid, { resolve, reject })
            ws.send(JSON.stringify({ id: mid, method, params }))
        })
    await send('Page.enable')
    const r = await send('Page.captureScreenshot', { format: 'png' })
    const buf = Buffer.from(r.data, 'base64')
    if (outPng) fs.writeFileSync(outPng, buf)
    const img = decodePng(buf)
    const out = points.map(([x, y]) => {
        const idx = y * img.w * img.channels + x * img.channels
        return { x, y, rgb: [img.pixels[idx], img.pixels[idx + 1], img.pixels[idx + 2]] }
    })
    console.log(JSON.stringify({ size: [img.w, img.h], samples: out }))
    ws.close()
}

main().catch((e) => {
    console.error('FAILED:', e.message)
    process.exit(1)
})
