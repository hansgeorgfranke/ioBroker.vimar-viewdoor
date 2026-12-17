'use strict';
/**
 * Minimal RTSP server publishing one H.264 stream (RTP over TCP interleaved or UDP).
 * Port of quii_helper.streaming.rtsp (MIT).
 *
 * There is NO authentication: bind to 127.0.0.1 unless you know what you are doing.
 *
 * Emits:
 *   'clients' (count)   when the number of connected RTSP clients changed
 *   'activity'          when a client sent DESCRIBE / SETUP / PLAY
 */
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const rtp = require('./rtp');

const MAX_RTSP_CLIENTS = 32;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;
const PUBLIC_METHODS = 'OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN';

/** @param {string} text */
function parseRequest(text) {
    const lines = text.split('\r\n').filter(l => l);
    if (!lines.length) {
        return null;
    }
    const parts = lines[0].split(/\s+/);
    if (parts.length !== 3 || parts[2] !== 'RTSP/1.0') {
        return null;
    }
    const headers = {};
    for (const line of lines.slice(1)) {
        const idx = line.indexOf(':');
        if (idx < 0) {
            return null;
        }
        const name = line.slice(0, idx).trim().toLowerCase();
        if (!name || name in headers) {
            return null;
        }
        headers[name] = line.slice(idx + 1).trim();
    }
    const cseq = headers.cseq ?? '0';
    if (!/^\d{1,20}$/.test(cseq)) {
        return null;
    }
    return { method: parts[0], uri: parts[1], version: parts[2], cseq, headers };
}

/** Frames bounded RTSP requests and skips interleaved RTP/RTCP frames. */
class RtspRequestBuffer {
    constructor() {
        this.pending = Buffer.alloc(0);
    }

    /** @param {Buffer} chunk @returns {string[]} */
    feed(chunk) {
        this.pending = Buffer.concat([this.pending, chunk]);
        const requests = [];
        while (this.pending.length) {
            if (this.pending[0] === 0x24) {
                if (this.pending.length < 4) {
                    break;
                }
                const size = 4 + this.pending.readUInt16BE(2);
                if (this.pending.length < size) {
                    break;
                }
                this.pending = this.pending.subarray(size);
                continue;
            }
            const end = this.pending.indexOf('\r\n\r\n');
            if (end < 0) {
                if (this.pending.length > MAX_HEADER_BYTES) {
                    throw new Error('RTSP header too large');
                }
                break;
            }
            if (end + 4 > MAX_HEADER_BYTES) {
                throw new Error('RTSP header too large');
            }
            const text = this.pending.subarray(0, end).toString('latin1');
            const request = parseRequest(text);
            if (!request) {
                throw new Error('Malformed RTSP request');
            }
            const length = request.headers['content-length'] ?? '0';
            if (!/^\d{1,10}$/.test(length)) {
                throw new Error('Invalid RTSP Content-Length');
            }
            const bodySize = Number(length);
            if (bodySize > MAX_BODY_BYTES) {
                throw new Error('RTSP body too large');
            }
            const size = end + 4 + bodySize;
            if (this.pending.length < size) {
                break;
            }
            requests.push(text);
            this.pending = this.pending.subarray(size);
        }
        return requests;
    }
}

/** @param {string} transport */
function interleavedChannel(transport) {
    const idx = transport.toLowerCase().indexOf('interleaved=');
    if (idx < 0) {
        return 0;
    }
    const value = transport.slice(idx + 'interleaved='.length).split(';')[0];
    const parts = value.split('-');
    const first = Number(parts[0]);
    const second = parts.length === 2 ? Number(parts[1]) : first + 1;
    if (!Number.isInteger(first) || !Number.isInteger(second)) {
        return null;
    }
    return first >= 0 && first < 255 && second === first + 1 ? first : null;
}

