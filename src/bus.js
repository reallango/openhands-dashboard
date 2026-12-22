// The one event emitter that wakes /api/wait listeners. It has its own module so the checkpoint code can emit
// 'change' without importing the poller (which imports the checkpoint code).
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(1000);
