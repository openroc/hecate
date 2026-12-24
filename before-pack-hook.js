
const JavaScriptObfuscator = require('javascript-obfuscator');
const fs = require('fs')
const path = require('path')

const options = {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 1,
    numbersToExpressions: true,
    simplify: true,
    stringArrayShuffle: true,
    splitStrings: true,
    stringArrayThreshold: 1,
    identifierNamesGenerator: "hexadecimal",
}

function buildFile(src, dst) {
    //
    console.log(`building... ${src} -> ${dst}`)
    //
    const ob = JavaScriptObfuscator.obfuscate(fs.readFileSync(src).toString(), options)
    //
    const fp = path.parse(dst)
    if (!fs.existsSync(fp.dir)) fs.mkdirSync(fp.dir)
    //
    fs.writeFileSync(dst, ob.getObfuscatedCode())
}

async function beforePack() {
    // obfuscate js files before packing
    buildFile('./public/preload.js', './dist_electron/bundled/preload.js')
}


exports.default = async function (context) {
    console.log('================== Hook @ before pack====================')
    await beforePack()
    console.log('================== Hook @ before pack====================')
}
