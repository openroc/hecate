
'use strict'

const { Decoder, Encoder } = require('ts-ebml')

const fs = require('fs');



const decoder = new Decoder();
const encoder = new Encoder();


var src = "./new.webm";


function read(url, cb) {
    fs.readFile(url, (err, data) => {
        if (err) throw err;
        const datalist = decoder.decode(data);
        cb(datalist)
    });
}

let firstTimestampWritten = false
let total = 0
let count = 0
let bitrate = 330000

let Timestamp = null 
let Cluster = null

function write(d) {
    let rc = encoder.encode([d])
    if(rc.byteLength>0) fs.writeFileSync(dst, Buffer.from( new Uint8Array(rc) ), {flag:'a+'});
}

read(src, (datalist)=>{
    console.log('data list size:', datalist.length);

    for (var d of datalist) {  
        
        var flag = ""
        if(d.isEnd == false) {
            flag = '(start)'
        } else if(d.isEnd == true) {
            flag = '(end)'
        }
        var tab = ''
        for (var n = 0; n < d.level; n++) tab += '---'
        if (d.name != 'SimpleBlock') {
            console.log(tab, d.name, flag, d.type, d.value || "")
        }

    }

})

// EBML (start) 
// --- EBMLVersion  1
// --- EBMLReadVersion  1
// --- EBMLMaxIDLength  4
// --- EBMLMaxSizeLength  8
// --- DocType  webm
// --- DocTypeVersion  4
// --- DocTypeReadVersion  2
//  EBML (end)
//  Segment (start)
// --- Info (start)
// ------ TimestampScale  1000000
// ------ MuxingApp  Chrome
// ------ WritingApp  Chrome
// --- Info (end)
// --- Tracks (start)
// ------ TrackEntry (start)
// --------- TrackNumber  1
// --------- TrackUID  45475988454135490
// --------- TrackType  2
// --------- CodecID  A_OPUS
// --------- CodecPrivate  <Buffer 4f 70 75 73 48 65 61 64 01 01 00 00 80 bb 00 00 00 00 00>
// --------- Audio (start)
// ------------ SamplingFrequency  48000
// ------------ Channels  1
// ------------ BitDepth  32
// --------- Audio (end)
// ------ TrackEntry (end)
// ------ TrackEntry (start)
// --------- TrackNumber  2
// --------- TrackUID  62920794505173340
// --------- TrackType  1
// --------- MaxBlockAdditionID  1
// --------- CodecID  V_VP9
// --------- Video (start)
// ------------ PixelWidth  640
// ------------ PixelHeight  320
// ------------ AlphaMode  1
// --------- Video (end)
// ------ TrackEntry (end)
// --- Tracks (end)
// --- Cluster (start)
// ------ Timestamp
// ------ SimpleBlock 

