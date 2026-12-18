'use strict';
/**
 * Quvii cloud call/alarm log ("Ruf-Protokoll").
 *
 * The monitor itself stores nothing locally (get.record.* is empty, recording is
 * off), but every ring is written to the cloud alarm log. The app reads it with
 * the `client-query-recordlist` command (com.quvii.qvweb.Alarm, AlarmRequestHelper).
 *
 * Transport is plain HTTPS XML, the same envelope the userauth login and
 * get-device-list use (flag=tdkcloud + the userauth <session>), so we reuse the
 * session from lib/cloud-userauth.js and the sec server it logged in on.
 *
 * The exact request tag names and the serving host could not be recovered with
 * certainty from the (annotation-stripped) decompiled app, so this module logs
 * the full raw request and response and accepts several tag spellings on parse.
 * tools/alarm-test.js is the one-shot probe used to confirm the format live.
 *
 * Reconstructed from the decompiled Vimar app and the open-source Golmar/Quvii
 * project (identical infrastructure).
 */
const https = require('node:https');
const { URL } = require('node:url');

const QUERY_PATH = '/auth/user?jus_duplex=up'; // sec server dispatches on <command>
const TIMEOUT_MS = 15000;
const CONTENT_CLASS = 'com.quvii.qvweb.Alarm.bean.request.AlarmListQueryReqContent';

class CloudAlarmError extends Error {}

function xmlEscape(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Build the client-query-recordlist envelope.
 *
 * Kept deliberately minimal: empty maxid + first page returns the newest records
 * across all of the account's devices, which is all ring detection needs. An
 * optional device id narrows it to one entrance when we know the device id.
 */
function buildQueryBody({ session, maxId = '0', pageNum = 0, pageLineNum = 15, deviceId = '', eventType = '', start = '', end = '' }) {
    // The Alarm Header bean has ONLY command/flag/seq/session - no <client>,
    // <user-data> or <version> (unlike the userauth login header). An extra
    // element makes the strict simpleframework parser reject it (error 100004).
    const header =
        `<command>client-query-recordlist</command><flag>tdkcloud</flag>` +
        `<seq>0</seq><session>${xmlEscape(session)}</session>`;
    // Field -> @Element names (from the decompiled bean): maxId=maxid (String),
    // pageNum=pageno (int), pageLineNum=pagelinenum (int), alarmListFilter=filter.
    // The app ALWAYS sends <maxid> (empty for the first page) AND a full <filter>
    // (Device=<devid> inline <id> list, Event=<event> inline <type> list,
    // Period=<peroid> — note the server's spelling — with <start>/<end>). Omitting
    // them makes the alarm server answer 1013 (ALARM_RESULT_DATA_ERROR).
    const devXml = deviceId ? `<id>${xmlEscape(deviceId)}</id>` : '';
    const evtXml = eventType != null && eventType !== '' ? `<type>${xmlEscape(eventType)}</type>` : '';
    const perXml = start && end ? `<start>${xmlEscape(start)}</start><end>${xmlEscape(end)}</end>` : '';
    const inner =
        `<maxid>${xmlEscape(maxId == null || maxId === '' ? '0' : maxId)}</maxid>` +
        `<pageno>${pageNum}</pageno><pagelinenum>${pageLineNum}</pagelinenum>` +
        `<filter><devid>${devXml}</devid><event>${evtXml}</event><peroid>${perXml}</peroid></filter>`;
    return (
        '<?xml version="1.0" encoding="UTF-8"?><envelope>' +
        `<content class="${CONTENT_CLASS}">${inner}</content>` +
        `<header>${header}</header></envelope>`
    );
}

function postXml(urlStr, body, insecure, cookie) {
    const u = new URL(urlStr);
    const headers = { 'Content-Type': 'application/xml' };
    if (cookie) { headers.Cookie = cookie; }
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                host: u.hostname,
                port: u.port || 443,
                path: `${u.pathname}${u.search}`,
                method: 'POST',
                headers,
                timeout: TIMEOUT_MS,
                rejectUnauthorized: !insecure, // discovered alarm hosts may use a private CA
            },
            res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => {
                    // Keep the jsessionid the alarm server hands out at client-login.
                    const setC = res.headers['set-cookie'] || [];
                    const jar = setC.map(c => String(c).split(';')[0]).join('; ');
                    resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), cookie: jar });
                });
            },
        );
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new CloudAlarmError('request timed out')));
        req.write(body);
        req.end();
    });
}

/** Build the client-login envelope that establishes the alarm-server session
 *  (the server replies with a jsessionid cookie that the query then carries). */
function buildLoginBody({ session, clientId, appId, oemId, clientType = '3', tokenType = 0, token = '', notifyLang = 'en', accountId, authServer }) {
    const tok = token ? `<token>${xmlEscape(token)}</token>` : '';
    const client =
        `<client><id>${xmlEscape(clientId)}</id>${tok}<tokentype>${xmlEscape(tokenType)}</tokentype>` +
        `<type>${xmlEscape(clientType)}</type><oemid>${xmlEscape(oemId)}</oemid>` +
        `<appid>${xmlEscape(appId)}</appid><notifylang>${xmlEscape(notifyLang)}</notifylang></client>`;
    const account = `<account><id>${xmlEscape(accountId)}</id><authserver>${xmlEscape(authServer)}</authserver></account>`;
    const header =
        `<command>client-login</command><flag>tdkcloud</flag>` +
        `<seq>0</seq><session>${xmlEscape(session)}</session>`;
    return (
        '<?xml version="1.0" encoding="UTF-8"?><envelope>' +
        `<content class="com.quvii.qvweb.Alarm.bean.request.AlarmLoginReqContent">${client}${account}</content>` +
        `<header>${header}</header></envelope>`
    );
}

