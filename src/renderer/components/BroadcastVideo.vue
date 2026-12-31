<template>
  <div :id="bvid" class="bv">
    <!--
      视频舞台：主播端显示本地摄像头预览，观众端显示远端流。
      两种模式共用同一个 <video> 元素：
        - server：srcObject = 本地 MediaStream（预览）
        - client：src = MediaSource 的 object URL（远端流）
    -->
    <div class="stage">
      <video
        ref="video"
        playsinline
        autoplay
        :muted="muted"
        @click="toggleMute"
        @playing="onVideoPlaying"
      ></video>

      <!-- 空状态：还没开播 / 还没收到流 -->
      <div v-if="showEmpty" class="stage-empty">
        <AppIcon :name="mode === 'server' ? 'video-off' : 'video'" size="lg" />
        <span>{{ emptyText }}</span>
      </div>

      <!-- 画面浮层工具条 -->
      <div class="stage-bar">
        <!--
          静音按钮只在观众端有（主播端预览必须静音，避免啸叫）。
          class="stage-btn stage-btn-mute" 里的 stage-btn-mute 是给全屏用的：
          真全屏时只保留「还原」按钮，这颗静音按钮要整颗藏掉。
          不能靠按钮顺序或 is-off（只有静音时才有）来定位它。
        -->
        <button
          v-if="mode === 'client'"
          type="button"
          class="stage-btn stage-btn-mute"
          :class="{ 'is-off': muted }"
          :title="muted ? t('bv.unmute') : t('bv.mute')"
          @click="toggleMute"
        >
          <AppIcon :name="muted ? 'volume-off' : 'volume'" size="sm" />
        </button>
        <!--
          放大 / 还原按钮：全屏时它是画面上唯一的出口，必须留着。
          stage-btn-max 让全屏样式能精确地认出它（见 styles.css 里的
          「全屏：只留还原按钮」一段）。
        -->
        <button
          type="button"
          class="stage-btn stage-btn-max"
          :title="maximized ? t('bv.restore') : t('bv.maximize')"
          @click="$emit('toggle-max')"
        >
          <AppIcon :name="maximized ? 'minimize' : 'maximize'" size="sm" />
        </button>

        <!--
          弹幕开关：控制画面上**显示**弹幕，不影响收发。

          为什么放工具条：它是播放区（画面工具条）上的控件，
          跟静音 / 全屏按钮同一排，用户一眼找得到。

          关掉只是不上屏 —— 弹幕照样收、输入条照样能用（关弹幕 ≠ 禁言）。
          状态落在 localStorage，换房间 / 重开窗口都保持。

          全屏时这颗按钮留着：全屏下弹幕层仍然可见，
          用户正是在全屏看画面时才最需要「把弹幕关掉」。
        -->
        <button
          type="button"
          class="stage-btn stage-btn-danmaku"
          :class="{ 'is-off': !danmakuOn }"
          :title="danmakuOn ? t('chat.danmakuHide') : t('chat.danmakuShow')"
          :aria-label="danmakuOn ? t('chat.danmakuHide') : t('chat.danmakuShow')"
          @click="toggleDanmaku"
        >
          <AppIcon :name="danmakuOn ? 'danmaku' : 'danmaku-off'" size="sm" />
        </button>

        <!--
          弹幕输入入口（「Say something…」）。

          原来它自己浮在画面左下角（.danmaku-open），跟工具条上的按钮
          不在一条线上，得低头找；现在挪到弹幕开关**右侧**，
          同一排里挨着它 —— 关掉弹幕顺手就能点开输入。

          弹幕显示关掉时（danmakuOn = false）整颗按钮一起藏：
          画面上都没有弹幕了，还杵着一个输入入口没有意义。

          全屏时也藏（跟输入条同一条规则）：全屏不能打字。
        -->
        <button
          v-if="danmakuOn"
          type="button"
          class="stage-btn stage-btn-chat"
          :class="{ 'is-off': !chatCanSend, 'is-open': chatInputOpen }"
          :title="chatCanSend ? (chatInputOpen ? t('chat.close') : t('chat.open')) : chatNote"
          @click="toggleChatInput"
        >
          {{ chatInputOpen ? t('chat.close') : t('chat.open') }}
        </button>

        <!--
          工具条右侧的芯片组：静音告警 / 码率 / peers。

          为什么分组：.stage-chip 之前各自带 margin-left:auto，
          几个芯片会被 auto 撑开、散在一条线上。现在合成一个组，
          组整体靠右、组内并排 —— peers 按钮落在最右下角，
          和它展开的 peer 面板（右下角浮层）同侧对齐。

          摄像头名（原在这里）已移到画面左上角，和轮播的「正在播」合并成
          一枚统一的「当前源信息」芯片（见 .stage-tl）。
        -->
        <div class="stage-bar-right">
          <!--
            静音直播警告：当前文件的音轨解不出来（AC-3 / DTS 等编码这个 Electron 版本
            没有解码器）→ 元素压根不产生音频轨，直播流是数字静音（实测 −91 dB），
            观众端也一点声音都没有。必须让主播看见，否则他以为在直播有声。
          -->
          <span
            v-if="mode === 'server' && isBroadcast && playlistSilent"
            class="stage-chip stage-chip-warn"
            :title="t('bv.playlistSilentTip')"
          >
            <AppIcon name="volume-off" size="sm" />
            {{ t('bv.playlistSilent') }}
          </span>

          <!--
            码率：主播端显示「出流码率」（实测分片字节）+ 轮播时的「源码率」（实测解码字节）；
            观众端显示「收流码率」（实测收到的字节）。

            三种码率必须分开标：
              · 出流/收流码率 = 实测值（含容器开销），观众实际收到的就是它
              · 源码率       = 轮播文件被解码出来的码率（实测）
              · 目标码率     = 录制器的配置值（videoBitsPerSecond），**不是**实测值

            统计开始后这个芯片**一直都在**（之前会因为算不出值而整块消失，
            观众看着像「码率时有时无」）；算不出值时按 0 显示。
          -->
          <span
            v-if="showBitrateChip"
            class="stage-chip stage-chip-stat"
            :title="bitrateTip"
          >
            <AppIcon name="signal" size="sm" />
            {{ bitrateSummary }}
          </span>

          <!--
            peer 列表：房间里连着的节点 + 每个节点的上下行带宽。

            点这个芯片展开面板。主播端和观众端都有：
              · 主播端：每个观众节点一列，↑ 是我发给它的字节；
              · 观众端：每个上游节点一列，↓ 是它发给我的字节。

            字节是主进程数的（线缆字节，含帧头），速率是这里按最近 6 秒差分出来的。
          -->
          <button
            v-if="peerChipText"
            type="button"
            class="stage-chip stage-chip-stat stage-peer-toggle"
            :class="{ 'is-on': peersOpen }"
            :title="t('bv.peersTitle')"
            @click="togglePeers"
          >
            <AppIcon name="users" size="sm" />
            {{ peerChipText }}
          </button>
        </div>
      </div>

      <!--
        舞台左上角：当前源信息（统一的「现在在播什么」）。

        原来这里只放轮播的文件名，摄像头名挤在画面工具条右侧那一堆芯片里，
        主播要在两处找同一个问题的答案。现在合并成左上角一枚芯片：
          · 摄像头直播 → 实际在用的摄像头名（降级回默认时也如实显示）
          · 轮播直播   → 当前正在播的文件（带本地化的「正在播：」前缀）

        图标区分两种源（camera / play），文字是详细信息。
      -->
      <div class="stage-corner stage-tl">
        <span
          v-if="sourceChip"
          class="stage-chip stage-chip-src"
          :title="sourceChip.title"
        >
          <AppIcon :name="sourceChip.icon" size="sm" />
          <span class="stage-chip-src-text">{{ sourceChip.text }}</span>
        </span>
      </div>

      <!-- 舞台右上角：频道 id -->
      <div class="stage-corner stage-tr">
        <span v-if="roomId" class="stage-chip stage-chip-room">{{ roomId }}</span>
      </div>

      <!-- peer 面板：浮在舞台底部工具条之上 -->
      <div v-if="peersOpen" class="stage-peer-panel">
        <div class="stage-peer-head">
          <span>{{ t('bv.peersTitle') }}</span>
          <span class="stage-peer-transport">{{ peerTransportLabel }}</span>
        </div>
        <div v-if="!peerRows.length" class="stage-peer-empty">{{ t('bv.peerEmpty') }}</div>
        <div v-for="r in peerRows" :key="r.key" class="stage-peer-row">
          <span class="stage-peer-id mono">{{ r.label }}</span>
          <span class="stage-peer-tag">{{ r.roleText }}</span>
          <span class="stage-peer-rates mono">
            <span class="up">↑ {{ r.upText }}</span>
            <span class="down">↓ {{ r.downText }}</span>
          </span>
          <span class="stage-peer-total mono">
            {{ t('bv.peerTotal') }} ↑{{ r.bytesOutText }} ↓{{ r.bytesInText }}
          </span>
        </div>
      </div>
      <!--
        本地轮播的目录面板：只在主播端、开播前、选了「本地轮播」时出现。
        路径可以手填，也可以点「浏览」让主进程弹目录选择框。
      -->
      <div v-if="mode === 'server' && !isBroadcast && sourceMode === 'playlist'" class="pl-panel">
        <div class="pl-title">{{ t('bv.playlistTitle') }}</div>
        <div class="pl-row">
          <input
            class="pl-input"
            type="text"
            :value="playlistDir"
            :placeholder="t('bv.playlistDirPlaceholder')"
            @change="onPlaylistDirInput"
            @keyup.enter="onPlaylistDirInput"
          />
          <button type="button" class="pl-btn" @click="pickPlaylistDir">
            {{ t('bv.playlistBrowse') }}
          </button>
        </div>
        <div class="pl-list">
          <div v-if="!playlistDir" class="pl-hint">{{ t('bv.playlistNoDir') }}</div>
          <div v-else-if="!playlistFiles.length" class="pl-hint">{{ t('bv.playlistEmpty') }}</div>
          <template v-else>
            <div v-for="f in playlistFiles.slice(0, 8)" :key="f.id" class="pl-file">
              <span class="pl-file-name">{{ f.name }}</span>
              <span class="pl-file-size">{{ formatSize(f.size) }}</span>
            </div>
            <div class="pl-hint">{{ t('bv.playlistCount', { n: playlistFiles.length }) }}</div>
          </template>
        </div>
      </div>

      <!--
        直播中的轮播控制面板：开播之后主播还能直接切。

        为什么开播前的那块面板不够用：它整个挂在 `!isBroadcast` 上，
        开播就消失 —— 主播想换一个视频只能停播、重选、再开播。

        这里做的是**纯 UI 接线**，不动引擎（playlist.js）：
          · 列表每一行是可点的按钮 → 直接跳到那个文件；
          · 「跳过」按钮 → 跳到下一个（末尾绕回开头）。

        引擎侧本来就支持（playFile(index) 越界绕回），但有两道门：
          1. 正在切换中（_switching）时再调 playFile 会被直接丢掉；
          2. 目标文件解不出来会自动跳下一个。
        所以切换不能「调一次就完事」，见 switchPlaylistTo() 的重发 + 轮询。

        面板的标题/开关按钮**不在面板里** —— 它被移到了应用底栏
        中段（见下面的 Teleport），
        这里只留内容：提示 + 正在播 + 跳过 + 文件列表。

        面板**默认收起**（playlistPanelOpen 初始为 false）：开播时不再自动
        弹出轮播列表（用户要求），要切文件时点底栏的「轮播控制」按钮展开。
      -->
      <div
        v-if="mode === 'server' && isBroadcast && sourceMode === 'playlist' && playlistPanelOpen"
        class="pl-panel pl-panel-live"
      >
        <div class="pl-live-body">
          <div class="pl-live-hint">{{ t('bv.playlistPickHint') }}</div>
          <div class="pl-now">
            <span class="pl-now-name">{{ playlistNowPlaying || t('bv.playlistCount', { n: playlistFiles.length }) }}</span>
            <button type="button" class="pl-btn" :disabled="playlistSwitching" @click="skipPlaylist">
              {{ t('bv.playlistSkip') }}
            </button>
          </div>
          <div class="pl-list">
            <div v-if="!playlistFiles.length" class="pl-hint">{{ t('bv.playlistEmpty') }}</div>
            <template v-else>
              <button
                v-for="(f, i) in playlistFiles"
                :key="f.id"
                type="button"
                class="pl-file pl-file-btn"
                :class="{ 'is-current': i === playlistIndex }"
                :aria-current="i === playlistIndex ? 'true' : null"
                :disabled="playlistSwitching"
                @click="onPlaylistPick(i)"
              >
                <span class="pl-file-idx">{{ i + 1 }}</span>
                <span class="pl-file-name">{{ f.name }}</span>
                <span class="pl-file-size">{{ formatSize(f.size) }}</span>
              </button>
            </template>
          </div>
        </div>
      </div>

      <!--
        底部按钮栏里的这几个控件（Teleport 到 App.vue 的 .room-foot）。

        为什么用 Teleport 而不是把状态搬到 App.vue：
          · 「轮播控制」开关和「本机监听 + 音频输出设备」的状态、事件全在
            BroadcastVideo 里（playlistPanelOpen / sinkDeviceId / audioOutputs …）；
          · 搬到 App.vue 要把十几项状态和四五个事件来回倒，收益只是换个渲染位置；
          · Teleport 让控件**物理上**待在底栏（排版跟「开始直播」一致），
            状态和事件原地不动。

        defer 是必须的：底栏那个容器在 DOM 里排在 BroadcastVideo 后面，
        同一轮渲染里它还不存在，defer 让 Teleport 等整个树挂完再找目标。

        本机监听（轮播源专用）：选输出设备 + 出声开关。
        为什么放在底栏、开播中也可见：主播常常是「画面推出去、
        声音只自己耳机里听」；设备也可能中途才插上，所以开播前开播后都要能改。
        实现上只动 playlist.js 的 monitorGain 支路（增益 0/1 + ac.setSinkId），
        **不碰解码器元素的 muted / volume** —— 那两个一动整场直播就静音了。
      -->
      <!--
        开播前的源切换控件：摄像头 / 选择摄像头 / 选择轮播。

        原来这组在画面左下角的工具条里，用户要求挪到底栏**左端**
        （源切换组在左、动作按钮在右，两头分开）：
        换源和开播是开播前最常做的两步，放在同一处一眼可见。

        为什么用 Teleport 而不是把状态搬到 App.vue：
          · sourceMode / cameraDeviceId / cameraOptions 的状态和事件全在
            BroadcastVideo 里（setSourceMode / onCameraChange / ensureCameraLabels）；
          · Teleport 让控件**物理上**待在底栏（跟「开始直播」同一行、同一高度），
            状态和事件原地不动。
        defer 是必须的：底栏容器在 DOM 里排在 BroadcastVideo 后面，
        同一轮渲染里它还不存在，defer 让 Teleport 等整个树挂完再找目标。

        为什么只有开播前能切：MediaRecorder 在 recorder.start() 时就绑定了轨道集合，
        没有 replaceTrack 这类 API，换源只能停掉重建 recorder —— 那会打断分片的
        连续性，观众端会花屏。所以**开播后这整组直接隐藏**（Teleport 上的
        `!isBroadcast` 守卫，摄像头设备下拉也一起消失）：用户要求开播后底栏左端
        不再留着这两个按钮。隐藏而不是「保留但禁用」，是因为它们在直播中本来
        就点不动，留着只是占位置；底栏右端的动作按钮是 `margin-left: auto`
        靠右对齐的，左端空出来不影响它贴右。
        轮播源**完全不调用 getUserMedia**，所以用它开播不需要摄像头权限。

        为什么点开才去拿摄像头 label：Chromium 在摄像头权限授予前不给 label
        （枚举得到设备，但认不出是哪个）。要拿到 label 就得先开一次流，那会点亮
        摄像头指示灯 —— 所以不无条件探测，等用户真的要用这个下拉框时再探。
      -->
      <Teleport v-if="mode === 'server' && !isBroadcast" defer to="#room-start-host">
        <div class="foot-src">
          <!--
            两个图标按钮的左右顺序：**轮播在前、摄像头在后**。
            用户要求把「选择摄像头」和「轮播」调换位置（原来摄像头在前）。
            摄像头设备下拉仍然紧跟在摄像头按钮后面 —— 它只在摄像头源下出现，
            挨着摄像头按钮才读得出「这个下拉选的是哪个源」。
          -->
          <button
            type="button"
            class="btn btn-icon foot-ctl-btn"
            :class="{ 'is-on': sourceMode === 'playlist' }"
            :title="isBroadcast ? t('bv.sourceLocked') : t('bv.sourcePlaylist')"
            :disabled="isBroadcast"
            @click="setSourceMode('playlist')"
          >
            <AppIcon name="play" size="sm" />
          </button>

          <button
            type="button"
            class="btn btn-icon foot-ctl-btn"
            :class="{ 'is-on': sourceMode === 'camera' }"
            :title="isBroadcast ? t('bv.sourceLocked') : t('bv.sourceCamera')"
            :disabled="isBroadcast"
            @click="setSourceMode('camera')"
          >
            <AppIcon name="camera" size="sm" />
          </button>

          <label
            v-if="sourceMode === 'camera'"
            class="foot-select"
            :class="{ 'is-disabled': isBroadcast }"
            :title="isBroadcast ? t('bv.sourceLocked') : t('bv.camera')"
            @mousedown="ensureCameraLabels"
            @focusin="ensureCameraLabels"
          >
            <select
              class="device-select foot-select-el"
              :value="cameraDeviceId"
              :disabled="isBroadcast || cameras.length === 0"
              @change="onCameraChange"
            >
              <option value="">{{ t('bv.cameraAuto') }}</option>
              <option v-for="c in cameraOptions" :key="c.deviceId" :value="c.deviceId">{{ c.name }}</option>
            </select>
            <span class="foot-select-caret">▾</span>
          </label>
        </div>
      </Teleport>

      <Teleport v-if="mode === 'server'" defer to="#room-foot-host">
        <div v-if="sourceMode === 'playlist'" class="foot-ctl">
          <button
            v-if="isBroadcast"
            type="button"
            class="btn foot-ctl-btn"
            :class="{ 'is-on': playlistPanelOpen }"
            :aria-expanded="playlistPanelOpen ? 'true' : 'false'"
            :title="t('bv.playlistLiveTitle')"
            @click="playlistPanelOpen = !playlistPanelOpen"
          >
            <AppIcon name="play" size="sm" />
            <span>{{ t('bv.playlistLiveTitle') }}</span>
            <span class="foot-caret">{{ playlistPanelOpen ? '▾' : '▸' }}</span>
          </button>

          <button
            type="button"
            class="btn btn-icon foot-ctl-btn foot-ctl-icon"
            :class="{ 'is-on': localAudio }"
            :title="localAudio ? t('bv.localMonitorOn') : t('bv.localMonitorOff')"
            @click="toggleLocalMonitor"
          >
            <AppIcon :name="localAudio ? 'volume' : 'volume-off'" size="sm" />
          </button>

          <label
            class="foot-select"
            :title="t('bv.localMonitor')"
            @mousedown="ensureAudioOutputs"
            @focusin="ensureAudioOutputs"
          >
            <select
              class="device-select foot-select-el"
              :value="sinkDeviceId"
              :disabled="audioOutputs.length === 0"
              :title="t('bv.audioOutput')"
              @change="onAudioOutputChange"
              @mousedown="ensureAudioOutputs"
              @focusin="ensureAudioOutputs"
            >
              <option value="">{{ t('bv.audioOutputAuto') }}</option>
              <option v-for="d in audioOutputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}</option>
            </select>
            <span class="foot-select-caret">▾</span>
          </label>
        </div>
      </Teleport>

      <!--
        弹幕层：观众端的聊天。

        为什么挂在 .stage 里：.stage 是 position:relative + overflow:hidden，
        弹幕层绝对定位铺满画面，超出部分自然被裁掉。
        层本身 pointer-events:none —— 不挡视频点击，也不挡底部工具条；
        只有输入条要接收鼠标事件。

        全屏时弹幕**仍然可见**（全屏看直播就该看到弹幕），
        但输入条会被 styles.css 的全屏隐藏清单盖掉
        （全屏不能打字，沿用 .pl-panel 的先例）。
      -->
      <DanmakuLayer
        ref="danmakuLayer"
        :messages="chatMessages"
        :visible="danmakuOn"
        :can-send="chatCanSend"
        :note="chatNote"
        :error="chatError"
        @send="onChatSend"
        @open-change="chatInputOpen = $event"
      />
    </div>
  </div>
