<template>
  <div class="app">
    <!-- ------------------------------------------------------------ 顶栏 -->
    <header class="topbar" @dblclick="onWinToggleMaximize">
      <div class="brand" title="hecate">
        <img class="brand-icon" :src="brandIcon" alt="hecate" />
      </div>

      <div class="topbar-spacer"></div>

      <span
        class="status-pill"
        :class="bootstrapPillClass"
        :title="bootstrapDetail"
      >
        <AppIcon :name="bootstrapMode === 'custom' ? 'server' : 'globe'" size="sm" />
        <span>{{ bootstrapShort }}</span>
      </span>

      <button
        type="button"
        class="btn btn-icon btn-ghost"
        :class="{ 'is-active': settingsOpen }"
        title="设置"
        @click="toggleSettings"
      >
        <AppIcon name="sliders" />
      </button>

      <!-- 窗口控制（自绘，窗口本身无边框） -->
      <div class="win-ctrl">
        <button type="button" class="win-btn" title="最小化" @click="onWinMinimize">
          <AppIcon name="win-min" size="sm" />
        </button>
        <button
          type="button"
          class="win-btn"
          :title="winMaximized ? '还原' : '最大化'"
          @click="onWinToggleMaximize"
        >
          <AppIcon :name="winMaximized ? 'win-restore' : 'win-max'" size="sm" />
        </button>
        <button type="button" class="win-btn is-close" title="关闭" @click="onWinClose">
          <AppIcon name="close" size="sm" />
        </button>
      </div>
    </header>

    <!-- ------------------------------------------------------------ 主体 -->
    <div class="app-body">
      <!-- ============================ 首页 ============================ -->
      <section v-if="view === 'home'" class="home">
        <div class="home-inner">
          <h1 class="home-title">选择你的角色</h1>
          <p class="home-sub">同一个时间只能处于一种身份：创建直播间后不能再加入别的直播间，反之亦然。</p>

          <div class="role-grid">
            <button type="button" class="role-card is-primary" @click="enterPublish">
              <span class="role-ico"><AppIcon name="camera" size="lg" /></span>
              <span class="role-name">创建直播间</span>
              <span class="role-desc">生成房间码并采集摄像头推流</span>
            </button>

            <button type="button" class="role-card" @click="enterWatch">
              <span class="role-ico"><AppIcon name="eye" size="lg" /></span>
              <span class="role-name">加入直播间</span>
              <span class="role-desc">输入房间码观看别人的直播</span>
            </button>
          </div>

          <p class="home-note">
            <AppIcon name="info" size="sm" />
            <span>引导节点与端口可在右上角设置中调整</span>
          </p>
        </div>
      </section>

      <!-- ========================== 创建直播间 ========================== -->
      <section v-else-if="view === 'publish'" class="room" :class="{ 'is-max': maximized }">
        <div class="room-head">
          <button type="button" class="btn btn-icon btn-ghost" title="返回首页" @click="leaveToHome">
            <AppIcon name="back" />
          </button>

          <span class="room-code">
            <span class="room-code-label">房间码</span>
            <span>{{ roomCode }}</span>
          </span>

          <button type="button" class="btn btn-icon" title="复制邀请链接" @click="copyInvite">
            <AppIcon name="copy" size="sm" />
          </button>

          <span class="meta">
            <span class="meta-dot" :class="{ 'is-ok': peerCount > 0 }"></span>
            <span>{{ peerCount > 0 ? `${peerCount} 个连接` : '等待观众接入' }}</span>
          </span>
        </div>

        <BroadcastVideo
          ref="bvServer"
          uid="server"
          mode="server"
          :room-id="roomCode"
          :muted="true"
          :maximized="maximized"
          @update:room-id="roomCode = $event"
          @status-change="onServerStatus"
          @transport-change="onTransportChange"
          @toggle-max="toggleMax"
          @error="onError"
        />

        <div class="room-foot">
          <button
            type="button"
            class="btn btn-primary"
            @click="toggleBroadcast"
            :disabled="broadcasting"
          >
            <AppIcon :name="broadcasting ? 'stop' : 'camera'" size="sm" />
            <span>{{ broadcasting ? '停止直播' : '开始直播' }}</span>
          </button>

          <button type="button" class="btn" @click="leaveToHome">
            <AppIcon name="power" size="sm" />
            <span>结束并返回</span>
          </button>
        </div>
      </section>

      <!-- ========================== 加入直播间 ========================== -->
      <section v-else-if="view === 'watch'" class="room" :class="{ 'is-max': maximized }">
        <div class="room-head">
          <button type="button" class="btn btn-icon btn-ghost" title="返回首页" @click="leaveToHome">
            <AppIcon name="back" />
          </button>

          <template v-if="!watching">
            <div class="join-row">
              <label class="join-label" for="hecate-join-room">房间码</label>
              <input
                id="hecate-join-room"
                v-model="joinInput"
                class="input mono join-input"
                type="text"
                placeholder="A3F9C2"
                autocomplete="off"
                spellcheck="false"
                @keyup.enter="doJoin"
              />
              <button type="button" class="btn btn-primary join-btn" @click="doJoin">
                <AppIcon name="eye" size="sm" />
                <span>加入</span>
              </button>
            </div>
          </template>

          <template v-else>
            <span class="room-code">
              <span class="room-code-label">房间码</span>
              <span>{{ joinRoomId }}</span>
            </span>

            <span class="meta">
              <span class="meta-dot" :class="{ 'is-ok': watchStatus === 'receiving' || watchStatus === 'playing' }"></span>
              <span>{{ watchStatusText }}</span>
            </span>
          </template>
        </div>

        <BroadcastVideo
          ref="bvClient"
          uid="client"
          mode="client"
          :room-id="joinRoomId"
          :muted="watchMuted"
          :maximized="maximized"
          @update:room-id="joinRoomId = $event"
          @status-change="onClientStatus"
          @transport-change="onTransportChange"
          @toggle-max="toggleMax"
          @toggle-mute="toggleWatchMute"
          @error="onError"
        />

        <div class="room-foot">
          <button
            v-if="watching"
            type="button"
            class="btn"
            @click="leaveToHome"
          >
            <AppIcon name="power" size="sm" />
            <span>离开直播间</span>
          </button>
          <span v-else class="meta">房间码形如 6 位字母数字，也可直接粘贴 hecate:// 链接</span>
        </div>
      </section>

      <!-- ============================= 设置 ============================= -->
      <!--
        设置是**浮层**，不是第四个视图：
        这样在房间里打开设置不会把房间组件卸载掉（组件一卸载，P2P 链路和
        推流就断了，回来还得重新连）。
      -->
      <section v-if="settingsOpen" class="settings">
        <div class="settings-inner">
          <h2 class="settings-title">设置</h2>
          <p class="settings-sub">设置保存在用户数据目录，保存后重启应用生效。</p>

          <div v-if="saveNotice" class="notice" :class="saveNotice.kind">
            <AppIcon :name="saveNotice.kind === 'is-ok' ? 'check' : 'alert'" size="sm" />
            <span>{{ saveNotice.text }}</span>
          </div>

          <!-- 引导节点 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="globe" size="sm" />
              <span class="setting-name">引导节点地址</span>
            </div>
            <p class="setting-desc">
              留空则使用默认公网引导节点（{{ publicBootstrapHint }}）。
              自建节点填 <code>IP:端口</code>，多个用逗号分隔。
            </p>
            <input
              v-model="form.bootstrap"
              class="input"
              type="text"
              placeholder="留空 = 默认公网节点"
              autocomplete="off"
              spellcheck="false"
            />
          </div>

          <!-- DHT 端口 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="server" size="sm" />
              <span class="setting-name">本机 DHT 端口</span>
            </div>
            <p class="setting-desc">
              留空表示自动分配。同一局域网内的多台机器必须各用不同端口。
            </p>
            <input
              v-model="form.dhtPort"
              class="input"
              type="text"
              inputmode="numeric"
              placeholder="留空 = 自动"
            />
          </div>

          <!-- firewalled -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="alert" size="sm" />
              <span class="setting-name">声明本机被防火墙挡住</span>
            </div>
            <p class="setting-desc">
              局域网直连时保持关闭。真正跨公网 NAT 时打开，让 hyperdht 走打洞 / 中继。
            </p>
            <div class="switch-row">
              <button
                type="button"
                class="switch"
                :class="{ 'is-on': form.firewalled }"
                role="switch"
                :aria-checked="form.firewalled ? 'true' : 'false'"
                @click="form.firewalled = !form.firewalled"
              ></button>
              <span class="meta">{{ form.firewalled ? '已开启' : '已关闭' }}</span>
            </div>
          </div>

          <!-- 当前生效值 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="check" size="sm" />
              <span class="setting-name">当前生效值</span>
            </div>
            <div class="effective">
              <div>
                引导节点：<code>{{ effective.bootstrap || '默认公网节点' }}</code>
                <span class="source-tag">{{ sourceLabel('bootstrap') }}</span>
              </div>
              <div>
                DHT 端口：<code>{{ effective.dhtPort || '自动' }}</code>
                <span class="source-tag">{{ sourceLabel('dhtPort') }}</span>
              </div>
              <div>
                防火墙声明：<code>{{ effective.firewalled ? '已开启' : '已关闭' }}</code>
                <span class="source-tag">{{ sourceLabel('firewalled') }}</span>
              </div>
              <div v-if="overridden.length">
                被启动参数覆盖：<code>{{ overridden.join('、') }}</code>
              </div>
              <div>配置文件：<code>{{ settingsFile || '(读取失败)' }}</code></div>
            </div>
          </div>

          <div class="settings-actions">
            <button type="button" class="btn btn-primary" @click="saveSettings">
              <AppIcon name="check" size="sm" />
              <span>保存</span>
            </button>
            <button type="button" class="btn" @click="relaunchApp">
              <AppIcon name="refresh" size="sm" />
              <span>重启应用生效</span>
            </button>
            <button type="button" class="btn" @click="toggleSettings">
              <AppIcon name="back" size="sm" />
              <span>返回</span>
            </button>
          </div>
        </div>
      </section>
    </div>

    <!-- ---------------------------------------------------------- 状态栏 -->
    <footer class="statusbar">
      <AppIcon :name="bootstrapMode === 'custom' ? 'server' : 'globe'" size="sm" />
      <span>{{ bootstrapDetail }}</span>
      <span class="statusbar-spacer"></span>
      <span v-if="view !== 'home'">
        {{ transportLabel }}
      </span>
    </footer>

    <!-- ------------------------------------------------------------ 提示 -->
    <div v-if="toast" class="toast" :class="{ 'is-error': toast.kind === 'error' }">
      <AppIcon :name="toast.kind === 'error' ? 'alert' : 'check'" size="sm" />
      <span>{{ toast.text }}</span>
    </div>

    <!-- ------------------------------------------------- 自绘缩放边（无边框窗口） -->
    <!--
      Windows 的无边框窗口没有系统缩放边框，这里自己画 8 条边：
      按下后由主进程按光标位移改窗口 bounds（见 win:resize-* IPC）。
    -->
    <div
      v-for="edge in resizeEdges"
      :key="edge"
      class="rz"
      :class="`rz-${edge}`"
      @mousedown="startResize($event, edge)"
    ></div>
  </div>
