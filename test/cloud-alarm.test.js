'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { buildQueryBody, parseRecords, queryUrl } = require('../lib/cloud-alarm');
const { DoorbellCloudPoll, maxId, idNewer } = require('../lib/doorbell-cloud-poll');

test('buildQueryBody produces a tdkcloud envelope with the session and command, no client block', () => {
    const b = buildQueryBody({ session: 'SID123' });
    assert.match(b, /<command>client-query-recordlist<\/command>/);
    assert.match(b, /<flag>tdkcloud<\/flag>/);
    assert.match(b, /<session>SID123<\/session>/);
    assert.match(b, /class="com\.quvii\.qvweb\.Alarm\.bean\.request\.AlarmListQueryReqContent"/);
    assert.doesNotMatch(b, /<client>/); // Alarm header must NOT carry a client block
    assert.match(b, /<maxid>0<\/maxid>/);       // maxid defaults to "0" (first page), as the app sends
    assert.match(b, /<filter><devid><\/devid><event><\/event><peroid><\/peroid><\/filter>/); // full empty filter
});

test('buildQueryBody adds a <devid><id> inside the filter when a device id is given', () => {
    const b = buildQueryBody({ session: 's', deviceId: 'DEV9' });
    assert.match(b, /<filter><devid><id>DEV9<\/id><\/devid><event><\/event><peroid><\/peroid><\/filter>/);
});

test('parseRecords extracts id/event/chno/recordresurl from <data> blocks', () => {
    const xml = `<content><maxid>1005</maxid><record>` +
        `<data><id>1005</id><alarmid>1005</alarmid><event>1</event><time>2026-12-15 17:30:00</time><chno>1</chno><chname>Front</chname><devid>DEV9</devid><answered>0</answered><recordresurl>https://x/y.jpg</recordresurl></data>` +
        `<data><id>1004</id><event>1</event><chno>1</chno></data>` +
        `</record></content>`;
    const recs = parseRecords(xml);
    assert.equal(recs.length, 2);
    assert.equal(recs[0].id, '1005');
    assert.equal(recs[0].chname, 'Front');
    assert.equal(recs[0].resUrl, 'https://x/y.jpg');
    assert.equal(recs[0].time, '2026-12-15 17:30:00');
});

test('queryUrl targets UserAlarm on an explicit alarm host, else the sec dispatcher', () => {
    assert.equal(queryUrl({ alarmUrl: 'https://r1-8-xyz.qvcloud.net/' }), 'https://r1-8-xyz.qvcloud.net/UserAlarm');
    // discovered base already ends in /UserAlarm -> must NOT be doubled
    assert.equal(queryUrl({ alarmUrl: 'https://r1-5.qvcloud.net:4443/UserAlarm' }), 'https://r1-5.qvcloud.net:4443/UserAlarm');
    assert.equal(queryUrl({ host: 'r1-8-sec.qvcloud.net' }), 'https://r1-8-sec.qvcloud.net/auth/user?jus_duplex=up');
});

test('parseRecords ignores blocks without an id', () => {
    const xml = '<data><event>1</event></data><data><id>7</id></data>';
    assert.equal(parseRecords(xml).length, 1);
});

test('maxId picks the numerically-largest id', () => {
    assert.equal(maxId([{ id: '9' }, { id: '100' }, { id: '12' }], null), '100');
    assert.equal(idNewer('100', '99'), true);
    assert.equal(idNewer('99', '100'), false);
});

test('idNewer compares huge record ids with BigInt (no float precision loss)', () => {
    // These differ only in the last digits, well beyond Number.MAX_SAFE_INTEGER.
    assert.equal(idNewer('2132551077399269381', '2132551077399269380'), true);
    assert.equal(idNewer('2132551077399269380', '2132551077399269381'), false);
    assert.equal(idNewer('2132551077399269380', '2132551077399269380'), false);
});

// ---- detection logic with injected login/query ------------------------------