</template>

<script>

import {
    tryGetUserMediaStream,
    listVideoInputs,
    probeVideoInputs,
    listAudioOutputs,
    buildVideoConstraint,
    pickBroadcastMimeType,
    buildWsUri,
} from "../lib/media.js"

// 本地视频轮播播放器（不开摄像头，轮播本地目录里的视频）
import { PlaylistPlayer } from "../lib/playlist.js"

import { markRaw } from "vue"

import { t } from "../lib/i18n.js"
import {
  computePeerRates,
  pushPeerSample,
  isCounterReset,
} from "../lib/peer-stats.js"

import AppIcon from './AppIcon.vue'
import DanmakuLayer from './DanmakuLayer.vue'

/**
 * 弹幕显示开关的本地存储键。
 * 只记「显示 / 不显示」这一个显示偏好，不记别的。
 */
const DANMAKU_PREF_KEY = 'hecate.danmaku'

/**
 * 读上次的弹幕显示偏好，默认开。
 *
 * 读不到（隐私模式 / 无 localStorage）就按默认值走，不报错 ——
 * 这只是个显示偏好，不该因为它读不出来就让页面出问题。
 */
function readDanmakuPref() {
    try {
        const v = window.localStorage.getItem(DANMAKU_PREF_KEY)
        if (v === '0') return false
        if (v === '1') return true
    } catch (e) {
        // ignore
    }
    return true
}