</template>

<script>

import AppIcon from './components/AppIcon.vue'
import BroadcastVideo from './components/BroadcastVideo.vue'
import brandIcon from './assets/hecate-icon.svg'
import { randomRoomCode, normalizeRoomInput, roomLink } from './lib/roomcode.js'

/** 视图状态机：同一时间只能有一种身份 */
const VIEW_HOME = 'home'
const VIEW_PUBLISH = 'publish'
const VIEW_WATCH = 'watch'

export default {
  name: 'App',
  components: {
    AppIcon,
    BroadcastVideo,
  },
  methods: {
    // =============================================================
    // 首页 / 视图切换
    // =============================================================
    //
    enterPublish() {
      this.roomCode = randomRoomCode()
      this.joinRoomId = ''
      this.joinInput = ''
      this.watching = false
      this.view = VIEW_PUBLISH
      this.maximized = false
      // 立刻加入 topic 房间：这样别的机器能通过 DHT 找到我们
      this.$nextTick(() => {
        const bv = this.$refs.bvServer
        if (!bv) return
        bv.setRoomId(this.roomCode)
        bv.startTransport()
      })
    },
    enterWatch() {
      this.view = VIEW_WATCH
      this.maximized = false
      this.watching = false
      this.watchStatus = 'idle'
      this.transportKind = 'none'
    },
    openSettings() {
      this.settingsOpen = true
      this.loadSettings()
    },
    toggleSettings() {
      this.settingsOpen = !this.settingsOpen
      if (this.settingsOpen) this.loadSettings()
    },
    /** 退出当前房间，回到首页 */
    async leaveToHome() {
      const bv = this.$refs.bvServer
      if (bv && this.view === VIEW_PUBLISH) {
        // 先停直播（等最后一段数据发完），再断传输链路，否则最后一段会丢
        await bv.closeBroadcast()
        bv.stopTransport()
      }
      const bvc = this.$refs.bvClient
      if (bvc && this.view === VIEW_WATCH) {
        bvc.leaveBroadcast()
      }
      this.broadcasting = false
      this.watching = false
      this.peerCount = 0
      this.watchStatus = 'idle'
      this.transportKind = 'none'
      this.maximized = false
      this.view = VIEW_HOME
    },
    // =============================================================
    // 创建直播间
    // =============================================================
    //
    async toggleBroadcast() {
      const bv = this.$refs.bvServer
      if (!bv) return
      if (this.broadcasting) {
        await bv.closeBroadcast()
        this.broadcasting = false
        return
      }
      await bv.openBroadcast()
      this.broadcasting = !!(bv.status === 'broadcasting')
    },
    async copyInvite() {
      const link = roomLink(this.roomCode)
      const m = window.main || {}
      if (m.clipboardWrite) {
        const res = await m.clipboardWrite(link)
        if (res && res.ok === false) {
          this.showToast(`复制失败：${res.error}`, 'error')
          return
        }
      }
      this.showToast(`已复制邀请链接 ${link}`)
    },
    // =============================================================
    // 加入直播间
    // =============================================================
    //
    doJoin() {
      const code = normalizeRoomInput(this.joinInput)
      if (!code) {
        this.showToast('请输入房间码', 'error')
        return
      }
      this.joinRoomId = code
      this.view = VIEW_WATCH
      this.watching = true
      this.$nextTick(() => {
        const bv = this.$refs.bvClient
        if (!bv) return
        bv.setRoomId(code)
        bv.startTransport()
        bv.joinBroadcast()
      })
    },
    toggleWatchMute() {
      this.watchMuted = !this.watchMuted
    },
    // =============================================================
    // 子组件状态回传
    // =============================================================
    //
    /** 主播端状态：broadcasting 表示正在推流 */
    onServerStatus(v) {
      this.broadcasting = v === 'broadcasting'
    },
    /** 观众端状态：joining / buffering / receiving（收到媒体）/ playing（已在播放） */
    onClientStatus(v) {
      this.watchStatus = v || 'idle'
    },
    /** 传输方式变化 */
    onTransportChange(v) {
      this.transportKind = v || 'none'
    },
    // =============================================================
    // 窗口控制（自绘标题栏按钮 + 自绘缩放边）
    // =============================================================
    //
    async onWinMinimize() {
      const m = window.main || {}
      if (m.winMinimize) await m.winMinimize()
    },
    async onWinToggleMaximize() {
      const m = window.main || {}
      if (!m.winToggleMaximize) return
      const res = await m.winToggleMaximize()
      if (res && typeof res.isMaximized === 'boolean') this.winMaximized = res.isMaximized
    },
    async onWinClose() {
      const m = window.main || {}
      if (m.winClose) await m.winClose()
    },
    /**
     * 自绘缩放边：按下时记住光标位置，之后每次移动把屏幕坐标发给主进程，
     * 由主进程按位移改窗口 bounds（Windows 无边框窗口没有系统缩放边框）。
     */
    startResize(ev, edge) {
      const m = window.main || {}
      if (!m.winResizeStart || this.winMaximized) return
      ev.preventDefault()
      m.winResizeStart({ edge, x: ev.screenX, y: ev.screenY })
      window.addEventListener('mousemove', this.onResizeMove)
      window.addEventListener('mouseup', this.onResizeEnd)
    },
    onResizeMove(ev) {
      const m = window.main || {}
      if (m.winResizeMove) m.winResizeMove({ x: ev.screenX, y: ev.screenY })
    },
    onResizeEnd() {
      window.removeEventListener('mousemove', this.onResizeMove)
      window.removeEventListener('mouseup', this.onResizeEnd)
      const m = window.main || {}
      if (m.winResizeEnd) m.winResizeEnd()
    },
    // =============================================================
    // 最大化（页内视频）
    // =============================================================
    //
    toggleMax() {
      this.maximized = !this.maximized
    },
    // =============================================================
    // bootstrap 信息
    // =============================================================
    //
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
    // =============================================================
    // 设置
    // =============================================================
    //
    async loadSettings() {
      const m = window.main || {}
      if (!m.settingsGet) {
        this.saveNotice = { kind: 'is-error', text: '当前版本不支持设置功能' }
        return
      }
      try {
        const res = await m.settingsGet()
        if (!res || res.ok === false) {
          this.saveNotice = { kind: 'is-error', text: (res && res.error) || '读取设置失败' }
          return
        }
        this.form.bootstrap = res.saved.bootstrap || ''
        this.form.dhtPort = res.saved.dhtPort || ''
        this.form.firewalled = !!res.saved.firewalled
        this.effective = res.effective || { bootstrap: '', dhtPort: '', firewalled: false }
        this.sources = res.source || {}
        this.overridden = res.overridden || []
        this.settingsFile = res.file || ''
        this.saveNotice = null
      } catch (e) {
        this.saveNotice = { kind: 'is-error', text: (e && e.message) || String(e) }
      }
    },
    async saveSettings() {
      const m = window.main || {}
      if (!m.settingsSave) {
        this.saveNotice = { kind: 'is-error', text: '当前版本不支持设置功能' }
        return
      }
      try {
        const res = await m.settingsSave({
          bootstrap: this.form.bootstrap,
          dhtPort: this.form.dhtPort,
          firewalled: this.form.firewalled,
        })
        if (!res || res.ok === false) {
          this.saveNotice = { kind: 'is-error', text: (res && res.error) || '保存失败' }
          return
        }
        this.saveNotice = {
          kind: 'is-ok',
          text: '已保存。设置在应用重启后生效，需要立即生效请重启应用。',
        }
        this.loadSettings()
      } catch (e) {
        this.saveNotice = { kind: 'is-error', text: (e && e.message) || String(e) }
      }
    },
    async relaunchApp() {
      const m = window.main || {}
      if (m.appRelaunch) await m.appRelaunch()
    },
    /** 设置项来源的中文标签 */
    sourceLabel(name) {
      const map = {
        external: '来自启动参数',
        settings: '来自设置页',
        config: '来自 hecate.config.json',
        default: '默认值',
      }
      return map[this.sources[name]] || ''
    },
    // =============================================================
    // 提示条
    // =============================================================
    //
    showToast(text, kind = 'info') {
      this.toast = { text, kind }
      if (this.toastTimer) clearTimeout(this.toastTimer)
      this.toastTimer = setTimeout(() => {
        this.toast = null
        this.toastTimer = null
      }, 3200)
    },
    onError(msg) {
      this.showToast(String(msg || '出错了'), 'error')
    },
    /**
     * 房间状态轮询：取 peer 数与观众端播放状态
     */
    async refreshRoomState() {
      const m = window.main || {}
      if (!m.p2pDiagnostics) return
      if (this.view === VIEW_PUBLISH && this.roomCode) {
        try {
          const res = await m.p2pDiagnostics(this.roomCode)
          if (res && res.ok !== false && res.diagnostics) {
            this.peerCount = res.diagnostics.conns || 0
          }
        } catch (e) {
          /* 忽略：诊断失败不影响直播 */
        }
      }
    },
    // =============================================================
    // 自动化：脚本化跑端到端验证时直接进房间
    // =============================================================
    //
    async runAutomation() {
      const m = window.main || {}
      if (m.autoRoomId) {
        console.log('automation: open room', m.autoRoomId)
        this.roomCode = m.autoRoomId
        this.view = VIEW_PUBLISH
        await this.$nextTick()
        const bv = this.$refs.bvServer
        bv.setRoomId(m.autoRoomId)
        bv.startTransport()
        if (m.autoBroadcast) {
          console.log('automation: start broadcast')
          await bv.openBroadcast()
          this.broadcasting = true
        }
      } else if (m.autoJoinRoomId) {
        console.log('automation: join room', m.autoJoinRoomId)
        this.joinRoomId = m.autoJoinRoomId
        this.joinInput = m.autoJoinRoomId
        this.view = VIEW_WATCH
        this.watching = true
        await this.$nextTick()
        const bv = this.$refs.bvClient
        bv.setRoomId(m.autoJoinRoomId)
        bv.startTransport()
        bv.joinBroadcast()
      }
    },
  },
  //
  data() {
    return {
      /** 左上角品牌图标（Vite 打包后的 SVG 地址） */
      brandIcon,
      /** 窗口是否已最大化（自绘按钮的图标要跟着换） */
      winMaximized: false,
      /** 窗口状态监听器的 id（卸载时要注销） */
      winStateListenerId: null,
      /** 自绘缩放边的方向集合 */
      resizeEdges: ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'],

      /** 当前视图：home / publish / watch */
      view: VIEW_HOME,
      /** 设置浮层是否展开（不影响房间组件，房间会继续跑） */
      settingsOpen: false,

      /** 创建直播间：房间码 */
      roomCode: '',
      /** 创建直播间：是否正在推流 */
      broadcasting: false,
      /** 创建直播间：已连接的 peer 数 */
      peerCount: 0,

      /** 加入直播间：输入框 */
      joinInput: '',
      /** 加入直播间：归一化后的房间码 */
      joinRoomId: '',
      /** 加入直播间：是否已进入房间 */
      watching: false,
      /** 加入直播间：是否静音 */
      watchMuted: false,
      /** 观众端播放状态（由子组件 status-change 事件同步过来） */
      watchStatus: 'idle',
      /** 当前传输方式：p2p / ws / none */
      transportKind: 'none',

      /** 视频是否最大化（页内占满内容区） */
      maximized: false,

      /** 引导节点信息（公网 / 自建 + IP），由主进程提供 */
      bootstrapInfo: null,
      bootstrapError: '',
      bootstrapTimer: null,
      /** 房间状态轮询（peer 数） */
      roomTimer: null,

      /** 设置表单 */
      form: { bootstrap: '', dhtPort: '', firewalled: false },
      /** 本次运行实际生效的设置 */
      effective: { bootstrap: '', dhtPort: '', firewalled: false },
      /** 被启动参数覆盖的设置项 */
      overridden: [],
      /** 每项设置的实际来源：external / settings / config / default */
      sources: {},
      settingsFile: '',
      saveNotice: null,

      /** 提示条 */
      toast: null,
      toastTimer: null,
    }
  },
  computed: {
    /** 当前 bootstrap 模式 */
    bootstrapMode() {
      return this.bootstrapInfo && this.bootstrapInfo.mode === 'custom' ? 'custom' : 'public'
    },
    /** 顶栏胶囊的短文本 */
    bootstrapShort() {
      if (!this.bootstrapInfo) return this.bootstrapError ? '读取失败' : '读取中…'
      const nodes = (this.bootstrapInfo.configured || []).map((n) => `${n.ip}:${n.port}`)
      if (!nodes.length) return this.bootstrapMode === 'custom' ? '自建 · 未配置' : '公网'
      return this.bootstrapMode === 'custom'
        ? `自建 · ${nodes[0]}`
        : `公网 · ${nodes.length} 个节点`
    },
    bootstrapPillClass() {
      if (!this.bootstrapInfo) return ''
      const live = this.bootstrapInfo.live
      if (!live) return 'is-warn'
      return live.bootstrapped ? 'is-live' : 'is-warn'
    },
    /** 状态栏的完整说明 */
    bootstrapDetail() {
      const info = this.bootstrapInfo
      if (!info) {
        return this.bootstrapError ? `引导节点：读取失败（${this.bootstrapError}）` : '引导节点：读取中…'
      }
      const modeText = info.mode === 'custom' ? '自建' : '公网'
      const nodes = (info.configured || []).map((n) => `${n.ip}:${n.port}`)
      const parts = [`引导节点（${modeText}）：${nodes.length ? nodes.join('，') : '未配置'}`]

      const live = info.live
      if (!live) {
        parts.push('· DHT 未启动（加入房间后启动）')
        return parts.join(' ')
      }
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
    /** 公网节点提示（设置页用） */
    publicBootstrapHint() {
      if (!this.bootstrapInfo) return '88.99.3.86 / 142.93.90.113 / 138.68.147.8'
      const nodes = (this.bootstrapInfo.configured || []).map((n) => n.ip)
      return nodes.join(' / ') || '88.99.3.86 / 142.93.90.113 / 138.68.147.8'
    },
    /** 观众端的播放状态文字 */
    watchStatusText() {
      const s = this.watchStatus
      if (s === 'playing') return '正在播放直播'
      if (s === 'receiving') return '已收到媒体，等待播放…'
      if (s === 'buffering') return '已连接，等待直播数据…'
      if (s === 'joining') return '正在加入房间…'
      return '等待信号'
    },
    /** 传输方式 */
    transportLabel() {
      const t = this.transportKind
      if (t === 'p2p') return 'P2P 直连'
      if (t === 'ws') return 'WebSocket 回退'
      return ''
    },
  },
  async mounted() {
    //
    this.runAutomation()
    //
    // 窗口状态（最大化 / 还原）：主进程推过来，按钮图标跟着换
    const m = window.main || {}
    if (m.winOnState) {
      this.winStateListenerId = m.winOnState((state) => {
        this.winMaximized = !!(state && state.isMaximized)
      })
      if (m.winState) {
        const res = await m.winState()
        if (res && typeof res.isMaximized === 'boolean') this.winMaximized = res.isMaximized
      }
    }
    //
    // bootstrap 信息：先取一次，之后每 3 秒刷新（DHT 是加入房间才懒创建的）
    this.refreshBootstrapInfo()
    this.bootstrapTimer = setInterval(this.refreshBootstrapInfo, 3000)
    //
    // 房间 peer 数：进入房间后每 2 秒查一次
    this.roomTimer = setInterval(this.refreshRoomState, 2000)
  },
  beforeUnmount() {
    const m = window.main || {}
    if (this.winStateListenerId && m.winOffState) m.winOffState(this.winStateListenerId)
    this.winStateListenerId = null
    window.removeEventListener('mousemove', this.onResizeMove)
    window.removeEventListener('mouseup', this.onResizeEnd)
    if (this.bootstrapTimer) {
      clearInterval(this.bootstrapTimer)
      this.bootstrapTimer = null
    }
    if (this.roomTimer) {
      clearInterval(this.roomTimer)
      this.roomTimer = null
    }
    if (this.toastTimer) {
      clearTimeout(this.toastTimer)
      this.toastTimer = null
    }
  },
  methods2: {},
}
</script>
