'use strict';
/**
 * CPacket frame assembly: media payloads -> H.264 Annex-B access units.
 * Port of quii-helper 0.2.0 media/cpacket + media/frames (MIT).
 */

const CPACKET_HEADER_LEN = 0x14;
const CPACKET_START_TYPE_MIN = 0xe0;
const CPACKET_START_TYPE_MAX = 0xea;
const CPACKET_MAX_FRAME_LEN = 64 * 1024 * 1024;
const VIDEO_FRAME_TAGS = new Set([0xe0, 0xe1, 0xe9, 0xea]);
const KEY_FRAME_TAGS = new Set([0xe1]);
const START_PREFIX = Buffer.from([0, 0, 1]);
const START4 = Buffer.from([0, 0, 0, 1]);

/** @param {Buffer} buf @param {number} offset */
function startsCpacket(buf, offset) {
    return (
        offset + 4 <= buf.length &&
        buf[offset] === 0 &&
        buf[offset + 1] === 0 &&
        buf[offset + 2] === 1 &&
        buf[offset + 3] >= CPACKET_START_TYPE_MIN &&
        buf[offset + 3] <= CPACKET_START_TYPE_MAX
    );
}

/** @param {Buffer} buf @param {number} offset */
function findNextCpacket(buf, offset) {
    let cursor = Math.max(0, offset);
    while (cursor < buf.length) {
        const candidate = buf.indexOf(START_PREFIX, cursor);
        if (candidate < 0) {
            return -1;
        }
        if (startsCpacket(buf, candidate)) {
            return candidate;
        }
        cursor = candidate + 1;
    }
    return -1;
}

/**
 * Parse a complete CPacket at offset 0 (parse_quii_media_frame_at).
 *
 * @param {Buffer} buf
 */
function parseFrame(buf) {
    if (!startsCpacket(buf, 0) || buf.length < CPACKET_HEADER_LEN) {
        return null;
    }
    const frameLen = buf.readUInt32LE(4);
    if (frameLen <= 0) {
        return null;
    }
    const totalLen = frameLen + CPACKET_HEADER_LEN;
    if (totalLen > buf.length) {
        return null;
    }
    const frameTag = buf[3];
    const bitstream = buf.subarray(CPACKET_HEADER_LEN, totalLen);
    let nalOffset = bitstream.indexOf(START4);
    if (nalOffset < 0) {
        nalOffset = bitstream.indexOf(START_PREFIX);
    }
    const fpsRaw = buf[0x0f];
    return {
        frameTag,
        frameType: (frameTag + 0x20) & 0xff,
        frameLen,
        frameStamp: buf.readUInt32LE(8),
        codec: buf[0x0e],
        fps: fpsRaw / 4,
        width: buf.readUInt16LE(16),
        height: buf.readUInt16LE(18),
        totalLen,
        bitstream,
        nalOffset,
    };
}

class CFramePack {
    constructor() {
        this._buffer = Buffer.alloc(0);
        this._expectedTotalLen = null;
        this._fragmentCount = 0;
        this.stats = {
            started: 0,
            continued: 0,
            completed: 0,
            resetIncomplete: 0,
            invalidHeaders: 0,
            droppedOrphanBytes: 0,
            droppedOversizeFrames: 0,
            trailingPartialBytes: 0,
        };
    }

    _clear() {
        this._buffer = Buffer.alloc(0);
        this._expectedTotalLen = null;
        this._fragmentCount = 0;
    }

    _append(payload, offset, target) {
        const take = Math.min(target - this._buffer.length, payload.length - offset);
        if (take > 0) {
            this._buffer = Buffer.concat([this._buffer, payload.subarray(offset, offset + take)]);
            return offset + take;
        }
        return offset;
    }

    _parseCurrentHeader() {
        if (this._buffer.length < CPACKET_HEADER_LEN) {
            return false;
        }
        if (!startsCpacket(this._buffer, 0)) {
            this.stats.invalidHeaders++;
            return false;
        }
        const frameLen = this._buffer.readUInt32LE(4);
        if (frameLen <= 0) {
            this.stats.invalidHeaders++;
            return false;
        }
        if (frameLen > CPACKET_MAX_FRAME_LEN) {
            this.stats.droppedOversizeFrames++;
            return false;
        }
        this._expectedTotalLen = frameLen + CPACKET_HEADER_LEN;
        return true;
    }

    /**
     * Feed one decoded media payload; returns all frames completed by it.
     *
     * @param {Buffer} payload
     */
    feed(payload) {
        const frames = [];
        let offset = 0;
        while (offset < payload.length) {
            if (startsCpacket(payload, offset)) {
                if (this._buffer.length > 0) {
                    this.stats.resetIncomplete++;
                }
                this._buffer = Buffer.alloc(0);
                this._expectedTotalLen = null;
                this._fragmentCount = 1;
                this.stats.started++;
            } else if (this._buffer.length === 0) {
                const next = findNextCpacket(payload, offset + 1);
                if (next < 0) {
                    this.stats.droppedOrphanBytes += payload.length - offset;
                    break;
                }
                this.stats.droppedOrphanBytes += next - offset;
                offset = next;
                continue;
            } else if (offset === 0) {
                this.stats.continued++;
                this._fragmentCount++;
            }

            if (this._buffer.length < CPACKET_HEADER_LEN) {
                offset = this._append(payload, offset, CPACKET_HEADER_LEN);
                if (this._buffer.length < CPACKET_HEADER_LEN) {
                    break;
                }
                if (!this._parseCurrentHeader()) {
                    this._clear();
                    continue;
                }
            }
            if (this._expectedTotalLen === null) {
                this._clear();
                continue;
            }
            offset = this._append(payload, offset, this._expectedTotalLen);
            if (this._buffer.length < this._expectedTotalLen) {
                break;
            }
            const frame = parseFrame(this._buffer);
            if (frame) {
                frame.fragments = this._fragmentCount;
                frames.push(frame);
                this.stats.completed++;
            }
            this._clear();
        }
        this.stats.trailingPartialBytes = this._buffer.length;
        return frames;
    }
}

/**
 * Turns media messages into H.264 access units (H264LiveAssembler).
 * Emits through the `sink` callback.
 */
class H264LiveAssembler {
    /**
     * @param {(accessUnit: Buffer, frame: object) => void} sink
     * @param {boolean} [waitForKeyframe]
     */
    constructor(sink, waitForKeyframe = true) {
        this.sink = sink;
        this.waitForKeyframe = waitForKeyframe;
        this.packer = new CFramePack();
        this.frameCount = 0;
        this.accessUnitCount = 0;
    }

    /** @param {Buffer} payload decoded media payload */
    feedMedia(payload) {
        for (const frame of this.packer.feed(payload)) {
            if (this.waitForKeyframe) {
                if (!KEY_FRAME_TAGS.has(frame.frameTag)) {
                    continue;
                }
                this.waitForKeyframe = false;
            }
            this.frameCount++;
            if (!VIDEO_FRAME_TAGS.has(frame.frameTag) || frame.nalOffset < 0) {
                continue;
            }
            this.accessUnitCount++;
            this.sink(frame.bitstream.subarray(frame.nalOffset), frame);
        }
    }
}

module.exports = {
    CPACKET_HEADER_LEN,
    startsCpacket,
    findNextCpacket,
    parseFrame,
    CFramePack,
    H264LiveAssembler,
};