function makePoll(script, onRing, opts = {}) {
    let i = 0;
    return new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p', appId: '2078', oemId: 'G0078', clientId: 'c', clientType: '3', region: '1' },
        onRing,
        warmupPolls: opts.warmupPolls != null ? opts.warmupPolls : 1,
        alarmUrl: 'https://alarm.test/UserAlarm',
        loginFn: async () => ({ sessionId: 'SID', region: '1', lb: '8', host: 'r1-8-sec.qvcloud.net' }),
        loginAlarmFn: async () => ({ result: '0', cookie: 'jsessionid=t' }),
        queryFn: async () => script[Math.min(i++, script.length - 1)],
        log: { debug() {}, info() {}, warn() {} },
    });
}

test('fires onRing only on a strictly-newer maxId after warm-up', async () => {
    const rings = [];
    const script = [
        { result: '0', maxId: '1000', records: [{ id: '1000', event: '1', chname: 'Door' }] }, // baseline
        { result: '0', maxId: '1000', records: [{ id: '1000' }] },                               // same
        { result: '0', maxId: '1001', records: [{ id: '1001', event: '1', chname: 'Door' }] },   // RING
        { result: '0', maxId: '1001', records: [{ id: '1001' }] },                               // same
    ];
    const poll = makePoll(script, e => rings.push(e), { warmupPolls: 1 });
    for (let k = 0; k < script.length; k++) { poll._apply(await poll.pollOnce()); }
    assert.equal(rings.length, 1);
    assert.equal(rings[0].id, '1001');
    assert.equal(rings[0].chname, 'Door');
});

test('an expired session triggers re-login and fires no ring', async () => {
    const rings = [];
    let logins = 0;
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        onRing: e => rings.push(e),
        warmupPolls: 1,
        alarmUrl: 'https://alarm.test/UserAlarm',
        loginFn: async () => { logins++; return { sessionId: 'S', region: '1', lb: '8', host: 'h' }; },
        loginAlarmFn: async () => ({ result: '0', cookie: 'jsessionid=t' }),
        queryFn: async () => ({ result: '401', maxId: null, records: [] }),
        log: { debug() {}, info() {}, warn() {} },
    });
    poll._apply(await poll.pollOnce());
    poll._apply(await poll.pollOnce()); // session cleared -> logs in again
    assert.equal(rings.length, 0);
    assert.ok(logins >= 2, 'logged in again after session rejection');
});

test('an expired alarm login clears the userauth session so the next tick re-logs in fully', async () => {
    let logins = 0, alarmLogins = 0;
    let alarmOk = false; // first alarm login fails (stale session), then succeeds
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        onRing: () => {},
        warmupPolls: 1,
        alarmUrl: 'https://alarm.test/UserAlarm',
        loginFn: async () => { logins++; return { sessionId: `S${logins}`, region: '1', lb: '8', host: 'h' }; },
        loginAlarmFn: async () => {
            alarmLogins++;
            if (!alarmOk) { alarmOk = true; return { result: '1012', cookie: '' }; } // stale -> fail once
            return { result: '0', cookie: 'jsessionid=t' };
        },
        queryFn: async () => ({ result: '0', maxId: '5', records: [{ id: '5' }] }),
        log: { debug() {}, info() {}, warn() {} },
    });
    poll._apply(await poll.pollOnce()); // login #1, alarm login fails -> session dropped
    poll._apply(await poll.pollOnce()); // login #2 (fresh), alarm login ok -> query runs
    assert.ok(logins >= 2, 'a failed alarm login forces a fresh userauth login');
    assert.equal(poll.highWater, '5');
});

test('an HTTP failure (e.g. 404/502) drops the alarm session and re-logs in', async () => {
    let alarmLogins = 0, q = 0;
    const script = [
        { status: 200, result: '0', maxId: '10', records: [{ id: '10' }] }, // baseline
        { status: 404, result: null, maxId: null, records: [] },            // node gone -> re-discover/login
        { status: 200, result: '0', maxId: '11', records: [{ id: '11' }] }, // recovered -> RING
    ];
    const rings = [];
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        onRing: e => rings.push(e),
        warmupPolls: 1,
        alarmUrl: 'https://alarm.test/UserAlarm',
        loginFn: async () => ({ sessionId: 'S', region: '1', lb: '8', host: 'h' }),
        loginAlarmFn: async () => { alarmLogins++; return { result: '0', cookie: 'jsessionid=t' }; },
        queryFn: async () => script[Math.min(q++, script.length - 1)],
        log: { debug() {}, info() {}, warn() {} },
    });
    for (let k = 0; k < script.length; k++) { poll._apply(await poll.pollOnce()); }
    assert.ok(alarmLogins >= 2, 'a failed query forces a fresh alarm login');
    assert.equal(rings.length, 1);
    assert.equal(rings[0].id, '11');
});

