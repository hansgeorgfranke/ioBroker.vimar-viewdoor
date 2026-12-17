'use strict';
/**
 * Quvii cloud server discovery (the "mst" / hlrv2 service).
 *
 * The app does NOT hardcode the per-OEM server hosts (userapp/login, alarmapp,
 * p2papp, oauth2, openapi, …). It fetches them from a single global endpoint:
 *
 *     GET https://global.qvcloud.net/mst/query
 *     <envelope><header><flag>tdkcloud</flag><command>query-hlrv2</command><seq>1</seq></header>
 *       <content><server-type>userapp,alarmapp,…</server-type><oem>OEM</oem>
 *       <devid></devid><public-ip></public-ip><client-id>16hex</client-id>
 *       <regionid>0</regionid><version>V</version></content></envelope>
 *
 * The response lists <server> entries, each with <server-type>, <url>, <uri>,
 * <param>. This is plain HTTPS (the service presents a cert that does not match
 * the hostname, and the app does not verify it), so unlike the native P2P
 * address lookup it can be reproduced directly - which is what lets us find the
 * alarm server that serves the call log ("Ruf-Protokoll").
 *
 * Reconstructed from the decompiled app and the open-source Balter/Quvii HA
 * project (identical infrastructure).
 */
const https = require('node:https');
const { URL } = require('node:url');

const DISCOVERY_HOST = 'global.qvcloud.net';
const DISCOVERY_PATH = '/mst/query';
const DEFAULT_TYPES = 'userapp,alarmapp,p2papp,natcheck,appinfo,oauth2,log,openapi';
const TIMEOUT_MS = 15000;

function buildQuery({ oemId, clientId16, version = 'v1.13', serverTypes = DEFAULT_TYPES }) {
    return (
        '<?xml version="1.0" encoding="UTF-8"?><envelope><header>' +
        '<flag>tdkcloud</flag><command>query-hlrv2</command><seq>1</seq></header>' +
        `<content><server-type>${serverTypes}</server-type>` +
        `<oem>${oemId}</oem><devid></devid><public-ip></public-ip>` +
        `<client-id>${clientId16}</client-id><regionid>0</regionid><version>${version}</version>` +
        '</content></envelope>'
    );
}

function httpGetBody(host, path, body) {
    const buf = Buffer.from(body || '', 'utf8');
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                host, port: 443, path, method: 'GET',
                headers: {
                    Host: host,
                    'Content-Type': 'application/xml;charset=utf-8',
                    // Must be a sized body, not chunked: the discovery service reads
                    // the GET body only with an explicit Content-Length (otherwise it
                    // replies "Request Body Is Empty Or Content-Type Check Failed").
                    'Content-Length': buf.length,
                },
                timeout: TIMEOUT_MS,
                rejectUnauthorized: false, // the discovery cert does not match the host; the app skips the check too
            },
            res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
            },
        );
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('discovery request timed out')));
        if (buf.length) { req.write(buf); }
        req.end();
    });
}

/** Parse the discovery answer into { serverType: {url, uri, param} }. */
function parseServers(xml) {
    const out = {};
    const re = /<server>([\s\S]*?)<\/server>/gi;
    let m;
    while ((m = re.exec(xml)) !== null) {
        const b = m[1];
        const type = (/<server-type>([^<]*)<\/server-type>/i.exec(b) || [])[1];
        if (!type) { continue; }
        out[type] = {
            url: (/<url>([^<]*)<\/url>/i.exec(b) || [])[1] || '',
            uri: (/<uri>([^<]*)<\/uri>/i.exec(b) || [])[1] || '',
            param: (/<param>([^<]*)<\/param>/i.exec(b) || [])[1] || '',
        };
    }
    return out;
}

/** Join a discovered {url, uri} into a base URL (https), tolerating odd schemes. */
function toBaseUrl(entry) {
    if (!entry || !entry.url) { return ''; }
    let url = entry.url.trim();
    // discovery urls can be mqtts://host:port, host:port, or https://host[:port]
    url = url.replace(/^mqtts?:\/\//, 'https://');
    if (!/^https?:\/\//.test(url)) { url = `https://${url}`; }
    try {
        const base = new URL(url);
        if (entry.uri) {
            base.pathname = `/${String(entry.uri).replace(/^\/+/, '')}`;
        }
        return base.toString().replace(/\/+$/, '');
    } catch {
        return url.replace(/\/+$/, '');
    }
}

/**
 * Discover the OEM's server map.
 * @returns {Promise<{servers:object, raw:string, status:number}>}
 */
async function discoverServers({ oemId, clientId16, version, serverTypes, httpFn, log } = {}) {
    const get = httpFn || httpGetBody;
    const body = buildQuery({ oemId, clientId16, version, serverTypes });
    const res = await get(DISCOVERY_HOST, DISCOVERY_PATH, body);
    const servers = parseServers(res.text);
    if (log) { log(`discovery (http ${res.status}): ${Object.keys(servers).join(',') || 'no servers'}`); }
    return { servers, raw: res.text, status: res.status };
}

module.exports = {
    discoverServers,
    parseServers,
    toBaseUrl,
    buildQuery,
    DISCOVERY_HOST,
    DISCOVERY_PATH,
};
