'use strict';
/**
 * End-to-end test against a fake monitor:
 * HTTPS status (cert pinning, auth) -> QUII TCP session -> H.264 assembly ->
 * RTSP server -> ffmpeg client -> JPEG snapshot.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { FakeDevice, KEY, MAC } = require('./helpers/fake-device');
const device = require('../lib/device');
const { CameraStream } = require('../lib/camera');
const { RtspH264Server } = require('../lib/rtsp-server');
const { grabSnapshot } = require('../lib/snapshot');

function jpegSize(buf) {
    let i = 2;
    while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
            i++;
            continue;
        }
        const marker = buf[i + 1];
        if (marker >= 0xc0 && marker <= 0xc3) {
            return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
}

function waitFor(emitter, event, ms = 10000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
        emitter.once(event, (...args) => {
            clearTimeout(timer);
            resolve(args);
        });
    });
}

test('device status: auth, key, pinning', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const base = { host: '127.0.0.1', port: dev.httpsPort, password: '123456' };

    const first = await device.readStatus({ ...base, fingerprint: '' });
    assert.equal(first.fingerprint, dev.certFingerprint);
    assert.equal(first.identifier, MAC.replace(/:/g, '').toLowerCase());
    assert.equal(first.model, 'IDS9457AW');
    assert.equal(first.firmware, 'V100.TEST');
    assert.equal(first.key, KEY);
    assert.match(dev.lastStatusBody, /^<envelope><body><command>get\.device\.status<\/command><content \/><\/body><header>/);

    // pinned fingerprint accepted, also with colons / upper case
    await device.readStatus({ ...base, fingerprint: dev.certFingerprint.toUpperCase().match(/../g).join(':') });

    // wrong fingerprint: must fail BEFORE the password is sent
    const before = dev.statusRequests;
    await assert.rejects(device.readStatus({ ...base, fingerprint: '00'.repeat(32) }), device.CertificateChangedError);
    assert.equal(dev.statusRequests, before, 'no request may reach the device on fingerprint mismatch');

    await assert.rejects(device.readStatus({ ...base, password: '999999' }), device.AuthenticationError);
    await assert.rejects(device.readStatus({ ...base, password: 'abc' }), device.InvalidDeviceError);

    dev.statusMode = 'error-3';
    await assert.rejects(device.readStatus(base), device.AuthenticationError);
    dev.statusMode = 'nokey';
    await assert.rejects(device.readStatus(base), device.InvalidDeviceError);
});

for (const mediaPrefix of [16, 0]) {
    test(`camera stream -> RTSP -> JPEG (media prefix ${mediaPrefix})`, async t => {
        const dev = await new FakeDevice({ mediaPrefix }).start();
        t.after(() => dev.stop());

        const rtsp = await new RtspH264Server({ host: '127.0.0.1', port: 0, path: '/live' }).start();
        t.after(() => rtsp.close());
        assert.match(rtsp.url, /^rtsp:\/\/127\.0\.0\.1:\d+\/live$/);

        const camera = new CameraStream({
            host: '127.0.0.1',
            port: dev.tcpPort,
            password: '123456',
            key: KEY,
            channel: 1,
            stream: 2,
            keepaliveMs: 300,
        });
        t.after(() => camera.close());
        let units = 0;
        let firstFrame = null;
        camera.on('accessUnit', (au, frame) => {
            units++;
            firstFrame ??= frame;
            rtsp.publish(au);
        });
        await camera.open();

        // the play request must carry View Door's channel / stream fields
        await new Promise(r => setTimeout(r, 200));
        assert.equal(dev.opens.length, 1);
        const open = dev.opens[0];
        assert.equal(open.text, `adminapp2&&${require('node:crypto').createHash('sha256').update('123456').digest('hex')}\0/mode=real&idc=1&ids=2&ap=2\0`);
        assert.deepEqual([open.channelLow, open.channelHigh, open.playParam, open.streamFlag], [1, 0, 1, 1]);

        const jpeg = await grabSnapshot({ ffmpegPath: 'ffmpeg', rtspUrl: rtsp.url, timeoutMs: 20000 });
        assert.deepEqual(jpegSize(jpeg), { width: 320, height: 240 });
        assert.ok(units > 0);
        assert.equal(firstFrame.width, 320);
        assert.equal(firstFrame.height, 240);
        assert.equal(firstFrame.fps, 10);

        // keepalive is sent while the play request was accepted
        await new Promise(r => setTimeout(r, 700));
        assert.ok(dev.keepalives >= 1, `keepalives: ${dev.keepalives}`);
    });
}

test('RTSP over UDP works as well', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const rtsp = await new RtspH264Server({ host: '127.0.0.1', port: 0 }).start();
    t.after(() => rtsp.close());
    const camera = new CameraStream({ host: '127.0.0.1', port: dev.tcpPort, password: '123456', key: KEY, channel: 1, stream: 2 });
    t.after(() => camera.close());
    camera.on('accessUnit', au => rtsp.publish(au));
    await camera.open();

    const ff = spawn(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'udp', '-i', rtsp.url, '-an', '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks = [];
    ff.stdout.on('data', c => chunks.push(c));
    const killer = setTimeout(() => ff.kill('SIGKILL'), 20000);
    await new Promise(r => ff.on('close', r));
    clearTimeout(killer);
    assert.deepEqual(jpegSize(Buffer.concat(chunks)), { width: 320, height: 240 });
});

test('call candidate notification is surfaced; connection loss is reported', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const camera = new CameraStream({ host: '127.0.0.1', port: dev.tcpPort, password: '123456', key: KEY, channel: 1, stream: 2 });
    t.after(() => camera.close());
    await camera.open();
    await new Promise(r => setTimeout(r, 150));

    const called = waitFor(camera, 'callCandidate');
    dev.sendCallCandidate(1);
    const [candidate] = await called;
    assert.deepEqual(candidate, { channel: 1 });

    const closed = waitFor(camera, 'close');
    dev.dropConnections();
    await closed;
    assert.equal(camera.closed, true);
});

test('wrong device password is rejected by the monitor during play', async t => {
    const dev = await new FakeDevice({ password: '123456' }).start();
    t.after(() => dev.stop());
    const camera = new CameraStream({ host: '127.0.0.1', port: dev.tcpPort, password: '654321', key: KEY, channel: 1, stream: 2 });
    t.after(() => camera.close());
    camera.on('close', () => {});
    await camera.open(); // play is sent; rejection arrives as a reply
    const [err] = await waitFor(camera, 'close');
    assert.match(String(err), /play rejected with status 1/);
});
