<template>
  <div class="danmaku-layer">
    <!--
      弹幕层：纯展示，pointer-events:none（不挡画面点击，也不挡工具条）。
      文本全部走 Vue 插值渲染（**不用 v-html**）——
      弹幕内容来自别的节点，插值会把尖括号转义掉，不会被当成标签解析。
    -->
    <div class="danmaku-track" aria-live="polite">
      <div
        v-for="d in items"
        :key="d.key"
        class="danmaku-item"
        :style="{ top: d.top + 'px' }"
      >
        <span v-if="d.nickname" class="danmaku-nick">{{ d.nickname }}</span>
        <span class="danmaku-text">{{ d.text }}</span>
      </div>
    </div>

    <!--
      输入条。默认收起，入口按钮（「Say something…」）在父组件的工具条上，
      紧挨弹幕开关（见 BroadcastVideo.vue）。点开才展开昵称 + 正文输入
      （避免长期占着画面底部）。

      visible = false（弹幕显示关掉）时整条输入条一起藏：
      关弹幕时留着输入入口没有意义 —— 界面上没有弹幕可看，
      也没有要发的弹幕。
    -->
    <div v-if="open && visible" class="danmaku-input" @keydown.esc="closeInput">
      <input
        class="danmaku-field danmaku-field-nick"
        type="text"
        maxlength="24"
        :value="nickname"
        :placeholder="t('chat.nickPlaceholder')"
        @input="onNickInput"
        @blur="saveNick"
      />
      <input
        class="danmaku-field danmaku-field-text"
        type="text"
        maxlength="100"
        :value="draft"
        :placeholder="t('chat.inputPlaceholder')"
        :disabled="!canSend || sending"
        @input="onDraftInput"
        @keyup.enter="submit"
      />
      <button
        type="button"
        class="danmaku-send"
        :disabled="!canSend || sending || !draft.trim()"
        @click="submit"
      >
        {{ sending ? t('chat.sending') : t('chat.send') }}
      </button>
      <!--
        收起输入条。三条路都能关：
          · 这颗 ×（最直接）
          · Esc（手在键盘上时最省事）
          · 工具条上那颗「Say something…」再点一下（它现在是开关）
        收起时**不清草稿**：误手滑关掉了，重新打开字还在。
      -->
      <button
        type="button"
        class="danmaku-close"
        :title="t('chat.close')"
        :aria-label="t('chat.close')"
        @click="closeInput"
      >
        ×
      </button>
    </div>

    <!-- 不支持弹幕时如实说明（不静默失效） -->
    <div v-if="!canSend && note" class="danmaku-note">{{ note }}</div>

    <!-- 发送失败（被限流 / 主进程报错）时如实说明 -->
    <div v-if="error" class="danmaku-error">{{ error }}</div>
  </div>
</template>

<script>
import { t } from '../lib/i18n.js'

/** 昵称存在 localStorage（和语言同一个量级的小偏好，不进设置页） */
const NICK_KEY = 'hecate.nick'

/** 一条弹幕的存活时长（ms）。要 >= 动画时长，否则会被半路切掉。 */
const LIFETIME_MS = 8200
/** 纵向分道数与道高（px）：道高 = 一行文字的高度 */
const LANES = 6
const LANE_H = 24
/** 距离舞台顶部的起点（px） */
const TOP_OFFSET = 6
/** 同屏最多保留多少条 */
const MAX_ITEMS = 30

