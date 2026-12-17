'use strict';
/**
 * A fake View Door monitor for tests: HTTPS status endpoint + QUII TCP server
 * that streams real H.264 (generated with ffmpeg) wrapped in CPacket frames.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const quii = require('../../lib/quii');

const KEY = '0123456789abcdefABCDEF0123456789';
const MAC = 'AA:BB:CC:00:11:22';

/** Generate a short Annex-B H.264 clip split into access units. */
function makeClip({ width = 320, height = 240, fps = 10, seconds = 3, gop = 10 } = {}) {
    const data = execFileSync(
        'ffmpeg',
        [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', `testsrc=size=${width}x${height}:rate=${fps}`,
            '-t', String(seconds),
            '-c:v', 'libx264', '-preset', 'ultrafast', '-g', String(gop), '-bf', '0',
            '-pix_fmt', 'yuv420p', '-x264-params', 'aud=1:repeat-headers=1',
            '-f', 'h264', 'pipe:1',
        ],
        { maxBuffer: 64 * 1024 * 1024 },
    );
    // split at access unit delimiters (NAL type 9)
    const starts = [];
    for (let i = 0; i + 4 < data.length; i++) {
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1 && (data[i + 4] & 0x1f) === 9) {
            starts.push(i);
        }
    }
    const units = starts.map((s, i) => data.subarray(s, starts[i + 1] ?? data.length));
    return { units, width, height, fps };
}

function hasIdr(au) {
    for (let i = 0; i + 4 < au.length; i++) {
        if (au[i] === 0 && au[i + 1] === 0 && (au[i + 2] === 1 || (au[i + 2] === 0 && au[i + 3] === 1))) {
            const nal = au[i + 2] === 1 ? au[i + 3] : au[i + 4];
            if ((nal & 0x1f) === 5) {
                return true;
            }
        }
    }
    return false;
}

function cpacket(tag, bitstream, { width, height, fps, stamp }) {
    const hdr = Buffer.alloc(20);
    hdr.set([0, 0, 1, tag], 0);
    hdr.writeUInt32LE(bitstream.length, 4);
    hdr.writeUInt32LE(stamp, 8);
    hdr[0x0e] = 1;
    hdr[0x0f] = Math.round(fps * 4);
    hdr.writeUInt16LE(width, 16);
    hdr.writeUInt16LE(height, 18);
    return Buffer.concat([hdr, bitstream]);
}

