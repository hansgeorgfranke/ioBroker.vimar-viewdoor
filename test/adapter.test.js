'use strict';
/** Runs main.js against the fake monitor with a stubbed adapter-core. */
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { FakeDevice } = require('./helpers/fake-device');
const stub = require('./helpers/adapter-stub');

// Redirect `require('@iobroker/adapter-core')` to the stub.
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    return request === '@iobroker/adapter-core' ? path.join(__dirname, 'helpers', 'adapter-stub.js') : origResolve.call(this, request, ...rest);
};
const create = require('../main.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 10000, what = 'condition') {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await sleep(50);
    }
    throw new Error(`timeout waiting for ${what}`);
}

function baseConfig(dev, extra = {}) {
    return {
        host: '127.0.0.1',
        password: '123456',
        certificateFingerprint: dev.certFingerprint,
        channel: 1,
        stream: 2,
        rtspBindHost: '127.0.0.1',
        rtspPort: 0,
        rtspPath: '/live',
        idleSeconds: 1,
        ffmpegPath: 'ffmpeg',
        snapshotIntervalSec: 0,
        pollIntervalSec: 0,
        httpsPort: dev.httpsPort,
        streamPort: dev.tcpPort,
        ...extra,
    };
}

async function start(dev, extra) {
    const adapter = create({ config: baseConfig(dev, extra) });
    adapter.emit('ready');
    await until(() => adapter.val('stream.rtspUrl') !== undefined || adapter.errors().length, 8000, 'adapter start');
    return adapter;
}

test('objects, on-demand stream, snapshot, call event, idle close, unload', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const adapter = await start(dev);
    assert.deepEqual(adapter.errors(), []);

    // objects and static info
    for (const id of ['info.connection', 'stream.rtspUrl', 'stream.keepOpen', 'snapshot.trigger', 'events.callCandidate']) {
        assert.ok(adapter.objects.has(id), `object ${id}`);
    }
    await until(() => adapter.val('info.model') === 'IDS9457AW', 5000, 'info.model');
    assert.equal(adapter.val('info.connection'), true);
    assert.equal(adapter.val('info.firmware'), 'V100.TEST');
    assert.equal(adapter.val('info.mac'), 'aabbcc001122');
    assert.match(adapter.val('stream.rtspUrl'), /^rtsp:\/\/127\.0\.0\.1:\d+\/live$/);
    assert.ok(adapter.foreign.has('vimar-viewdoor.0'), 'meta object for snapshot files');

    // nothing connects to the monitor until somebody wants video (on demand)
    await sleep(300);
    assert.equal(dev.sockets.size, 0);
    assert.equal(adapter.val('stream.active'), false);

    // a snapshot request wakes the stream, stores a JPEG and the idle timer closes it again
    await adapter.userWrite('snapshot.trigger', true);
    await until(() => adapter.files.has('vimar-viewdoor.0/snapshot.jpg'), 25000, 'snapshot file');
    const jpeg = adapter.files.get('vimar-viewdoor.0/snapshot.jpg');
    assert.equal(jpeg[0], 0xff);
    assert.equal(jpeg[1], 0xd8);
    assert.equal(adapter.val('snapshot.url'), '/vimar-viewdoor.0/snapshot.jpg');
    assert.ok(adapter.val('snapshot.lastUpdate') > 0);
    assert.equal(adapter.val('stream.resolution'), '320x240');
    assert.equal(adapter.val('stream.fps'), 10);

    await until(() => dev.sockets.size === 0 && adapter.val('stream.active') === false, 8000, 'idle close');

    // keep-open switch holds the connection without any RTSP client; call candidate pulses
    await adapter.userWrite('stream.keepOpen', true);
    await until(() => dev.sockets.size === 1, 8000, 'keepOpen connect');
    await sleep(300);
    dev.sendCallCandidate(1);
    await until(() => adapter.val('events.callCandidate') === true, 3000, 'call candidate');
    assert.equal(adapter.val('events.callCandidateChannel'), 1);
    assert.ok(adapter.val('events.lastCallCandidate') > 0);
    await until(() => adapter.val('events.callCandidate') === false, 6000, 'call candidate reset');

    // monitor drops the connection while wanted -> automatic reconnect
    dev.dropConnections();
    await until(() => dev.sockets.size === 1, 10000, 'reconnect');

    await adapter.userWrite('stream.keepOpen', false);
    await until(() => dev.sockets.size === 0, 8000, 'close after keepOpen off');

    await adapter.unload();
    assert.deepEqual(adapter.errors(), []);
});

test('first start pins the certificate (trust on first use)', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const adapter = await start(dev, { certificateFingerprint: '' });
    await until(() => adapter.foreign.get('system.adapter.vimar-viewdoor.0'), 5000, 'pin saved');
    assert.equal(adapter.foreign.get('system.adapter.vimar-viewdoor.0').native.certificateFingerprint, dev.certFingerprint);
    assert.ok(adapter.logs.some(l => l.level === 'warn' && /First connection/.test(l.msg)));
    await adapter.unload();
});

test('changed certificate blocks everything before credentials are sent', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const adapter = await start(dev, { certificateFingerprint: '11'.repeat(32) });
    await until(() => adapter.errors().length, 5000, 'error log');
    assert.match(adapter.errors()[0], /certificate changed/);
    assert.equal(dev.statusRequests, 0, 'no credentials may be sent');
    await adapter.userWrite('stream.keepOpen', true);
    await sleep(500);
    assert.equal(dev.sockets.size, 0);
    assert.equal(adapter.val('info.connection'), false);
    await adapter.unload();
});

test('wrong device password is reported and does not loop', async t => {
    const dev = await new FakeDevice({ password: '123456' }).start();
    t.after(() => dev.stop());
    const adapter = await start(dev, { password: '654321' });
    await until(() => adapter.errors().length, 5000, 'error log');
    assert.match(adapter.errors()[0], /rejected the device password/);
    assert.equal(adapter.val('info.connection'), false);
    await adapter.unload();
});

test('invalid configuration is rejected with clear messages', async t => {
    const dev = await new FakeDevice().start();
    t.after(() => dev.stop());
    const adapter = create({ config: baseConfig(dev, { host: 'my-monitor.local', password: 'abc', channel: 0 }) });
    adapter.emit('ready');
    await until(() => adapter.errors().length >= 3, 3000, 'validation errors');
    assert.ok(adapter.errors().some(e => /IP address/.test(e)));
    assert.ok(adapter.errors().some(e => /numeric/.test(e)));
    assert.ok(adapter.errors().some(e => /channel/i.test(e)));
    assert.equal(adapter.rtsp, null);
    await adapter.unload();
});
