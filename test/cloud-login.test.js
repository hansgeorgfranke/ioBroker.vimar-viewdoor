'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const login = require('../lib/cloud-login');

test('buildAuthorizeUrl matches the app pattern (host sso.qvcloud.net, client_type)', () => {
    const url = login.buildAuthorizeUrl({
        host: 'sso.qvcloud.net', oemId: 'G0078', clientId: '003-2078-abc', clientType: '3', region: '1',
    });
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://sso.qvcloud.net/vimar/usrpwd/authorize');
    assert.equal(u.searchParams.get('oem'), 'G0078');
    assert.equal(u.searchParams.get('client_type'), '3');
    assert.equal(u.searchParams.get('client_id'), '003-2078-abc');
    assert.equal(u.searchParams.get('rgn'), '1');
});

test('buildAuthorizeUrl tolerates a host with scheme/trailing slash and omits empty region', () => {
    const url = login.buildAuthorizeUrl({ host: 'https://vimar.qvcloud.net/', oemId: 'G0078', clientId: 'c' });
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://vimar.qvcloud.net/vimar/usrpwd/authorize');
    assert.equal(u.searchParams.has('rgn'), false);
});

test('fetchAccount returns account/password from a GetAccountResp', async () => {
    const httpFn = async () => ({ status: 200, json: { account: 'q-123', password: 'secretpw', result: 0 }, text: '' });
    const creds = await login.fetchAccount('https://host/callback?code=x', httpFn);
    assert.deepEqual(creds, { account: 'q-123', password: 'secretpw' });
});

test('fetchAccount unwraps a nested content object', async () => {
    const httpFn = async () => ({ status: 200, json: { result: 0, content: { account: 'a', password: 'b' } }, text: '' });
    assert.deepEqual(await login.fetchAccount('https://h/cb', httpFn), { account: 'a', password: 'b' });
});

test('fetchAccount rejects a failure result', async () => {
    const httpFn = async () => ({ status: 200, json: { result: -1 }, text: '{"result":-1}' });
    await assert.rejects(() => login.fetchAccount('https://h/cb', httpFn), /result=-1|did not contain/);
});

test('fetchAccount rejects a non-JSON body', async () => {
    const httpFn = async () => ({ status: 200, json: null, text: '<html>login</html>' });
    await assert.rejects(() => login.fetchAccount('https://h/cb', httpFn), /did not return JSON/);
});

test('fetchAccount rejects empty input', async () => {
    await assert.rejects(() => login.fetchAccount('', async () => ({})), /no redirect URL/);
});
