'use strict';
/**
 * One live camera connection: QUII session + H.264 assembly + call observer.
 *
 * Emits:
 *   'accessUnit' (Buffer, frameInfo)   Annex-B H.264 access unit
 *   'callCandidate' ({ channel })      EXPERIMENTAL, unverified, see below
 *   'close' (error | null)
 */
const { EventEmitter } = require('node:events');
const { QuiiSession } = require('./session');
const { H264LiveAssembler } = require('./cframe');

const CALL_COMMAND = 23;

/**
 * Android QvPlayerCore dispatches transparent command 23 to
 * onOtherDoorBellCall(channel, name). This is NOT proven to be the initial ring.
 * The device supplied name is deliberately not read.
 *
 * @param {{packetType:number, raw:Buffer, rawSize:number}} header
 * @param {Buffer} payload
 * @param {boolean} isMedia
 * @returns {{channel:number}|null}
 */
function parseCallCandidate(header, payload, isMedia) {
    if (isMedia || header.packetType !== 254 || header.raw.length !== 32 || header.raw[13] !== CALL_COMMAND) {
        return null;
    }
    const size = header.rawSize;
    if (!(size >= 1 && size <= 256) || payload.length < size) {
        return null;
    }
    return { channel: payload[0] };
}

class CameraStream extends EventEmitter {
    /**
     * @param {ConstructorParameters<typeof QuiiSession>[0]} sessionOptions
     */
    constructor(sessionOptions) {
        super();
        this.session = new QuiiSession(sessionOptions);
        this.assembler = new H264LiveAssembler((au, frame) => this.emit('accessUnit', au, frame), true);
        this.session.on('message', msg => this._onMessage(msg));
        this.session.on('close', err => this.emit('close', err));
    }

    async open() {
        await this.session.open();
        return this;
    }

    close() {
        this.session.close();
    }

    get closed() {
        return this.session.closed;
    }

    _onMessage({ header, payload, isMedia }) {
        if (isMedia) {
            this.assembler.feedMedia(payload);
            return;
        }
        const candidate = parseCallCandidate(header, payload, isMedia);
        if (candidate) {
            this.emit('callCandidate', candidate);
        }
    }
}

module.exports = { CameraStream, parseCallCandidate };
