
import { globalShortcut } from 'electron';

import { logger } from './log'; 

/**
 * register global hotkey
 * 
 * @param  {string} key
 * @param  {function} cb
 */
function _addShortKeys(key, cb) {
    const ret = globalShortcut.register(key, () => { cb(key); })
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



export { 
    _addShortKeys as addShortKeys,
    _Test as Test,
 };