export default {
    name: 'DanmakuLayer',
    props: {
        /** 收到的弹幕列表（每项 { id, nickname, text }） */
        messages: {
            type: Array,
            default: () => [],
        },
        /**
         * 是否显示弹幕。
         *
         * 关掉 = **画面上不显示**：弹幕照样收、照样能发。
         * 这不是禁言开关，别把两者混为一谈。
         */
        visible: {
            type: Boolean,
            default: true,
        },
        /** 能不能发（WS 模式 / 未入房时为 false） */
        canSend: {
            type: Boolean,
            default: false,
        },
        /** 不能发时的说明文案（为空就不显示） */
        note: {
            type: String,
            default: '',
        },
        /** 发送失败时的错误文案（为空就不显示） */
        error: {
            type: String,
            default: '',
        },
    },
    emits: ['send', 'open-change'],
    data() {
        return {
            /** 当前在屏幕上飘的弹幕 */
            items: [],
            /** 输入条是否展开 */
            open: false,
            /** 昵称 */
            nickname: '',
            /** 正文草稿 */
            draft: '',
            /** 正在发送（等主进程回话） */
            sending: false,
            /** 每条道的上次占用时刻（用来挑最空的一道） */
            laneAt: new Array(LANES).fill(0),
        }
    },
    watch: {
        /**
         * 注意 deep:true —— 主进程推来的消息是**就地 push** 进同一个数组的，
         * 数组引用不变（父组件 pushChatMessage 里就是这么做的）。
         * 不开 deep 的话这个 watcher 永远不会触发，弹幕就一条都不上屏。
         * deep 之后回调每次都会拿到完整列表，靠 seen 做增量。
         */
        messages: {
            handler(list) {
                if (!Array.isArray(list)) return
                for (const m of list) {
                    if (!m || !m.id) continue
                    if (this.seen.has(m.id)) continue
                    this.seen.add(m.id)
                    // 关着显示时：新消息照收、照记 seen，只是不上屏。
                    // 记 seen 是为了重新打开时**不会把积压的老消息一次性全放出来**。
                    if (this.visible) this.push(m)
                }
                // seen 不能无限长（房间开久了消息会一直累积）。
                // 父组件只保留最近 200 条，所以 seen 按当前列表重建一次就够：
                // 列表里没有的 id 不可能再被送达，重建不会导致重复上屏。
                if (this.seen.size > 2000) {
                    this.seen = new Set(list.map((m) => (m && m.id) || '').filter(Boolean))
                }
            },
            deep: true,
        },
        /**
         * 显示开关：关掉时把已经在屏幕上的弹幕清掉（不留残影），
         * 同时把输入条也收起来（输入条只在弹幕显示时可见）。
         */
        visible: {
            handler(on) {
                if (on) return
                this.clearItems()
                this.closeInput()
            },
        },
    },
    created() {
        // seen 不进 data：它只是「这条是不是已经上过屏」的判据，
        // 不参与渲染，做成响应式纯属浪费。
        this.seen = new Set()
        this.timers = new Set()
        this.nickname = this.readNick()
    },
    beforeUnmount() {
        for (const t2 of this.timers) clearTimeout(t2)
        this.timers.clear()
    },
    methods: {
        t,
        readNick() {
            try {
                return String(window.localStorage.getItem(NICK_KEY) || '').slice(0, 24)
            } catch (e) {
                return ''
            }
        },
        saveNick() {
            try {
                window.localStorage.setItem(NICK_KEY, this.nickname.slice(0, 24))
            } catch (e) {
                // ignore（隐私模式下 localStorage 可能不可写）
            }
        },
        onNickInput(e) {
            this.nickname = e.target.value
        },
        onDraftInput(e) {
            this.draft = e.target.value
        },
        /**
         * 打开输入条。
         *
         * 入口按钮在父组件（BroadcastVideo）的工具条上，所以是父组件
         * 通过 $refs 调进来的。弹幕显示关着时不开：输入条只在 visible 时可见，
         * 否则会出现「开关一开，输入条突然冒出来」的情况。
         */
        openInput() {
            if (!this.canSend || !this.visible) return
            this.open = true
            this.$emit('open-change', true)
            // 展开后把焦点给正文输入框（昵称框留给想改的人）
            this.$nextTick(() => {
                const el = this.$el.querySelector('.danmaku-field-text')
                if (el && el.focus) el.focus()
            })
        },
        /**
         * 收起输入条。
         *
         * 草稿**不清**：误手滑关掉了，重新打开字还在。
         * 顺带告诉父组件（工具条上那颗按钮的文案要跟着变）。
         */
        closeInput() {
            if (!this.open) return
            this.open = false
            this.$emit('open-change', false)
        },
        /**
         * 开 / 关切换：工具条上那颗按钮现在是个开关。
         */
        toggleInput() {
            if (!this.canSend || !this.visible) return
            if (this.open) {
                this.closeInput()
                return
            }
            this.openInput()
        },
        submit() {
            const text = this.draft.trim()
            if (!text || !this.canSend || this.sending) return
            this.sending = true
            this.saveNick()
            // 第二个参数是回调：主进程确认发出去之后才清草稿。
            // 被限流拒掉时草稿还在，用户可以改一改再发。
            this.$emit('send', { nickname: this.nickname.trim(), text }, (ok) => {
                this.sending = false
                if (ok) this.draft = ''
            })
        },
        /**
         * 清掉屏幕上所有弹幕。
         *
         * 关掉显示时调用：已经在飞的弹幕要立刻消失（不能等它飘完 8 秒）。
         * 顺带把定时器都撤了 —— 不撤的话定时器会到点去删一条已经不存在的弹幕。
         */
        clearItems() {
            for (const timer of this.timers) clearTimeout(timer)
            this.timers.clear()
            this.items = []
        },
        /** 挑一条最空的道：谁最久没用就用谁 */
        pickLane() {
            let lane = 0
            for (let i = 1; i < LANES; i++) {
                if (this.laneAt[i] < this.laneAt[lane]) lane = i
            }
            this.laneAt[lane] = Date.now()
            return lane
        },
        push(m) {
            // 同屏条数封顶：超了就挤掉最早的一条
            while (this.items.length >= MAX_ITEMS) {
                const old = this.items.shift()
                if (!old) break
            }
            const lane = this.pickLane()
            const key = m.id
            this.items.push({
                key,
                nickname: m.nickname || '',
                text: m.text || '',
                top: TOP_OFFSET + lane * LANE_H,
            })
            const timer = setTimeout(() => {
                this.timers.delete(timer)
                const i = this.items.findIndex((x) => x.key === key)
                if (i >= 0) this.items.splice(i, 1)
            }, LIFETIME_MS)
            this.timers.add(timer)
        },
    },
}
</script>