/** @param {string} transport */
function clientPorts(transport) {
    const idx = transport.toLowerCase().indexOf('client_port=');
    if (idx < 0) {
        return null;
    }
    const parts = transport.slice(idx + 'client_port='.length).split(';')[0].split('-');
    if (parts.length !== 2) {
        return null;
    }
    const ports = parts.map(Number);
    return ports.every(p => Number.isInteger(p) && p > 0 && p <= 65535) ? ports : null;
}

class RtspClient {
    /**
     * @param {RtspH264Server} server
     * @param {net.Socket} socket
     */
    constructor(server, socket) {
        this.server = server;
        this.socket = socket;
        this.playing = false;
        this.transport = 'tcp';
        this.channel = 0;
        this.udpTarget = null;
        this.udpRtp = null;
        this.udpRtcp = null;
        this.closed = false;
        this._buffer = new RtspRequestBuffer();
        this._pendingSince = null;

        socket.setNoDelay(true);
        socket.on('data', chunk => this._onData(chunk));
        socket.on('error', () => this.server._removeClient(this));
        socket.on('close', () => this.server._removeClient(this));
        this._timer = setInterval(() => {
            if (this._pendingSince !== null && Date.now() - this._pendingSince >= REQUEST_TIMEOUT_MS) {
                this.server._removeClient(this);
            }
        }, 1000);
    }

    _onData(chunk) {
        try {
            const requests = this._buffer.feed(chunk);
            for (const text of requests) {
                if (this.closed) {
                    return;
                }
                this._handle(text);
            }
        } catch {
            this._respond(400, 'Bad Request', '0');
            this.server._removeClient(this);
            return;
        }
        this._pendingSince = this._buffer.pending.length ? (this._pendingSince ?? Date.now()) : null;
    }

    _handle(text) {
        const req = parseRequest(text);
        if (!req) {
            this._respond(400, 'Bad Request', '0');
            return;
        }
        switch (req.method.toUpperCase()) {
            case 'OPTIONS':
                this._respond(200, 'OK', req.cseq, { Public: PUBLIC_METHODS });
                return;
            case 'DESCRIBE':
                this.server.emit('activity');
                this._respond(200, 'OK', req.cseq, { 'Content-Type': 'application/sdp' }, this.server.sdp());
                return;
            case 'SETUP':
                this.server.emit('activity');
                this._setup(req);
                return;
            case 'PLAY':
                this.playing = true;
                this._respond(200, 'OK', req.cseq, {
                    Session: this.server.sessionId,
                    'RTP-Info': `url=${this.server.url}/trackID=0;seq=${this.server.sequenceNumber & 0xffff};rtptime=${this.server.rtpTimestamp()}`,
                });
                this.server.emit('activity');
                return;
            case 'PAUSE':
                this.playing = false;
                this._respond(200, 'OK', req.cseq, { Session: this.server.sessionId });
                return;
            case 'TEARDOWN':
                this._respond(200, 'OK', req.cseq, { Session: this.server.sessionId });
                this.playing = false;
                this.socket.end();
                setTimeout(() => this.server._removeClient(this), 500).unref();
                return;
            default:
                this._respond(405, 'Method Not Allowed', req.cseq);
        }
    }

