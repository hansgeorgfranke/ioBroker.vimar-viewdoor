'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { parseServers, toBaseUrl, buildQuery } = require('../lib/cloud-discovery');

const SAMPLE = '<envelope><content>' +
    '<server><server-type>userapp</server-type><url>r1-2.qvcloud.net</url><uri>/auth/user</uri><param></param></server>' +
    '<server><server-type>alarmapp</server-type><url>https://r1-2-alarm.qvcloud.net:8443</url><uri></uri></server>' +
    '<server><server-type>p2papp</server-type><url>mqtts://r1-2-p2p.qvcloud.net:8883</url><param>username=AAA&password=BBB</param></server>' +
    '</content></envelope>';

test('buildQuery emits a query-hlrv2 envelope with oem and client-id', () => {
    const q = buildQuery({ oemId: 'G0078', clientId16: 'f29befebc18d754d' });
    assert.match(q, /<command>query-hlrv2<\/command>/);
    assert.match(q, /<server-type>userapp,alarmapp/);
    assert.match(q, /<oem>G0078<\/oem>/);
    assert.match(q, /<client-id>f29befebc18d754d<\/client-id>/);
});

test('parseServers maps each server-type to url/uri/param', () => {
    const s = parseServers(SAMPLE);
    assert.equal(s.userapp.url, 'r1-2.qvcloud.net');
    assert.equal(s.userapp.uri, '/auth/user');
    assert.equal(s.alarmapp.url, 'https://r1-2-alarm.qvcloud.net:8443');
    assert.match(s.p2papp.param, /username=AAA/);
});

test('toBaseUrl normalises scheme, port and uri', () => {
    const s = parseServers(SAMPLE);
    assert.equal(toBaseUrl(s.userapp), 'https://r1-2.qvcloud.net/auth/user');
    assert.equal(toBaseUrl(s.alarmapp), 'https://r1-2-alarm.qvcloud.net:8443');
    assert.equal(toBaseUrl(s.p2papp), 'https://r1-2-p2p.qvcloud.net:8883');
    assert.equal(toBaseUrl(undefined), '');
    assert.equal(toBaseUrl({ url: '' }), '');
});