export default {
    //
    name: 'BroadcastVideo',
    //
    components: {
        AppIcon,
        DanmakuLayer,
    },
    //
    props: {
        uid: String,
        /**
         * 房间模式：
         *  - server：主播端（自己采集并推流）
         *  - client：观众端（只收流）
         *
         * 以前这里是 setServerMode()/setClientMode() 两个方法在 mounted 里调用，
         * 但现在整个应用同时只会存在一个身份（创建 / 加入互斥），
         * 所以改成 prop，切换身份时组件会被重建，状态更干净。
         */
        mode: {
            type: String,
            default: 'server',
        },
        /** 房间码（父组件通过 ref 调用 setRoomId 也会同步过来） */
        roomId: {
            type: String,
            default: '',
        },
        /** 是否静音（观众端默认不静音，主播预览必须静音避免啸叫） */
        muted: {
            type: Boolean,
            default: true,
        },
        /** 是否处于最大化状态 */
        maximized: {
            type: Boolean,
            default: false,
        },
    },
    //
    methods: {
        /** 翻译（模板里直接用） */
        t,
        // =============================================================
        // 弹幕（观众端聊天）
        // =============================================================
        //
        // 只走 P2P 链路。WS 回退链路不支持弹幕：服务器那条通道
        // 对观众->服务器方向的文本帧直接 return（见 main/index.js 的
        // `if (!isBinary) return`），所以 WS 模式只能如实说「不支持」。
        //
        /**
         * 发一条弹幕。
         *
         * @param {{nickname:string, text:string}} payload
         * @param {(ok:boolean)=>void} done 回调：确认发出去之后才清掉输入框
         */
        onChatSend(payload, done) {
            const self = this
            const finish = typeof done === "function" ? done : () => {}
            if (!window.main || !window.main.p2pSendChat) {
                self.chatError = t("chat.sendFailed")
                finish(false)
                return
            }
            if (self.transport !== "p2p" || !self.roomId) {
                self.chatError = t("chat.wsUnsupported")
                finish(false)
                return
            }
            window.main.p2pSendChat(self.roomId, payload.nickname, payload.text)
                .then((res) => {
                    if (res && res.ok) {
                        self.chatError = ""
                        finish(true)
                        return
                    }
                    const err = (res && res.error) || ""
                    self.chatError =
                        err === "rate"
                            ? t("chat.rateLimited")
                            : err === "unsupported"
                                ? t("chat.noCapablePeer")
                                : t("chat.sendFailed")
                    finish(false)
                })
                .catch((e) => {
                    console.warn("p2p chat failed", e)
                    self.chatError = t("chat.sendFailed")
                    finish(false)
                })
        },
        /**
         * 收到一条弹幕 -> 追加到列表。
         *
         * 主进程已经保证「同一个节点只呈现一次」（room 里的 delivered 表），
         * 这里不需要再自己去重。
         */
        pushChatMessage(payload) {
            if (!payload || !payload.id) return
            this.chatMessages.push({
                id: payload.id,
                nickname: payload.nickname || "",
                text: payload.text || "",
                sentAt: payload.sentAt || 0,
            })
            // 只留最近 200 条：房间开着不动的话列表不能无限长
            if (this.chatMessages.length > 200) {
                this.chatMessages.splice(0, this.chatMessages.length - 200)
            }
        },
        /**
         * 弹幕显示开关：开 / 关画面上的弹幕。
         *
         * 只影响**显示**：弹幕照样收、照样能发（关弹幕 ≠ 禁言）。
         * 状态写 localStorage —— 换房间、重开窗口都保持。
         */
        toggleDanmaku() {
            this.danmakuOn = !this.danmakuOn
            try {
                window.localStorage.setItem(DANMAKU_PREF_KEY, this.danmakuOn ? "1" : "0")
            } catch (e) {
                // ignore（隐私模式下 localStorage 可能不可写）
            }
        },
        /**
         * 打开弹幕输入条（工具条上「Say something…」按钮）。
         *
         * 入口按钮从弹幕层挪到了工具条，输入条本身仍在弹幕层里
         * （悬在画面左下角），所以这里通过 $refs 去叫子组件的方法。
         * 不能发（WS 模式 / 未入房）或弹幕显示关着时，子组件自己会拒绝，
         * 父组件不重复判断这层逻辑。
         */
        openChatInput() {
            const layer = this.$refs.danmakuLayer
            if (layer && typeof layer.openInput === "function") layer.openInput()
        },
        /**
         * 工具条上那颗「Say something…」现在是**开关**。
         *
         * 展开时文案变成「收起」，再点一下就把输入条收回去 ——
         * 原来它只会 openInput，点第二下毫无反应，输入条就再也关不掉了。
         * 收起时草稿保留（子组件那边的事）。
         */
        toggleChatInput() {
            const layer = this.$refs.danmakuLayer
            if (layer && typeof layer.toggleInput === "function") layer.toggleInput()
        },
        // =============================================================
        // common
        // =============================================================
        //
        setRoomId(id) {
            // 房间码是 prop，不能直接改；通知父组件更新
            this.$emit('update:roomId', id)
        },
        //
        setId(id) {
            console.log('set current bv id to', id)
            this.bvid = id
        },
        // =============================================================
        // 摄像头选择（主播端）
        //
        // =============================================================
        //
        /**
         * 枚举摄像头列表（不点亮摄像头）。
         * 只在页面进入时做一次；label 拿不到时留给 ensureCameraLabels 兜底。
         */
        async loadCameras() {
            if (this.mode !== 'server') return
            const list = await listVideoInputs()
            this.cameras = list
            this.applySavedCamera(list)
        },
        /**
         * 用户真正要用下拉框时再来拿 label。
         *
         * Chromium 在摄像头权限授予前只给 deviceId、不给 label，
         * 拿 label 必须开一次流（会点亮摄像头指示灯），所以延迟到这里做。
         */
        async ensureCameraLabels() {
            if (this.mode !== 'server') return
            if (this.cameraLabelsProbed) return
            if (!this.cameras.length) {
                // 连设备都没枚举到，先再枚举一次
                await this.loadCameras()
                if (!this.cameras.length) return
            }
            if (this.cameras.some((c) => c.label)) {
                this.cameraLabelsProbed = true
                return
            }
            const list = await probeVideoInputs()
            this.cameras = list
            this.cameraLabelsProbed = true
            this.applySavedCamera(list)
        },
        /**
         * 恢复上次的选择：先按 deviceId 精确匹配，再按 label 兜底
         * （deviceId 可能因为换 USB 口 / 驱动更新而变，label 相对稳定）。
         */
        applySavedCamera(list) {
            const saved = this.loadCameraPreference()
            if (!saved.deviceId && !saved.label) return
            if (saved.deviceId && list.some((c) => c.deviceId === saved.deviceId)) {
                this.cameraDeviceId = saved.deviceId
                return
            }
            if (saved.label) {
                const byLabel = list.find((c) => c.label === saved.label)
                if (byLabel) {
                    this.cameraDeviceId = byLabel.deviceId
                }
            }
        },
        /** 用户换了选择：记下来（下次进房沿用） */
        onCameraChange(e) {
            const id = e && e.target ? e.target.value : ''
            this.cameraDeviceId = id || ''
            const dev = this.cameras.find((c) => c.deviceId === this.cameraDeviceId)
            this.saveCameraPreference({ deviceId: this.cameraDeviceId, label: dev ? dev.label : '' })
        },
        /** 设备热插拔：重新枚举，当前选中的设备没了就退回「系统默认」 */
        async onDeviceChange() {
            if (this.mode !== 'server') return
            const list = await listVideoInputs()
            this.cameras = list
            if (this.cameraDeviceId && !list.some((c) => c.deviceId === this.cameraDeviceId)) {
                this.cameraDeviceId = ''
                this.saveCameraPreference({ deviceId: '', label: '' })
                this.$emit('error', 'err.cameraGone')
            }
            // 输出设备同样会热插拔（耳机/声卡拔了、插上了）
            const outs = await listAudioOutputs()
            this.audioOutputs = outs
            if (this.sinkDeviceId && !outs.some((d) => d.deviceId === this.sinkDeviceId)) {
                this.sinkDeviceId = ''
                this.saveOutputPref({ deviceId: '', label: '' })
                await this.applySinkToPlayer()
                this.$emit('error', 'err.audioOutputGone')
            }
        },
        /** 读上次的选择（localStorage：和语言选择一样，机器本地、立即生效） */
        loadCameraPreference() {
            try {
                return {
                    deviceId: window.localStorage.getItem('hecate.cameraDeviceId') || '',
                    label: window.localStorage.getItem('hecate.cameraLabel') || '',
                }
            } catch (e) {
                return { deviceId: '', label: '' }
            }
        },
        /** 存这次的选择 */
        saveCameraPreference(pref) {
            try {
                window.localStorage.setItem('hecate.cameraDeviceId', pref.deviceId || '')
                window.localStorage.setItem('hecate.cameraLabel', pref.label || '')
            } catch (e) {
                /* localStorage 不可用时忽略：只是不记忆而已 */
            }
        },
        // =============================================================
        // 本机监听（轮播源）
        //
        // 声音走的是 playlist.js 里 monitorGain → ac.destination 这条支路，
        // 出口设备用 AudioContext.setSinkId() 指定。
        // 这条支路在直播流之外，所以本机出声不会回灌进直播。
        // =============================================================
        //
        /**
         * 枚举音频输出设备。
         *
         * 和摄像头不一样：audiooutput 不需要权限就能拿到 label，
         * 所以可以无条件调（实测 Electron 45.8.2：13 个输出设备，label 全部非空）。
         */
        async loadAudioOutputs() {
            const list = await listAudioOutputs()
            this.audioOutputs = list
            this.applySavedOutput(list)
        },
        /** 下拉框第一次展开时再兜底枚举一次（设备中途插上的情况） */
        async ensureAudioOutputs() {
            if (this.mode !== 'server') return
            await this.loadAudioOutputs()
        },
        /** 恢复上次选的输出设备：先按 deviceId 匹配，再按 label 兜底 */
        applySavedOutput(list) {
            const saved = this.loadOutputPref()
            if (!saved.deviceId) return
            if (list.some((d) => d.deviceId === saved.deviceId)) {
                this.sinkDeviceId = saved.deviceId
                return
            }
            if (saved.label) {
                const byLabel = list.find((d) => d.label === saved.label)
                if (byLabel) this.sinkDeviceId = byLabel.deviceId
            }
        },
        loadOutputPref() {
            try {
                return {
                    deviceId: window.localStorage.getItem('hecate.audioOutputId') || '',
                    label: window.localStorage.getItem('hecate.audioOutputLabel') || '',
                }
            } catch (e) {
                return { deviceId: '', label: '' }
            }
        },
        saveOutputPref(pref) {
            try {
                window.localStorage.setItem('hecate.audioOutputId', pref.deviceId || '')
                window.localStorage.setItem('hecate.audioOutputLabel', pref.label || '')
            } catch (e) {
                /* localStorage 不可用时忽略 */
            }
        },
        /** 用户换了输出设备：存下来，并立刻作用到正在播的轮播播放器 */
        async onAudioOutputChange(e) {
            const id = e && e.target ? e.target.value : ''
            this.sinkDeviceId = id || ''
            const dev = this.audioOutputs.find((d) => d.deviceId === this.sinkDeviceId)
            this.saveOutputPref({ deviceId: this.sinkDeviceId, label: dev ? dev.label : '' })
            await this.applySinkToPlayer()
        },
        /** 本机监听开关 */
        async toggleLocalMonitor() {
            this.localAudio = !this.localAudio
            this.saveMonitorPref()
            const player = this.playlistPlayer
            if (player) {
                player.setLocalAudio(this.localAudio)
                if (this.localAudio) {
                    // 必须在用户手势里恢复 AudioContext，否则自动播放策略会拦
                    await player.resumeAudio()
                }
            }
            console.log('HE:PL localAudio=' + this.localAudio)
        },
        /** 把当前的设备/开关同步给正在跑的轮播播放器 */
        async applySinkToPlayer() {
            const player = this.playlistPlayer
            if (!player) return
            try {
                player.setLocalAudio(this.localAudio)
                const ok = await player.setSinkDevice(this.sinkDeviceId)
                if (!ok && this.sinkDeviceId) {
                    // 设备可能已经不在了：退回系统默认，并把界面改回一致的状态
                    this.sinkDeviceId = ''
                    this.saveOutputPref({ deviceId: '', label: '' })
                    this.$emit('error', 'err.audioOutputGone')
                }
            } catch (e) {
                console.warn('apply sink failed', e)
            }
        },
        loadMonitorPref() {
            try {
                return window.localStorage.getItem('hecate.localAudio') === '1'
            } catch (e) {
                return false
            }
        },
        saveMonitorPref() {
            try {
                window.localStorage.setItem('hecate.localAudio', this.localAudio ? '1' : '0')
            } catch (e) {
                /* localStorage 不可用时忽略 */
            }
        },
        // =============================================================
        // 直播源：摄像头 / 本地轮播
        // =============================================================
        //
        // 切源只在开播前允许（见模板里的注释：MediaRecorder 一旦 start 就绑定了轨道集合）。
        //
        setSourceMode(mode) {
            if (this.isBroadcast) return
            if (this.sourceMode === mode) return
            this.sourceMode = mode
            console.log('source mode ->', mode)
            if (mode === 'playlist' && !this.playlistDir) {
                // 预填上次用的目录
                const saved = this.loadPlaylistDirPref()
                if (saved) this.applyPlaylistDir(saved)
            }
        },
        /** 读上次用的轮播目录（localStorage：机器本地、立即生效） */
        loadPlaylistDirPref() {
            try {
                return window.localStorage.getItem('hecate.playlistDir') || ''
            } catch (e) {
                return ''
            }
        },
        savePlaylistDirPref(dir) {
            try {
                window.localStorage.setItem('hecate.playlistDir', dir || '')
            } catch (e) {
                /* localStorage 不可用时忽略：只是不记忆而已 */
            }
        },
        /** 「浏览」按钮：主进程弹目录选择框 */
        async pickPlaylistDir() {
            if (!window.main || !window.main.mediaPickDirectory) {
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            let res
            try {
                res = await window.main.mediaPickDirectory()
            } catch (e) {
                console.warn('mediaPickDirectory failed', e)
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            if (!res || !res.ok) {
                if (res && res.cancelled) return // 用户取消，不是错误
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            this.applyPlaylistDir(res.dir)
        },
        /** 路径输入框：回车或失焦 */
        onPlaylistDirInput(e) {
            const v = e && e.target ? e.target.value : this.playlistDir
            this.applyPlaylistDir(String(v || '').trim())
        },
        /** 枚举目录里的视频（走主进程的 media:listDirectory） */
        async applyPlaylistDir(dir) {
            if (!dir) {
                this.playlistDir = ''
                this.playlistFiles = []
                return
            }
            let listing
            try {
                listing = window.main && window.main.mediaListDirectory
                    ? await window.main.mediaListDirectory(dir)
                    : { ok: false, error: 'mediaListDirectory unavailable' }
            } catch (e) {
                console.warn('mediaListDirectory failed', e)
                listing = { ok: false, error: String((e && e.message) || e) }
            }
            if (!listing || !listing.ok) {
                this.playlistDir = dir
                this.playlistFiles = []
                this.$emit('error', 'err.playlistDirFailed')
                return
            }
            this.playlistDir = listing.dir || dir
            this.playlistFiles = listing.files || []
            this.savePlaylistDirPref(this.playlistDir)
            console.log('playlist dir', this.playlistDir, 'files', this.playlistFiles.length)
        },
        /** 起一个轮播源：返回合成好的 MediaStream，失败返回 null */
        async startPlaylistSource() {
            const self = this
            if (!self.playlistFiles.length) {
                self.$emit('error', 'err.playlistEmpty')
                return null
            }

            const player = new PlaylistPlayer({
                width: 1280, height: 720, fps: 30,
                // 本机监听：把用户的选择带进去，这样开播第一秒就有声音
                localAudio: this.localAudio,
                sinkDeviceId: this.sinkDeviceId,
            })
            player.onFileChange((name, index, total) => {
                self.playlistNowPlaying = t('bv.playlistNowPlaying', { name })
                // 当前播到第几个（列表高亮 + 「跳过」的起点）
                self.playlistIndex = index
                self.playlistTotal = total
                // 换文件了：先清掉上一条的静音标记，等新文件的检测结果再决定
                self.playlistSilent = false
                console.log('playlist file ->', index + 1 + '/' + total, name)
            })
            player.onError((code, detail) => {
                console.warn('playlist error', code, detail)
                // 手动切换失败判定：只有「目标文件本身」解不出来才算这次切换失败。
                // detail.index 是引擎那边的下标，和我们请求的目标下标是同一个坐标系。
                if (self.playlistSwitching && detail && detail.index === self.playlistSwitchTarget) {
                    if (code === 'playlistFileFailed' || code === 'playlistAllFailed') {
                        self.playlistSwitchFailed = true
                    }
                }
                // playlist.js 的错误码统一映射到 err.* 键
                const key = 'err.' + String(code || '')
                if (code === 'playlistFileFailed') {
                    // 单个文件坏了就跳过，不打断整场
                    console.warn('skip broken file, continue playlist')
                    return
                }
                if (code === 'playlistNoAudio') {
                    // 这个文件的音轨解不出来 → 这一场是静音直播：
                    // 工具条上挂一个常驻警告（toast 3 秒就没了，不够）
                    self.playlistSilent = true
                    self.$emit('error', key)
                    return
                }
                self.$emit('error', key)
            })
            // 清掉上一场轮播留下的文件名。
            // 必须在 load() **之前**清：player.start() 期间引擎就会回调
            // onFileChange（第一个文件开播），要是清在后面就会把刚设上的
            // 「正在播」又抹掉 —— 结果就是左上角的芯片永远不显示。
            self.playlistNowPlaying = ''
            player.load(self.playlistFiles)

            let stream
            try {
                stream = await player.start()
            } catch (e) {
                console.warn('playlist start failed', e)
                try { player.stop() } catch (e2) { /* ignore */ }
                self.$emit('error', 'err.playlistFailed')
                return null
            }
            // markRaw：这个播放器实例持有 <video> 元素和 AudioContext。
            // 放进响应式 data 的话，Vue 会给它套一层 Proxy，
            // 于是 `video.src = url` / `video.load()` 这些平台对象调用
            // 会带着 Proxy 当 this → Chromium 直接抛 Illegal invocation。
            // 引擎对象不进响应式，图省事，也少一层坑。
            self.playlistPlayer = markRaw(player)
            // 开播是用户点击触发的，趁用户激活还在把 AudioContext 恢复掉，
            // 这样「本机监听」从第一秒就有声（自动播放策略拦下时靠这一步补救）。
            if (self.localAudio) {
                await player.resumeAudio()
            }
            console.log('HE:PL source=playlist files=' + self.playlistFiles.length)
            return stream
        },
        /** 收尾：停掉轮播播放器 */
        stopPlaylistSource() {
            const player = this.playlistPlayer
            this.playlistPlayer = null
            this.playlistNowPlaying = ''
            this.playlistSilent = false
            this.playlistIndex = -1
            this.playlistTotal = 0
            this.playlistSwitching = false
            this.playlistSwitchFailed = false
            if (!player) return
            try {
                player.stop()
            } catch (e) {
                console.warn('playlist stop failed', e)
            }
        },
        // =============================================================
        // 直播中的轮播切换（跳过 / 列表点选）
        // =============================================================
        //
        // 只做 UI 接线，不改引擎。引擎侧（playlist.js）已经支持：
        //   playFile(index) 播第 index 个文件，越界自动绕回；
        //   next() / skip() 跳下一个。
        //
        // 但引擎有两道门，直接调一次是不够的：
        //   1. 正在切换中（_switching）时再调 playFile → 这次请求被直接丢掉；
        //   2. 目标文件解不出来 → 引擎自动跳下一个（不是我们要的文件）。
        // 所以这里是「重发 + 轮询」：每隔一小段时间重发一次目标，
        // 直到索引落到目标（成功）或引擎报告目标解不出来（失败）。
        //
        /** 点列表里的第 index 个文件 */
        async onPlaylistPick(index) {
            if (this.playlistSwitching) return
            if (index === this.playlistIndex) return
            await this.switchPlaylistTo(index)
        },
        /** 跳到下一个（末尾绕回开头） */
        async skipPlaylist() {
            if (this.playlistSwitching) return
            const player = this.playlistPlayer
            if (!player) return
            const total = player.getState().total
            if (!total) return
            const cur = player.getState().index
            const next = cur < 0 ? 0 : (cur + 1) % total
            await this.switchPlaylistTo(next)
        },
        /**
         * 让轮播播放器切到第 index 个文件。
         *
         * 超时窗口必须盖过引擎自己的 loadTimeout（15 s），
         * 否则「文件大一点、加载慢一点」会被误判成切换失败。
         *
         * @returns {Promise<boolean>} true = 切到了
         */
        async switchPlaylistTo(index) {
            const player = this.playlistPlayer
            if (!player) return false
            const total = player.getState().total
            if (!total) return false
            const target = ((index % total) + total) % total

            this.playlistSwitching = true
            this.playlistSwitchFailed = false
            this.playlistSwitchTarget = target
            console.log('HE:PL switch ->', target + 1 + '/' + total)

            try {
                const deadline = Date.now() + 20000
                while (Date.now() < deadline) {
                    const st = player.getState()
                    if (st.index === target) {
                        console.log('HE:PL switch ok ->', target)
                        return true
                    }
                    if (this.playlistSwitchFailed) {
                        console.warn('HE:PL switch failed, target undecodable ->', target)
                        this.$emit('error', 'err.playlistSwitchFailed')
                        return false
                    }
                    // 重发：引擎正在切换时这次调用会被丢掉，下一轮再补上；
                    // 不在切换中时这次调用就真的开始切。
                    const p = player.playFile(target)
                    if (p && typeof p.catch === 'function') p.catch(() => { /* ignore */ })
                    await new Promise((r) => setTimeout(r, 250))
                }
                console.warn('HE:PL switch timeout ->', target)
                this.$emit('error', 'err.playlistSwitchFailed')
                return false
            } finally {
                this.playlistSwitching = false
                this.playlistSwitchTarget = -1
            }
        },
        /** 文件大小显示 */
        formatSize(bytes) {
            const n = Number(bytes) || 0
            if (n < 1024) return n + ' B'
            if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
            if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
            return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
        },
        // =============================================================
        // transport (P2P 优先，WebSocket 回退)
        // =============================================================
        //
        p2pAvailable() {
            return !!(window.main && window.main.p2pEnabled && window.main.p2pJoin)
        },
        //
        // 统一入口：优先走 P2P（hyperswarm 直连），不可用时回退到 WebSocket。
        //
        startTransport() {
            this.stopTransport()
            if (!this.roomId) {
                console.warn('empty room id, skip transport')
                return
            }
            if (this.p2pAvailable()) {
                this.startP2PClient()
            } else {
                this.startWSClient()
            }
            // peer 列表：进房就开始统计（P2P 走 IPC 轮询，WS 走服务器推的控制消息）
            this.startPeerStats()
        },
        stopTransport() {
            this.stopP2PClient()
            this.stopWSClient()
            this.transport = 'none'
            this.stopPeerStats()
        },
        //
        // P2P 客户端：加入 topic 房间，主进程把远端分片经 'P2P_MEDIA' 事件推回来。
        //
        startP2PClient() {
            const self = this
            self.transport = 'p2p'
            window.main.p2pJoin(self.roomId).then((res) => {
                if (res && res.ok === false) {
                    console.warn('p2p join failed', res.error)
                    self.status = 'idle'
                    self.$emit('error', res.error)
                    return
                }
                console.log('p2p joined', self.roomId, JSON.stringify(res && res.diagnostics))
                self.p2pJoined = true
                self.$emit('joined', res && res.diagnostics)
            }).catch((e) => {
                console.warn('p2p join error', e)
                self.$emit('error', String((e && e.message) || e))
            })
        },
        stopP2PClient() {
            const self = this
            if (!self.p2pJoined) return
            self.p2pJoined = false
            try {
                window.main.p2pLeave(self.roomId).catch(() => {})
            } catch (e) {
                console.warn('p2p leave failed', e)
            }
        },
        // =============================================================
        // websocket client
        // =============================================================
        //
        startWSClient() {
            this.stopWSClient()
            this.transport = 'ws'

            if (!this.roomId) {
                console.warn('empty room id, skip ws connect')
                return
            }

            this.wssuri = buildWsUri(this.uid, this.roomId)

            const self = this
            const ws = new WebSocket(self.wssuri)
            ws.binaryType = 'blob'
            self.ws = ws

            ws.onopen = () => {
                console.log('ws client connected!', self.wssuri)
            }

            ws.onmessage = (message) => {
                // 控制消息是 JSON **文本**帧，媒体是二进制帧：按类型分流。
                // （早期版本没有这个分支，服务器下发的 peer 列表会被当成媒体喂给 MSE。）
                if (typeof message.data === 'string') {
                    self.handleWsControl(message.data)
                    return
                }
                if (self.mode !== "client") return
                const blob = message.data instanceof Blob ? message.data : new Blob([message.data])
                // 收流码率计量：观众端收到的字节数 ÷ 时间
                self.pushSample(self.inSamples, blob.size)
                self.datalist.push(blob)
                self.handleDataPushed()
            }

            ws.onerror = (e) => {
                console.warn('ws client error', self.wssuri, e)
            }

            ws.onclose = () => {
                console.log('ws client closed', self.wssuri)
            }
        },
        stopWSClient() {
            if (!this.ws) return
            try {
                this.ws.close()
            } catch (e) {
                console.warn('ws close failed', e)
            }
            this.ws = null
        },
        // =============================================================
        // server mode
        // =============================================================
        //
        async openBroadcast() {
            console.log('openBroadcast ...')
            if (this.roomId == "") {
                this.$emit('error', 'err.roomEmptyCreate')
                return
            }
            if (this.mode !== "server") {
                console.warn('openBroadcast only works in server mode')
                return
            }

            const self = this
            self.status = "opening"

            let stream
            // 码率按源区分：256 kb/s 是给摄像头预览选的，用在 1280×720 的片子上会很难看
            let videoBitsPerSecond = 256000

            if (self.sourceMode === "playlist") {
                // 本地轮播：**完全不调用 getUserMedia**，所以用它开播不需要摄像头权限
                stream = await self.startPlaylistSource()
                if (!stream) {
                    self.status = "idle"
                    return
                }
                videoBitsPerSecond = 1500000
            } else {
                const audioConstraint = { echoCancellation: { exact: false } }
                // 用用户选的摄像头（deviceId 精确匹配）；没选就由系统挑默认设备
                let attempt = await tryGetUserMediaStream({
                    audio: audioConstraint,
                    video: buildVideoConstraint(self.cameraDeviceId),
                })

                // 指定的摄像头不可用（被拔了 / deviceId 失效）→ 退回系统默认再试一次
                if (!attempt.stream && self.cameraDeviceId) {
                    console.warn('selected camera unavailable, fallback to default:', attempt.error && attempt.error.name)
                    attempt = await tryGetUserMediaStream({
                        audio: audioConstraint,
                        video: buildVideoConstraint(''),
                    })
                    if (attempt.stream) {
                        self.$emit('error', 'err.cameraFallback')
                    }
                }

                stream = attempt.stream
                if (!stream) {
                    self.status = "idle"
                    const errName = attempt.error && attempt.error.name
                    if (errName === 'NotAllowedError' || errName === 'SecurityError') {
                        // 系统层面禁用/拒绝权限：退回默认也没用，提示去改系统设置
                        self.$emit('error', 'err.cameraDenied')
                    } else {
                        self.$emit('error', 'err.noDevices')
                    }
                    return
                }

                // 记录真实采集轨道（设备 label / 分辨率 / 帧率），便于确认用的是真摄像头
                try {
                    const vt = stream.getVideoTracks()[0]
                    const at = stream.getAudioTracks()[0]
                    const vs = vt ? vt.getSettings() : null
                    console.log(
                        'HE:CAM video label=' + (vt ? vt.label : 'none') +
                        ' deviceId=' + (vs ? vs.deviceId : 'none') +
                        ' size=' + (vs ? vs.width + 'x' + vs.height : 'none') +
                        ' fps=' + (vs ? vs.frameRate : 'none') +
                        ' audio label=' + (at ? at.label : 'none')
                    )
                    // 实际用到的设备名（降级回默认时可能与用户所选不同，直播中要显示真实值）
                    self.cameraName = (vt && vt.label) || (vs && vs.deviceId) || ''
                } catch (e) {
                    console.warn('HE:CAM probe failed', e)
                }
            }

            self.stream = stream

            const video = self.$refs.video
            if (video) {
                video.srcObject = stream
                const p = video.play()
                if (p && p.catch) p.catch((e) => console.warn('preview play rejected', e))
            }

            const recorder = new MediaRecorder(stream, {
                mimeType: self.mimeType,
                videoBitsPerSecond: videoBitsPerSecond,
                audioBitsPerSecond: 128000, // 128kb/s
            });

            self.mediaRecorder = recorder
            self.recorderStopping = false

            // 目标码率（配置值）：跟实测出流码率分开显示，别混为一谈
            self.targetVideoBps = videoBitsPerSecond
            self.targetAudioBps = 128000

            recorder.ondataavailable = (event) => self.handleDataAvailable(event)
            recorder.onstop = (event) => self.handleRecorderStopped(event)
            recorder.onerror = (event) => console.warn('mediaRecorder error', event)

            recorder.start(300)

            self.isBroadcast = true
            self.status = "broadcasting"

            self.startStuckWatch()
            self.startStatsTimer()
        },
        closeBroadcast() {
            console.log('closeBroadcast ...')
            if (!this.mediaRecorder && !this.isBroadcast) {
                return Promise.resolve()
            }

            this.status = "closing"
            this.isBroadcast = false

            const recorder = this.mediaRecorder
            // 注意：不要在这里把 mediaRecorder 置空，否则 stop() 触发的最后一段数据会被丢掉
            this.mediaRecorder = null
            this.recorderStopping = true

            const done = new Promise((resolve) => {
                this.closeResolver = resolve
            })

            if (recorder && recorder.state !== 'inactive') {
                recorder.stop()
            } else {
                this.recorderStopping = false
                this.maybeFinishClose()
            }

            return done
        },
        handleRecorderStopped() {
            this.recorderStopping = false

            if (this.stream) {
                this.stream.getTracks().forEach((t) => t.stop())
                this.stream = null
            }
            // 轮播源：解码器元素与 AudioContext 要一起释放
            this.stopPlaylistSource()
            const video = this.$refs.video
            if (video) {
                video.srcObject = null
            }

            this.stopStuckWatch()
            this.stopStatsTimer()
            this.status = "idle"

            this.maybeFinishClose()
        },
        maybeFinishClose() {
            if (this.closeResolver && !this.recorderStopping && this.pendingSends === 0) {
                const resolve = this.closeResolver
                this.closeResolver = null
                resolve()
            }
        },
        handleDataAvailable(event) {
            if (!event.data || event.data.size === 0) return

            const self = this
            self.count += 1
            self.pendingSends += 1

            // 出流码率计量：分片字节数就是实际发出去（或写进 peer 连接）的比特数
            self.pushSample(self.outSamples, event.data.size)

            event.data.arrayBuffer().then((ab) => {
                if (self.transport === 'p2p') {
                    // P2P：交给主进程直接写到 hyperswarm 的 peer 连接上
                    window.main.p2pPublish(self.roomId, ab).then((res) => {
                        if (res && res.ok === false) {
                            console.warn('p2p publish failed', res.error)
                        }
                    }).catch((e) => {
                        console.warn('p2p publish error', e)
                    }).finally(() => {
                        self.pendingSends -= 1
                        self.maybeFinishClose()
                    })
                    return
                }
                try {
                    if (self.ws && self.ws.readyState === WebSocket.OPEN) {
                        self.ws.send(ab)
                    } else {
                        console.warn('ws is not open, drop chunk', self.count)
                    }
                } catch (e) {
                    console.warn('ws send failed', e)
                } finally {
                    self.pendingSends -= 1
                    self.maybeFinishClose()
                }
            })
        },
        // =============================================================
        // 码流统计
        // =============================================================
        //
        // 主播端显示两条码率，**必须分开标**：
        //   · 出流码率：MediaRecorder 分片的实际字节数 ÷ 时间（实测，含容器开销）
        //   · 目标码率：videoBitsPerSecond / audioBitsPerSecond（配置值，不是实测）
        // 轮播源再额外给一条**源码率**：解码器解出来的字节数 ÷ 媒体时间（实测）。
        //
        // 观众端显示**收流码率**：收到的分片字节数 ÷ 时间（实测）。
        //
        pushSample(list, bytes) {
            const now = Date.now()
            list.push({ t: now, bytes: bytes })
            // 只留最近 20 秒：这是「码流用最近约 20 秒平均」的时间窗口。
            // 窗口太短会被单个关键帧带偏，太长则反应太慢（实测 6 秒时
            // 码率数字跳得很厉害，观众看着像「码率时有时无」）。
            while (list.length && now - list[0].t > 20000) list.shift()
        },
        /**
         * 用采样窗口算码率（bps）。
         *
         * 窗口：最近 20 秒（20 秒平均，而不是每个分片的瞬时值）。
         *
         * 算不出来时返回 **0**（不返回 null）：芯片要持续显示，
         * 「没有数据」也必须占位 —— 否则会出现「芯片整个消失」的老毛病。
         *
         * 窗口怎么算才有意义：
         *   第 k 片覆盖的是「上一片结束到这一片结束」这一段时间，
         *   所以最老的那一片要排除掉（它覆盖的时间在窗口之外），
         *   分母用**最后一片的时间 − 第一片的时间**，而不是「现在 − 第一片的时间」——
         *   后者会把「最后一片之后没数据的那段时间」也算进分母，把码率算低。
         */
        rateFromSamples(list) {
            const now = Date.now()
            const recent = (list || []).filter((it) => now - it.t <= 20000)
            if (recent.length < 2) return 0
            const first = recent[0]
            const last = recent[recent.length - 1]
            // 最后一片是很久以前收到的 → 流已经停了，现在没有码率可言（按 0 显示）
            if (now - last.t > 3000) return 0
            const span = (last.t - first.t) / 1000
            if (!(span >= 1.5)) return 0
            let bytes = 0
            for (let i = 1; i < recent.length; i++) bytes += recent[i].bytes
            return (bytes * 8) / span
        },
        startStatsTimer() {
            this.stopStatsTimer()
            this.outSamples = []
            this.inSamples = []
            this.statsTimer = setInterval(() => {
                try {
                    this.updateStats()
                } catch (err) {
                    console.warn('updateStats failed', err)
                }
            }, 1000)
        },
        stopStatsTimer() {
            if (this.statsTimer) {
                clearInterval(this.statsTimer)
                this.statsTimer = null
            }
            this.streamStats = null
        },
        /** 每秒刷新一次码流统计 */
        updateStats() {
            // 出流只在主播端有、收流只在观众端有：另一边必须留 null，
            // 否则观众端的提示里会冒出一行「出流 0 bps」这种胡说。
            const outBps = this.mode === 'server' ? this.rateFromSamples(this.outSamples) : null
            const inBps = this.mode === 'client' ? this.rateFromSamples(this.inSamples) : null

            // 源信息：轮播源读播放器的实测源码率；摄像头源读采集轨参数
            let src = null
            if (this.mode === 'server' && this.sourceMode === 'playlist') {
                const player = this.playlistPlayer
                const state = player && typeof player.getState === 'function' ? player.getState() : null
                const br = state ? state.bitrate : null
                if (br) {
                    src = {
                        videoBps: br.videoBps,
                        audioBps: br.audioBps,
                        width: br.width,
                        height: br.height,
                        fps: br.fps,
                    }
                }
            } else if (this.mode === 'server' && this.stream) {
                const vt = this.stream.getVideoTracks()[0]
                const vs = vt && typeof vt.getSettings === 'function' ? vt.getSettings() : null
                if (vs) {
                    src = {
                        videoBps: null, // 摄像头是原始采集，编码前的码率拿不到
                        audioBps: null,
                        width: vs.width || 0,
                        height: vs.height || 0,
                        fps: vs.frameRate || null,
                    }
                }
            }

            this.streamStats = {
                outBps: outBps,
                inBps: inBps,
                targetVideoBps: this.targetVideoBps,
                targetAudioBps: this.targetAudioBps,
                mime: this.mimeType,
                src: src,
                sourceMode: this.sourceMode,
            }
        },
        /** 码率格式化：bps → "1.42 Mbps" / "384 kbps" / "0 bps"
         *
         * 0 必须有输出：码流芯片要持续显示，算不出值时按 0 显示，
         * 不能返回空串（空串会让芯片看着像「什么都没显示」）。 */
        formatBitrate(bps) {
            if (bps === null || bps === undefined || !isFinite(bps)) return ''
            if (bps >= 1000000) return (bps / 1000000).toFixed(2) + ' Mbps'
            if (bps >= 1000) return Math.round(bps / 1000) + ' kbps'
            return Math.round(bps) + ' bps'
        },
        // =============================================================
        // peer 列表 + 每节点带宽
        // =============================================================
        //
        // 数据来源两条：
        //  · P2P：本进程的主进程知道每条 hyperswarm 连接的收发字节 -> IPC 轮询；
        //  · WS ：服务器在**主播进程**里，观众在别的进程看不见房间里还有谁，
        //         只能靠服务器每 2 秒推一条 'hecate-peers' 控制消息。
        //
        // 两条路给的都是**累计字节**，速率统一在这里按最近 6 秒差分。
        //
        togglePeers() {
            this.peersOpen = !this.peersOpen
        },
        /** 开始统计 peer（进房时调用） */
        startPeerStats() {
            this.stopPeerStats()
            this.peerStatsTimer = setInterval(() => {
                this.pollPeerStats()
            }, 1000)
            this.pollPeerStats()
        },
        /** 停止统计 peer（离房时调用） */
        stopPeerStats() {
            if (this.peerStatsTimer) {
                clearInterval(this.peerStatsTimer)
                this.peerStatsTimer = null
            }
            this.peerList = []
            this.peerHistory = {}
            this.peerTransport = 'none'
        },
        /** 轮询主进程拿 peer 快照（P2P 链路的主力路径） */
        async pollPeerStats() {
            if (!this.roomId) return
            if (!window.main || !window.main.peerStats) return
            try {
                const res = await window.main.peerStats(this.roomId)
                if (!res || res.ok === false) return
                // transport 'none' = 本进程里没有这个房间（观众在别的进程时就是这种）
                if (!res.transport || res.transport === 'none') return
                this.applyPeerSnapshot(res.peers || [], res.transport)
            } catch (err) {
                console.warn('peer stats failed', err)
            }
        },
        /** WS 控制消息：服务器推下来的房间 peer 列表 */
        handleWsControl(text) {
            let msg
            try {
                msg = JSON.parse(text)
            } catch (err) {
                return
            }
            if (!msg || msg.type !== 'hecate-peers') return
            this.applyPeerSnapshot(msg.peers || [], 'ws')
        },
        /**
         * 应用一次 peer 快照。
         *
         * 每次快照都往该 peer 的历史里追加一个采样点；速率由历史差分得到。
         * 对端重连时累计计数会归零 —— 这时旧样本作废，否则速率会算出负数。
         */
        applyPeerSnapshot(peers, transport) {
            if (transport) this.peerTransport = transport
            const now = Date.now()
            const list = []
            const seen = {}
            for (const p of peers || []) {
                const key = String(p.id || p.uid || '')
                if (!key || seen[key]) continue
                seen[key] = true
                const sample = {
                    t: now,
                    bytesIn: Number(p.bytesIn) || 0,
                    bytesOut: Number(p.bytesOut) || 0,
                }
                const hist = this.peerHistory[key] || []
                const prev = hist.length ? hist[hist.length - 1] : null
                if (isCounterReset(prev, sample)) delete this.peerHistory[key]
                pushPeerSample(this.peerHistory, key, sample)
                list.push({
                    key: key,
                    label: this.peerLabel(key),
                    role: p.role || '',
                    // stateSeen=false 表示连接还在握手（还没建立媒体关系）
                    stateSeen: p.stateSeen !== false,
                    // WS 链路里服务器也会把「自己」列进去，按 uid 认出本机
                    self: transport === 'ws' && !!p.uid && p.uid === this.uid,
                    bytesIn: sample.bytesIn,
                    bytesOut: sample.bytesOut,
                })
            }
            // 断开的 peer：列表里没有它了，历史也一并清掉
            for (const key of Object.keys(this.peerHistory)) {
                if (!seen[key]) delete this.peerHistory[key]
            }
            this.peerList = list
        },
        /** peer 显示名：P2P 的 16 位十六进制 id 取前 8 位，其它按 uid 显示 */
        peerLabel(key) {
            const s = String(key || '')
            if (/^[0-9a-f]{16,}$/i.test(s)) return s.slice(0, 8) + '…'
            return s.length > 16 ? s.slice(0, 16) + '…' : s
        },
        /**
         * peer 速率的文字：
         *   null    = 样本还不够，测不准 -> 「测量中…」（不编一个假数）
         *   0       = 确实没有流量     -> 「无流量」
         *   >0      = 正常格式化
         */
        formatPeerRate(bps) {
            if (bps === null || bps === undefined) return t('bv.peerRatePending')
            if (bps <= 0) return t('bv.peerRateUnknown')
            return this.formatBitrate(bps)
        },
        // =============================================================
        // client mode
        // =============================================================
        joinBroadcast() {
            console.log('joinBroadcast ...')

            if (this.roomId == "") {
                this.$emit('error', 'err.roomEmptyJoin')
                this.isJoinRoom = false
                return
            }
            if (this.mode !== "client") {
                console.warn('joinBroadcast only works in client mode')
                return
            }

            this.isJoinRoom = true
            this.status = "joining"

            this.setupMediaSource()
            this.startStuckWatch()
            this.startStatsTimer()
        },
        leaveBroadcast() {
            console.log('leaveBroadcast ...')
            this.stopTransport()
            this.cleanupMediaSource()
            this.stopStuckWatch()
            this.stopStatsTimer()
            this.isJoinRoom = false
            this.status = "idle"
        },
        setupMediaSource() {
            // 注意：这里必须保留已经收到的数据块。
            // 初始化段（EBML header）通常在加入房间之前就到了，
            // 一旦被清掉，SourceBuffer 只收到后续分片，解码必然失败。
            this.cleanupMediaSource(true)

            const self = this
            const mediaSource = new MediaSource()
            self.mediaSource = mediaSource
            mediaSource.addEventListener('sourceopen', self.sourceOpen)

            const video = self.$refs.video
            if (!video) return

            video.srcObject = null
            video.removeAttribute('src')

            // 必须先挂 src 再等 sourceopen，顺序反了会死锁
            self.objectUrl = URL.createObjectURL(mediaSource)
            video.src = self.objectUrl
        },
        cleanupMediaSource(keepPendingData = false) {            const self = this

            if (self.sourceBuffer) {
                try {
                    self.sourceBuffer.removeEventListener('updateend', self.onUpdateEnd)
                    if (self.sourceBuffer.updating) self.sourceBuffer.abort()
                } catch (e) {
                    console.warn('sourceBuffer teardown failed', e)
                }
            }
            self.sourceBuffer = null
            self.pendingQueue = []
            self.mediaErrorLogged = false
            if (!keepPendingData) {
                self.datalist = []
            }

            if (self.objectUrl) {
                URL.revokeObjectURL(self.objectUrl)
                self.objectUrl = ""
            }

            if (self.mediaSource) {
                try {
                    if (self.mediaSource.readyState === 'open') self.mediaSource.endOfStream()
                } catch (e) {
                    console.warn('endOfStream failed', e)
                }
                self.mediaSource = null
            }

            const video = self.$refs.video
            if (video) {
                video.removeAttribute('src')
                try {
                    video.load()
                } catch (e) {
                    console.warn('video load failed', e)
                }
            }
        },
        // 主播发来兜底包（init 段 + 关键帧尾巴）时，之前的流要作废重建
        resetMediaSource() {
            const self = this
            console.log('resetMediaSource')
            self.cleanupMediaSource(false)
            self.setupMediaSource()
            // 重建通道后回到「缓冲中」，等新的分片到达
            self.status = 'buffering'
        },
        handleDataPushed() {
            const self = this
            if (!self.isJoinRoom) return
            if (self.datalist.length === 0) return

            const blobs = self.datalist
            self.datalist = []

            // 只有真的收到非空媒体分片，才算「收到媒体」。
            // （MediaSource 打开 ≠ 收到流，此前在这里之前就报「正在接收」会误报。）
            const hasPayload = blobs.some((b) => b && b.size > 0)
            if (hasPayload && self.status !== 'playing') {
                self.status = 'receiving'
            }

            const superBuffer = new Blob(blobs, { type: 'video/webm' })
            superBuffer.arrayBuffer().then((arraybuffer) => {
                self.pendingQueue.push(arraybuffer)
                self.drainPending()
            })
        },
        drainPending() {
            const self = this
            const sb = self.sourceBuffer
            if (!sb || sb.updating) return
            if (self.pendingQueue.length === 0) return

            const video = self.$refs.video
            if (video && video.error) {
                if (!self.mediaErrorLogged) {
                    self.mediaErrorLogged = true
                    console.error('video element is in error state, stop appending. code =', video.error.code)
                }
                self.pendingQueue = []
                return
            }

            const next = self.pendingQueue.shift()
            try {
                sb.appendBuffer(next)
            } catch (e) {
                console.error('appendBuffer failed', e)
            }
        },
        sourceOpen() {
            const self = this
            const mediaSource = self.mediaSource
            if (!mediaSource) return

            if (!MediaSource.isTypeSupported(self.mimeType)) {
                console.error('unsupported mime for MediaSource', self.mimeType)
                return
            }

            const sb = mediaSource.addSourceBuffer(self.mimeType)
            sb.mode = "sequence"
            self.sourceBuffer = sb

            sb.addEventListener('updateend', self.onUpdateEnd)
            sb.addEventListener('error', (e) => console.error('sourceBuffer error', e))
            sb.addEventListener('abort', (e) => console.warn('sourceBuffer abort', e))

            console.log('sourceOpen', self.mimeType, self.roomId)
            // sourceopen 只代表 MediaSource 通道就绪，不代表收到了媒体。
            // 真正收到媒体在 handleDataPushed()，真正开始播放由 onVideoPlaying() 判定。
            self.status = "buffering"

            // 把加入房间期间已经收到的数据（含初始化段）灌进去
            self.handleDataPushed()
            self.drainPending()
        },
        onUpdateEnd() {
            const self = this
            self.drainPending()
            self.tryPlay()

            const sb = self.sourceBuffer
            if (!sb) return

            // 直播场景只清掉播放点之前的旧区间，直播边缘必须留着
            try {
                const tr = sb.buffered
                if (tr.length > 1) {
                    const video = self.$refs.video
                    const cutoff = (video ? video.currentTime : 0) - 10
                    if (cutoff > tr.start(0)) {
                        sb.remove(tr.start(0), cutoff)
                    }
                }
            } catch (e) {
                console.warn('remove old range failed', e)
            }
        },
        tryPlay() {
            const video = this.$refs.video
            if (!video) return
            if (!video.paused) return
            if (video.readyState < 2) return

            const p = video.play()
            if (p && p.catch) p.catch((e) => console.warn('play rejected', e))
        },
        // =============================================================
        // 状态语义：只有浏览器真的开始解码播放，才算「正在播放」
        // =============================================================
        //
        onVideoPlaying() {
            if (this.mode !== 'client') return
            if (this.status === 'playing') return
            console.log('client>> playing, status -> playing')
            this.status = 'playing'
        },
        // =============================================================
        // 静音切换
        // =============================================================
        //
        toggleMute() {
            // 主播端是本地预览，必须一直静音（否则啸叫），只有观众端能切
            if (this.mode !== 'client') return
            this.$emit('toggle-mute')
        },
        // =============================================================
        // stuck watch (MSE 版，不再依赖 flvPlayer)
        // =============================================================
        //
        startStuckWatch() {
            this.stopStuckWatch()

            const self = this
            let lastTime = -1
            let stuck = 0

            self.stuckTimer = setInterval(() => {
                if (self.mode !== "client") return

                const video = self.$refs.video
                const sb = self.sourceBuffer
                if (!video || !sb) return
                if (video.error) return

                let bufferedEnd = 0
                let bufferedStart = 0
                try {
                    if (sb.buffered.length) {
                        bufferedStart = sb.buffered.start(0)
                        bufferedEnd = sb.buffered.end(sb.buffered.length - 1)
                    }
                } catch (e) {
                    console.warn('read buffered failed', e)
                }
                if (bufferedEnd <= 0) return

                // 播放进度日志（端到端验证时用来确认「真的在解码播放」）
                console.log(
                    `client>> playback t=${video.currentTime.toFixed(2)} buffered=${bufferedEnd.toFixed(2)} ` +
                    `ready=${video.readyState} err=${video.error ? video.error.code : 0} ` +
                    `size=${video.videoWidth}x${video.videoHeight} transport=${self.transport}`
                )

                if (video.currentTime === lastTime) {
                    stuck += 1
                    if (stuck > 3) {
                        // 不要把播放头停在 bufferedEnd-0.5：那是直播数据的最末端，
                        // 后面一帧都没有，seek 过去必然欠载，画面会卡住。
                        // 往回留 2 秒缓冲；缓冲本身太短时无处可退，直接不动。
                        const span = bufferedEnd - bufferedStart
                        if (span >= 1.5) {
                            const target = Math.max(bufferedStart, bufferedEnd - 2)
                            console.log(`client>> 卡住，seek 到直播边缘 ${target.toFixed(2)}`)
                            try {
                                video.currentTime = target
                            } catch (e) {
                                console.warn('seek failed', e)
                            }
                        }
                        stuck = 0
                    }
                } else {
                    lastTime = video.currentTime
                    stuck = 0
                }
            }, 2000)
        },
        stopStuckWatch() {
            if (this.stuckTimer) {
                clearInterval(this.stuckTimer)
                this.stuckTimer = null
            }
        },
        onWindowFocus() {
            const video = this.$refs.video
            const sb = this.sourceBuffer
            if (!video || !sb) return
            try {
                if (!sb.buffered.length) return
                const edge = sb.buffered.end(sb.buffered.length - 1)
                // 直播流里 buffered.end 就是数据末端：seek 到 edge-0.5 等于跳到
                // 没有缓冲的地方，必然立刻欠载（readyState 掉到 1/2），画面卡住。
                // 这里的 seek 原本是为了「切回窗口时追上直播」，所以改成条件 seek：
                //   1) 落后不大时不动，避免制造欠载；
                //   2) 真要追也留 3 秒缓冲，别停在末端。
                const LAG_LIMIT = 15
                const KEEP_BUFFER = 3
                const lag = edge - video.currentTime
                if (!video.paused && lag > LAG_LIMIT) {
                    const target = Math.max(0, edge - KEEP_BUFFER)
                    console.log(
                        `client>> 窗口恢复焦点，落后 ${lag.toFixed(2)}s，追到直播边缘 ${target.toFixed(2)}`
                    )
                    video.currentTime = target
                }
            } catch (e) {
                console.warn('focus seek failed', e)
            }
        },
    },
    //
    computed: {
        /**
         * 能不能发弹幕：只有 P2P 链路支持。
         * WS 回退链路的观众->服务器方向是死路（服务器只回 hecate-peers）。
         */
        chatCanSend() {
            return this.transport === "p2p" && !!this.roomId
        },
        /**
         * 不能发时的说明文案（如实说，不静默失效）。
         */
        chatNote() {
            if (this.chatCanSend) return ""
            if (this.transport === "ws") return t("chat.wsUnsupported")
            return t("chat.notReady")
        },
        /**
         * 下拉框里的摄像头选项。
         *
         * 显示名优先用设备自己的 label（用户认得出来）；
         * label 拿不到（权限未授予）时退化成「摄像头 1 / 摄像头 2」这类序号名。
         * 同名设备靠 deviceId 区分，所以这里不把 label 当唯一标识。
         */
        cameraOptions() {
            return this.cameras.map((c, i) => ({
                deviceId: c.deviceId,
                name: c.label || t('bv.cameraUnnamed', { n: i + 1 }),
            }))
        },
        /** 空状态提示 */
        emptyText() {
            if (this.mode === 'server') {
                if (this.status === 'broadcasting') return ''
                if (this.status === 'opening') return t('bv.startingCamera')
                return t('bv.cameraOff')
            }
            if (this.status === 'receiving' || this.status === 'playing') return ''
            if (this.status === 'joining') return t('bv.joining')
            if (this.status === 'buffering') return t('bv.connectedWaiting')
            return t('bv.waitingStart')
        },
        showEmpty() {
            if (this.mode === 'server') return this.status !== 'broadcasting'
            return !(this.status === 'receiving' || this.status === 'playing')
        },
        /**
         * 码率芯片是否显示。
         *
         * 绑的是「在不在播」而不是「有没有算出的数」：
         * 之前绑的是 streamStats（统计一停就变 null），芯片会整个消失，
         * 观众看着像「码流时有时无」。现在直播期间它一直显示着，
         * 算不出值就显示 0。
         */
        showBitrateChip() {
            if (this.mode === 'server') return this.isBroadcast
            return this.status === 'receiving' || this.status === 'playing'
        },
        /**
         * 左上角「当前源信息」芯片（主播端）。
         *
         * 摄像头直播 → 实际在用的摄像头名（可能与用户所选不同：降级回默认时）；
         * 轮播直播   → 当前正在播的文件（playlistNowPlaying，带本地化前缀）。
         *
         * 只在直播中显示：没开播时画面上还没有「在播的是什么」可言。
         */
        sourceChip() {
            if (this.mode !== 'server' || !this.isBroadcast) return null
            if (this.sourceMode === 'playlist') {
                if (!this.playlistNowPlaying) return null
                return { icon: 'play', text: this.playlistNowPlaying, title: this.playlistNowPlaying }
            }
            if (!this.cameraName) return null
            return { icon: 'camera', text: this.cameraName, title: this.cameraName }
        },
        /**
         * 工具条上的码率摘要（一行）。
         *
         * 主播端永远是「出流 xx」，观众端永远是「收流 xx」——
         * 算不出值时按 0 显示（不显示空白）。
         */
        bitrateSummary() {
            const s = this.streamStats
            const parts = []
            if (this.mode === 'server') {
                parts.push(t('bv.bitrateOutLabel') + ' ' + this.formatBitrate((s && s.outBps) || 0))
            } else {
                parts.push(t('bv.bitrateInLabel') + ' ' + this.formatBitrate((s && s.inBps) || 0))
            }
            if (s && s.src && s.src.videoBps) {
                parts.push(t('bv.bitrateSrcLabel') + ' ' + this.formatBitrate(s.src.videoBps))
            }
            return parts.join(' · ')
        },
        /** 悬停提示：每条码率单独一行，写清楚是实测还是配置 */
        bitrateTip() {
            const s = this.streamStats
            if (!s) return ''
            const lines = []
            // 用「字段在不在」判断，不能用真值判断：0 也得占一行
            if (s.outBps !== null && s.outBps !== undefined) {
                lines.push(t('bv.bitrateOutFull', { rate: this.formatBitrate(s.outBps) }))
            }
            if (s.inBps !== null && s.inBps !== undefined) {
                lines.push(t('bv.bitrateInFull', { rate: this.formatBitrate(s.inBps) }))
            }
            if (s.targetVideoBps) {
                lines.push(t('bv.bitrateTargetFull', {
                    video: this.formatBitrate(s.targetVideoBps),
                    audio: this.formatBitrate(s.targetAudioBps),
                }))
            }
            if (s.src && (s.src.videoBps || s.src.audioBps)) {
                lines.push(t('bv.bitrateSourceFull', {
                    video: this.formatBitrate(s.src.videoBps) || t('bv.bitrateUnknown'),
                    audio: this.formatBitrate(s.src.audioBps) || t('bv.bitrateUnknown'),
                }))
            }
            if (s.src && s.src.width) {
                lines.push(t('bv.bitrateRes', {
                    width: s.src.width,
                    height: s.src.height,
                    fps: s.src.fps ? Number(s.src.fps).toFixed(2) : t('bv.bitrateUnknown'),
                }))
            }
            if (s.mime) {
                lines.push(t('bv.bitrateCodec', { codec: s.mime }))
            }
            return lines.join('\n')
        },
        /**
         * peer 芯片上的文字：进房就有（哪怕一个 peer 都没有），
         * 这样主播能一眼看出「房间里还没人」，而不是「这个功能没工作」。
         */
        peerChipText() {
            if (!this.peerTransport || this.peerTransport === 'none') return ''
            return t('bv.peersChip', { count: this.peerList.length })
        },
        /** 面板头部显示当前链路类型 */
        peerTransportLabel() {
            if (this.peerTransport === 'p2p') return t('bv.peerTransportP2p')
            if (this.peerTransport === 'ws') return t('bv.peerTransportWs')
            return ''
        },
        /** peer 面板的每一行 */
        peerRows() {
            return this.peerList.map((p) => {
                const rates = computePeerRates(this.peerHistory[p.key] || [])
                let roleText = ''
                if (p.self) {
                    roleText = t('bv.peerSelf')
                } else if (!p.stateSeen) {
                    roleText = t('bv.peerPending')
                } else if (p.role === 'pub') {
                    roleText = t('bv.peerRolePub')
                } else if (p.role === 'peer') {
                    roleText = t('bv.peerRolePeer')
                }
                return {
                    key: p.key,
                    label: p.label,
                    roleText: roleText,
                    upText: this.formatPeerRate(rates.outBps),
                    downText: this.formatPeerRate(rates.inBps),
                    bytesInText: this.formatSize(p.bytesIn),
                    bytesOutText: this.formatSize(p.bytesOut),
                }
            })
        },
    },
    //
    watch: {
        /** 父组件换了房间码时同步 */
        roomId(v) {
            console.log('roomId changed to', v)
        },
        /** 状态变化通知父组件（父组件靠它刷新状态文字，不能直接读 $refs） */
        status(v) {
            this.$emit('status-change', v)
        },
        /** 传输方式变化通知父组件 */
        transport(v) {
            this.$emit('transport-change', v)
        },
    },
    //
    data() {
        return {
            mimeType: pickBroadcastMimeType(),
            bvid: "",
            status: "idle",
            isBroadcast: false,
            count: 0,
            // roomId 是 prop（由父组件持有），这里不再重复声明
            stream: null,
            mediaRecorder: null,
            recorderStopping: false,
            closeResolver: null,
            pendingSends: 0,
            mediaSource: null,
            sourceBuffer: null,
            objectUrl: "",
            pendingQueue: [],
            mediaErrorLogged: false,
            ws: null,
            wssuri: "",
            transport: "none",
            p2pJoined: false,
            datalist: [],
            isJoinRoom: false,
            stuckTimer: null,
            // 摄像头选择（主播端）
            cameras: [],
            cameraDeviceId: "",
            cameraName: "",
            cameraLabelsProbed: false,
            // 直播源：摄像头 / 本地轮播（互斥）
            sourceMode: "camera",
            // 本地轮播（主播端）
            playlistDir: "",
            playlistFiles: [],
            playlistPlayer: null,
            playlistNowPlaying: "",
            // 当前播到第几个（列表高亮 + 「跳过」的起点）；-1 = 还没开始
            playlistIndex: -1,
            playlistTotal: 0,
            // 直播中的轮播控制面板：折叠状态
            // 默认**收起**：开播不再自动弹出轮播列表（用户要求）。
            // 想看列表 / 切文件时点底栏的「轮播控制」按钮展开。
            playlistPanelOpen: false,
            // 正在切文件（点选/跳过）→ 期间按钮禁用
            playlistSwitching: false,
            // 这次切换的目标下标（-1 = 没有进行中的切换）
            playlistSwitchTarget: -1,
            // 这次切换失败（目标文件解不出来）
            playlistSwitchFailed: false,
            // 当前文件没有可解码的音轨 → 直播是静音的（工具条上挂常驻警告）
            playlistSilent: false,
            playlistBusy: false,
            // 本机监听（轮播源）：输出设备 + 出声开关
            audioOutputs: [],
            sinkDeviceId: "",
            localAudio: false,
            // 码流统计（直播中每 1 秒刷新一次）
            streamStats: null,
            // 出流 / 收流的字节采样窗口（每项 = {t: 毫秒时间戳, bytes: 字节数}）
            outSamples: [],
            inSamples: [],
            statsTimer: null,
            // 录制器目标码率（不是实测值，只是配置值，界面上分开显示）
            targetVideoBps: 0,
            targetAudioBps: 0,
            // peer 列表：房间里连着的节点 + 每个节点的累计收发字节
            peerList: [],
            peerTransport: "none",
            // 每个 peer 的累计字节采样历史（用来差分出速率）
            peerHistory: {},
            peerStatsTimer: null,
            peersOpen: false,
            // 弹幕（观众端聊天）：收到的弹幕列表 + 发送失败时的提示
            chatMessages: [],
            chatError: "",
            // 弹幕显示开关：只影响上屏，不影响收发
            danmakuOn: readDanmakuPref(),
            // 弹幕输入条是不是展开着：工具条那颗按钮的文案/高亮跟着它走
            chatInputOpen: false,
        }
    },
    mounted() {
        console.log('on mounted', this.uid, 'mimeType =', this.mimeType)
        this.setId(`bv_${this.uid}`)
        window.addEventListener('focus', this.onWindowFocus)

        // 主播端：枚举摄像头 + 监听热插拔
        if (this.mode === 'server') {
            this.loadCameras()
            // 本机监听：恢复上次的开关/输出设备，并枚举输出设备
            this.localAudio = this.loadMonitorPref()
            this.loadAudioOutputs()
            if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
                navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChange)
            }
        }

        // 把初始状态也推给父组件（watcher 只在「变化」时触发）
        this.$emit('status-change', this.status)
        this.$emit('transport-change', this.transport)

        // 订阅远端 P2P 媒体（同一页面里主控端与客户端共用这个渲染进程，
        // 所以按 roomId 过滤）
        //
        // 注意：注册返回 id，卸载时按 id 注销，避免组件重建后留下僵尸回调。
        if (window.main && window.main.p2pOnMedia) {
            this.mediaListenerId = window.main.p2pOnMedia((payload) => {
                const self = this
                if (self.mode !== "client") return
                if (!payload || payload.roomId !== self.roomId) return
                const blob = new Blob([payload.data], { type: 'video/webm' })
                // 收流码率计量（P2P 通道）
                self.pushSample(self.inSamples, blob.size)
                self.datalist.push(blob)
                self.handleDataPushed()
            })
        }

        // 主播发来「init 段 + 关键帧尾巴」的兜底包时，之前那一段流要作废，
        // 否则两段流会被拼在一起，解码必然出错。
        // 弹幕回调。主播端和观众端都收（主播是树根，观众的消息会冒上来）。
        // 按 roomId 过滤：同一个渲染进程里可能同时存在主控端和客户端。
        if (window.main && window.main.p2pOnChat) {
            this.chatListenerId = window.main.p2pOnChat((payload) => {
                const self = this
                if (!payload || payload.roomId !== self.roomId) return
                self.pushChatMessage(payload)
            })
        }

        if (window.main && window.main.p2pOnReset) {
            this.resetListenerId = window.main.p2pOnReset((payload) => {
                const self = this
                if (self.mode !== "client") return
                if (!payload || payload.roomId !== self.roomId) return
                console.log('p2p stream reset: 重建 MediaSource')
                self.resetMediaSource()
            })
        }
    },
    beforeUnmount() {
        window.removeEventListener('focus', this.onWindowFocus)
        if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
            navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChange)
        }
        this.stopStuckWatch()
        this.stopStatsTimer()
        this.stopTransport()
        this.cleanupMediaSource()
        this.stopPlaylistSource()
        if (this.stream) {
            this.stream.getTracks().forEach((t) => t.stop())
            this.stream = null
        }
        if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
            try {
                this.mediaRecorder.stop()
            } catch (e) {
                // ignore
            }
        }
        // 精确注销媒体回调（否则组件重建会累积僵尸监听器）
        if (this.mediaListenerId && window.main && window.main.p2pOffMedia) {
            window.main.p2pOffMedia(this.mediaListenerId)
            this.mediaListenerId = 0
        }
        if (this.resetListenerId && window.main && window.main.p2pOffReset) {
            window.main.p2pOffReset(this.resetListenerId)
            this.resetListenerId = 0
        }
        if (this.chatListenerId && window.main && window.main.p2pOffChat) {
            window.main.p2pOffChat(this.chatListenerId)
            this.chatListenerId = 0
        }
    },
}
</script>

