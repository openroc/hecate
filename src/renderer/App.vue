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
        class="btn btn-icon btn-ghost btn-about"
        :class="{ 'is-active': aboutOpen }"
        :title="t('about.title')"
        @click="openAbout"
      >
        <AppIcon name="info" size="sm" />
      </button>

      <button
        type="button"
        class="btn btn-icon btn-ghost"
        :class="{ 'is-active': settingsOpen }"
        :title="t('top.settingsTitle')"
        @click="toggleSettings"
      >
        <AppIcon name="sliders" />
      </button>

      <!-- 窗口控制（自绘，窗口本身无边框） -->
      <div class="win-ctrl">
        <button type="button" class="win-btn" :title="t('win.minimize')" @click="onWinMinimize">
          <AppIcon name="win-min" size="sm" />
        </button>
        <button
          type="button"
          class="win-btn"
          :title="winMaximized ? t('win.restore') : t('win.maximize')"
          @click="onWinToggleMaximize"
        >
          <AppIcon :name="winMaximized ? 'win-restore' : 'win-max'" size="sm" />
        </button>
        <button type="button" class="win-btn is-close" :title="t('win.close')" @click="onWinClose">
          <AppIcon name="close" size="sm" />
        </button>
      </div>
    </header>

    <!-- ------------------------------------------------------------ 主体 -->
    <div class="app-body">
      <!-- ============================ 首页 ============================ -->
      <section v-if="view === 'home'" class="home">
        <div class="home-inner">
          <h1 class="home-title">{{ t('home.title') }}</h1>
          <p class="home-sub">{{ t('home.sub') }}</p>

          <div class="role-grid">
            <button type="button" class="role-card is-primary" @click="enterPublish">
              <span class="role-ico"><AppIcon name="camera" size="lg" /></span>
              <span class="role-name">{{ t('home.rolePublish') }}</span>
              <span class="role-desc">{{ t('home.rolePublishDesc') }}</span>
            </button>

            <button type="button" class="role-card" @click="enterWatch">
              <span class="role-ico"><AppIcon name="eye" size="lg" /></span>
              <span class="role-name">{{ t('home.roleWatch') }}</span>
              <span class="role-desc">{{ t('home.roleWatchDesc') }}</span>
            </button>
          </div>

          <p class="home-note">
            <AppIcon name="info" size="sm" />
            <span>{{ t('home.note') }}</span>
          </p>
        </div>
      </section>

      <!-- ========================== 创建直播间 ========================== -->
      <section v-else-if="view === 'publish'" ref="roomEl" class="room" :class="{ 'is-max': roomMax }">
        <div class="room-head">
          <button type="button" class="btn btn-icon btn-ghost" :title="t('room.back')" @click="leaveToHome">
            <AppIcon name="back" />
          </button>

          <span class="room-code">
            <span class="room-code-label">{{ t('room.code') }}</span>
            <span>{{ roomCode }}</span>
          </span>

          <button type="button" class="btn btn-icon" :title="t('room.copy')" @click="copyInvite">
            <AppIcon name="copy" size="sm" />
          </button>

          <span class="meta">
            <span class="meta-dot" :class="{ 'is-ok': peerCount > 0 }"></span>
            <span>{{ peerCount > 0 ? t('room.peers', { n: peerCount }) : t('room.waitingPeers') }}</span>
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
          <!--
            底栏左端：源切换控件（轮播按钮 → 摄像头按钮 → 摄像头设备下拉）。
            BroadcastVideo 用 <Teleport defer> 把它们搬到这里。
            defer 必需：底栏在 DOM 里排在 BroadcastVideo 后面。
          -->
          <span id="room-start-host" class="room-foot-host room-foot-host-start"></span>

          <!--
            底栏中段：轮播控制开关、本机监听开关、音频输出设备下拉。
            它们的状态全在 BroadcastVideo 里，所以那边用 <Teleport defer>
            把控件直接搬到这里（而不是把状态上抛到 App.vue）。
          -->
          <span id="room-foot-host" class="room-foot-host"></span>

          <!--
            底栏右端的动作按钮（用户要求「移到右侧」）：
            两个按钮**不同时出现** —— 未开播只显示「开始直播」，
            开播后（摄像头源或轮播源都算）隐藏「开始直播」、显示「结束并返回」。
            「结束并返回」走 leaveToHome()，会先 closeBroadcast() 停播再回首页，
            所以开播状态下仍然有办法把直播停下来。
          -->
          <button
            v-if="!broadcasting"
            type="button"
            class="btn btn-primary room-foot-action"
            @click="toggleBroadcast"
          >
            <AppIcon name="camera" size="sm" />
            <span>{{ t('room.start') }}</span>
          </button>

          <button
            v-else
            type="button"
            class="btn room-foot-action"
            @click="leaveToHome"
          >
            <AppIcon name="power" size="sm" />
            <span>{{ t('room.end') }}</span>
          </button>
        </div>
      </section>

      <!-- ========================== 加入直播间 ========================== -->
      <section v-else-if="view === 'watch'" ref="roomEl" class="room" :class="{ 'is-max': roomMax }">
        <div class="room-head">
          <button type="button" class="btn btn-icon btn-ghost" :title="t('room.back')" @click="leaveToHome">
            <AppIcon name="back" />
          </button>

          <template v-if="!watching">
            <div class="join-row">
              <label class="join-label" for="hecate-join-room">{{ t('room.code') }}</label>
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
                <span>{{ t('room.join') }}</span>
              </button>
            </div>
          </template>

          <template v-else>
            <span class="room-code">
              <span class="room-code-label">{{ t('room.code') }}</span>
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
            <span>{{ t('room.leave') }}</span>
          </button>
          <span v-else class="meta">{{ t('room.codeHint') }}</span>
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
          <h2 class="settings-title">{{ t('settings.title') }}</h2>
          <p class="settings-sub">{{ t('settings.sub') }}</p>

          <div v-if="saveNotice" class="notice" :class="saveNotice.kind">
            <AppIcon :name="saveNotice.kind === 'is-ok' ? 'check' : 'alert'" size="sm" />
            <span>{{ saveNotice.text }}</span>
          </div>

          <!-- 界面语言（立即生效，不需要重启） -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="globe" size="sm" />
              <span class="setting-name">{{ t('setting.lang.name') }}</span>
            </div>
            <p class="setting-desc">{{ t('setting.lang.desc') }}</p>
            <div class="seg" role="group">
              <button
                v-for="item in langs"
                :key="item.code"
                :data-lang-opt="item.code"
                type="button"
                class="seg-btn"
                :class="{ 'is-on': lang === item.code }"
                :aria-pressed="lang === item.code ? 'true' : 'false'"
                @click="setLanguage(item.code)"
              >
                {{ item.label }}
              </button>
            </div>
          </div>

          <!-- 主题（浅色 / 深色 / 跟随系统，立即生效，不需要重启） -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="theme" size="sm" />
              <span class="setting-name">{{ t('theme.name') }}</span>
            </div>
            <p class="setting-desc">{{ t('theme.desc') }}</p>
            <div class="seg" role="group">
              <button
                v-for="item in themes"
                :key="item.code"
                :data-theme-opt="item.code"
                type="button"
                class="seg-btn"
                :class="{ 'is-on': theme === item.code }"
                :aria-pressed="theme === item.code ? 'true' : 'false'"
                @click="setThemePref(item.code)"
              >
                {{ t(item.labelKey) }}
              </button>
            </div>
            <p class="theme-now">{{ t('theme.now', { mode: t('theme.' + themeResolved) }) }}</p>
          </div>

          <!-- 引导节点 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="globe" size="sm" />
              <span class="setting-name">{{ t('setting.bootstrap.name') }}</span>
            </div>
            <p class="setting-desc">
              {{ t('setting.bootstrap.desc', { hint: publicBootstrapHint }) }}
            </p>
            <input
              id="hecate-bootstrap"
              v-model="form.bootstrap"
              class="input"
              type="text"
              :placeholder="t('setting.bootstrap.ph')"
              autocomplete="off"
              spellcheck="false"
            />
          </div>

          <!-- DHT 端口 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="server" size="sm" />
              <span class="setting-name">{{ t('setting.dhtPort.name') }}</span>
            </div>
            <p class="setting-desc">
              {{ t('setting.dhtPort.desc') }}
            </p>
            <input
              id="hecate-dht-port"
              v-model="form.dhtPort"
              class="input"
              type="text"
              inputmode="numeric"
              :placeholder="t('setting.dhtPort.ph')"
            />
          </div>

          <!-- firewalled -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="alert" size="sm" />
              <span class="setting-name">{{ t('setting.firewalled.name') }}</span>
            </div>
            <p class="setting-desc">
              {{ t('setting.firewalled.desc') }}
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
              <span class="meta">{{ form.firewalled ? t('setting.firewalled.on') : t('setting.firewalled.off') }}</span>
            </div>
          </div>

          <!-- 当前生效值 -->
          <div class="setting-card">
            <div class="setting-card-head">
              <AppIcon name="check" size="sm" />
              <span class="setting-name">{{ t('setting.effective.name') }}</span>
            </div>
            <div class="effective">
              <div>
                {{ t('effective.bootstrap') }} <code>{{ effective.bootstrap || t('effective.defaultPublic') }}</code>
                <span class="source-tag">{{ sourceLabel('bootstrap') }}</span>
              </div>
              <div>
                {{ t('effective.dhtPort') }} <code>{{ effective.dhtPort || t('effective.auto') }}</code>
                <span class="source-tag">{{ sourceLabel('dhtPort') }}</span>
              </div>
              <div>
                {{ t('effective.firewalled') }} <code>{{ effective.firewalled ? t('setting.firewalled.on') : t('setting.firewalled.off') }}</code>
                <span class="source-tag">{{ sourceLabel('firewalled') }}</span>
              </div>
              <div v-if="overridden.length">
                {{ t('effective.overridden') }} <code>{{ overridden.join('、') }}</code>
              </div>
              <div>{{ t('effective.file') }} <code>{{ settingsFile || t('effective.readFailed') }}</code></div>
            </div>
          </div>

          <div class="settings-actions">
            <button type="button" class="btn btn-primary" @click="saveSettings">
              <AppIcon name="check" size="sm" />
              <span>{{ t('settings.save') }}</span>
            </button>
            <button type="button" class="btn" @click="relaunchApp">
              <AppIcon name="refresh" size="sm" />
              <span>{{ t('settings.relaunch') }}</span>
            </button>
            <button type="button" class="btn" @click="toggleSettings">
              <AppIcon name="back" size="sm" />
              <span>{{ t('settings.back') }}</span>
            </button>
          </div>
        </div>
      </section>

      <!-- ============================= 关于 ============================= -->
      <!--
        关于页也是**浮层**，理由同设置页：房间里打开它不卸载房间组件，
        P2P 链路和推流不会因此断掉。
        版本号来自主进程 app.getVersion()（打包后等于 package.json 的 version）。
      -->
      <section v-if="aboutOpen" class="about">
        <div class="about-inner">
          <div class="about-head">
            <img class="about-logo" :src="brandIcon" alt="hecate" />
            <div class="about-head-text">
              <h2 class="about-title">{{ t('about.title') }}</h2>
              <p class="about-sub">{{ t('about.sub') }}</p>
            </div>
          </div>

          <div class="about-card">
            <div class="about-row">
              <span class="about-key">{{ t('about.version') }}</span>
              <span class="about-val mono">v{{ aboutInfo.version || '—' }}</span>
            </div>
            <div class="about-row">
              <span class="about-key">{{ t('about.runtime') }}</span>
              <span class="about-val mono">{{ aboutInfo.runtime || '—' }}</span>
            </div>
            <div class="about-row">
              <span class="about-key">{{ t('about.platform') }}</span>
              <span class="about-val mono">{{ aboutInfo.platform || '—' }}</span>
            </div>
            <div class="about-row">
              <span class="about-key">{{ t('about.stack') }}</span>
              <span class="about-val mono">Electron · Vue · Vite · hyperswarm · hyperdht</span>
            </div>
            <div class="about-row">
              <span class="about-key">{{ t('about.license') }}</span>
              <span class="about-val mono">Apache-2.0</span>
            </div>
            <div class="about-row">
              <span class="about-key">{{ t('about.source') }}</span>
              <span class="about-val mono">github.com/openroc/hecate</span>
            </div>
          </div>

          <p class="about-note">{{ t('about.note') }}</p>

          <div class="about-actions">
            <button type="button" class="btn" @click="closeAbout">
              <AppIcon name="back" size="sm" />
              <span>{{ t('about.close') }}</span>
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
import { t, setLang, currentLang, translateErrors, LANGS } from './lib/i18n.js'
import { THEMES, setTheme, currentTheme, resolvedTheme } from './lib/theme.js'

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
    /** 翻译（模板里直接用） */
    t,
    /** 切换界面语言：立即生效并持久化 */
    setLanguage(code) {
      setLang(code)
    },
    /** 切换主题（浅色 / 深色 / 跟随系统）：立即生效并持久化 */
    setThemePref(code) {
      setTheme(code)
    },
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
      this.roomMax = false
      this.exitFullscreen()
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
      this.roomMax = false
      this.exitFullscreen()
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
    // =============================================================
    // 关于（About）
    // =============================================================
    //
    /** 打开关于页；和设置页互斥（同一时刻只显示一个浮层） */
    openAbout() {
      this.settingsOpen = false
      this.aboutOpen = true
      this.loadAboutInfo()
    },
    /** 关闭关于页 */
    closeAbout() {
      this.aboutOpen = false
    },
    /**
     * 取版本信息：走主进程 app.getVersion()，
     * 打包后显示的就是安装包的真实版本，不写死常量。
     */
    async loadAboutInfo() {
      const m = window.main || {}
      if (!m.appVersion) {
        this.aboutInfo = { version: '', runtime: '', platform: '' }
        return
      }
      try {
        const res = await m.appVersion()
        if (!res || res.ok === false) return
        const bits = []
        if (res.electron) bits.push(`Electron ${res.electron}`)
        if (res.chrome) bits.push(`Chromium ${res.chrome}`)
        if (res.node) bits.push(`Node ${res.node}`)
        this.aboutInfo = {
          version: res.version || '',
          runtime: bits.join(' · '),
          platform: [res.platform || '', res.arch || ''].filter(Boolean).join(' '),
        }
      } catch (e) {
        /* 取不到版本信息时保持空白，不打断界面 */
      }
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
      this.roomMax = false
      await this.exitFullscreen()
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
          this.showToast(t('toast.copyFailed', { msg: res.error }), 'error')
          return
        }
      }
      this.showToast(t('toast.copied', { link }))
    },
    // =============================================================
    // 加入直播间
    // =============================================================
    //
    doJoin() {
      const code = normalizeRoomInput(this.joinInput)
      if (!code) {
        this.showToast(t('toast.needRoomCode'), 'error')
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
    // 画面放大：真全屏（Fullscreen API）
    // =============================================================
    //
    // 以前是「页内最大化」：.room.is-max 只把视频撑满内容区，标题栏和
    // 底栏按钮都留着，但整个应用窗口还是那么大。现在改成**真全屏**：
    // 只对画面舞台（.stage）调用 requestFullscreen()，让这一块占满整块屏幕。
    //
    // 为什么只全屏 .stage 而不是整段 .room：
    //   用户要求「上面 room 那一行、下面 end 那一行都隐藏掉」—— 这两行
    //   （.room-head / .room-foot）都在 .room 里、不在 .stage 里，所以只全屏
    //   舞台时它们自动不在屏内，画面之外是纯黑。全屏后只能靠 Esc 或画面
    //   左下角的还原按钮退出。
    //
    // 兜底：浏览器 / Electron 不支持 Fullscreen API 时，退回旧的页内最大化
    // （.room.is-max），至少不会让按钮没反应。
    async toggleMax() {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen()
        } catch (e) {
          /* 退出失败就当没退出，状态由 fullscreenchange 事件同步 */
        }
        return
      }
      // 已经处于兜底的页内最大化：这次点击是「还原」，不要再进全屏
      if (this.roomMax) {
        this.roomMax = false
        return
      }
      const room = this.$refs.roomEl
      const el = room && room.querySelector ? room.querySelector('.stage') : null
      if (el && el.requestFullscreen) {
        try {
          await el.requestFullscreen()
          return
        } catch (e) {
          /* 落到页内最大化兜底 */
        }
      }
      this.roomMax = !this.roomMax
    },
    /**
     * 浏览器全屏状态变化（用户按 Esc、主进程切走等都会触发）。
     * 这里同步 fullscreen，保证放大/还原按钮的图标和提示跟实际一致。
     */
    onFullscreenChange() {
      this.fullscreen = !!document.fullscreenElement
      if (this.fullscreen) this.roomMax = false
    },
    /** 离开房间 / 切换视图时退出全屏（否则会把旧页面留在屏幕上） */
    async exitFullscreen() {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen()
        } catch (e) {
          /* 忽略 */
        }
      }
      this.fullscreen = false
    },
    // =============================================================
    // bootstrap 信息
    // =============================================================
    //
    async refreshBootstrapInfo() {
      const m = window.main || {}
      if (!m.p2pBootstrapInfo) {
        this.bootstrapError = t('err.p2pBootstrapInfoUnsupported')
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
        this.saveNotice = { kind: 'is-error', text: t('toast.unsupportedSettings') }
        return
      }
      try {
        const res = await m.settingsGet()
        if (!res || res.ok === false) {
          this.saveNotice = { kind: 'is-error', text: (res && res.error) || t('toast.readFailed') }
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
        this.saveNotice = { kind: 'is-error', text: t('toast.unsupportedSettings') }
        return
      }
      try {
        const res = await m.settingsSave({
          bootstrap: this.form.bootstrap,
          dhtPort: this.form.dhtPort,
          firewalled: this.form.firewalled,
        })
        if (!res || res.ok === false) {
          // 校验错误是结构化的（错误码 + 参数），由界面按当前语言翻译；
          // 其它错误（写盘失败等）是原始系统信息，直接显示。
          const translated = translateErrors(res && res.errors)
          this.saveNotice = {
            kind: 'is-error',
            text: translated || (res && res.error) || t('toast.saveFailed'),
          }
          return
        }
        this.saveNotice = { kind: 'is-ok', text: t('toast.saved') }
        this.loadSettings()
      } catch (e) {
        this.saveNotice = { kind: 'is-error', text: (e && e.message) || String(e) }
      }
    },
    async relaunchApp() {
      const m = window.main || {}
      if (m.appRelaunch) await m.appRelaunch()
    },
    /** 设置项来源的标签（按当前语言） */
    sourceLabel(name) {
      const src = this.sources[name]
      if (!src) return ''
      return t(`source.${src}`)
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
      // 子组件抛来的是错误码（err.*），按当前语言翻译；
      // 拿不准的一律当作原文显示。
      const code = String(msg || '')
      const text = code.startsWith('err.') ? t(code) : code
      this.showToast(text || t('toast.genericError'), 'error')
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
      /** 可选语言列表 */
      langs: LANGS,
      /** 可选主题列表（浅色 / 深色 / 跟随系统） */
      themes: THEMES,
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
      /** 关于浮层是否展开（同样不影响房间组件） */
      aboutOpen: false,
      /** 关于页的版本信息：{ version, runtime, platform } */
      aboutInfo: { version: '', runtime: '', platform: '' },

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

      /**
       * 画面是否处于放大状态。
       * fullscreen = 真正的屏幕全屏（Fullscreen API，全屏后标题栏、底栏按钮都还在）；
       * roomMax    = 页内最大化的兜底（浏览器不支持全屏时才用）。
       * maximized 由两者合成，只用来驱动放大/还原按钮的图标与提示。
       */
      fullscreen: false,
      roomMax: false,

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
    /** 当前界面语言（响应式：切换后所有依赖它的文案都会重算） */
    lang() {
      return currentLang()
    },
    /** 用户选的主题（响应式） */
    theme() {
      return currentTheme()
    },
    /** 实际生效的主题（'light' | 'dark'；跟随系统时随系统变化） */
    themeResolved() {
      return resolvedTheme()
    },
    /** 当前 bootstrap 模式 */
    bootstrapMode() {
      return this.bootstrapInfo && this.bootstrapInfo.mode === 'custom' ? 'custom' : 'public'
    },
    /**
     * 当前 DHT 状态：idle（未启动）/ starting（引导中）/ live（已连上）/ failed（失败）。
     * 四态分开，是为了不让「还没启动」长得像「连不上引导节点」。
     */
    bootstrapState() {
      const info = this.bootstrapInfo
      if (!info) return this.bootstrapError ? 'failed' : 'idle'
      if (info.state) return info.state
      // 兼容旧主进程（没有 state 字段）：按 live 推断
      const live = info.live
      if (!live) return 'idle'
      return live.bootstrapped ? 'live' : 'starting'
    },
    /** 状态对应的短词 */
    bootstrapStateText() {
      switch (this.bootstrapState) {
        case 'live':
          return t('boot.stateLive')
        case 'starting':
          return t('boot.stateStarting')
        case 'failed':
          return t('boot.stateFailed')
        default:
          return t('boot.stateIdle')
      }
    },
    /** 顶栏胶囊的短文本 */
    bootstrapShort() {
      if (!this.bootstrapInfo) return this.bootstrapError ? t('boot.readFailed') : t('boot.reading')
      const mode = this.bootstrapMode === 'custom' ? t('boot.modeCustom') : t('boot.modePublic')
      return t('boot.short', { mode, state: this.bootstrapStateText })
    },
    bootstrapPillClass() {
      switch (this.bootstrapState) {
        case 'live':
          return 'is-live'
        case 'starting':
          return 'is-warn'
        case 'failed':
          return 'is-error'
        default:
          return 'is-idle'
      }
    },
    /** 状态栏的完整说明 */
    bootstrapDetail() {
      const info = this.bootstrapInfo
      if (!info) {
        return this.bootstrapError
          ? t('boot.detailFailed', { err: this.bootstrapError })
          : t('boot.detailReading')
      }
      const modeText = info.mode === 'custom' ? t('boot.modeCustom') : t('boot.modePublic')
      const nodes = (info.configured || []).map((n) => `${n.ip}:${n.port}`)
      const sep = this.lang === 'zh' ? '，' : ', '
      const parts = [
        t('boot.detail', {
          mode: modeText,
          nodes: nodes.length ? nodes.join(sep) : t('boot.notConfigured'),
        }),
      ]

      const live = info.live
      if (live && live.local) {
        const local = `${live.local.ip || '?'}:${live.local.port}`
        parts.push(t('boot.externalAddr', { addr: local }))
      }

      const state = this.bootstrapState
      if (state === 'failed') {
        if (info.timeout) {
          parts.push(
            t('boot.failedTimeout', { s: Math.round((info.timeoutMs || 20000) / 1000) })
          )
        } else if (info.error) {
          parts.push(t('boot.failedError', { err: info.error }))
        } else if (this.bootstrapError) {
          parts.push(t('boot.failedError', { err: this.bootstrapError }))
        } else {
          parts.push(t('boot.failedGeneric'))
        }
        return parts.join(' ')
      }
      if (state === 'idle') {
        parts.push(t('boot.dhtNotStarted'))
        return parts.join(' ')
      }
      if (state === 'starting') {
        parts.push(t('boot.bootstrapping'))
        return parts.join(' ')
      }

      parts.push(t('boot.bootstrapped'))
      if (live && live.firewalled) parts.push(t('boot.firewalled'))
      const connected = (live && live.connected) || []
      if (connected.length) {
        const shown = connected.slice(0, 3).map((n) => `${n.ip}:${n.port}`).join(sep)
        const more = connected.length > 3 ? sep + '…' : ''
        parts.push(t('boot.routing', { n: connected.length, list: shown + more }))
      }
      return parts.join(' ')
    },
    /** 放大状态（全屏或页内最大化）—— 用来驱动放大 / 还原按钮的图标与提示 */
    maximized() {
      return this.fullscreen || this.roomMax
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
      if (s === 'playing') return t('watch.playing')
      if (s === 'receiving') return t('watch.receiving')
      if (s === 'buffering') return t('watch.buffering')
      if (s === 'joining') return t('watch.joining')
      return t('watch.waitingSignal')
    },
    /** 传输方式 */
    transportLabel() {
      const t2 = this.transportKind
      if (t2 === 'p2p') return t('transport.p2p')
      if (t2 === 'ws') return t('transport.ws')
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
    // bootstrap 信息：先取一次，之后每 3 秒刷新（DHT 在应用启动时就建好了）
    this.refreshBootstrapInfo()
    this.bootstrapTimer = setInterval(this.refreshBootstrapInfo, 3000)
    //
    // 房间 peer 数：进入房间后每 2 秒查一次
    this.roomTimer = setInterval(this.refreshRoomState, 2000)
    //
    // 屏幕全屏状态：用户按 Esc 退出时也要把按钮图标换回来
    document.addEventListener('fullscreenchange', this.onFullscreenChange)
  },
  beforeUnmount() {
    const m = window.main || {}
    document.removeEventListener('fullscreenchange', this.onFullscreenChange)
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
}
</script>