test('backoff doubles on failure (capped) and resets after a success', async () => {
    let q = 0;
    const script = [
        { status: 404, result: null, records: [] }, // fail -> backoff x2
        { status: 404, result: null, records: [] }, // fail -> x4 (capped)
        { status: 200, result: '0', maxId: '3', records: [{ id: '3' }] }, // ok -> reset
    ];
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        intervalPollSec: 5, maxBackoffSec: 15, warmupPolls: 1,
        alarmUrl: 'https://alarm.test/UserAlarm',
        loginFn: async () => ({ sessionId: 'S', region: '1', lb: '8', host: 'h' }),
        loginAlarmFn: async () => ({ result: '0', cookie: 'c' }),
        queryFn: async () => script[Math.min(q++, script.length - 1)],
        log: { debug() {}, info() {}, warn() {} },
    });
    assert.equal(poll._backoffMs, 5000);
    poll._apply(await poll.pollOnce()); assert.equal(poll._backoffMs, 10000); // x2
    poll._apply(await poll.pollOnce()); assert.equal(poll._backoffMs, 15000); // x4 -> capped at 15s
    poll._apply(await poll.pollOnce()); assert.equal(poll._backoffMs, 5000);  // success resets
    assert.equal(poll._healthy, true);
});

test('a ring missed during downtime fires on the first poll after restart (persisted baseline)', async () => {
    const rings = [];
    let persisted = null;
    // Simulate a restart: the baseline from before downtime is reloaded; the call
    // log now already contains a newer entry that arrived while we were down.
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        onRing: e => rings.push(e),
        alarmUrl: 'https://alarm.test/UserAlarm',
        initialHighWater: '100',
        onHighWater: id => { persisted = id; },
        loginFn: async () => ({ sessionId: 'S', region: '1', lb: '8', host: 'h' }),
        loginAlarmFn: async () => ({ result: '0', cookie: 'c' }),
        queryFn: async () => ({ status: 200, result: '0', maxId: '101', records: [{ id: '101', chname: 'Door' }] }),
        log: { debug() {}, info() {}, warn() {} },
    });
    poll._apply(await poll.pollOnce());
    assert.equal(rings.length, 1, 'the entry that arrived during downtime is reported');
    assert.equal(rings[0].id, '101');
    assert.equal(persisted, '101', 'the new baseline is persisted');
});

test('no new baseline value persisted does not re-fire known entries after restart', async () => {
    const rings = [];
    const poll = new DoorbellCloudPoll({
        creds: { account: 'a', password: 'p' },
        onRing: e => rings.push(e),
        alarmUrl: 'https://alarm.test/UserAlarm',
        initialHighWater: '101', // same as newest -> nothing missed
        onHighWater: () => {},
        loginFn: async () => ({ sessionId: 'S', region: '1', lb: '8', host: 'h' }),
        loginAlarmFn: async () => ({ result: '0', cookie: 'c' }),
        queryFn: async () => ({ status: 200, result: '0', maxId: '101', records: [{ id: '101' }] }),
        log: { debug() {}, info() {}, warn() {} },
    });
    poll._apply(await poll.pollOnce());
    poll._apply(await poll.pollOnce());
    assert.equal(rings.length, 0);
});

test('no records / null maxId never fires', async () => {
    const rings = [];
    const poll = makePoll([{ result: '0', maxId: null, records: [] }], e => rings.push(e));
    poll._apply(await poll.pollOnce());
    poll._apply(await poll.pollOnce());
    assert.equal(rings.length, 0);
});
