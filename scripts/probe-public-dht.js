// 公网 DHT 引导节点连通性探测
const HyperDHT = require('hyperdht')

const BOOTSTRAP = [
    '88.99.3.86@node1.hyperdht.org:49737',
    '142.93.90.113@node2.hyperdht.org:49737',
    '138.68.147.8@node3.hyperdht.org:49737'
]

const opts = {
    bootstrap: process.argv.includes('--public') ? BOOTSTRAP : undefined,
    firewalled: false,
    ephemeral: false,
    host: '192.168.3.52',
    port: Number(process.argv[2] || 49745)
}

const dht = new HyperDHT(opts)
let done = false

const finish = (verdict, extra) => {
    if (done) return
    done = true
    console.log('DHT_RESULT ' + JSON.stringify({
        verdict,
        bootstrapped: dht.bootstrapped,
        nat: { host: dht.nat && dht.nat.host, port: dht.nat && dht.nat.port },
        remoteAddress: dht.remoteAddress(),
        serverSocket: dht.io && dht.io.serverSocket && dht.io.serverSocket.address(),
        ...extra
    }))
    dht.destroy().then(() => process.exit(0)).catch(() => process.exit(0))
}

dht.on('bootstrap', () => {
    console.log('DHT_EVENT bootstrap')
    finish('bootstrapped', { peers: (dht.peers && dht.peers.size) || 0 })
})

dht.on('peer', (peer) => {
    console.log('DHT_EVENT peer ' + peer.remoteAddress)
    finish('peer', { peers: (dht.peers && dht.peers.size) || 0 })
})

setTimeout(() => {
    console.log('DHT_EVENT timeout')
    finish('timeout', { peers: (dht.peers && dht.peers.size) || 0 })
}, Number(process.argv[3] || 20000))
