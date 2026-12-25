<template>

  <div class="container">
    <div class="row">
      <div class="col-12 small text-secondary" id="hecate-bootstrap-info">
        {{ bootstrapText }}
      </div>
    </div>
    <div class="row">
      <div class="input-group mb-3">
        <span class="input-group-text" id="hecate-room-id">hecate://</span>
        <input type="text" class="form-control" placeholder="" aria-label="roomid" aria-describedby="hecate-room-id"
          v-model="roomId" :disabled="isRoomOpend">
        <button type="button" class="btn btn-primary" @click="openRoom()" :disabled="isRoomOpend">开启直播间</button>
        <button type="button" class="btn btn-primary" @click="closeRoom()" :disabled="!isRoomOpend">关闭直播间</button>
      </div>
    </div>
    <div class="row">
      <BroadcastVideo ref="bvServer" uid="server" />
    </div>
    <div class="row">
      <div style="height: 30px;"></div>
    </div>
    <div class="row">
      <div class="input-group mb-3">
        <span class="input-group-text" id="hecate-broom-id">hecate://</span>
        <input type="text" class="form-control" placeholder="" aria-label="broomid" aria-describedby="hecate-broom-id"
          v-model="broadcastRoomId" :disabled="isRoomJoined">
        <button type="button" class="btn btn-primary" @click="joinRoom()" :disabled="isRoomJoined">加入直播间</button>
        <button type="button" class="btn btn-primary" @click="leaveRoom()" :disabled="!isRoomJoined">离开直播间</button>
      </div>
    </div>
    <div class="row">
      <BroadcastVideo ref="bvClient" uid="client" />
    </div>
  </div>
</template>

<script>

import BroadcastVideo from './components/BroadcastVideo.vue';

/**
 * 生成一个随机房间号。
 * 用 getRandomValues 而不是 crypto-js：省掉一个依赖，而且 getRandomValues 在非安全上下文也可用。
 */
function randomRoomId() {
  const bytes = new Uint8Array(16)
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export default {
  name: 'App',
  components: {
    BroadcastVideo,
  },
  methods: {
    openRoom(presetRoomId) {
      console.log('open room.....')
      this.roomId = presetRoomId || randomRoomId()
      const bv = this.$refs.bvServer
      bv.setRoomId(this.roomId)
      // 走 P2P：主进程加入 hyperswarm 房间，同房间的 peer 才能找到我们
      bv.startTransport()
      this.isRoomOpend = true;
    },
    async closeRoom() {
      console.log('close room.....')
      const bv = this.$refs.bvServer
      // 先停直播（等最后一段数据发完），再断传输链路，否则最后一段会丢
      await bv.closeBroadcast()
      bv.stopTransport()
      this.roomId = "";
      this.isRoomOpend = false;
    },
    joinRoom() {
      console.log('join room.....')
      if (this.broadcastRoomId == "") {
        alert(' please enter broadcast room id!')
        return
      }
      const bv = this.$refs.bvClient
      bv.setRoomId(this.broadcastRoomId)
      bv.startTransport()
      bv.joinBroadcast()

      this.isRoomJoined = true;
    },
    leaveRoom() {
      console.log('leave room.....')
      this.$refs.bvClient.leaveBroadcast()
      this.isRoomJoined = false;
    },
    broadcastData(data) {
      console.log(data)
      this.$emit('BROADCAST_DATA', data)
    },
    /** 拉取当前 bootstrap（公网/自建）及其 IP */
    async refreshBootstrapInfo() {
      const m = window.main || {}
      if (!m.p2pBootstrapInfo) {
        this.bootstrapError = '当前版本不支持 p2pBootstrapInfo'
        return
      }
      try {
        const res = await m.p2pBootstrapInfo()
        if (!res || res.ok === false) {
          this.bootstrapError = (res && res.error) || 'unknown error'
          return
        }
        this.bootstrapError = ''
        this.bootstrapInfo = res
      } catch (e) {
        this.bootstrapError = (e && e.message) || String(e)
      }
    },
    test(){
      console.log('===test')
    },
    /**
     * 自动化：脚本化跑端到端验证时，直接开房间/开播/加入房间，
     * 免去人工点按钮（配合 --use-fake-device-for-media-stream 假摄像头）。
     */
    async runAutomation() {
      const m = window.main || {}
      if (m.autoRoomId) {
        console.log('automation: open room', m.autoRoomId)
        this.openRoom(m.autoRoomId)
        if (m.autoBroadcast) {
          console.log('automation: start broadcast')
          await this.$refs.bvServer.openBroadcast()
        }
      }
      if (m.autoJoinRoomId) {
        console.log('automation: join room', m.autoJoinRoomId)
        this.broadcastRoomId = m.autoJoinRoomId
        this.joinRoom()
      }
    },
  },
  //
  data() {
    return {

      roomId: "",
      isRoomOpend: false,

      broadcastRoomId: "",
      isRoomJoined: false,

      /** 引导节点信息（公网 / 自建 + IP），由主进程提供 */
      bootstrapInfo: null,
      bootstrapError: "",
      bootstrapTimer: null,

    }
  },
  computed: {
    /** 顶部那行「当前 bootstrap 的 IP」 */
    bootstrapText() {
      const info = this.bootstrapInfo
      if (!info) {
        return this.bootstrapError
          ? `Bootstrap：读取失败（${this.bootstrapError}）`
          : 'Bootstrap：读取中…'
      }
      const modeText = info.mode === 'custom' ? '自建' : '公网'
      const nodes = (info.configured || []).map((n) => `${n.ip}:${n.port}`)
      const parts = [`Bootstrap（${modeText}）：${nodes.length ? nodes.join('，') : '未配置'}`]

      const live = info.live
      if (!live) {
        // DHT 是懒创建的：没加入房间时根本没起来，这时不能说「连上了」
        parts.push('· DHT 未启动（加入房间后启动）')
        return parts.join(' ')
      }
      // 这里显示的是 DHT 对外公布的地址：局域网里就是本机 IP，
      // 公网模式下会是 NAT 探测到的公网映射地址，所以标签叫「对外地址」而不是「本机 IP」
      const local = live.local ? `${live.local.ip || '?'}:${live.local.port}` : '未知'
      parts.push(`· 对外地址 ${local}`)
      parts.push(live.bootstrapped ? '· 已连上引导节点' : '· 正在引导…')
      if (live.firewalled) parts.push('· firewalled')
      const connected = live.connected || []
      if (connected.length) {
        const shown = connected.slice(0, 3).map((n) => `${n.ip}:${n.port}`).join('，')
        const more = connected.length > 3 ? '，…' : ''
        parts.push(`· 路由表 ${connected.length} 节点：${shown}${more}`)
      }
      return parts.join(' ')
    },
  },
  async mounted() {
    //
    this.$refs.bvServer.setServerMode()
    this.$refs.bvClient.setClientMode()
    //
    console.log('app mounted');
    this.runAutomation()
    //
    // bootstrap 信息：先取一次，之后每 3 秒刷新（DHT 是加入房间才懒创建的）
    this.refreshBootstrapInfo()
    this.bootstrapTimer = setInterval(this.refreshBootstrapInfo, 3000)
  },
  beforeUnmount() {
    if (this.bootstrapTimer) {
      clearInterval(this.bootstrapTimer)
      this.bootstrapTimer = null
    }
  },
}
</script>

<style>

#app {
  font-family: Avenir, Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-align: center;
  color: #2c3e50;
  margin-top: 60px;
}

</style>
