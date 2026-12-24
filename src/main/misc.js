'use strict'

const { globalShortcut } = require('electron')

const { logger } = require('./log')

/**
 * 注册全局快捷键
 *
 * @param {string} key
 * @param {function} cb
 */
function _addShortKeys(key, cb) {
  const ret = globalShortcut.register(key, () => {
    cb(key)
  })
  if (!ret) {
    logger.warn(`key: ${key} -> failed`)
  } else {
    logger.debug(`key: ${key} ->`, globalShortcut.isRegistered(key))
  }
}

class _Test {
  constructor() {
    this.datalist = []
  }

  push(data) {
    this.datalist.push(data)
  }

  get() {
    return this.datalist.pop()
  }
}

module.exports = {
  addShortKeys: _addShortKeys,
  Test: _Test,
}
