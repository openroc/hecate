
const { getCurrentInstance } = require('vue')

const { contextBridge, ipcRenderer } = require('electron');

console.log('preload....')




// ==============================================================================
// 共享同一个全局 Window 接口，并且可以访问 Node.js API
// ==============================================================================
window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @preload')
})

// ==============================================================================
// 主进程和渲染进程通信
// ==============================================================================

contextBridge.exposeInMainWorld('main', {  
    broadcastVideo: (event, data) => ipcRenderer.invoke('broadcastVideo', event, data),
})

ipcRenderer.on('BROADCAST_DATA', async (event, data) => {
    console.log('BROADCAST_DATA', data.seq, window.parent)
})
