'use strict';
/**
 * In-process event bus.
 *
 * 'inbound' fires whenever anything a live dashboard shows may have changed:
 * a call arrived, moved to another step, ended. Listeners must be cheap or
 * debounce: during a busy minute this fires many times a second.
 */
const { EventEmitter } = require('events');
const bus = new EventEmitter();
bus.setMaxListeners(50);
module.exports = bus;
