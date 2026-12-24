
function _getSupportedMimeTypes() {
    //
    const _codecTypes = [
        //
        "video/webm",
        "video/webm;codecs=vp8",
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8.0",
        "video/webm;codecs=vp9.0",
        "video/webm;codecs=h264",
        "video/webm;codecs=avc1",
        "video/webm;codecs=vp8,opus",
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,vp9,opus",
        "video/webm;codecs=h264,opus",
        "video/webm;codecs=h264,vp9,opus",
        "video/x-matroska;codecs=avc1",
        //
        "audio/webm",
        "audio/webm;codecs=opus",
    ];
    //
    return _codecTypes.filter(mimeType => {
        return MediaRecorder.isTypeSupported(mimeType);
    });
}


/**
 *  get media devices by given type
 * 
 * @param  {string} type videoinput, audioinput, audiooutput
 */
async function _getMediaDevicesByType(type) {
    //
    var rc = []
    //
    if (!navigator.mediaDevices?.enumerateDevices) {
        console.err("enumerateDevices() not supported.");
        return rc;
    }

    const devs = await navigator.mediaDevices.enumerateDevices();

    if (type == 'all') {
        rc = devs
    } else {
        for (var dev of devs) {
            if (dev.kind == type) rc.push(dev)
        }
    }

    return rc
}

/**
 *  get user media stream
 * 
 * @param  {} constraints
 */
async function _getUserMediaStream(constraints) {
    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
        stream = null
        console.error('getUserMedia error:', e);
    }
    return stream;
}

export {
    _getSupportedMimeTypes as getSupportedMimeTypes,
    _getMediaDevicesByType as getMediaDevicesByType,
    _getUserMediaStream as getUserMediaStream,
};