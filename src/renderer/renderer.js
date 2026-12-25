// 自建设计系统（A 极简白）。
//
// 这里**不再**引入 bootstrap 的 CSS/JS：新界面已经完全用自己的类名与样式，
// 留着 bootstrap 反而会与 .btn / .row 等同名类冲突。
import "./assets/styles.css"

import { createApp } from "vue"
import App from './App.vue'

const app = createApp(App)

app.mount('#app')

async function init() {
}

window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @renderer')
    init();
});
