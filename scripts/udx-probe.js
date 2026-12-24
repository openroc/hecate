'use strict'
//
// UDX（hyperdht/hyperswarm 底层的 UDP 可靠流）连通性探测。
// 用于把「UDP 传输层」与「DHT 找 peer / 打洞」两层分开定位问题。
//
// 服务端：
//   node scripts/udx-probe.js --role server --port 49888
// 客户端：
//   node scripts/udx-probe.js --role client --host 192.168.3.80 --port 49888
//

const UDX = require('udx-native')

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

const role = arg('role', 'client')
const port = Number.parseInt(arg('port', '49888'), 10)
const host = arg('host', '127.0.0.1')
const SERVER_STREAM_ID = 8
const CLIENT_STREAM_ID = 7

const udx = new UDX()
const socket = udx.createSocket()

const hardExit = setTimeout(() => {
  console.log('[udx] 超时退出')
  process.exit(2)
}, 10000)

if (role === 'server') {
  // 服务端建一条 id=8 的流，收到对端（remoteId=8）的连接
  const stream = udx.createStream(SERVER_STREAM_ID)
  stream.on('data', (msg) => {
    console.log(`[udx-server] 流收到: ${msg.toString()}`)
    stream.send(Buffer.from('PONG:' + msg.toString()))
  })
  stream.on('close', () => console.log('[udx-server] 流关闭'))

  socket.on('message', (msg, from) => {
    console.log(`[udx-server] 裸消息 ${msg.length} B from ${from.host}:${from.port}: ${msg.toString().slice(0, 40)}`)
    socket.trySend(Buffer.from('PONG:' + msg.toString()), from.port, from.host)
  })

  socket.bind(port, '0.0.0.0')
  console.log(`[udx-server] listening on ${JSON.stringify(socket.address())} stream id=${SERVER_STREAM_ID}`)
} else {
  socket.bind(0, '0.0.0.0')
  console.log(`[udx-client] 本地 socket ${JSON.stringify(socket.address())} -> ${host}:${port}`)

  const stream = udx.createStream(CLIENT_STREAM_ID)
  stream.on('connect', () => {
    console.log('[udx-client] 流已连接')
    stream.send(Buffer.from('PING'))
  })
  stream.on('data', (msg) => {
    console.log(`[udx-client] 流收到回复: ${msg.toString()}`)
    clearTimeout(hardExit)
    process.exit(0)
  })
  stream.on('close', () => {
    console.log('[udx-client] 流关闭')
  })
  stream.connect(socket, SERVER_STREAM_ID, port, host)

  // 同时发一条裸消息，验证 UDP 单向可达
  socket.send(Buffer.from('RAW-PING'), port, host).catch((e) => console.log('[udx-client] raw send err', e.message))
  socket.on('message', (msg, from) => {
    console.log(`[udx-client] 裸消息回复 from ${from.host}:${from.port}: ${msg.toString()}`)
  })
}
