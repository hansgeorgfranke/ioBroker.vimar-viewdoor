'use strict';
/**
 * QUII packet primitives (LAN / direct-IP profile, AES-256-CBC + SHA-256).
 *
 * Port of the relevant parts of quii-helper 0.2.0 (MIT, xaer981/quii-helper):
 *   protocols/quii/crypto.py, live_envelope.py, live_bodies.py,
 *   protocols/tcp/codec/message_codec.py
 * The channel/stream header fields follow vimar-viewdoor (MIT, zepedropaixao).
 */
const crypto = require('node:crypto');

const HEADER_LEN = 32;
const SHA_LEN = 32;
const AES_BLOCK = 16;
const IV = Buffer.from('0'.repeat(16), 'ascii'); // native uses sixteen ASCII "0" bytes
const CRYPTO_AES256 = 2;
const MEDIA_PACKET_TYPES = new Set([0xa0, 0xa1, 0xa2, 0xa3]);
const COMMAND_PACKET_TYPES = new Set([0, 1, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 17, 0xaa, 0xfe]);
const PLAY_REPLY_TYPES = new Set([1, 12, 13, 17, 0xaa]);
const MAX_TCP_PAYLOAD_BYTES = 5 * 1024 * 1024;

class QuiiProtocolError extends Error {}

/**
 * AES-256-CBC without padding, fixed IV. `data` must be a multiple of 16 bytes.
 *
 * @param {Buffer} data
 * @param {Buffer} key 32 bytes
 * @param {boolean} decrypt
 */
