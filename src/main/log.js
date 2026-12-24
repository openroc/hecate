
//
var log4js = require("log4js");
var logger = log4js.getLogger();

//
logger.level = "debug";
function setLoggerLevel(level) {
    logger.level = level
}

//
module.exports.logger = logger;
module.exports.setLoggerLevel = setLoggerLevel;