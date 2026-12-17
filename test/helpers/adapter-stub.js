'use strict';
/** Minimal stand-in for @iobroker/adapter-core, enough to run main.js in tests. */
const { EventEmitter } = require('node:events');

class Adapter extends EventEmitter {
    constructor(options = {}) {
        super();
        this.namespace = `${options.name}.0`;
        this.config = { ...(options.config || {}) };
        this.objects = new Map();
        this.states = new Map();
        this.foreign = new Map();
        this.files = new Map();
        this.subscribed = [];
        this.logs = [];
        const mk = level => msg => this.logs.push({ level, msg: String(msg) });
        this.log = { debug: mk('debug'), info: mk('info'), warn: mk('warn'), error: mk('error') };
    }
    async extendObjectAsync(id, obj) {
        this.objects.set(id, { ...(this.objects.get(id) || {}), ...obj });
    }
    async setForeignObjectNotExistsAsync(id, obj) {
        if (!this.foreign.has(id)) this.foreign.set(id, obj);
    }
    async extendForeignObjectAsync(id, obj) {
        this.foreign.set(id, { ...(this.foreign.get(id) || {}), ...obj });
    }
    async setState(id, val, ack) {
        this.states.set(id, { val, ack: !!ack });
    }
    async setStateChanged(id, val, ack) {
        const cur = this.states.get(id);
        if (!cur || cur.val !== val) this.states.set(id, { val, ack: !!ack });
    }
    async getStateAsync(id) {
        return this.states.get(id) ?? null;
    }
    async subscribeStatesAsync(pattern) {
        this.subscribed.push(pattern);
    }
    async writeFileAsync(ns, name, data) {
        this.files.set(`${ns}/${name}`, data);
    }
    val(id) {
        return this.states.get(id)?.val;
    }
    errors() {
        return this.logs.filter(l => l.level === 'error').map(l => l.msg);
    }
    /** Simulates a user/vis write to a state. */
    async userWrite(id, val) {
        this.emit('stateChange', `${this.namespace}.${id}`, { val, ack: false });
    }
    async unload() {
        await new Promise(r => this.emit('unload', r));
    }
}
module.exports = { Adapter };
