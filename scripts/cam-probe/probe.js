// 真实摄像头探测（阶段日志写文件 + 硬超时，避免整体挂死）
//
// 用法：
//   node_modules\electron\dist\electron.exe scripts\cam-probe
// 结果写到系统临时目录：%TEMP%\hecate-cam-probe\{probe-stage.log,probe-result.txt}
const fs = require('fs')
const os = require('os')
const path = require('path')
const { app, BrowserWindow, session } = require('electron')

const OUT_DIR = path.join(os.tmpdir(), 'hecate-cam-probe')
try { fs.mkdirSync(OUT_DIR, { recursive: true }) } catch (e) {}
const OUT = path.join(OUT_DIR, 'probe-result.txt')
const LOG = path.join(OUT_DIR, 'probe-stage.log')
try { fs.writeFileSync(OUT, '') } catch (e) {}
try { fs.writeFileSync(LOG, '') } catch (e) {}

function stage(s) {
  const line = new Date().toISOString() + ' ' + s
  try { fs.appendFileSync(LOG, line + '\n') } catch (e) {}
  try { console.log(line) } catch (e) {}
}

process.on('uncaughtException', (e) => {
  stage('UNCAUGHT ' + String(e && e.stack))
  try { fs.writeFileSync(OUT, JSON.stringify({ uncaught: String(e && e.message) }, null, 2)) } catch (x) {}
  process.exit(3)
})
stage('MODULE LOADED')

function installPermissionHandlers() {
  try {
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
      stage('PERMISSION request ' + permission)
      cb(true)
    })
    session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
      stage('PERMISSION check ' + permission + ' @ ' + requestingOrigin)
      return true
    })
    stage('PERMISSION HANDLERS INSTALLED')
  } catch (e) {
    stage('PERMISSION HANDLER ERROR ' + String(e && e.message))
  }
}

const hard = setTimeout(() => {
  stage('HARD TIMEOUT')
  try { fs.writeFileSync(OUT, JSON.stringify({ hardTimeout: true }, null, 2)) } catch (e) {}
  process.exit(0)
}, 60000)

app.whenReady().then(async () => {
  stage('STEP ready')
  installPermissionHandlers()
  const w = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: { mediaStream: true, permissions: ['video'] }
  })
  await w.loadURL('file:///' + path.join(__dirname, 'page.html').replace(/\\/g, '/'))
  stage('STEP loaded')
  const res = await w.webContents.executeJavaScript(`(async () => {
      const out = {}
      const T = (p, ms, tag) => Promise.race([p, new Promise(r => setTimeout(() => r({ __timeout: tag }), ms))])
      out.hasMediaDevices = !!navigator.mediaDevices
      out.isSecureContext = window.isSecureContext
      try {
          const devs = await T(navigator.mediaDevices.enumerateDevices(), 8000, 'enumerate')
          out.devices = Array.isArray(devs)
              ? devs.map(d => ({ kind: d.kind, label: d.label, deviceId: d.deviceId }))
              : devs
      } catch (e) { out.devicesErr = String(e && e.message) }
      try {
          const r = await T((async () => {
              const s = await navigator.mediaDevices.getUserMedia({ video: true })
              const t = s.getVideoTracks()[0]
              const st = t.getSettings()
              const v = document.getElementById('v')
              v.srcObject = s
              await v.play()
              await new Promise(r2 => setTimeout(r2, 3000))
              const c = document.createElement('canvas')
              c.width = 160; c.height = 120
              const g = c.getContext('2d')
              g.drawImage(v, 0, 0, 160, 120)
              const d = g.getImageData(0, 0, 160, 120).data
              let sum = 0, sum2 = 0, n = 0
              const hist = {}
              for (let i = 0; i < d.length; i += 4) {
                  const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
                  sum += lum; sum2 += lum * lum; n++
                  const k = (d[i] >> 5) + ',' + (d[i + 1] >> 5) + ',' + (d[i + 2] >> 5)
                  hist[k] = (hist[k] || 0) + 1
              }
              const mean = sum / n
              const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean))
              const top = Object.entries(hist).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => k + '=' + v)
              s.getTracks().forEach(x => x.stop())
              return { label: t.label, settings: st, mean: +mean.toFixed(1), std: +std.toFixed(1), topColors: top }
          })(), 30000, 'getUserMedia')
          if (r && r.__timeout) out.getUserMedia = 'TIMEOUT:' + r.__timeout
          else out.info = r
      } catch (e) { out.getUserMediaErr = String(e && e.message) }
      return out
  })()`)
  stage('RESULT ' + JSON.stringify(res))
  try { fs.writeFileSync(OUT, JSON.stringify(res, null, 2)) } catch (e) {}
  clearTimeout(hard)
  app.exit(0)
}).catch(err => {
  stage('FATAL ' + String(err && err.stack))
  try { fs.writeFileSync(OUT, JSON.stringify({ fatal: String(err && err.message) }, null, 2)) } catch (e) {}
  app.exit(0)
})