    _setup(req) {
        const transport = req.headers.transport ?? '';
        const upper = transport.toUpperCase();
        if (upper.includes('RTP/AVP/TCP')) {
            const channel = interleavedChannel(transport);
            if (channel === null) {
                this._respond(461, 'Unsupported Transport', req.cseq);
                return;
            }
            this._closeUdp();
            this.transport = 'tcp';
            this.channel = channel;
            this._respond(200, 'OK', req.cseq, {
                Transport: `RTP/AVP/TCP;unicast;interleaved=${channel}-${channel + 1}`,
                Session: this.server.sessionId,
            });
            return;
        }
        if (upper.includes('RTP/AVP')) {
            const ports = clientPorts(transport);
            const address = (this.socket.remoteAddress || '').replace(/^::ffff:/, '');
            if (!ports || !net.isIPv4(address)) {
                this._respond(461, 'Unsupported Transport', req.cseq);
                return;
            }
            this._closeUdp();
            this.transport = 'udp';
            const rtpSock = dgram.createSocket('udp4');
            const rtcpSock = dgram.createSocket('udp4');
            const bindHost = this.server.host === '0.0.0.0' || this.server.host === '::' ? undefined : this.server.host;
            let bound = 0;
            const fail = () => {
                rtpSock.close();
                rtcpSock.close();
                this._respond(461, 'Unsupported Transport', req.cseq);
            };
            const done = () => {
                if (++bound < 2) {
                    return;
                }
                if (this.closed) {
                    rtpSock.close();
                    rtcpSock.close();
                    return;
                }
                this.udpRtp = rtpSock;
                this.udpRtcp = rtcpSock;
                this.udpTarget = { address, port: ports[0] };
                this._respond(200, 'OK', req.cseq, {
                    Transport:
                        `RTP/AVP;unicast;client_port=${ports[0]}-${ports[1]};` +
                        `server_port=${rtpSock.address().port}-${rtcpSock.address().port};` +
                        `ssrc=${this.server.ssrc.toString(16).toUpperCase().padStart(8, '0')}`,
                    Session: this.server.sessionId,
                });
            };
            for (const s of [rtpSock, rtcpSock]) {
                s.once('error', () => {
                    s.removeAllListeners();
                    fail();
                });
                s.bind(0, bindHost, done);
            }
            return;
        }
        this._respond(461, 'Unsupported Transport', req.cseq);
    }

    _closeUdp() {
        for (const s of [this.udpRtp, this.udpRtcp]) {
            if (s) {
                try {
                    s.close();
                } catch {
                    /* already closed */
                }
            }
        }
        this.udpRtp = null;
        this.udpRtcp = null;
        this.udpTarget = null;
    }

    /** @param {Buffer[]} packets @returns {boolean} false = drop this client */
    send(packets) {
        if (this.closed || !this.playing) {
            return !this.closed;
        }
        if (this.transport === 'udp') {
            if (!this.udpRtp || !this.udpTarget) {
                return false;
            }
            for (const packet of packets) {
                this.udpRtp.send(packet, this.udpTarget.port, this.udpTarget.address);
            }
            return true;
        }
        if (this.socket.writableLength > MAX_QUEUED_BYTES) {
            return false;
        }
        for (const packet of packets) {
            const frame = Buffer.allocUnsafe(4 + packet.length);
            frame[0] = 0x24;
            frame[1] = this.channel & 0xff;
            frame.writeUInt16BE(packet.length, 2);
            packet.copy(frame, 4);
            this.socket.write(frame);
        }
        return true;
    }

    _respond(code, reason, cseq, headers = {}, body = '') {
        if (this.closed || this.socket.destroyed) {
            return;
        }
        const all = { CSeq: cseq, Server: 'iobroker-vimar-viewdoor', ...headers };
        const bodyBytes = Buffer.from(body, 'utf8');
        if (body) {
            all['Content-Length'] = String(bodyBytes.length);
        }
        const head = [`RTSP/1.0 ${code} ${reason}`, ...Object.entries(all).map(([k, v]) => `${k}: ${v}`)];
        this.socket.write(Buffer.concat([Buffer.from(`${head.join('\r\n')}\r\n\r\n`, 'utf8'), bodyBytes]));
    }

    close() {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.playing = false;
        clearInterval(this._timer);
        this._closeUdp();
        this.socket.destroy();
    }
}

