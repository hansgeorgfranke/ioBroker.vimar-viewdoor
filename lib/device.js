'use strict';
/**
 * Device status over HTTPS (port 443, POST /tdkcgi, command get.device.status).
 *
 * The monitor uses a private vendor CA, so the certificate cannot be verified
 * normally. Instead its SHA-256 fingerprint is pinned: it is compared BEFORE any
 * credential is sent (same behaviour as the Home Assistant integration).
 */
const crypto = require('node:crypto');
const https = require('node:https');
const tls = require('node:tls');
const { XMLParser } = require('fast-xml-parser');

const MAX_RESPONSE_BYTES = 1024 * 1024;

class AuthenticationError extends Error {}
class CertificateChangedError extends Error {}
class InvalidDeviceError extends Error {}

/** @param {string} value */
function normalizeFingerprint(value) {
    return String(value || '')
        .replace(/[:\s]/g, '')
        .toLowerCase();
}

/**
 * Same bytes as Python's ElementTree serialization used by the HA integration.
 *
 * @param {string} password raw numeric device password
 */
function buildStatusEnvelope(password) {
    return buildEnvelope(password, 'get.device.status');
}

/** SHA-256 hex of the numeric device password, as the monitor expects it. */
function hashPassword(password) {
    return crypto.createHash('sha256').update(password, 'utf8').digest('hex');
}

/**
 * Generic /tdkcgi envelope. With empty content the bytes equal buildStatusEnvelope().
 *
 * @param {string} password raw numeric device password
 * @param {string} command e.g. get.device.attachInfo
 * @param {string} [contentXml] inner XML of <content>, already escaped
 */
function buildEnvelope(password, command, contentXml = '') {
    if (!/^[a-zA-Z0-9.]+$/.test(command)) {
        throw new Error('Invalid command name');
    }
    const content = contentXml ? `<content>${contentXml}</content>` : '<content />';
    return (
        `<envelope><body><command>${command}</command>${content}</body>` +
        `<header><security>username</security><username>adminapp2</username><password>${hashPassword(password)}</password>` +
        '<passwordencode>1</passwordencode></header></envelope>'
    );
}

/**
 * @param {object} o
 * @param {string} o.host
 * @param {number} o.port
 * @param {number} o.timeoutMs
 * @param {boolean} o.allowLegacyTls
 * @returns {Promise<tls.TLSSocket>}
 */
