
const path = require('path')
const fs = require("fs");

// const ffmpeg = require("ffmpeg.js");


// let stdout = "";
// let stderr = "";


// ffmpeg({
//   arguments: ["-i", fp],
//   print: function(data) { stdout += data + "\n"; },
//   printErr: function(data) { stderr += data + "\n"; },
//   onExit: function(code) {
//     console.log("Process exited with code " + code);
//     console.log('==== stdout')
//     console.log(stdout);
    
//     console.log('==== stderr')
//     console.log(stderr);
//   },
// });

// console.log('====', fp)


// const testData = new Uint8Array(fs.readFileSync("./sample.mp4"));
// console.log(testData.byteLength)
// // Encode test video to VP8.
// const result = ffmpeg({
//     MEMFS: [{name: "file", data: testData}],
//     arguments: ["-i", "file", ],
// });
// // // Write out.webm to disk.
// // const out = result.MEMFS[0];
// // fs.writeFileSync(out.name, Buffer(out.data));



// const fs = require('fs');
// const VideoLib = require('node-video-lib');

// fs.open('./sample.flv', 'r', function(err, fd) {
//     try {
//         let movie = VideoLib.MovieParser.parse(fd);
//         // Work with movie
//         console.log('Duration:', movie.relativeDuration());
//         console.log(movie)
//     } catch (ex) {
//         console.error('Error:', ex);
//     } finally {
//         fs.closeSync(fd);
//     }
// });


var ffmpeg = require('fluent-ffmpeg');


var command = ffmpeg('./sample.mpg');

command.ffprobe((err, data)=>{
    console.log(err, data)
})
