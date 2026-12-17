'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const ua = require('../lib/cloud-userauth');

test('buildLoginBody produces the app/golmar envelope and escapes XML', () => {
    const body = ua.buildLoginBody({
        account: '[vimar]731110', password: 'tok', region: '1', appId: '2078', oemId: 'G0078', clientId: '003-2078-abc',
    });
    assert.match(body, /<content class="com\.quvii\.qvweb\.userauth\.bean\.request\.LoginReqContent">/);
    assert.match(body, /<account>\[vimar\]731110<\/account>/);
    assert.match(body, /<auth-type>0<\/auth-type>/);
    assert.match(body, /<command>login<\/command><flag>tdkcloud<\/flag>/);
    const amp = ua.buildLoginBody({ account: 'a&b', password: 'p<>', region: '1', appId: '2078', oemId: 'G0078', clientId: 'c' });
    assert.match(amp, /<account>a&amp;b<\/account>/);
    assert.match(amp, /<password>p&lt;&gt;<\/password>/);
});

test('login returns accountId from the response and finds the right host', async () => {
    const seen = [];
    const httpFn = async (host, path, body) => {
        seen.push(host);
        if (host === 'r1-8-sec.qvcloud.net') {
            throw new Error('ENOTFOUND'); // first lb candidate does not exist
        }
        if (host === 'r1-5-sec.qvcloud.net') {
            return { status: 200, text: '<envelope><content><account-id>731110</account-id><token>TKN</token><ip-region-id>1</ip-region-id></content><header><session><id>SESS</id></session></header></envelope>' };
        }
        return { status: 200, text: '<envelope><header><result>100101000</result></header></envelope>' };
    };
    const out = await ua.login({
        account: '[vimar]731110', password: 'tok', appId: '2078', oemId: 'G0078', clientId: 'c', region: '1', httpFn,
    });
    assert.equal(out.accountId, '731110');
    assert.equal(out.token, 'TKN');
    assert.equal(out.region, '1');
    assert.equal(out.lb, '5');
});

test('login rejects when no region accepts the account', async () => {
    const httpFn = async () => ({ status: 200, text: '<envelope><header><result>-7</result></header></envelope>' });
    await assert.rejects(
        () => ua.login({ account: 'a', password: 'p', appId: '2078', oemId: 'G0078', clientId: 'c', region: '1', httpFn }),
        /not accepted by any region/,
    );
});
