'use strict'
// 逐元素像素级对比度实测：直接读渲染结果。
//
// 做法：先用 CDP 量出某个元素的盒子，再截图，在该盒子里逐像素采样，
// 统计「出现最多的颜色」（背景）与「文字主色」的对比度。
// 这测的是真正画出来的那几个像素，而不是 CSS 里声明的值。
//
// 文字主色怎么取：取盒子里与背景色差最大的那一批像素（>= 最大色差的 90%），
// 再取它们各通道的中位数。
// 以前是直接取「色差最大的单个像素」——那一个像素可能是抗锯齿的边缘，
// 也可能是输入框里的一根光标，取到它算出来的比值毫无意义
// （实测：空输入框 6.71:1，填了内容后变成 16.08:1，其实测到的是输入的文字）。
//
// 阈值为什么是 90%：在实测里，60% 阈值会把大量「半覆盖」的抗锯齿像素算进来，
// 取出来的中位色比声明色浅一截（--muted 声明 rgb(109,109,120)，
// 60% 阈值量到 rgb(146,146,154)，比值 3.09:1；90% 阈值量到 rgb(109,109,120)，
// 比值 5.11:1，与声明色一致）。所以阈值取 90%。
//
// 截图不可信时不要给结论：CDP 的 Page.captureScreenshot 在某些环境里会画出
// 「坏块」（大片纯黑），这时候量出来的比值是没有意义的。所以每个盒子都会
// 拿「截图里最多的颜色」和「计算样式里的背景色」对照，对不上就报
// 「截图不完整」，不给比值。想避开这个坑可以用 --screen 模式：直接抓桌面
// 窗口那块屏幕像素（需要窗口在前台）。
//
// 用法：
//   node scripts\text-contrast-pixels.js <port> <selector> [selector...]
//   node scripts\text-contrast-pixels.js <port> --placeholder <selector> [...]
//     --placeholder：测占位符颜色（用 getComputedStyle(el, '::placeholder')），
//     不看盒子里画出来的像素，所以输入框有内容时也不会被输入文字干扰。
//   node scripts\text-contrast-pixels.js <port> --screen [--pid <pid>] <selector> [...]
//     --screen：不用 CDP 截图，改抓桌面像素（要求窗口在前台，脚本会自己置前）。
const http = require('http')
const zlib = require('zlib')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const WebSocket = require('ws')

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = ''
            res.on('data', (c) => (body += c))
            res.on('end', () => { try { resolve(JSON.parse(body)) } catch (e) { reject(e) } })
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
        }
        if (type === 'IDAT') idat.push(data)
        if (type === 'IEND') break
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
            const c = i >= channels ? prev[i - stride] : 0
            let v = line[i]
            if (filter === 1) v = (v + a) & 0xff
            else if (filter === 2) v = (v + b) & 0xff
            else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff
            else if (filter === 4) {
                const p = a + b - c
                const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
                v = (v + ((pa <= pb && pa <= pc ? a : pb <= pc ? b : c))) & 0xff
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
/** 取中位数 */
function median(values) {
    if (!values.length) return 0
    const v = values.slice().sort((a, b) => a - b)
    const mid = Math.floor(v.length / 2)
    return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2)
}
/** 把 'rgb(1, 2, 3)' / 'rgba(1, 2, 3, 0.5)' 解析成 [r,g,b] */
function parseCssColor(s) {
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(String(s || ''))
    if (!m) return null
    return [Math.round(+m[1]), Math.round(+m[2]), Math.round(+m[3])]
}

const STRONG = 0.9 // 强像素阈值：与背景色差 >= 最大色差的 90%

/** 抓桌面窗口那块屏幕像素（绕开 CDP 截图的坏块问题） */
function grabScreen(pid) {
    const ps = `
param([int]$ProcId = 0, [string]$Out = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Grab3 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
"@
if ($ProcId -le 0) {
  $p = Get-Process hecate-app -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
} else {
  $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
}
if (-not $p) { Write-Output 'NO_PROCESS'; exit 1 }
$h = $p.MainWindowHandle
if ($h -eq 0) { Write-Output 'NO_WINDOW'; exit 1 }
[void][Grab3]::ShowWindow($h, 9)
[void][Grab3]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 900
$cr = New-Object Grab3+RECT
[void][Grab3]::GetClientRect($h, [ref]$cr)
$pt = New-Object Grab3+POINT
$pt.X = 0; $pt.Y = 0
[void][Grab3]::ClientToScreen($h, [ref]$pt)
$x = [int]$pt.X; $y = [int]$pt.Y; $w = [int]($cr.Right - $cr.Left); $ht = [int]($cr.Bottom - $cr.Top)
if ($w -le 0 -or $ht -le 0) { Write-Output 'BAD_RECT'; exit 1 }
$bmp = New-Object System.Drawing.Bitmap($w, $ht)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $ht)))
$g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Output "SAVED $w $ht"
`
    const psFile = path.join(os.tmpdir(), `hecate-grab-${process.pid}.ps1`)
    const pngFile = path.join(os.tmpdir(), `hecate-grab-${process.pid}.png`)
    fs.writeFileSync(psFile, ps, 'utf8')
    try {
        const out = execFileSync('pwsh', ['-NoProfile', '-File', psFile, '-ProcId', String(pid), '-Out', pngFile], {
            encoding: 'utf8',
        })
        if (!/SAVED/.test(out)) throw new Error('抓屏失败: ' + out.trim())
        const buf = fs.readFileSync(pngFile)
        return { buf, tmp: [psFile, pngFile] }
    } finally {
        for (const f of [psFile, pngFile]) {
            try { fs.unlinkSync(f) } catch (e) { /* 临时文件删不掉就留着 */ }
        }
    }
}

