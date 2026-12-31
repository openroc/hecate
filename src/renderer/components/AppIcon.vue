<template>
  <svg
    class="ic"
    :class="[`ic-${size}`]"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    v-html="path"
  ></svg>
</template>

<script>
//
// 纯内联 SVG 图标（不引第三方图标库）。
//
// 为什么不用图标库：Electron 应用要能离线跑，图标字体/图标包要么多一个依赖、
// 要么走 CDN（离线就白板）。内联 SVG 只有几 KB，且能跟随 currentColor 变色。
//
// 用法：<AppIcon name="camera" />
//
const PATHS = {
  // 开播：摄像机
  camera:
    '<rect x="2" y="6" width="13" height="12" rx="2"/><path d="M15 10.5 21.5 7v10L15 13.5z"/>',
  // 观看：眼睛
  eye:
    '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  // 设置：滑杆
  sliders:
    '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h10M18 18h2"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="16" cy="18" r="2"/>',
  // 最大化
  maximize:
    '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  // 还原
  minimize:
    '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  // 复制
  copy:
    '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  // 麦克风
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  // 麦克风关闭
  'mic-off':
    '<path d="M9 5v-.5A1.5 1.5 0 0 1 10.5 3h1M15 5v8.5a1.5 1.5 0 0 1-1.5 1.5"/><path d="M5 11a7 7 0 0 0 10.9 5.8M19 11v-1M12 18v3"/><path d="M3 3l18 18"/>',
  // 摄像头
  video: '<rect x="2" y="6" width="13" height="12" rx="2"/><path d="M15 10.5 21.5 7v10L15 13.5z"/>',
  // 摄像头关闭
  'video-off':
    '<path d="M10.7 6H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-3.3"/><path d="M15 10.5 21.5 7v10l-4.5-2.5"/><path d="M3 3l18 18"/>',
  // 开始播放
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  // 停止
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  // 返回
  back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
  // 公网（地球）
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/>',
  // 自建节点（服务器）
  server:
    '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  // 链接
  link:
    '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  // 主题（半明半暗的圆）
  theme:
    '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/>',
  // 对勾
  check: '<path d="M20 6 9 17l-5-5"/>',
  // 关闭
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  // 观众
  users:
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/>',
  // 弹幕（对话气泡 + 两行文字）
  danmaku:
    '<path d="M21 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/><path d="M8 8.5h8M8 12h5"/>',
  // 弹幕关闭（同一个气泡 + 一道斜杠）
  'danmaku-off':
    '<path d="M21 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/><path d="M8 8.5h8M8 12h5"/><path d="M3 3l18 18"/>',
  // 警告
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  // 提示
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  // 离开 / 断开
  power:
    '<path d="M12 3v9"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  // 重启
  refresh:
    '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>',
  // 音量
  volume:
    '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
  // 音量关闭
  'volume-off':
    '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M22 9l-6 6M16 9l6 6"/>',
  // 窗口：最小化
  'win-min': '<path d="M5 12h14"/>',
  // 窗口：最大化
  'win-max': '<rect x="5" y="5" width="14" height="14" rx="1.6"/>',
  // 窗口：还原
  'win-restore':
    '<rect x="4" y="8" width="12" height="12" rx="1.6"/><path d="M8 8V5.6A1.6 1.6 0 0 1 9.6 4H18.4A1.6 1.6 0 0 1 20 5.6v8.8A1.6 1.6 0 0 1 18.4 16H16"/>',
  // 码率信号格
  signal: '<path d="M4 20v-4M9.3 20v-8M14.7 20v-12M20 20V4"/>',
}

export default {
  name: 'AppIcon',
  props: {
    name: { type: String, required: true },
    size: { type: String, default: 'md' },
  },
  computed: {
    path() {
      return PATHS[this.name] || ''
    },
  },
}
</script>

<style scoped>
.ic {
  display: inline-block;
  vertical-align: -0.14em;
  flex: none;
}
.ic-sm {
  width: 15px;
  height: 15px;
}
.ic-md {
  width: 18px;
  height: 18px;
}
.ic-lg {
  width: 22px;
  height: 22px;
}
</style>
