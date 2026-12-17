#!/usr/bin/env node
'use strict';
/**
 * Probe for the Quvii cloud call log ("Ruf-Protokoll").
 *
 * The account returned by the Vimar SSO (getAccount) is bound to the EXACT
 * clientId used in the authorize URL that created it. userauth login therefore
 * only succeeds with that same clientId - a different one is rejected with
 * 100101141 (EmErrRefreshTokenLostOrIllegalClientId). So getAccount and login
 * must use ONE clientId.
 *
 * Two steps:
 *
 *   A) Get a fresh account bound to a known clientId:
 *        node tools/alarm-test.js --authurl --client 003-2078-<16byteHEX>
 *      Open the printed URL, sign in, and read {account, password} from the
 *      JSON the browser shows at the callback.
 *
 *   B) Log in + query the call log with the SAME clientId:
 *        node tools/alarm-test.js --client 003-2078-<16byteHEX> \
 *             --account '[vimar]NNNNNN' --password '<64 chars>' --region 1
 *      (ring the doorbell, run again, compare the newest id)
 *
 * --client must be the exact value from the authorize URL (e.g. the one your
 * adapter shows in doorbell.authorizeUrl). --type defaults to 3, --appid 2078,
 * --oem G0078, --region 1.
 */
const crypto = require('node:crypto');
const cloudUserAuth = require('../lib/cloud-userauth');
const cloudAlarm = require('../lib/cloud-alarm');
const cloudLogin = require('../lib/cloud-login');
const cloudDiscovery = require('../lib/cloud-discovery');

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const k = a.slice(2);
            const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
            out[k] = v;
        } else {
            out._.push(a);
        }
    }
    return out;
}

async function main() {
    const args = parseArgs(process.argv);
    const appId = String(args.appid || '2078');
    const oemId = String(args.oem || 'G0078');
    const region = String(args.region || '1');
    const clientType = String(args.type || '3');

    // clientId: use --client verbatim (correct), else fall back to a derived one
    // (works only if the account happened to be created with it).
    let clientId = args.client ? String(args.client) : '';
    if (!clientId) {
        const seed = String(args.account || 'viewdoor');
        const suffix = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32).toUpperCase();
        clientId = `00${clientType}-${appId}-${suffix}`;
        console.log(`WARNING: no --client given; using a DERIVED clientId (${clientId}).`);
        console.log('         Login will fail with 100101141 unless the account was created with it.');
        console.log('         Pass --client with the exact value from your authorize URL.\n');
    }

    if (args.authurl) {
        const url = cloudLogin.buildAuthorizeUrl({
            host: String(args.sso || 'sso.qvcloud.net'),
            oemId,
            clientId,
            clientType,
            region,
        });
        console.log('Open this URL in a browser, sign in, then read {account,password} from the callback JSON:\n');
        console.log(url + '\n');
        console.log(`Then run: node tools/alarm-test.js --client '${clientId}' --account '<account>' --password '<password>' --region ${region}`);
        return;
    }

    const account = args.account || process.env.VIEWDOOR_CLOUD_ACCOUNT;
    const password = args.password || process.env.VIEWDOOR_CLOUD_PASSWORD;
    if (!account || !password) {
        throw new Error('Need --account and --password (or run with --authurl first to obtain them)');
    }
    const log = m => console.log(m);

    console.log(`Logging in (userauth) with clientId=${clientId} ...`);
    const auth = await cloudUserAuth.login({ account, password, appId, oemId, clientId, clientType, region, log });
    const host = auth.host || cloudUserAuth.SEC_HOST(auth.region, auth.lb);
    console.log(`\nLogin OK: host=${host} session=${auth.sessionId} accountId=${auth.accountId || '?'}\n`);

    // Resolve the alarm server via the discovery service, unless one was given.
    let alarmUrl = args.alarmurl ? String(args.alarmurl) : '';
    let insecure = !!args.insecure;
    if (!alarmUrl) {
        const cid16 = require('node:crypto').createHash('sha256').update(clientId).digest('hex').slice(0, 16);
        const disc = await cloudDiscovery.discoverServers({ oemId, clientId16: cid16, log });
        console.log('\n===== discovered servers =====');
        for (const [t, s] of Object.entries(disc.servers)) {
            console.log(`  ${t}: url=${s.url} uri=${s.uri}`);
        }
        alarmUrl = cloudDiscovery.toBaseUrl(disc.servers.alarmapp);
        insecure = true; // discovered hosts often present a non-matching cert
        console.log(`\nUsing alarmapp base: ${alarmUrl || '(none found)'}\n`);
    }

    // The alarm server has its own cookie session: client-login first.
    let cookie = '';
    if (alarmUrl) {
        const li = await cloudAlarm.alarmLogin({
            alarmUrl, insecureTls: insecure,
            session: auth.sessionId, accountId: auth.accountId,
            clientId, appId, oemId, clientType, log,
        });
        cookie = li.cookie;
        console.log(`\nalarm login result=${li.result} cookie=${cookie || '(none)'}\n`);
    }

    const res = await cloudAlarm.queryRecordList({
        host,
        alarmUrl,
        insecureTls: insecure,
        cookie,
        appId, oemId, clientId, clientType,
        session: auth.sessionId,
        pageLineNum: Number(args.lines) || 15,
        deviceId: args.device ? String(args.device) : '',
        log,
    });

    console.log(`\n===== parsed =====`);
    console.log(`result=${res.result}  maxId=${res.maxId}  records=${res.records.length}`);
    for (const r of res.records.slice(0, 10)) {
        console.log(`  id=${r.id} event=${r.event} time=${r.time} chno=${r.chno} name=${r.chname || ''} answered=${r.answered} url=${r.resUrl || ''}`);
    }
    if (!res.records.length) {
        console.log('\nNo records parsed. Paste the raw response above so the tags can be aligned.');
    } else {
        console.log('\nRing the doorbell, run again, and check the newest id grew.');
    }
}

main().catch(e => {
    console.error('ERROR:', e.message);
    process.exit(1);
});
