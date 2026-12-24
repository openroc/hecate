import "bootstrap/dist/css/bootstrap.min.css"
import "bootstrap/dist/js/bootstrap.js"




import { createApp } from 'vue'
import App from './App.vue'

const app = createApp(App)





app.mount('#app')


async function init() {
}

window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @renderer')
    init();
});
