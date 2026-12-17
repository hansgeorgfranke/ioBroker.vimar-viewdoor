'use strict';
/**
 * H.264 RTP packetization (RFC 6184, packetization-mode=1: single NAL + FU-A).
 * Port of quii-helper 0.2.0 streaming/rtp/h264.py (MIT).
 */

const DEFAULT_PAYLOAD_TYPE = 96;
const CLOCK_RATE = 90000;
const DEFAULT_MAX_PAYLOAD = 1200;
const FU_A = 28;

/** @param {Buffer} buf @returns {Array<[number, number]>} [offset, startCodeLen] */
function findStartCodes(buf) {
    const starts = [];
    let i = 0;
    const end = buf.length - 3;
    while (i < end) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
            starts.push([i, 4]);
            i += 4;
            continue;
        }
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
            starts.push([i, 3]);
            i += 3;
            continue;
        }
        i++;
    }
    return starts;
}

/** @param {Buffer} accessUnit */
function annexbNalUnits(accessUnit) {
    const starts = findStartCodes(accessUnit);
    if (starts.length === 0) {
        return accessUnit.length ? [accessUnit] : [];
    }
    const units = [];
    starts.forEach(([start, len], index) => {
        const from = start + len;
        const to = index + 1 < starts.length ? starts[index + 1][0] : accessUnit.length;
        if (from < to) {
            units.push(accessUnit.subarray(from, to));
        }
    });
    return units;
}

function rtpPacket(payload, { payloadType, seq, timestamp, ssrc, marker }) {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = (marker ? 0x80 : 0) | (payloadType & 0x7f);
    header.writeUInt16BE(seq & 0xffff, 2);
    header.writeUInt32BE(timestamp >>> 0, 4);
    header.writeUInt32BE(ssrc >>> 0, 8);
    return Buffer.concat([header, payload]);
}

function packetizeNal(nal, o, markLast) {
    if (nal.length === 0) {
        return { packets: [], seq: o.seq };
    }
    if (nal.length <= o.maxPayloadSize) {
        return {
            packets: [rtpPacket(nal, { ...o, marker: markLast })],
            seq: o.seq + 1,
        };
    }
    const nalHeader = nal[0];
    const nalPayload = nal.subarray(1);
    const indicator = (nalHeader & 0xe0) | FU_A;
    const nalType = nalHeader & 0x1f;
    const maxFragment = o.maxPayloadSize - 2;
    const packets = [];
    let seq = o.seq;
    let offset = 0;
    while (offset < nalPayload.length) {
        const fragment = nalPayload.subarray(offset, offset + maxFragment);
        const isStart = offset === 0;
        const isEnd = offset + fragment.length >= nalPayload.length;
        let fuHeader = nalType;
        if (isStart) {
            fuHeader |= 0x80;
        }
        if (isEnd) {
            fuHeader |= 0x40;
        }
        packets.push(
            rtpPacket(Buffer.concat([Buffer.from([indicator, fuHeader]), fragment]), {
                ...o,
                seq,
                marker: markLast && isEnd,
            }),
        );
        seq++;
        offset += fragment.length;
    }
    return { packets, seq };
}

/**
 * @param {Buffer} accessUnit
 * @param {object} o
 * @param {number} o.sequenceNumber
 * @param {number} o.timestamp
 * @param {number} o.ssrc
 * @param {number} [o.payloadType]
 * @param {number} [o.maxPayloadSize]
 * @returns {{packets: Buffer[], nextSequenceNumber: number}}
 */
function packetizeAccessUnit(accessUnit, o) {
    const common = {
        payloadType: o.payloadType ?? DEFAULT_PAYLOAD_TYPE,
        maxPayloadSize: o.maxPayloadSize ?? DEFAULT_MAX_PAYLOAD,
        timestamp: o.timestamp,
        ssrc: o.ssrc,
    };
    const units = annexbNalUnits(accessUnit);
    const packets = [];
    let seq = o.sequenceNumber;
    units.forEach((nal, index) => {
        const res = packetizeNal(nal, { ...common, seq }, index === units.length - 1);
        packets.push(...res.packets);
        seq = res.seq;
    });
    return { packets, nextSequenceNumber: seq };
}

module.exports = {
    DEFAULT_PAYLOAD_TYPE,
    CLOCK_RATE,
    DEFAULT_MAX_PAYLOAD,
    findStartCodes,
    annexbNalUnits,
    packetizeAccessUnit,
};