<style scoped>
.bv {
    height: 100%;
    min-height: 0;
    display: flex;
}

/*
 * 源切换（摄像头 / 本地轮播）：现在在底栏「开始直播」左侧（.foot-src），
 * 样式复用 .foot-ctl-btn / .foot-select，见本文件底部「底栏控件」一段。
 */
.foot-src {
    display: flex;
    align-items: center;
    gap: 10px;
}

/* 摄像头下拉在底栏里可以比画面上的宽一点（设备名比较长） */
.foot-src .foot-select-el {
    max-width: 220px;
}

/* 开播中：源切换整组禁用（.btn:disabled 的透明度由全局 .btn:disabled 给） */
.foot-select.is-disabled {
    opacity: 0.45;
    cursor: not-allowed;
}

/*
 * 工具条右侧那一组（摄像头名 / 静音告警 / 码率 / peers）。
 *
 * 组整体靠右（margin-left:auto），组内并排（gap:8px）。
 * 组里的芯片不能再各自带 margin-left —— .stage-chip 原来的 margin-left:auto
 * 已经从 styles.css 里去掉（否则几个芯片会被撑开、散在一条线上）。
 */
.stage-bar-right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.stage-bar-right .stage-chip {
    margin-left: 0;
}

/*
 * 舞台的左下 / 右上角浮层。
 *
 * 之前这三块信息（now playing、频道 id、本机监听）都挤在画面底部的工具条里，
 * 跟码率、peers 混成一排。现在按画面方位分：
 *   · 左上角：正在播的文件名（主播最常看的信息）
 *   · 右上角：频道 id
 *   · 右下角：peers 按钮（留在 .stage-bar 的最右端）
 *
 * pointer-events:none —— 这两个角落只是信息展示，不该挡住用户的点击。
 */
