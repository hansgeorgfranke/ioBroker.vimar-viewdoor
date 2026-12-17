'use strict';
/**
 * Vimar third-party (SSO) login, rebuilt to mirror what the app does in its
 * WebView. Reconstructed from the decompiled app (V2.2.11); no vendor code.
 *
 * The app's flow (com.quvii.qvweb.login.QvThirdPartyLoginManager +
 * com.quvii.qvfun.publico.sdk.UserHelper):
 *
 *   1. getLoginUrl: build the authorize URL on the SSO host (sso.qvcloud.net):
 *        https://sso.qvcloud.net/vimar/usrpwd/authorize?oem=<OEM_ID>&client_type=<t>&client_id=<clientId>&rgn=<region>
 *      The app opens this in a WebView; the user signs in on Vimar's own page.
 *      (Host and param set confirmed from a live capture of the app.)
 *   2. On success the WebView is redirected to a callback URL carrying the
 *      result. The app reads that redirect URL ("Received empty or null
 *      redirect url" guards the empty case).
 *   3. thirdLogin -> getAccount(redirectUrl): a plain GET of that redirect URL
 *      returns a JSON GetAccountResp { account, password, result }. Those are
 *      the INTERNAL Quvii credentials, which then drive the normal OAuth grant.
 *
 * We cannot drive Vimar's login page headlessly (it is Vimar's identity
 * provider, with its own form/cookies), so step 2 stays interactive: the
 * adapter hands the user the authorize URL, the user signs in in a browser and
 * returns the final redirect URL. Everything else is automated here.
 *
 * STATUS: reconstructed from static analysis, not verified against the live
 * service (qvcloud.net is unreachable from the build environment). Field names
 * for GetAccountResp are taken from the decompiled bean.
 */
const https = require('node:https');
const { URL } = require('node:url');

const THIRD_LOGIN_PATH = 'vimar/usrpwd/authorize';
const TIMEOUT_MS = 15000;

class CloudLoginError extends Error {}

/**
 * Build the authorize URL the user opens in a browser.
 * @param {object} o
 * @param {string} o.host       SSO host, normally sso.qvcloud.net
 * @param {string} o.oemId      e.g. "G0078"
 * @param {string} o.clientId   ALARM_CLIENT_ID, e.g. "003-2078-<deviceSuffix>"
 * @param {string} [o.clientType] e.g. "3" (Android phone); the app sends it as client_type
 * @param {string} [o.region]   ip region id for &rgn=
 * @returns {string}
 */
function buildAuthorizeUrl({ host, oemId, clientId, clientType, region }) {
    const base = `https://${String(host).replace(/^https?:\/\//, '').replace(/\/+$/, '')}/${THIRD_LOGIN_PATH}`;
    const u = new URL(base);
    // Order mirrors the app: oem, client_type, client_id, rgn.
    u.searchParams.set('oem', oemId);
    if (clientType != null && String(clientType).length) {
        u.searchParams.set('client_type', String(clientType));
    }
    u.searchParams.set('client_id', clientId);
    if (region != null && String(region).length) {
        u.searchParams.set('rgn', String(region));
    }
    return u.toString();
}

function httpGet(urlStr, httpFn) {
    if (httpFn) {
        return httpFn(urlStr);
    }
    return new Promise((resolve, reject) => {
        let u;
        try {
            u = new URL(urlStr);
        } catch {
            reject(new CloudLoginError('redirect URL is not a valid URL'));
            return;
        }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
            reject(new CloudLoginError(`cannot fetch a ${u.protocol} URL - paste the final https callback URL`));
            return;
        }
        const req = https.request(
            { host: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: 'GET', timeout: TIMEOUT_MS },
            res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        /* not json */
                    }
                    resolve({ status: res.statusCode, text, json });
                });
            },
        );
        req.on('error', e => reject(new CloudLoginError(`request failed: ${e.message}`)));
        req.on('timeout', () => req.destroy(new CloudLoginError('request timed out')));
        req.end();
    });
}

/**
 * Exchange the browser redirect URL for the internal Quvii credentials.
 * Mirrors QvThirdPartyLoginManager.getAccount: GET the redirect URL, parse a
 * GetAccountResp { account, password, result }.
 *
 * @param {string} redirectUrl the final callback URL copied from the browser
 * @param {typeof httpGet} [httpFn] injectable for tests
 * @returns {Promise<{account:string, password:string}>}
 */
async function fetchAccount(redirectUrl, httpFn) {
    if (!redirectUrl || typeof redirectUrl !== 'string') {
        throw new CloudLoginError('no redirect URL supplied');
    }
    const res = await httpGet(redirectUrl.trim(), httpFn);
    const d = res.json;
    if (!d || typeof d !== 'object') {
        throw new CloudLoginError(`login callback did not return JSON (http ${res.status}): ${String(res.text).slice(0, 160)}`);
    }
    // GetAccountResp may be the object itself or wrapped (result/content/body).
    const body = d.account !== undefined || d.password !== undefined ? d : d.content || d.body || d.result || d;
    const result = d.result !== undefined && typeof d.result !== 'object' ? d.result : body.result;
    if (result !== undefined && result !== 0 && result !== '0' && body.account === undefined) {
        throw new CloudLoginError(`login callback returned result=${result} (sign-in not completed?)`);
    }
    const account = body.account;
    const password = body.password;
    if (!account || !password) {
        throw new CloudLoginError('login callback did not contain account/password - is this the final redirect URL after a successful Vimar sign-in?');
    }
    return { account: String(account), password: String(password) };
}

module.exports = { buildAuthorizeUrl, fetchAccount, THIRD_LOGIN_PATH, CloudLoginError };
