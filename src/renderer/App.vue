<template>

  <div class="container">
    <div class="row">
      <div class="input-group mb-3">
        <span class="input-group-text" id="hecate-room-id">hecate://</span>
        <input type="text" class="form-control" placeholder="" aria-label="roomid" aria-describedby="hecate-room-id"
          v-model="roomId" :disabled="isRoomOpend">
        <button type="button" class="btn btn-primary" @click="openRoom()" :disabled="isRoomOpend">开启直播间</button>
        <button type="button" class="btn btn-primary" @click="closeRoom()" :disabled="!isRoomOpend">关闭直播间</button>
      </div>
    </div>
    <div class="row">
      <BroadcastVideo ref="bvServer" uid="server" />
    </div>
    <div class="row">
      <div style="height: 30px;"></div>
    </div>
    <div class="row">
      <div class="input-group mb-3">
        <span class="input-group-text" id="hecate-broom-id">hecate://</span>
        <input type="text" class="form-control" placeholder="" aria-label="broomid" aria-describedby="hecate-broom-id"
          v-model="broadcastRoomId" :disabled="isRoomJoined">
        <button type="button" class="btn btn-primary" @click="joinRoom()" :disabled="isRoomJoined">加入直播间</button>
        <button type="button" class="btn btn-primary" @click="leaveRoom()" :disabled="!isRoomJoined">离开直播间</button>
      </div>
    </div>
    <div class="row">
      <BroadcastVideo ref="bvClient" uid="client" />
    </div>
  </div>
</template>

<script>

import sha256 from 'crypto-js/sha256';

import BroadcastVideo from './components/BroadcastVideo.vue';

window.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded @app.vue')
});

export default {
  name: 'App',
  components: {
    BroadcastVideo,
  },
  sockets: {
        connect: function () {
            console.log('socket connected')
        },
        customEmit: function (data) {
            console.log('this method was fired by the socket server. eg: io.emit("customEmit", data)')
        }
  },
  methods: {
    openRoom() {
      console.log('open room.....')
      const hashDigest = sha256(new Date().toLocaleTimeString());
      this.roomId = hashDigest.toString()
      this.$refs.bvServer.setRoomId(this.roomId)
      this.isRoomOpend = true;
    },
    closeRoom() {
      console.log('close room.....')
      this.roomId = "";
      this.$refs.bvServer.setRoomId(this.roomId)
      this.isRoomOpend = false;
    },
    joinRoom() {
      console.log('join room.....')
      if (this.broadcastRoomId == "") {
        alert(' please enter broadcast room id!')
        return
      }
      this.$refs.bvClient.setRoomId(this.broadcastRoomId)

      this.$refs.bvClient.joinBroadcast()

      this.isRoomJoined = true;
    },
    leaveRoom() {
      console.log('leave room.....')
      this.isRoomJoined = false;
    },
    broadcastData(data) {
      console.log(data)
      this.$emit('BROADCAST_DATA', data)
    },
    test(){
      console.log('===test')
    },
  },
  //
  data() {
    return {

      roomId: "",
      isRoomOpend: false,

      broadcastRoomId: "",
      isRoomJoined: false,

    }
  },
  mounted() {
    //
    this.$refs.bvServer.setServerMode()
    this.$refs.bvClient.setClientMode()
    //
    console.log('app mounted');
  },
}
</script>

<style>

#app {
  font-family: Avenir, Helvetica, Arial, sans-serif;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-align: center;
  color: #2c3e50;
  margin-top: 60px;
}

</style>