.stage-corner {
    position: absolute;
    top: 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    z-index: 5;
    pointer-events: none;
}

.stage-tl {
    left: 12px;
}

.stage-tr {
    right: 12px;
}

/* 角落里的芯片压在视频画面上，得有底衬才看得清 */
.stage-corner .stage-chip {
    margin-left: 0;
    max-width: 460px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: rgba(0, 0, 0, 0.45);
    border-color: rgba(255, 255, 255, 0.28);
    color: #fff;
}

/* 左上角「当前源信息」芯片：图标 + 文字（摄像头名 / 正在播的文件名） */
.stage-chip-src {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 460px;
}

/* 文字部分单独截断：外层 chip 是 inline-flex，
   ellipsis 必须落在文字节点上，否则长文件名会顶开芯片。 */
.stage-chip-src-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 码率 chip：跟工具条上其它 chip 排在一起 */
.stage-chip-stat {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-variant-numeric: tabular-nums;
}

/* peer 芯片：点开 peer 面板（按钮要自己清掉浏览器默认背景） */
.stage-peer-toggle {
    cursor: pointer;
    background: transparent;
    color: #d6dae0;
    font-family: var(--mono);
    font-size: 11.5px;
}

.stage-peer-toggle:hover {
    background: rgba(255, 255, 255, 0.12);
}

