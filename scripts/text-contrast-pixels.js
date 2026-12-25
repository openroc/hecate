'use strict'
// 逐元素像素级对比度实测：直接读渲染结果。
//
// 做法：先用 CDP 量出某个元素的盒子，再截图，在该盒子里逐像素采样，
// 统计「出现最多的颜色」（背景）与「最偏离背景的颜色」（文字笔画）的
// 对比度。这测的是真正画出来的那几个像素，而不是 CSS 里声明的值。
//
// 用法：node scripts\text-contrast-pixels.js <port> <selector> [selector...]
// 例：node scripts\text-contrast-pixels.js 9461 ".home-note" ".field-hint"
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

function decodePng(buf) {
    let pos = 8
    let ihdr = null
    const idat = []
    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos)
        const type = buf.toString('ascii', pos + 4, pos + 8)
        const data = buf.slice(pos + 8, pos + 8 + len)
        if (type === 'IHDR') {
            ihdr = { w: data.readUInt32BE(0), h: data.readUInt32BE(4), depth: data[8], color: data[9] }
        } else if (type === 'IDAT') {
            idat.push(data)
        } else if (type === 'IEND') break
        pos += 12 + len
    }
    const channels = ihdr.color === 6 ? 4 : ihdr.color === 2 ? 3 : 0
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

function lum(rgb) {
    const ch = rgb.map((v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
function ratio(a, b) {
    const la = lum(a), lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}
function dist(a, b) {
    return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)
}

async function main() {
    const port = process.argv[2]
    const selectors = process.argv.slice(3)
    if (!selectors.length) throw new Error('至少给一个选择器')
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
    const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
        if (r.exceptionDetails) {
            const d = r.exceptionDetails
            throw new Error('eval 出错: ' + (d.exception && d.exception.description ? d.exception.description : d.text))
        }
        return r.result ? r.result.value : undefined
    }

    await send('Page.enable')
    const shot = await send('Page.captureScreenshot', { format: 'png' })
    const img = decodePng(Buffer.from(shot.data, 'base64'))
    const theme = await evaluate("document.documentElement.getAttribute('data-theme')")

    console.log(`主题=${theme} 截图尺寸=${img.w}x${img.h}`)
    for (const sel of selectors) {
        const rectJson = await evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'null';` +
            ` const r = el.getBoundingClientRect();` +
            ` return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),` +
            ` font: getComputedStyle(el).fontSize, text: (el.innerText || '').slice(0, 24) }); })()`
        )
        if (rectJson === 'null') {
            console.log(`${sel}\t(元素不存在)`)
            continue
        }
        const rect = JSON.parse(rectJson)
        const x0 = Math.max(0, rect.x)
        const y0 = Math.max(0, rect.y)
        const x1 = Math.min(img.w, rect.x + rect.w)
        const y1 = Math.min(img.h, rect.y + rect.h)
        const counts = new Map()
        const pixels = []
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                const i = y * img.w * img.channels + x * img.channels
                const rgb = [img.pixels[i], img.pixels[i + 1], img.pixels[i + 2]]
                pixels.push(rgb)
                const key = rgb.join(',')
                counts.set(key, (counts.get(key) || 0) + 1)
            }
        }
        if (!pixels.length) {
            console.log(`${sel}\t(盒子在画面外)`)
            continue
        }
        // 背景 = 出现最多的颜色；文字 = 与背景差异最大的颜色
        let bgKey = null
        let bgCount = -1
        for (const [k, c] of counts) {
            if (c > bgCount) { bgCount = c; bgKey = k }
        }
        const bg = bgKey.split(',').map(Number)
        let fg = bg
        let best = -1
        for (const p of pixels) {
            const d = dist(p, bg)
            if (d > best) { best = d; fg = p }
        }
        const r = ratio(fg, bg)
        const ok = r >= 4.5 ? 'OK  ' : '低  '
        console.log(
            `${ok}${sel}\t${rect.text}\t字号=${rect.font}\t背景=rgb(${bg})\t最亮笔画=rgb(${fg})\t实测对比度=${r.toFixed(2)}:1`
        )
    }
    ws.close()
}

main().catch((e) => {
    console.error('FAILED:', e.message)
    process.exit(1)
})
