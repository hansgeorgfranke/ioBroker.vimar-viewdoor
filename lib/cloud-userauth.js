'use strict';
/**
 * Quvii userauth login. The app logs in here (separately from the OAuth grant)
 * and gets back the account id, which is the userId that pushTokenV2 needs so the
 * cloud routes this account's rings to our token (QvAuthManager sets
 * SDKVariates.ACCOUNT_ID from UserLoginResp.content.accountId, and QvAlarmCore
 * calls refreshToken(ACCOUNT_ID)).
 *
 * Reconstructed from the decompiled app and the open-source Golmar/Quvii project
 * (same infrastructure). Account servers are r<region>-<lb>-sec.qvcloud.net; the
 * account lives on exactly one region/lb, discovered by trying candidates.
 */
const https = require('node:https');

const SEC_HOST = (region, lb) => `r${region}-${lb}-sec.qvcloud.net`;
const LOGIN_PATH = '/auth/user?jus_duplex=up';
const LB_CANDIDATES = ['8', '5', '4', '1', '3', '7', '6', '2', '9'];
const REGION_CANDIDATES = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
const LOGIN_WRONG_REGION = '100101000';
const CLIENT_TYPE = '3';
const TIMEOUT_MS = 15000;

class CloudUserAuthError extends Error {}

function xmlEscape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Build the <envelope> login body (matches the app / golmar exactly). */
function buildLoginBody({ account, password, region, appId, oemId, clientId, clientType = CLIENT_TYPE }) {
    const client =
        `<client><app>${xmlEscape(appId)}</app><id>${xmlEscape(clientId)}</id>` +
        `<oem>${xmlEscape(oemId)}</oem><type>${xmlEscape(clientType)}</type></client>`;
    const header = `${client}<command>login</command><flag>tdkcloud</flag><seq>1</seq><user-data></user-data><version>v1.13</version>`;
    const inner =
        `<account>${xmlEscape(account)}</account><auth-code></auth-code>` +
        `<ip-region-id>${xmlEscape(region)}</ip-region-id>` +
        `<password>${xmlEscape(password)}</password><auth-type>0</auth-type>`;
    return (
        '<?xml version="1.0" encoding="UTF-8"?><envelope>' +
        `<content class="com.quvii.qvweb.userauth.bean.request.LoginReqContent">${inner}</content>` +
        `<header>${header}</header></envelope>`
    );
}

function postXml(host, path, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            { host, port: 443, path, method: 'POST', headers: { 'Content-Type': 'application/xml' }, timeout: TIMEOUT_MS },
            res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
            },
        );
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new CloudUserAuthError('request timed out')));
        req.write(body);
        req.end();
    });
}

function pick(text, tag) {
    const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text);
    return m ? m[1] : null;
}

/**
 * Log in and return { accountId, token, ipRegionId, region, lb }.
 *
 * @param {object} o {account, password, appId, oemId, clientId, region, httpFn, log}
 */
async function login(o) {
    const httpFn = o.httpFn || postXml;
    const log = o.log || (() => {});
    const regions = [o.region, ...REGION_CANDIDATES.filter(r => r !== o.region)].filter(Boolean);
    let lastResult = null;
    for (const region of regions) {
        const body = buildLoginBody({
            account: o.account,
            password: o.password,
            region,
            appId: o.appId,
            oemId: o.oemId,
            clientId: o.clientId,
            clientType: o.clientType,
        });
        for (const lb of LB_CANDIDATES) {
            const host = SEC_HOST(region, lb);
            let res;
            try {
                res = await httpFn(host, LOGIN_PATH, body);
            } catch (err) {
                log(`userauth ${host}: ${err.message}`);
                continue; // host does not exist / unreachable
            }
            const sessionId = pick(res.text, 'id'); // inside <session><id>…</id>
            const hasSession = /<session>/.test(res.text) && sessionId;
            if (hasSession) {
                const accountId = pick(res.text, 'account-id') || pick(res.text, 'accountId') || pick(res.text, 'accountid');
                const token = pick(res.text, 'token');
                const ipRegionId = pick(res.text, 'ip-region-id') || region;
                log(`userauth ok on ${host}: accountId=${accountId || '?'} ipRegionId=${ipRegionId}`);
                return { accountId, token, sessionId, ipRegionId, region, lb, host };
            }
            const result = pick(res.text, 'result');
            lastResult = result || `http ${res.status}`;
            if (result === LOGIN_WRONG_REGION) {
                break; // this region refused the account (redirect); go to next region
            }
            log(`userauth ${host}: not accepted (result=${lastResult})`);
            // some other refusal on a live host: try next lb then next region
        }
    }
    throw new CloudUserAuthError(
        `userauth login not accepted by any region (last result: ${lastResult || 'none reached'})`,
    );
}

module.exports = { login, buildLoginBody, CloudUserAuthError, SEC_HOST };
