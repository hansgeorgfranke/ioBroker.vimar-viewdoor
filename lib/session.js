'use strict';
/**
 * Direct-IP QUII session over TCP (port 34567), no cloud.
 * Port of quii_helper.protocols.tcp.live.session.LanTcpSession (MIT).
 *
 * Emits:
 *   'message' ({ header, payload, isMedia })  for every decoded message
 *   'close'   (error | null)                  exactly once
 */
const { EventEmitter } = require('node:events');
const net = require('node:net');
const quii = require('./quii');

const SETUP_STATUS_OK = 0;

class QuiiSession extends EventEmitter {
    /**
     * @param {object} o
     * @param {string} o.host
     * @param {string} o.password raw numeric device password
     * @param {string} o.key 32 byte stream key
     * @param {number} o.channel
     * @param {number} o.stream 1 or 2
     * @param {number} [o.port]
     * @param {number} [o.connectTimeoutMs]
     * @param {number} [o.keepaliveMs] 0 disables
     * @param {number} [o.dataTimeoutMs] close when nothing is received for this long, 0 disables
     */
    constructor(o) {
        super();
        this.host = o.host;
        this.port = o.port || 34567;
        this.password = o.password;
        this.channel = o.channel;
        this.stream = o.stream;
        this.keyString = o.key;
        this.key = Buffer.from(o.key, 'utf8');
        if (this.key.length !== 32) {
            throw new Error('STREAM_KEY must contain exactly 32 UTF-8 bytes');
        }
        this.connectTimeoutMs = o.connectTimeoutMs ?? 15000;
        this.keepaliveMs = o.keepaliveMs ?? 10000;
        this.dataTimeoutMs = o.dataTimeoutMs ?? 20000;

        this.socket = null;
        this.closed = false;
        this.opened = false;
        this.playAccepted = false;
        this._state = 'idle';
        this._buf = Buffer.alloc(0);
        this._pending = null;
        this._lastKeepalive = 0;
        this._lastData = 0;
        this._timer = null;
        this._openCb = null;
    }

    /** Connect, run setup and send the play request. Resolves when play was sent. */
    open() {
        return new Promise((resolve, reject) => {
            if (this.closed || this._state !== 'idle') {
                reject(new Error('session cannot be opened'));
                return;
            }
            this._openCb = { resolve, reject };
            const socket = net.createConnection({ host: this.host, port: this.port });
            this.socket = socket;
            socket.setNoDelay(true);
            socket.setTimeout(this.connectTimeoutMs, () => this._fail(new Error('LAN TCP connect/setup timeout')));
            socket.on('connect', () => {
                this._state = 'setup';
                this._lastData = Date.now();
                socket.write(quii.buildSetupPacket());
            });
            socket.on('data', chunk => this._onData(chunk));
            socket.on('error', err => this._fail(err));
            socket.on('close', () => this._fail(null));
        });
    }

    _onData(chunk) {
        this._lastData = Date.now();
        this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
        try {
            this._process();
        } catch (err) {
            this._fail(err);
        }
    }

    _take(n) {
        const out = this._buf.subarray(0, n);
        this._buf = this._buf.subarray(n);
        return out;
    }

    _process() {
        while (!this.closed) {
            if (this._state === 'setup') {
                if (this._buf.length < quii.HEADER_LEN) {
                    return;
                }
                this._handleSetup(Buffer.from(this._take(quii.HEADER_LEN)));
                continue;
            }
            if (this._state !== 'stream') {
                return;
            }
            if (this._pending === null) {
                if (this._buf.length < quii.HEADER_LEN) {
                    return;
                }
                const header = quii.decodeHeader(Buffer.from(this._take(quii.HEADER_LEN)), this.key);
                quii.validateHeader(header);
                this._pending = header;
            }
            const header = this._pending;
            if (this._buf.length < header.readSize) {
                return;
            }
            const raw = Buffer.from(this._take(header.readSize));
            const payload = quii.decodePayload(header, raw, this.key);
            this._pending = null;
            if (!header.isMedia) {
                const { playAccepted } = quii.checkCommand(header, payload);
                if (playAccepted !== null) {
                    this.playAccepted = playAccepted;
                }
            }
            this.emit('message', { header, payload, isMedia: header.isMedia });
        }
    }

    _handleSetup(response) {
        const status = response[9];
        const cryptoMode = response[10];
        if (response[0] !== 0xa9 || status !== SETUP_STATUS_OK) {
            throw new Error('LAN TCP setup was rejected');
        }
        if (cryptoMode !== quii.CRYPTO_AES256 || response[11] !== 1) {
            throw new Error('unsupported LAN TCP crypto/SHA profile; AES-256/SHA256 required');
        }
        this.socket.write(
            quii.buildLiveOpenPacket({
                password: this.password,
                channel: this.channel,
                stream: this.stream,
                key: this.key,
            }),
        );
        this._state = 'stream';
        this.opened = true;
        this._lastKeepalive = Date.now();
        this.socket.setTimeout(0);
        this._timer = setInterval(() => this._tick(), 1000);
        if (this._openCb) {
            this._openCb.resolve(this);
            this._openCb = null;
        }
    }

    _tick() {
        const now = Date.now();
        if (this.dataTimeoutMs > 0 && now - this._lastData > this.dataTimeoutMs) {
            this._fail(new Error('no data received from the monitor'));
            return;
        }
        if (this.keepaliveMs > 0 && this.playAccepted && now - this._lastKeepalive >= this.keepaliveMs) {
            this._lastKeepalive = now;
            try {
                this.socket.write(quii.buildKeepalivePacket(this.key));
            } catch (err) {
                this._fail(err);
            }
        }
    }

    _fail(err) {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.opened = false;
        this.playAccepted = false;
        this._state = 'closed';
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        if (this.socket) {
            this.socket.removeAllListeners('data');
            this.socket.destroy();
            this.socket = null;
        }
        if (this._openCb) {
            this._openCb.reject(err || new Error('LAN TCP connection closed during startup'));
            this._openCb = null;
        }
        this.emit('close', err || null);
    }

    /** Close the session; safe to call repeatedly. */
    close() {
        this._fail(null);
    }
}

module.exports = { QuiiSession };