/** Host (no scheme/port) for the alarm <authserver> field. */
function authServerOf(alarmUrl) {
    try { return new URL(alarmUrl).hostname; } catch { return ''; }
}

/**
 * Log in to the alarm server. Returns the session cookie to carry on the query.
 * @returns {Promise<{result:string|null, cookie:string, raw:string, status:number}>}
 */
async function alarmLogin(o) {
    const log = o.log || (() => {});
    const url = queryUrl(o);
    const body = buildLoginBody({
        session: o.session,
        clientId: o.clientId,
        appId: o.appId,
        oemId: o.oemId,
        clientType: o.clientType,
        tokenType: o.tokenType != null ? o.tokenType : 0,
        token: o.token || '',
        notifyLang: o.notifyLang || 'en',
        accountId: o.accountId,
        authServer: o.authServer || authServerOf(url),
    });
    const httpFn = o.httpFn || ((u, b, c) => postXml(u, b, o.insecureTls, c));
    const res = await httpFn(url, body, null);
    const result = pick(res.text, 'result');
    log(`alarm login ${url}: result=${result} cookie=${res.cookie ? 'set' : 'none'}`);
    log(`alarm login raw (http ${res.status}): ${String(res.text).slice(0, 400)}`);
    return { result, cookie: res.cookie || '', raw: res.text, status: res.status };
}

/** Build the full query URL. With an explicit alarm base, POST to it + "UserAlarm"
 *  (the AlarmApi @POST path); otherwise fall back to the sec host dispatcher. */
function queryUrl({ alarmUrl, host }) {
    if (alarmUrl) {
        const base = String(alarmUrl).replace(/\/+$/, '');
        // The discovery uri is already /UserAlarm, so don't double it; only append
        // it when a manually-entered base omits it.
        return /\/UserAlarm$/i.test(base) ? base : `${base}/UserAlarm`;
    }
    return `https://${host}${QUERY_PATH}`;
}

function pick(text, tag) {
    const m = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(text);
    return m ? m[1] : null;
}
function pickAny(text, tags) {
    for (const t of tags) {
        const v = pick(text, t);
        if (v !== null && v !== '') { return v; }
    }
    return null;
}

/**
 * Split the response into per-record blocks and parse the fields we care about.
 * Accepts the wire tag spellings seen in the decompiled response beans
 * (alarmid/chno/chname/devid/event/answered/resurl) with a few fallbacks.
 */
function parseRecords(text) {
    const out = [];
    // Response: <content><maxid/>…<record> <data>…</data> <data>…</data> </record></content>
    // AlarmListQueryResp$Record.alarmList is an inline @ElementList name="data",
    // so each call/alarm entry is a <data>…</data> block.
    const blockRe = /<data\b[^>]*>([\s\S]*?)<\/data>/gi;
    let m;
    while ((m = blockRe.exec(text)) !== null) {
        const b = m[1];
        const id = pickAny(b, ['id', 'alarmid']);
        if (!id) { continue; }
        out.push({
            id,
            alarmId: pickAny(b, ['alarmid']) || id,
            event: pickAny(b, ['event']),
            time: pickAny(b, ['time']),
            chno: pickAny(b, ['chno']),
            chname: pickAny(b, ['chname']),
            devId: pickAny(b, ['devid']),
            answered: pickAny(b, ['answered']),
            resUrl: pickAny(b, ['recordresurl', 'recordsubresurl']),
            info: pickAny(b, ['alarminfo']),
            source: pickAny(b, ['alarmsource']),
            sourceName: pickAny(b, ['alarmsourcename']),
            entranceKeyName: pickAny(b, ['entrancekeyname']),
        });
    }
    return out;
}

/**
 * Query the cloud record list once.
 *
 * @param {object} o {host, appId, oemId, clientId, clientType, session, maxId,
 *                     pageNum, pageLineNum, deviceId, httpFn, log}
 * @returns {Promise<{result:string|null, maxId:string|null, records:Array, raw:string, status:number}>}
 */
async function queryRecordList(o) {
    const log = o.log || (() => {});
    const url = queryUrl(o);
    const body = buildQueryBody(o);
    const httpFn = o.httpFn || ((u, b, c) => postXml(u, b, o.insecureTls, c));
    log(`alarm query -> ${url} (cookie=${o.cookie ? 'yes' : 'no'})`);
    const res = await httpFn(url, body, o.cookie || null);
    const result = pick(res.text, 'result');
    const maxId = pickAny(res.text, ['maxid', 'maxId']);
    const records = parseRecords(res.text);
    log(`alarm query: result=${result} maxid=${maxId || '-'} records=${records.length}`);
    log(`alarm query raw (http ${res.status}): ${String(res.text).slice(0, 400)}`);
    return { result, maxId, records, raw: res.text, status: res.status };
}

module.exports = { queryRecordList, alarmLogin, buildQueryBody, buildLoginBody, parseRecords, queryUrl, authServerOf, CloudAlarmError, QUERY_PATH };
