
const { defineConfig } = require('@vue/cli-service')

module.exports = defineConfig({
  //
  transpileDependencies: true,
  
  //
  pluginOptions: {
    
    electronBuilder: {
      //
      mainProcessFile: 'src/main/index.js',
      rendererProcessFile: 'src/renderer/renderer.js',
      //
      builderOptions: {
        appId: 'hecate.app',
        beforePack: "./before-pack-hook.js",
      },
    },
  }

  //
})
