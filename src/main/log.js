//
var log4js = require("log4js");

//
// stdout 被下游关闭（例如把 Electron 的输出接进一个会提前结束的管道）时，
// log4js 的 stdout appender 写 socket 会抛 EPIPE。
// 没有 'error' 监听的话，这个 error 会变成主进程未捕获异常，
// Electron 直接弹「A JavaScript error occurred in the main process」。
// 这里显式吞掉 EPIPE，其余错误照常抛出。
//
process.stdout.on("error", (err) => {
    if (err && err.code === "EPIPE") return;
    // eslint-disable-next-line no-console
    console.error("stdout error:", err);
});

//
// 可选：把日志同时写到文件（HECATE_LOG_FILE=<绝对路径>）。
// 用途：远端机器上用 open/launchctl 启动 GUI 应用时 stdout 拿不到，
// 只能靠文件回看日志（例如 mac13 上的播放进度）。
//
const LOG_FILE = process.env.HECATE_LOG_FILE || '';
if (LOG_FILE) {
    try {
        log4js.configure({
            appenders: {
                out: { type: 'stdout' },
                file: { type: 'file', filename: LOG_FILE, maxLogSize: 10 * 1024 * 1024, backups: 1 }
            },
            categories: { default: { appenders: ['out', 'file'], level: 'debug' } }
        });
    } catch (err) {
        // eslint-disable-next-line no-console
        console.error('configure log file failed:', err);
    }
}

var logger = log4js.getLogger();
logger.level = "debug";

function setLoggerLevel(level) {
    logger.level = level
}

module.exports.logger = logger;
module.exports.setLoggerLevel = setLoggerLevel;