.stage-peer-toggle.is-on {
    background: rgba(47, 168, 105, 0.45);
    border-color: rgba(120, 225, 165, 0.5);
}

/* peer 面板：浮在舞台底部工具条之上 */
.stage-peer-panel {
    position: absolute;
    right: 12px;
    bottom: 56px;
    /* 400px 在「↑ 7.701 kbps ↓ 1.273 Mbps」这类真实带宽下会把速率挤成两行；
       460px 经实测可让 id + 角色 + 上下行速率 + 累计字节在同一行完整排开。 */
    width: 460px;
    max-width: calc(100% - 24px);
    padding: 10px 12px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
    color: var(--ink);
    font-size: 12px;
    z-index: 6;
    /* 舞台被缩得很窄（max-width 生效）或数字特别长时的兜底：宁可横向滚动，不裁内容 */
    overflow-x: auto;
}

.stage-peer-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    font-weight: 600;
    margin-bottom: 6px;
}

.stage-peer-transport {
    color: var(--muted);
    font-weight: 400;
    font-size: 11px;
}

.stage-peer-empty {
    color: var(--muted);
    padding: 4px 0;
}

.stage-peer-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 0;
    border-top: 1px solid var(--border);
    /* 每个 peer 一行到底：带宽数字带单位（bps / kbps / Mbps）时不能拆到第二行，
       否则↑↓速率被竖着切开，「实时带宽」看起来像折叠坏了。 */
    flex-wrap: nowrap;
    white-space: nowrap;
}

