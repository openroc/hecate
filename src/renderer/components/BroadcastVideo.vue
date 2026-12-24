<template>
    <div :id="bvid" class="broadcast-video">

        <div class="container">
            <div class="row">
                <div class="col col-lg-12 autoshow">
                    <div class="text-start">
                        <button type="button" class="btn btn-primary" @click="openBroadcast()"
                            :disabled="isBroadcast">开启直播</button>
                        <button type="button" class="btn btn-primary" @click="closeBroadcast()"
                            :disabled="!isBroadcast">关闭直播</button>
                        <span>{{  roomId  }}</span> <span>{{  status  }}</span>
                    </div>
                </div>
            </div>
            <div class="row">

                <div class="col col-lg-6 dash">
                    <video id="main" playsinline autoplay muted></video>
                </div>
                <div class="col col-lg-6 dash">
                    <div>

                    </div>
                </div>
            </div>
        </div>

    </div>
</template>

<script>

import { createPlayer } from "../assets/flv.js"

import {
    getMediaDevicesByType,
    getUserMediaStream,
} from "../lib/media.js"


// //
// const devices = await getMediaDevicesByType('all');
// console.log(devices)

window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @brodacastvideo')
})

export default {
    //
    name: 'BroadcastVideo',
    //
    props: {
        uid: String,
    },
    emits: {
        'BROADCAST_DATA': (data) => { console.log(data) },
    },
    //
    methods: {
        // =============================================================
        // common 
        // =============================================================
        //
        setRoomId(id) {
            this.roomId = id;
            this.startWSClient()
        },
        //
        setId(id) {
            console.log('set current bv id to', id)
            this.bvid = id;
        },
        //
        setClientMode() {
            console.log('set client mode')
            this.btcss = "hidden"
            this.mode = "client"
        },
        setServerMode() {
            console.log('set server mode')
            this.btcss = "visible"
            this.mode = "server"
        },
        startWSClient() {
            //
            this.wssuri = `ws://localhost:7777/${this.uid}/${this.roomId}/`;

            var self = this;
            self.ws = new WebSocket(self.wssuri);
            self.ws.binaryType = 'blob'

            self.ws.onopen = () => {
                console.log('ws client connected!')
            };

            self.ws.onmessage = (message) => {
                const ab = message.data;
                if (self.mode == "client") {
                    const blob = new Blob([ab], { type: self.mimeType }) //'video/x-matroska;codecs=avc1,opus'
                    console.log('ws recv:', blob)
                    self.datalist.push(blob)
                    self.handleDataPushed()
                }
            };
        },
        stopWSClient() {
            this.ws.close()
            this.ws = null
        },
        handleStuck() {

            let lastDecodedFrames = 0;
            let stuckTime = 0;

            var self = this;

            self.interval && clearInterval(self.interval);
            self.interval = setInterval(() => {

                const decodedFrames = self.flvPlayer.statisticsInfo.decodedFrames;

                

                if (!decodedFrames) return;


                //let end = self.flvPlayer.buffered.end(0); //获取当前buffered值(缓冲区末尾)
                //let delta = end - self.flvPlayer.currentTime; //获取buffered与当前播放位置的差值

                let end = null;
                let delta = null;
                try {
                    end = self.flvPlayer.buffered.end(0);
                } catch (e) {
                    console.log(`${self.mode}>>bad end3`)
                }
                if (end != null) {
                    delta = end - self.flvPlayer.currentTime
                }

                console.log(`${self.mode}>>====handleStuck ${stuckTime}`, decodedFrames, end ,delta)


                //if (delta < 0.8) return

                if (lastDecodedFrames === decodedFrames && !self.mainVideo.paused) {
                    // 可能卡住了，重载
                    stuckTime++;
                    if (stuckTime > 1) {
                        console.log(`${self.mode}>> %c 卡住，重建视频`, "background:red;color:#fff");
                        // 先destroy，再重建视频实例
                        //if(self.sourceBuffer!=null) self.sourceBuffer.remove(0, 100)
                        //self.flvPlayer.currentTime = self.flvPlayer.buffered.end(0);
                        if(self.sourceBuffer!=null) {
                            // var tr = self.sourceBuffer.buffered;
                            // console.log(tr.start(0), tr.end(0), self.mediaSource.duration)

                            // if(tr && tr.end(0)) {
                            //     self.sourceBuffer.remove(tr.start(0), tr.end(0))   
                            // }
                            self.stucked = true
                          
                            // try {
                            //     
                            // } catch(e) {
                            //     console.log(e)
                            // }

                            
                        }
                    }
                } else {
                    lastDecodedFrames = decodedFrames;
                    stuckTime = 0;
                    console.log('record last DecodedFrames')
                }
            }, 2000);
        },
        initPlayer() {
            const self = this;
            const currbve = document.querySelector('div#' + self.bvid);

            self.mainVideo = currbve.querySelector('video#main');

            self.stucked = false

            self.flvPlayer = createPlayer({
                type: self.mimeType,
                lazyLoad: true,
                lazyLoadRecoverDuration: 30,
                lazyLoadMaxDuration: 3 * 60,
                isLive: true,
                enableWorker: true,
                enableStashBuffer: true,
                stashInitialSize: 128,
            });
            self.flvPlayer.attachMediaElement(self.mainVideo);

            self.flvPlayer.on('error', (e) => {
                console.log('flv err', e)
                // destroy
                self.flvPlayer.pause();
                self.flvPlayer.unload();
                self.flvPlayer.detachMediaElement();
                self.flvPlayer.destroy();
                self.flvPlayer = null;

                // 进行重建的逻辑，这里不再展开
                //this.init();
            });

            // 网页重新激活后，更新视频
            window.onfocus = () => {
                console.log(`${self.mode}>>====onfocus`)
                // let end = flvPlayer.buffered.end(0) - 1;
                // flvPlayer.currentTime = end;
                let end = null;
                try {
                    end = self.flvPlayer.buffered.end(0) - 1;
                } catch (e) {
                    console.log(`${self.mode}>>bad end2`)
                }
                if (end != null) {
                    self.flvPlayer.currentTime = end;
                }

            };

            self.mainVideo.addEventListener('canplay', function () {
                console.log(`${self.mode}>>====canplay`)
                self.mainVideo.play();
            });

            self.mainVideo.addEventListener("play", () => {
                let end = null;
                try {
                    end = self.flvPlayer.buffered.end(0) - 1;
                } catch (e) {
                    console.log(`${self.mode}>>bad end`)
                }
                if (end != null) {
                    self.flvPlayer.currentTime = end;
                }
            });

            self.mainVideo.addEventListener("progress", () => {

                if (self.flvPlayer.buffered.length == 0) return

                console.log(`${self.mode}>>====progress`)


                let end = self.flvPlayer.buffered.end(0); //获取当前buffered值(缓冲区末尾)
                let delta = end - self.flvPlayer.currentTime; //获取buffered与当前播放位置的差值

             
                console.log(`${self.mode}>>====delta`, delta, end)

                // 延迟过大，通过跳帧的方式更新视频
                if (delta > 10 || delta < 0) {
                    self.flvPlayer.currentTime = self.flvPlayer.buffered.end(0) - 1;
                    console.log(`${self.mode}>>====large latency=======`)
                    return;
                }

                // // 追帧
                // if (delta > 2) {
                //     self.mainVideo.playbackRate = 5;
                // } else if (delta <= 2 && delta > 1.5) {
                //     self.mainVideo.playbackRate = 1.5;
                // } else if (delta <= 1.5 && delta > 0.5) {
                //     self.mainVideo.playbackRate = 1.15;
                // } else {
                //     self.mainVideo.playbackRate = 1;
                // }
                // console.log(`${self.mode}>>====`, 'set playback rate', self.mainVideo.playbackRate)

            });

            console.log('init player done', self.mode, self.roomId, self.flvPlayer)
        },
        // =============================================================
        // server mode 
        // =============================================================
        //
        async openBroadcast() {
            console.log('openBroadcast ...')
            if (this.roomId == "") {
                alert('empty room id, please open broadcast room firstly!')
                return
            }
            const self = this;

            self.isBroadcast = true;

            self.status = "opening"

            self.initPlayer()

            self.handleStuck()

            self.stream = await getUserMediaStream({
                audio: { echoCancellation: { exact: false }, },
                video: { width: 600, height: 300, }
            })

            self.mainVideo.srcObject = self.stream

            console.log(self.stream)

            console.log(MediaSource.isTypeSupported(self.mimeType))

            self.mediaRecorder = new MediaRecorder(self.stream, {
                mimeType: self.mimeType,
                videoBitsPerSecond: 256000, // 256kb/s
                audioBitsPerSecond: 128000, // 128kb/s
            });

            console.log(self.mediaRecorder)

            self.mediaRecorder.onstop = (event) => { console.log('mediaRecorder stopped: ', event) };
            self.mediaRecorder.ondataavailable = self.handleDataAvailable;
            self.mediaRecorder.start(300);

            //
            self.status = "broadcasting"
        },
        closeBroadcast() {
            console.log('closeBroadcast ...')
            this.status = "closing"
            this.mediaRecorder.stop()
            this.mediaRecorder = null;
            this.count = 0;
            this.isBroadcast = false;
            this.mainVideo.srcObject = null
            this.status = "idle"
        },
        handleDataAvailable(event) {

            if (event.data && event.data.size > 0 && this.mediaRecorder != null) {
                this.count += 1;

                console.log('handleDataAvailable',
                    this.count, event.data.size / 1000, this.mediaRecorder.videoBitsPerSecond, event.data)

                const self = this;
                event.data.arrayBuffer().then((ab) => {
                    self.ws.send(ab)
                });

                // event.data.arrayBuffer().then((ab)=>{ //IPC
                //     window.main.broadcastVideo({ 
                //         id: self.roomId, 
                //         seq: self.count,
                //         type: event.data.type,
                //         data: ab, 
                //         hash: sha256(ab).toString(),
                //         })
                // })
            }

        },
        // =============================================================
        // client mode 
        // =============================================================
        joinBroadcast() {

            if (this.roomId == "") {
                alert('empty room id, please input it!')
                this.isJoinRoom = false
                return
            }

            this.mediaSource = new MediaSource();
            this.mediaSource.addEventListener('sourceopen', this.sourceOpen);

            console.log(this.mediaSource)

            this.initPlayer()

            this.handleStuck()


            this.mainVideo.src = null;
            this.mainVideo.srcObject = null;

            this.mainVideo.src = URL.createObjectURL(this.mediaSource);

            this.flvPlayer.play()

            this.isJoinRoom = true
        },
        leaveBroadcast() {
            this.stopWSClient()
            this.flvPlayer.destroy()
            this.flvPlayer = null
            this.mediaSource = null
            this.sourceBuffer = null
            this.isJoinRoom = false
        },
        async handleDataPushed() {
            const self = this;
            //
            if (self.isJoinRoom && self.datalist.length>5 && self.sourceBuffer!=null && !self.sourceBuffer.updating) {

                console.log('start to append buffer', self.mediaSource.readyState)

                const superBuffer = new Blob(self.datalist, { type: self.mimeType });
                self.datalist = []

                try {
                    new Response(superBuffer).arrayBuffer().then(arraybuffer => {
                        self.sourceBuffer.appendBuffer(arraybuffer);                        
                    });
                } catch (e) {
                    console.log(e)
                }
            } else {
                //self.datalist = []
            }
        },
        sourceOpen() {
            var self = this;
            //
            self.sourceBuffer = self.mediaSource.addSourceBuffer(self.mimeType);
            self.sourceBuffer.mode = "sequence"
            console.log(self.sourceBuffer)
            //

            self.sourceBuffer.addEventListener('updatestart', function (e) {
                console.log('updatestart: ',
                    self.mediaSource.readyState, 
                    self.sourceBuffer.appendWindowStart, 
                    self.sourceBuffer.appendWindowEnd,
                    );
            });

            self.sourceBuffer.addEventListener('update', function (e) {
                console.log('update: ', self.mediaSource.readyState);

                if(self.stucked) {
                    //self.mediaSource.duration = 15
                    //self.sourceBuffer.abort()
                }
            });

            // self.sourceBuffer.addEventListener('update', function () { // NOTE: Have tried 'updateend'
            //     console.log('available to append buffer ' + self.mediaSource.readyState)
            // });

            self.sourceBuffer.addEventListener('updateend', function (e) {
                console.log('updateend: ',
                    self.mediaSource.readyState, 
                    self.sourceBuffer.timestampOffset, 
                    self.sourceBuffer.buffered,
                    self.sourceBuffer.appendWindowStart, 
                    self.sourceBuffer.appendWindowEnd,
                    );
                var tr = self.sourceBuffer.buffered;

                for(var n=0; n<tr.length; n++) {
                    console.log(n, '==>', tr.start(n), tr.end(n))
                }

                if(tr.length == 2) {
                    console.log('================= remove first bad time range')
                    self.sourceBuffer.remove(tr.start(0), tr.end(0))
                }

              

               
            });

            self.sourceBuffer.addEventListener('error', function (e) {
                console.log('error: ' + self.mediaSource.readyState);
                // self.mediaSource = new MediaSource();
                // self.mediaSource.addEventListener('sourceopen', this.sourceOpen)
               
            });

            self.sourceBuffer.addEventListener('abort', function (e) {
                console.log('abort: ' + self.mediaSource.readyState);
            });

        
        },
    },
    //
    data() {
        return {
            mimeType: "video/webm;codecs=vp9,opus",
            bvid: "",
            mode: "",
            btcss: "visible",
            status: "idle",
            isBroadcast: false,
            count: 0,
            roomId: "",
            mainVideo: null,
            flvPlayer: null,
            stream: null,
            mediaRecorder: null,
            mediaSource: null,
            sourceBuffer: null,
            ws: null,
            wssuri: "",
            datalist: [],
            isJoinRoom: false,
        }
    },
    mounted() {
        console.log('on mounted', this.uid)
        this.setId(`bv_${this.uid}`)
    },
}
</script>

<!-- Add "scoped" attribute to limit CSS to this component only -->
<style scoped>
.dash {
    border: 1px #ccc dashed;
}

.autoshow {
    visibility: v-bind(btcss);
}
</style>
