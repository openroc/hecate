// 自建设计系统（A 极简白）。
//
// 这里**不再**引入 bootstrap 的 CSS/JS：新界面已经完全用自己的类名与样式，
// 留着 bootstrap 反而会与 .btn / .row 等同名类冲突。
import "./assets/styles.css"

import { createApp } from "vue"
import App from './App.vue'
import { initLang } from './lib/i18n.js'
import { initTheme } from './lib/theme.js'

// 界面语言：先读出已保存的语言（默认英文），再挂载组件，
// 这样首帧就是正确的语言，不会闪一下默认文案。
initLang()

// 主题（浅色 / 深色 / 跟随系统）：同样在挂载前落到 <html data-theme> 上。
initTheme()

const app = createApp(App)

app.mount('#app')

async function init() {
}

window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @renderer')
    init();
});