class RtspH264Server extends EventEmitter {
    /**
     * @param {object} o
     * @param {string} [o.host]
     * @param {number} [o.port] 0 = ephemeral
     * @param {string} [o.path]
     * @param {string} [o.advertisedHost]
     */
    constructor({ host = '127.0.0.1', port = 8554, path = '/live', advertisedHost = '' } = {}) {
        super();
        this.host = host;
        this.port = port;
        this.path = path ? (path.startsWith('/') ? path : `/${path}`) : '/live';
        this.advertisedHost = advertisedHost;
        this.payloadType = rtp.DEFAULT_PAYLOAD_TYPE;
        this.maxPayloadSize = rtp.DEFAULT_MAX_PAYLOAD;
        this.ssrc = crypto.randomBytes(4).readUInt32BE(0);
        this.sessionId = crypto.randomBytes(8).toString('hex');
        this.sequenceNumber = crypto.randomBytes(2).readUInt16BE(0);
        this._server = null;
        this._clients = new Set();
        this._startedAt = 0n;
    }

    start() {
        return new Promise((resolve, reject) => {
            const server = net.createServer(socket => this._onConnection(socket));
            server.once('error', reject);
            server.listen(this.port, this.host, () => {
                server.removeListener('error', reject);
                server.on('error', () => {});
                this.port = server.address().port;
                this._server = server;
                this._startedAt = process.hrtime.bigint();
                resolve(this);
            });
        });
    }

    get connectHost() {
        if (this.advertisedHost) {
            return this.advertisedHost;
        }
        return ['', '0.0.0.0', '::'].includes(this.host) ? '127.0.0.1' : this.host;
    }

    get url() {
        return `rtsp://${this.connectHost}:${this.port}${this.path}`;
    }

    get clientCount() {
        return this._clients.size;
    }

    get playingCount() {
        let n = 0;
        for (const c of this._clients) {
            if (c.playing) {
                n++;
            }
        }
        return n;
    }

    sdp() {
        return [
            'v=0',
            `o=- 0 0 IN IP4 ${this.connectHost}`,
            's=QUII Camera',
            't=0 0',
            'a=control:*',
            `m=video 0 RTP/AVP ${this.payloadType}`,
            `a=rtpmap:${this.payloadType} H264/${rtp.CLOCK_RATE}`,
            `a=fmtp:${this.payloadType} packetization-mode=1`,
            'a=control:trackID=0',
            '',
        ].join('\r\n');
    }

    rtpTimestamp() {
        const elapsedNs = process.hrtime.bigint() - this._startedAt;
        return Number((elapsedNs * BigInt(rtp.CLOCK_RATE)) / 1000000000n) >>> 0;
    }

    /** @param {Buffer} accessUnit */
    publish(accessUnit) {
        if (!accessUnit || !accessUnit.length || !this._server || this.playingCount === 0) {
            return;
        }
        const result = rtp.packetizeAccessUnit(accessUnit, {
            sequenceNumber: this.sequenceNumber,
            timestamp: this.rtpTimestamp(),
            ssrc: this.ssrc,
            payloadType: this.payloadType,
            maxPayloadSize: this.maxPayloadSize,
        });
        this.sequenceNumber = result.nextSequenceNumber & 0xffff;
        if (!result.packets.length) {
            return;
        }
        for (const client of [...this._clients]) {
            if (!client.send(result.packets)) {
                this._removeClient(client);
            }
        }
    }

    _onConnection(socket) {
        if (this._clients.size >= MAX_RTSP_CLIENTS) {
            socket.destroy();
            return;
        }
        const client = new RtspClient(this, socket);
        this._clients.add(client);
        this.emit('clients', this._clients.size);
    }

    _removeClient(client) {
        if (this._clients.delete(client)) {
            client.close();
            this.emit('clients', this._clients.size);
        } else {
            client.close();
        }
    }

    close() {
        const server = this._server;
        this._server = null;
        for (const client of [...this._clients]) {
            client.close();
        }
        this._clients.clear();
        if (server) {
            server.close();
        }
        this.emit('clients', 0);
    }
}

module.exports = { RtspH264Server, RtspRequestBuffer, parseRequest, interleavedChannel, clientPorts };