async function main() {
    const port = process.argv[2]
    const args = process.argv.slice(3)
    const placeholderMode = args.includes('--placeholder')
    const screenMode = args.includes('--screen')
    const pidIdx = args.indexOf('--pid')
    const pid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : 0
    const selectors = args.filter((a, i) => {
        if (a === '--placeholder' || a === '--screen') return false
        if (a === '--pid') return false
        if (pidIdx >= 0 && i === pidIdx + 1) return false
        return true
    })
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

    const theme = await evaluate("document.documentElement.getAttribute('data-theme')")
    let img
    let captureNote = 'CDP 截图'
    if (screenMode) {
        const grab = grabScreen(pid)
        img = decodePng(grab.buf)
        captureNote = '桌面截图'
    } else {
        await send('Page.enable')
        const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
        img = decodePng(Buffer.from(shot.data, 'base64'))
    }

    console.log(`主题=${theme} 截图尺寸=${img.w}x${img.h} 取图方式=${captureNote}${placeholderMode ? ' 模式=占位符' : ''}`)
    let problems = 0
    for (const sel of selectors) {
        const rectJson = await evaluate(
            `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'null';` +
            ` const r = el.getBoundingClientRect();` +
            ` const cs = getComputedStyle(el);` +
            ` let bgEl = el, bg = cs.backgroundColor;` +
            ` while (bgEl && bg === 'rgba(0, 0, 0, 0)') { bgEl = bgEl.parentElement; bg = bgEl ? getComputedStyle(bgEl).backgroundColor : bg; }` +
            ` return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),` +
            ` font: cs.fontSize, text: (el.innerText || '').replace(/\\s+/g, ' ').slice(0, 24),` +
            ` color: cs.color, bg: bg,` +
            ` value: (el.value === undefined ? '' : String(el.value)).slice(0, 24),` +
            ` phColor: (function () { try { return getComputedStyle(el, '::placeholder').color } catch (e) { return '' } })() }); })()`
        )
        if (rectJson === 'null') {
            console.log(`${sel}\t(元素不存在)`)
            problems++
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
            problems++
            continue
        }
        // 背景 = 出现最多的颜色
        let bgKey = null
        let bgCount = -1
        for (const [k, c] of counts) {
            if (c > bgCount) { bgCount = c; bgKey = k }
        }
        const bg = bgKey.split(',').map(Number)

        // 截图可信度：截图里最多的颜色要和计算样式里的背景色对得上
        const declaredBg = parseCssColor(rect.bg)
        const bgMismatch = declaredBg ? dist(bg, declaredBg) : 0
        if (declaredBg && bgMismatch > 40) {
            console.log(`${sel}\t截图不完整：截图背景 rgb(${bg}) 与计算样式背景 ${rect.bg} 不符（色差 ${bgMismatch.toFixed(0)}），不给比值`)
            problems++
            continue
        }

        let fg
        let mode
        if (placeholderMode) {
            fg = parseCssColor(rect.phColor)
            mode = '占位符声明色'
            if (!fg) {
                console.log(`${sel}\t(读不到 ::placeholder 颜色)`)
                problems++
                continue
            }
        } else {
            // 文字主色：与背景色差最大的那一批像素（>= 最大色差的 90%）的各通道中位数
            let dmax = 0
            for (const p of pixels) dmax = Math.max(dmax, dist(p, bg))
            const strong = pixels.filter((p) => dist(p, bg) >= STRONG * dmax)
            if (!strong.length) {
                console.log(`${sel}\t(盒子里没有可测的文字像素)`)
                problems++
                continue
            }
            // 文字不会占满整个盒子：强像素里如果有一大片同色（截图坏块），
            // 那量到的不是文字，报出来而不是给一个假比值
            const cluster = new Map()
            for (const p of strong) {
                const k = p.join(',')
                cluster.set(k, (cluster.get(k) || 0) + 1)
            }
            const [topKey, topCount] = [...cluster.entries()].sort((a, b) => b[1] - a[1])[0]
            if (topCount / pixels.length > 0.2) {
                console.log(`${sel}\t截图疑似有坏块：盒子里 ${(topCount / pixels.length * 100).toFixed(0)}% 是同一片纯色 rgb(${topKey})，不给比值`)
                problems++
                continue
            }
            fg = [
                median(strong.map((p) => p[0])),
                median(strong.map((p) => p[1])),
                median(strong.map((p) => p[2])),
            ]
            mode = `像素(${strong.length}个)`
        }

        const r = ratio(fg, bg)
        const ok = r >= 4.5 ? 'OK  ' : '低  '
        // 元素里有内容时，量到的就是那行内容，不是占位符——写清楚，免得读数被误用
        const note = rect.value ? '  ← 元素有输入内容，测的是输入文字（不是占位符）' : ''
        console.log(
            `${ok}${sel}\t${rect.text}\t字号=${rect.font}\t声明色=${rect.color}\t背景=rgb(${bg})\t文字色=${mode} rgb(${fg})\t实测对比度=${r.toFixed(2)}:1${note}`
        )
    }
    ws.close()
    if (problems) process.exit(1)
}

main().catch((e) => {
    console.error('FAILED:', e.message)
    process.exit(1)
})