function connectTls({ host, port, timeoutMs, allowLegacyTls }) {
    return new Promise((resolve, reject) => {
        const options = { host, port, rejectUnauthorized: false };
        if (allowLegacyTls) {
            options.minVersion = 'TLSv1';
            options.ciphers = 'DEFAULT@SECLEVEL=0';
        }
        const socket = tls.connect(options);
        const timer = setTimeout(() => socket.destroy(new Error('TLS connect timeout')), timeoutMs);
        socket.once('secureConnect', () => {
            clearTimeout(timer);
            socket.removeAllListeners('error');
            resolve(socket);
        });
        socket.once('error', err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

/**
 * @param {tls.TLSSocket} socket already connected and pinned
 * @param {string} host
 * @param {number} port
 * @param {string} body
 * @param {number} timeoutMs
 * @returns {Promise<{status: number, body: Buffer}>}
 */
function postOverSocket(socket, host, port, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        // An agent that hands out the already pinned socket (a plain createConnection
        // option is ignored when an agent is involved and would re-connect unpinned).
        class PinnedAgent extends https.Agent {
            createConnection() {
                return socket;
            }
        }
        const req = https.request(
            {
                agent: new PinnedAgent({ keepAlive: false }),
                host,
                port,
                method: 'POST',
                path: '/tdkcgi',
                headers: {
                    'Content-Type': 'application/xml',
                    'Content-Length': Buffer.byteLength(body),
                    Connection: 'close',
                },
            },
            res => {
                const chunks = [];
                let size = 0;
                res.on('data', chunk => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) {
                        req.destroy(new Error('Device response too large'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
                res.on('error', reject);
            },
        );
        req.setTimeout(timeoutMs, () => req.destroy(new Error('Device request timeout')));
        req.on('error', reject);
        req.end(body);
    });
}

/**
 * Read device metadata and the per-session stream key.
 *
 * @param {object} o
 * @param {string} o.host IP address
 * @param {string} o.password numeric View Door device password
 * @param {string} [o.fingerprint] pinned SHA-256 (empty = first use, will be returned)
 * @param {number} [o.port]
 * @param {number} [o.timeoutMs]
 * @param {boolean} [o.allowLegacyTls]
 * @returns {Promise<{fingerprint: string, identifier: string, model: string, firmware: string, key: string}>}
 */
async function readStatus({ host, password, fingerprint = '', port = 443, timeoutMs = 5000, allowLegacyTls = false }) {
    if (!password || !/^\d+$/.test(password)) {
        throw new InvalidDeviceError('Enter the numeric View Door device password');
    }
    const socket = await connectTls({ host, port, timeoutMs, allowLegacyTls });
    try {
        const cert = socket.getPeerCertificate(true);
        if (!cert || !cert.raw) {
            throw new Error('The device presented no certificate');
        }
        const seen = crypto.createHash('sha256').update(cert.raw).digest('hex');
        const pinned = normalizeFingerprint(fingerprint);
        if (pinned && seen !== pinned) {
            throw new CertificateChangedError('The device certificate changed');
        }

        const { status, body } = await postOverSocket(socket, host, port, buildStatusEnvelope(password), timeoutMs);
        if (status === 401 || status === 403) {
            throw new AuthenticationError('Device password rejected');
        }
        if (status !== 200) {
            throw new Error(`Device returned HTTP ${status}`);
        }
        const doc = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: true }).parse(
            body.toString('utf8'),
        );
        const root = doc && doc.envelope;
        const bodyNode = root && root.body;
        const error = bodyNode && bodyNode.error !== undefined ? String(bodyNode.error) : 'missing';
        if (['401', '-3', '-4', '-45'].includes(error)) {
            throw new AuthenticationError('Device password rejected');
        }
        if (error !== '0') {
            throw new Error('Device rejected the status request');
        }
        const content = (bodyNode && bodyNode.content) || {};
        const info = content.info || {};
        const identifier = String(info.mac || '')
            .replace(/:/g, '')
            .toLowerCase();
        const key = String(content.key || '');
        if (!identifier || Buffer.byteLength(key, 'utf8') !== 32) {
            throw new InvalidDeviceError('This monitor did not supply the expected metadata/key');
        }
        return {
            fingerprint: seen,
            identifier,
            model: String(info.model || 'Vimar View Door'),
            firmware: String(info.version || ''),
            key,
        };
    } finally {
        socket.destroy();
    }
}

/**
 * Send any /tdkcgi command over a pinned TLS connection and return the raw reply.
 * The certificate is checked BEFORE the credential is sent, exactly like readStatus().
 *
 * @param {object} o
 * @param {string} o.host
 * @param {string} o.password raw numeric device password
 * @param {string} o.command
 * @param {string} [o.contentXml]
 * @param {string} [o.fingerprint] pinned SHA-256; empty = only report what the device shows
 * @param {number} [o.port]
 * @param {number} [o.timeoutMs]
 * @param {boolean} [o.allowLegacyTls]
 * @returns {Promise<{fingerprint: string, status: number, body: string, error: string|null}>}
 */
async function sendCommand({
    host,
    password,
    command,
    contentXml = '',
    fingerprint = '',
    port = 443,
    timeoutMs = 5000,
    allowLegacyTls = false,
}) {
    if (!password || !/^\d+$/.test(password)) {
        throw new InvalidDeviceError('Enter the numeric View Door device password');
    }
    const envelope = buildEnvelope(password, command, contentXml);
    const socket = await connectTls({ host, port, timeoutMs, allowLegacyTls });
    try {
        const cert = socket.getPeerCertificate(true);
        if (!cert || !cert.raw) {
            throw new Error('The device presented no certificate');
        }
        const seen = crypto.createHash('sha256').update(cert.raw).digest('hex');
        const pinned = normalizeFingerprint(fingerprint);
        if (pinned && seen !== pinned) {
            throw new CertificateChangedError('The device certificate changed');
        }
        const { status, body } = await postOverSocket(socket, host, port, envelope, timeoutMs);
        const text = body.toString('utf8');
        const m = /<error>\s*(-?\d+)\s*<\/error>/.exec(text) || /"error"\s*:\s*"?(-?\d+)/.exec(text);
        return { fingerprint: seen, status, body: text, error: m ? m[1] : null };
    } finally {
        socket.destroy();
    }
}

module.exports = {
    AuthenticationError,
    CertificateChangedError,
    InvalidDeviceError,
    normalizeFingerprint,
    hashPassword,
    buildEnvelope,
    buildStatusEnvelope,
    readStatus,
    sendCommand,
};