class FakeDevice {
    /**
     * @param {object} [o]
     * @param {string} [o.password]
     * @param {number} [o.mediaPrefix] size of the encrypted command prefix in media packets (0 or 16)
     */
    constructor({ password = '123456', mediaPrefix = 16 } = {}) {
        this.password = password;
        this.mediaPrefix = mediaPrefix;
        this.key = Buffer.from(KEY, 'utf8');
        this.clip = makeClip();
        this.cert = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'test-cert.pem'));
        this.certFingerprint = new crypto.X509Certificate(this.cert).fingerprint256.replace(/:/g, '').toLowerCase();
        this.httpsPort = 0;
        this.tcpPort = 0;
        this.statusRequests = 0;
        this.opens = [];
        this.keepalives = 0;
        this.sockets = new Set();
        this.statusMode = 'ok'; // ok | http401 | error-3 | nokey
    }

    async start() {
        this.https = https.createServer(
            { cert: this.cert, key: fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'test-key.pem')) },
            (req, res) => this._status(req, res),
        );
        await new Promise(r => this.https.listen(0, '127.0.0.1', r));
        this.httpsPort = this.https.address().port;
        this.tcp = net.createServer(socket => this._onTcp(socket));
        await new Promise(r => this.tcp.listen(0, '127.0.0.1', r));
        this.tcpPort = this.tcp.address().port;
        return this;
    }

    _status(req, res) {
        this.statusRequests++;
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const hash = crypto.createHash('sha256').update(this.password).digest('hex');
            this.lastStatusBody = body;
            if (req.method !== 'POST' || req.url !== '/tdkcgi' || !body.includes('<command>get.device.status</command>')) {
                res.writeHead(404).end();
                return;
            }
            if (this.statusMode === 'http401' || !body.includes(`<password>${hash}</password>`)) {
                res.writeHead(401).end();
                return;
            }
            const err = this.statusMode === 'error-3' ? '-3' : '0';
            const key = this.statusMode === 'nokey' ? '' : KEY;
            res.writeHead(200, { 'Content-Type': 'application/xml' });
            res.end(
                `<?xml version="1.0"?><envelope><body><error>${err}</error><content><info><mac>${MAC}</mac>` +
                    `<model>IDS9457AW</model><version>V100.TEST</version></info><key>${key}</key></content></body></envelope>`,
            );
        });
    }

    _enc(buf) {
        return quii.aesCbc(buf, this.key, false);
    }

    _commandPacket(type, { status = 0, accepted = 1, body = Buffer.alloc(0), flag13 = 0 } = {}) {
        const raw = Buffer.alloc(32);
        raw[0] = type;
        raw[13] = flag13;
        const total = body.length + 32;
        const padded = Math.ceil(total / 16) * 16;
        raw.writeUInt16LE(padded, 9);
        if (type === 0xfe) {
            raw.writeUInt16LE(body.length, 11);
        } else {
            raw[11] = status;
            raw[12] = accepted;
        }
        const sha = crypto.createHash('sha256').update(raw).update(type === 0xfe ? body : Buffer.alloc(0)).digest();
        const payload = Buffer.alloc(padded);
        body.copy(payload, 0);
        sha.copy(payload, type === 0xfe ? body.length : 0);
        return Buffer.concat([this._enc(raw), this._enc(payload)]);
    }

    _mediaPackets(au, info) {
        const tag = hasIdr(au) ? 0xe1 : 0xe0;
        const frame = cpacket(tag, au, info);
        const packets = [];
        const chunk = 1400;
        for (let off = 0; off < frame.length; off += chunk) {
            const media = frame.subarray(off, off + chunk);
            const prefix = this.mediaPrefix ? crypto.randomBytes(this.mediaPrefix) : Buffer.alloc(0);
            const raw = Buffer.alloc(32);
            raw[0] = 0xa0;
            raw.writeUInt16LE(prefix.length, 9);
            raw.writeUInt32LE(prefix.length + media.length, 11);
            raw[16] = prefix.length & 0xff;
            raw[17] = prefix.length >> 8;
            packets.push(Buffer.concat([this._enc(raw), prefix.length ? this._enc(prefix) : prefix, media]));
        }
        return packets;
    }

    _onTcp(socket) {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => {});
        let buf = Buffer.alloc(0);
        let state = 'setup';
        let pendingHeader = null;
        const take = n => {
            const out = buf.subarray(0, n);
            buf = buf.subarray(n);
            return out;
        };
        const process = () => {
            for (;;) {
                if (state === 'setup') {
                    if (buf.length < 32) return;
                    const setup = take(32);
                    if (setup[0] !== 0xa9) {
                        socket.destroy();
                        return;
                    }
                    const reply = Buffer.alloc(32);
                    reply[0] = 0xa9;
                    reply[9] = 0;
                    reply[10] = 2;
                    reply[11] = 1;
                    socket.write(reply);
                    state = 'open';
                } else {
                    if (!pendingHeader) {
                        if (buf.length < 32) return;
                        const raw = quii.aesCbc(Buffer.from(take(32)), this.key, true);
                        pendingHeader = { raw, padded: raw.readUInt16LE(9), rawLen: raw.readUInt16LE(11) };
                    }
                    if (buf.length < pendingHeader.padded) return;
                    const body = quii.aesCbc(Buffer.from(take(pendingHeader.padded)), this.key, true);
                    const { raw, rawLen } = pendingHeader;
                    pendingHeader = null;
                    const sha = crypto.createHash('sha256').update(raw).update(body.subarray(0, rawLen)).digest();
                    if (!sha.equals(body.subarray(rawLen, rawLen + 32))) {
                        socket.destroy();
                        return;
                    }
                    if (raw[0] === 1) {
                        const text = body.subarray(0, rawLen).toString('utf8');
                        this.opens.push({
                            text,
                            channelLow: raw[13],
                            channelHigh: raw[14],
                            playParam: raw[15],
                            streamFlag: raw[16],
                        });
                        const hash = crypto.createHash('sha256').update(this.password).digest('hex');
                        if (!text.startsWith(`adminapp2&&${hash}\0`)) {
                            socket.write(this._commandPacket(1, { status: 1, accepted: 0 }));
                            socket.end();
                            return;
                        }
                        socket.write(this._commandPacket(1));
                        this._stream(socket);
                    } else if (raw[0] === 0) {
                        this.keepalives++;
                    }
                }
            }
        };
        socket.on('data', chunk => {
            buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
            try {
                process();
            } catch {
                socket.destroy();
            }
        });
    }

    _stream(socket) {
        const { units, width, height, fps } = this.clip;
        let i = 0;
        const timer = setInterval(() => {
            if (socket.destroyed) {
                clearInterval(timer);
                return;
            }
            const au = units[i % units.length];
            for (const p of this._mediaPackets(au, { width, height, fps, stamp: i * 100 })) {
                socket.write(p);
            }
            i++;
        }, 1000 / fps);
        socket.on('close', () => clearInterval(timer));
    }

    /** Send a (transparent command 23) call notification to all connected sockets. */
    sendCallCandidate(channel = 1) {
        const body = Buffer.concat([Buffer.from([channel]), Buffer.from('household\0'), Buffer.alloc(8)]);
        for (const s of this.sockets) {
            s.write(this._commandPacket(0xfe, { body, flag13: 23 }));
        }
    }

    dropConnections() {
        for (const s of this.sockets) {
            s.destroy();
        }
    }

    async stop() {
        this.dropConnections();
        await new Promise(r => this.tcp.close(r));
        await new Promise(r => {
            this.https.closeAllConnections?.();
            this.https.close(r);
        });
    }
}

module.exports = { FakeDevice, KEY, MAC };