.stage-peer-id {
    flex: none;
    white-space: nowrap;
}

.stage-peer-tag {
    flex: none;
    color: var(--muted);
    font-size: 11px;
    white-space: nowrap;
}

.stage-peer-rates {
    margin-left: auto;
    display: flex;
    gap: 10px;
    font-variant-numeric: tabular-nums;
    flex: none;
    white-space: nowrap;
}

.stage-peer-rates .up {
    color: #7ce0b0;
    white-space: nowrap;
}

.stage-peer-rates .down {
    color: #9fc7ff;
    white-space: nowrap;
}

.stage-peer-total {
    flex: none;
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

/* 静音直播警告：当前文件的音轨解不出来（AC-3 / DTS 等） */
.stage-chip-warn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: #ffdcd6;
    border-color: rgba(255, 130, 110, 0.6);
    background: rgba(168, 44, 28, 0.5);
}

/* 本地轮播的目录面板：浮在舞台底部工具条之上 */
.pl-panel {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 56px;
    max-width: 460px;
    padding: 10px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
    color: var(--ink);

    /*
     * 轮播面板的统一控件规格。
     * 这块面板上所有能点的东西（标题行 / 跳过 / 列表行）共用同一套
     * 高度、圆角、字号和左内缩，边框、hover、当前态、禁用态也只有一套写法，
     * 免得看起来像几种不同控件拼起来的。
     */
    --pl-ctl-h: 28px;         /* 控件高度 */
    --pl-ctl-radius: 8px;     /* 圆角 */
    --pl-ctl-font: 12px;      /* 控件正文字号 */
    --pl-ctl-inset: 8px;      /* 内容左内缩（标题行和列表行对齐用） */
}

