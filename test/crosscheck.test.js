'use strict';
/**
 * Byte-level comparison against reference vectors produced by the ORIGINAL
 * Python implementation (see crosscheck_vectors.py).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const quii = require('../lib/quii');
const { CFramePack } = require('../lib/cframe');
const rtp = require('../lib/rtp');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'vectors.json'), 'utf8'));
const key = Buffer.from(vectors.key, 'utf8');

test('live open packets are identical to the Python reference', () => {
    for (const c of vectors.liveOpen) {
        const packet = quii.buildLiveOpenPacket({
            password: c.password,
            channel: c.channel,
            stream: c.stream,
            key,
            timestamp: c.ts,
        });
        assert.equal(packet.toString('hex'), c.hex, `channel=${c.channel} stream=${c.stream}`);
    }
});

test('keepalive packet is identical to the Python reference', () => {
    const packet = quii.buildKeepalivePacket(key, vectors.keepalive.ts);
    assert.equal(packet.toString('hex'), vectors.keepalive.hex);
});

test('header/payload decoding matches the Python reference', () => {
    for (const m of vectors.messages) {
        const header = quii.decodeHeader(Buffer.from(m.header, 'hex'), key);
        quii.validateHeader(header);
        const payload = quii.decodePayload(header, Buffer.from(m.payload, 'hex'), key);
        assert.equal(header.packetType, m.expect.packetType);
        assert.equal(header.isMedia, m.expect.isMedia);
        assert.equal(header.readSize, m.expect.readSize);
        assert.equal(header.rawSize, m.expect.rawSize);
        assert.equal(header.raw.toString('hex'), m.expect.raw);
        assert.equal(payload.toString('hex'), m.expect.payload);
        if (!header.isMedia) {
            const { playAccepted } = quii.checkCommand(header, payload);
            if (header.packetType === 1) {
                assert.equal(playAccepted, true);
            }
        }
    }
});

test('a corrupted command SHA is rejected', () => {
    const m = vectors.messages[0];
    const header = quii.decodeHeader(Buffer.from(m.header, 'hex'), key);
    const payload = Buffer.from(quii.decodePayload(header, Buffer.from(m.payload, 'hex'), key));
    payload[5] ^= 0xff;
    assert.throws(() => quii.checkCommand(header, payload), /SHA256/);
});

test('CFramePack yields the same frames and stats as the Python reference', () => {
    const pack = new CFramePack();
    const frames = [];
    for (const chunk of vectors.cframe.chunks) {
        frames.push(...pack.feed(Buffer.from(chunk, 'hex')));
    }
    const expected = vectors.cframe.frames;
    assert.equal(frames.length, expected.length);
    frames.forEach((f, i) => {
        const e = expected[i];
        assert.equal(f.frameTag, e.tag, `frame ${i} tag`);
        assert.equal(f.frameType, e.frameType);
        assert.equal(f.frameLen, e.len);
        assert.equal(f.frameStamp, e.stamp);
        assert.equal(f.codec, e.codec);
        assert.equal(f.fps, e.fps);
        assert.equal(f.width, e.w);
        assert.equal(f.height, e.h);
        assert.equal(f.nalOffset, e.nal);
        assert.equal(f.fragments, e.fragments, `frame ${i} fragments`);
        assert.equal(f.bitstream.toString('hex'), e.bitstream, `frame ${i} bitstream`);
    });
    const s = vectors.cframe.stats;
    assert.deepEqual(pack.stats, {
        started: s.started,
        continued: s.continued,
        completed: s.completed,
        resetIncomplete: s.reset_incomplete,
        invalidHeaders: s.invalid_headers,
        droppedOrphanBytes: s.dropped_orphan_bytes,
        droppedOversizeFrames: s.dropped_oversize_frames,
        trailingPartialBytes: s.trailing_partial_bytes,
    });
});

test('RTP packetization is identical to the Python reference', () => {
    let seq = vectors.rtp.start;
    vectors.rtp.units.forEach((u, i) => {
        const res = rtp.packetizeAccessUnit(Buffer.from(u.au, 'hex'), {
            sequenceNumber: seq,
            timestamp: 1000 + i * 3600,
            ssrc: 0xdeadbeef,
            payloadType: 96,
            maxPayloadSize: 1200,
        });
        seq = res.nextSequenceNumber;
        assert.equal(seq, u.seq, `AU ${i} next sequence`);
        assert.equal(res.packets.length, u.packets.length, `AU ${i} packet count`);
        res.packets.forEach((p, j) => assert.equal(p.toString('hex'), u.packets[j], `AU ${i} packet ${j}`));
    });
});