function aesCbc(data, key, decrypt) {
    if (data.length === 0) {
        return Buffer.alloc(0);
    }
    if (data.length % AES_BLOCK !== 0) {
        throw new QuiiProtocolError('AES data is not block aligned');
    }
    const make = decrypt ? crypto.createDecipheriv : crypto.createCipheriv;
    const cipher = make('aes-256-cbc', key, IV);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** @param {string} password numeric device password */
function encodeDevicePassword(password) {
    // quii_helper.device.security.auth.encode_device_password
    if (password.length < 64) {
        return crypto.createHash('sha256').update(password, 'utf8').digest('hex');
    }
    return password;
}

/**
 * Body of the live "play" command: user&&password\0target\0
 *
 * @param {string} username
 * @param {string} password already encoded
 * @param {string} target stream path
 */
function buildLivePathBody(username, password, target) {
    return Buffer.concat([
        Buffer.from(`${username}&&${password}`, 'utf8'),
        Buffer.from([0]),
        Buffer.from(target, 'utf8'),
        Buffer.from([0]),
    ]);
}

/**
 * Build one encrypted command packet (live_envelope.build_live_play_packet_from_body,
 * crypto_mode=2, sha_mode=1, encrypt=True).
 *
 * @param {Buffer} body
 * @param {object} opts
 * @param {Buffer} opts.key 32 byte key
 * @param {number} [opts.timestamp] unix seconds
 * @param {number} [opts.packetType]
 * @param {number} [opts.extLenLow]
 * @param {number} [opts.extLenHigh]
 * @param {number} [opts.playParam]
 * @param {number} [opts.streamFlag]
 */
function buildEncryptedCommand(body, opts) {
    const {
        key,
        timestamp = Math.floor(Date.now() / 1000),
        packetType = 0x01,
        extLenLow = 0,
        extLenHigh = 0,
        playParam = 1,
        streamFlag = 0,
    } = opts;
    const rawLen = body.length;
    const total = rawLen + SHA_LEN;
    const paddedLen = Math.ceil(total / AES_BLOCK) * AES_BLOCK;

    const header = Buffer.alloc(HEADER_LEN);
    header[0] = packetType & 0xff;
    header.writeBigUInt64LE(BigInt(timestamp), 1);
    header.writeUInt16LE(paddedLen, 9);
    header.writeUInt16LE(rawLen, 11);
    header[0x0d] = extLenLow & 0xff;
    header[0x0e] = extLenHigh & 0xff;
    header[0x0f] = playParam & 0xff;
    header[0x10] = streamFlag & 0xff;

    const trailer = crypto.createHash('sha256').update(header).update(body).digest();
    const bodyPlusSha = Buffer.alloc(paddedLen);
    body.copy(bodyPlusSha, 0);
    trailer.copy(bodyPlusSha, rawLen);
    return Buffer.concat([aesCbc(header, key, false), aesCbc(bodyPlusSha, key, false)]);
}

/** The unencrypted 32 byte setup request (0xA9). */
function buildSetupPacket() {
    const packet = Buffer.alloc(HEADER_LEN);
    packet[0] = 0xa9;
    return packet;
}

/**
 * Live open ("play") packet as sent by View Door: channel in ext-len fields,
 * stream index in the stream flag (stream - 1).
 *
 * @param {object} p
 * @param {string} p.password raw device password
 * @param {number} p.channel
 * @param {number} p.stream 1 or 2
 * @param {Buffer} p.key
 * @param {number} [p.timestamp]
 * @param {string} [p.username]
 */
function buildLiveOpenPacket({ password, channel, stream, key, timestamp, username = 'adminapp2' }) {
    const target = `/mode=real&idc=${channel}&ids=${stream}&ap=2`;
    const body = buildLivePathBody(username, encodeDevicePassword(password), target);
    return buildEncryptedCommand(body, {
        key,
        timestamp,
        packetType: 0x01,
        extLenLow: channel & 0xff,
        extLenHigh: (channel >> 8) & 0xff,
        playParam: 1,
        streamFlag: stream - 1,
    });
}

/** Keepalive: packet type 0, empty body, all play flags zero. */
function buildKeepalivePacket(key, timestamp) {
    return buildEncryptedCommand(Buffer.alloc(0), { key, timestamp, packetType: 0, playParam: 0 });
}

/**
 * Decrypt and parse a 32 byte header.
 *
 * @param {Buffer} headerRaw
 * @param {Buffer} key
 */
function decodeHeader(headerRaw, key) {
    const raw = aesCbc(headerRaw, key, true);
    const packetType = raw[0];
    return {
        raw,
        packetType,
        commandPayloadSize: raw.readUInt16LE(9),
        rawSize: raw.readUInt16LE(11),
        mediaPayloadSize: raw.readUInt32LE(11),
        flag13: raw[13],
        flag14: raw[14],
        flag15: raw[15],
        flag16: raw[16],
        flag17: raw[17],
        isMedia: MEDIA_PACKET_TYPES.has(packetType),
        get readSize() {
            return this.isMedia ? this.mediaPayloadSize : this.commandPayloadSize;
        },
    };
}

/**
 * Validate a decoded header like LanTcpSession._validate_header.
 *
 * @param {ReturnType<typeof decodeHeader>} h
 */
function validateHeader(h) {
    if (!COMMAND_PACKET_TYPES.has(h.packetType) && !h.isMedia) {
        throw new QuiiProtocolError('invalid packet type (check device password / key)');
    }
    if (!(h.readSize > 0 && h.readSize <= MAX_TCP_PAYLOAD_BYTES)) {
        throw new QuiiProtocolError('invalid payload length');
    }
    if (h.isMedia) {
        if (h.flag15 !== 0) {
            throw new QuiiProtocolError('separate media encryption is not supported');
        }
        if (h.commandPayloadSize % AES_BLOCK !== 0 || h.commandPayloadSize > h.readSize) {
            throw new QuiiProtocolError('invalid encrypted prefix length');
        }
        const offset = h.flag16 | (h.flag17 << 8);
        if (offset > h.readSize) {
            throw new QuiiProtocolError('invalid media offset');
        }
    } else if (h.readSize % AES_BLOCK !== 0 || h.readSize < SHA_LEN) {
        throw new QuiiProtocolError('invalid encrypted command length');
    }
}

/**
 * Decrypt a payload (decode_tcp_payload). For media only the encrypted command
 * prefix is decrypted and the media bytes start at the offset from flag16/17.
 *
 * @param {ReturnType<typeof decodeHeader>} h
 * @param {Buffer} payloadRaw
 * @param {Buffer} key
 */
function decodePayload(h, payloadRaw, key) {
    if (payloadRaw.length === 0) {
        return payloadRaw;
    }
    if (!h.isMedia) {
        return aesCbc(payloadRaw, key, true);
    }
    const commandPartLen = Math.min(h.commandPayloadSize, payloadRaw.length);
    const mediaOffset = Math.min(h.flag16 | (h.flag17 << 8), payloadRaw.length);
    const body = Buffer.from(payloadRaw);
    if (commandPartLen > 0) {
        aesCbc(payloadRaw.subarray(0, commandPartLen), key, true).copy(body, 0);
    }
    return body.subarray(mediaOffset);
}

/**
 * Verify the SHA-256 trailer of a command and evaluate play replies
 * (LanTcpSession._check_command).
 *
 * @param {ReturnType<typeof decodeHeader>} h
 * @param {Buffer} payload
 * @returns {{playAccepted: boolean|null}}
 */
function checkCommand(h, payload) {
    const size = h.packetType === 0xfe ? h.rawSize : 0;
    if (size + SHA_LEN > payload.length) {
        throw new QuiiProtocolError('command SHA256 check failed');
    }
    const digest = crypto.createHash('sha256').update(h.raw).update(payload.subarray(0, size)).digest();
    if (!crypto.timingSafeEqual(payload.subarray(size, size + SHA_LEN), digest)) {
        throw new QuiiProtocolError('command SHA256 check failed');
    }
    let playAccepted = null;
    if (PLAY_REPLY_TYPES.has(h.packetType)) {
        if (h.raw[11] !== 0) {
            throw new QuiiProtocolError(`play rejected with status ${h.raw[11]}`);
        }
        playAccepted = h.raw[12] === 1;
    }
    return { playAccepted };
}

module.exports = {
    HEADER_LEN,
    SHA_LEN,
    CRYPTO_AES256,
    MAX_TCP_PAYLOAD_BYTES,
    QuiiProtocolError,
    aesCbc,
    encodeDevicePassword,
    buildLivePathBody,
    buildEncryptedCommand,
    buildSetupPacket,
    buildLiveOpenPacket,
    buildKeepalivePacket,
    decodeHeader,
    validateHeader,
    decodePayload,
    checkCommand,
};