.pl-title {
    font-size: 12.5px;
    font-weight: 600;
    margin-bottom: 8px;
    padding-left: var(--pl-ctl-inset);
}

.pl-row {
    display: flex;
    gap: 8px;
    align-items: center;
}

.pl-input {
    flex: 1;
    min-width: 0;
    height: var(--pl-ctl-h);
    padding: 0 9px;
    border-radius: var(--pl-ctl-radius);
    border: 1px solid var(--border-strong);
    background: var(--bg);
    color: var(--ink);
    font-family: inherit;
    font-size: 12.5px;
    outline: none;
}

.pl-input:focus {
    border-color: var(--accent);
}

.pl-btn {
    height: var(--pl-ctl-h);
    padding: 0 12px;
    border-radius: var(--pl-ctl-radius);
    border: 1px solid var(--border-strong);
    background: var(--bg);
    color: var(--ink);
    font-family: inherit;
    font-size: var(--pl-ctl-font);
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.pl-btn:hover:not(:disabled) {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
}

.pl-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
}

.pl-list {
    margin-top: 8px;
    max-height: 132px;
    overflow-y: auto;
}

.pl-hint {
    font-size: 12px;
    color: var(--muted);
    padding: 3px var(--pl-ctl-inset);
}

.pl-file {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: var(--pl-ctl-font);
    padding: 0 var(--pl-ctl-inset);
    color: var(--ink);
}

.pl-file-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pl-file-size {
    flex: none;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--faint);
}

/* 直播中的轮播控制面板（宽度沿用 .pl-panel 的统一值）
   —— 面板的标题/开关按钮已经移到应用底栏（Teleport），这里只剩内容。 */

.pl-live-body {
    margin-top: 0;
}

/* 面板顶部那行提示（原来跟在标题行后面，现在标题没了，提示顶到最上） */
.pl-live-hint {
    font-size: 11.5px;
    color: var(--muted);
    padding-left: var(--pl-ctl-inset);
    margin-bottom: 6px;
}

/* 「正在播 + 跳过」这一行 */
.pl-now {
    display: flex;
    align-items: center;
    gap: 8px;
    height: var(--pl-ctl-h);
    margin-bottom: 6px;
}

.pl-now-name {
    flex: 1;
    min-width: 0;
    padding-left: var(--pl-ctl-inset);
    font-size: var(--pl-ctl-font);
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 「跳过」是这块面板的主操作，染成强调色，和列表行拉开层级 */
.pl-panel-live .pl-btn {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
}

/* 列表行变成可点的按钮（直播中直接跳到那个文件） */
.pl-file-btn {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    height: var(--pl-ctl-h);
    padding: 0 var(--pl-ctl-inset);
    border: 1px solid transparent;
    border-radius: var(--pl-ctl-radius);
    background: none;
    color: var(--ink);
    font-family: inherit;
    font-size: var(--pl-ctl-font);
    text-align: left;
    cursor: pointer;
    transition: background 0.12s ease, color 0.12s ease;
}

.pl-file-btn:hover:not(:disabled) {
    background: var(--surface-2);
}

.pl-file-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
}

/* 当前正在播的那一行 */
.pl-file-btn.is-current {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 500;
}

.pl-file-btn.is-current .pl-file-idx,
.pl-file-btn.is-current .pl-file-size {
    color: var(--accent);
    opacity: 0.85;
}

.pl-file-btn:disabled {
    opacity: 0.5;
    cursor: default;
}

/* 序号列：等宽、右对齐，行与行对得齐 */
.pl-file-idx {
    flex: none;
    width: 16px;
    text-align: right;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--faint);
}

.pl-btn:disabled {
    opacity: 0.5;
    cursor: default;
}

/* ---------------------------------------------------------------- 底栏控件
   轮播控制开关 / 本机监听开关 / 音频输出设备下拉。
   它们通过 <Teleport defer> 挂在 App.vue 的 .room-foot 里（排在右端动作按钮的左侧），
   高度统一走 --foot-h（定义在 styles.css 的 .room-foot 上，会继承下来），
   和「开始直播」「结束并返回」按钮一样高。 */
.foot-ctl {
    display: flex;
    align-items: center;
    gap: 10px;
}

.foot-ctl-btn {
    height: var(--foot-h, 34px);
}

/* 打开态（轮播面板展开 / 本机监听开启）用强调色 */
.foot-ctl-btn.is-on {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
}

.foot-caret {
    font-size: 10px;
    line-height: 1;
    opacity: 0.75;
}

/* 音频输出设备下拉：做成和 .btn 一样外观的框 */
.foot-select {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: var(--foot-h, 34px);
    padding: 0 10px;
    border-radius: var(--radius);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--ink);
    cursor: pointer;
}

.foot-select:hover {
    background: var(--surface-2);
}

/* 覆盖全局 .device-select 的白字（那是给画面上那个深色下拉用的） */
.foot-select-el {
    appearance: none;
    background: transparent;
    border: none;
    color: var(--ink);
    font-family: inherit;
    font-size: 13.5px;
    max-width: 170px;
    cursor: pointer;
    outline: none;
}

.foot-select-caret {
    font-size: 10px;
    line-height: 1;
    opacity: 0.75;
}
</style>
