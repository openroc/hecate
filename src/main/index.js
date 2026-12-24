'use strict'

//
const { logger, setLoggerLevel } = require('./log') 
setLoggerLevel('debug')


import { resolve } from 'path'

import { app, protocol, ipcMain, desktopCapturer, BrowserWindow } from 'electron'

import { createProtocol } from 'vue-cli-plugin-electron-builder/lib'

import sha256 from 'crypto-js/sha256';
import {encode, decode} from "base64-arraybuffer"


const fs = require('fs')

const WebSocket = require('ws');
const wss = new WebSocket.Server({ port: 7777 });
const wsClients = new Map()
const { addShortKeys } = require('./misc') 

const {Decoder, Encoder} = require('ts-ebml')

let decoder = null;

const encoder = new Encoder();







// NOTE: Scheme must be registered before the app is ready
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { secure: true, standard: true } }
])

let header = null;
let cluster = null;
let databuf = [];
let count = 0;
let path = './ttt.webm'


function heartbeat() {
  this.isAlive = true;
}

wss.on('connection', (ws, req) => {

  console.log('on connected', req.url, req.socket.remotePort)

  wsClients.set(req.url, ws)


  ws.isAlive = true;
  ws.on('pong', heartbeat);

  // new client
  if(header!=null) ws.send(header)
  // if(cluster!=null) ws.send(cluster)
  // for(var buf of databuf) ws.send(buf)


  console.log(wsClients.keys())

  ws.on('message', (message) => {

    count += 1
    // if(count<3 || count>=30) {
    //   fs.writeFileSync(path, message,{flag:'a+'});
    // }

    if(decoder == null)  decoder = new Decoder();

    const data = decoder.decode(message);

    console.log('============== recv from', req.url, message.byteLength, data.length)

    if(message.byteLength>0 && data.length== 0) {
      console.log('decoder error, and reset it')
      decoder = null
    }

    for(var n in data) {
      var d = data[n]
      if(d.name == "EBML" && header == null) {
        header = message
      }
      if(d.name == 'SimpleBlock') {
      }
      if(d.name == "Timestamp") {
        console.log('>>>Timestamp', n, d.data.readUIntBE(0, d.data.length)/1000)
      }
      console.log(d.name)
    }

    wsClients.forEach(client => {
      client.send(message)
    });
  });
  
  ws.on("close", () => {
    console.log('ws close', req.url)
  });

});

const interval = setInterval(function ping() {
  wss.clients.forEach(function each(ws) {
    if (ws.isAlive === false) return ws.terminate();

    ws.isAlive = false;
    ws.ping();
    console.log('ping client', ws.req)
  });
}, 30000);


wss.on('error', function close() {
  console.log('wss error')
});

wss.on('close', function close() {
  clearInterval(interval);
});

console.log("wss up");


async function createWindow() {

  // Create the browser window.
  const win = new BrowserWindow({
    width: 1200,
    height: 900,
    webPreferences: {
      //
      nodeIntegration: false, //process.env.ELECTRON_NODE_INTEGRATION,
      contextIsolation: true, //!process.env.ELECTRON_NODE_INTEGRATION,
      //
      preload: resolve(__static, 'preload.js'),
    }
  })

  //
  ipcMain.handle('broadcastVideo', (obj, data) => {
    
    if(data.hash!=sha256(data.data).toString()) {
      logger.warn('bad data', data.id, data.seq)
      return
    }

    win.webContents.send('BROADCAST_DATA', data)

  })

  //
  addShortKeys('Control+F1', (key) => {
    win.webContents.openDevTools() // HACK: open dev tools for dev only
  });

  //
  win.removeMenu();
  //
  win.webContents.openDevTools()
  //
  if (process.env.WEBPACK_DEV_SERVER_URL) {
    await win.loadURL(process.env.WEBPACK_DEV_SERVER_URL) // dev mode
  } else {
    createProtocol('app')
    await win.loadURL('app://./index.html') //product mode
  }
}


app.on('ready', async () => {
  createWindow()


})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
})

app.on('window-all-closed', () => {
  app.quit()
})




// Exit cleanly on request from parent process in development mode.
// const isDevelopment = process.env.NODE_ENV !== 'production'
// if (isDevelopment) {
//   if (process.platform === 'win32') {
//     process.on('message', (data) => {
//       if (data === 'graceful-exit') {
//         app.quit()
//       }
//     })
//   } else {
//     process.on('SIGTERM', () => {
//       app.quit()
//     })
//   }
// }