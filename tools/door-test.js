#!/usr/bin/env node
'use strict';
/**
 * Test tool for the View Door /tdkcgi interface: read channels/locks and (only on
 * explicit request) open a door. Uses lib/device.js, so the certificate is pinned
 * before the password hash is sent.
 *
 * Password: environment variable VIEWDOOR_PASSWORD (preferred, stays out of the
 * shell history) or --password.
 *
 *   node tools/door-test.js --host 192.168.1.50 status
 *   node tools/door-test.js --host 192.168.1.50 --fingerprint <sha256> attachinfo
 *   node tools/door-test.js --host 192.168.1.50 --fingerprint <sha256> qrcode
 *   node tools/door-test.js --host 192.168.1.50 --fingerprint <sha256> get get.device.info
 *   node tools/door-test.js --host 192.168.1.50 --fingerprint <sha256> open --door 1 --lock 1
 *        (dry run: shows the request, sends nothing)
 *   node tools/door-test.js ... open --door 1 --lock 1 --confirm-open
 *        (really opens the door)
 *
 * Options for "open":
 *   --unlock-code <digits>  put this door-unlock code into <content><password> as plain text
 *   --unlock-hash           ... and send it SHA-256 hashed instead
 *   (default: SHA-256 of the device password, as golmar-quvii-ha does)
 *
 * Other options: --port 443, --timeout 8000, --legacy-tls, --raw (print full reply)
 */
const device = require('../lib/device');

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) {
            out._.push(a);
            continue;
        }
        const name = a.slice(2);
        if (['legacy-tls', 'raw', 'confirm-open', 'unlock-hash', 'help'].includes(name)) {
            out[name] = true;
        } else {
            if (i + 1 >= argv.length) {
                throw new Error(`Missing value for --${name}`);
            }
            out[name] = argv[++i];
        }
    }
    return out;
}

/** Hide secrets before anything is printed. */
function mask(text) {
    return String(text)
        .replace(/<(password|key|aespwd|authcode)>[^<]*<\/\1>/gi, '<$1>***</$1>')
        .replace(/"(password|key|aespwd|authcode)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
        .replace(/\b[0-9a-f]{64}\b/gi, '<64-hex ***>');
}

function intArg(args, name, min, max) {
    const v = Number(args[name]);
    if (!Number.isInteger(v) || v < min || v > max) {
        throw new Error(`--${name} must be an integer between ${min} and ${max}`);
    }
    return v;
}

/** get.device.attachInfo arrives as JSON on Golmar; fall back to a rough XML scan. */
function summariseAttachInfo(body) {
    let doc = null;
    try {
        doc = JSON.parse(body);
    } catch {
        const start = body.indexOf('{');
        if (start >= 0) {
            try {
                doc = JSON.parse(body.slice(start));
            } catch {
                doc = null;
            }
        }
    }
    const list = doc && doc.body && doc.body.content && doc.body.content['sub-devlist'];
    if (!Array.isArray(list)) {
        console.log('(Reply is not the JSON format known from Golmar - see raw output above.)');
        return;
    }
    console.log('\nChannels:');
    console.log('  id  type  sub-type  enable  relays  name');
    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const relays = Array.isArray(item.children) ? item.children.length : '-';
        console.log(
            `  ${String(item.id).padEnd(3)} ${String(item.type).padEnd(5)} ${String(item['sub-type']).padEnd(9)} ` +
                `${String(item.enable ?? '-').padEnd(7)} ${String(relays).padEnd(7)} ${item.name ?? ''}`,
        );
    }
    console.log('\nOn Golmar only type=chn / sub-type=cam channels carry door locks.');
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const action = args._[0];
    if (args.help || !action || !args.host) {
        console.log(require('node:fs').readFileSync(__filename, 'utf8').split('*/')[0]);
        process.exit(action ? 0 : 1);
    }
    const password = process.env.VIEWDOOR_PASSWORD || args.password;
    if (!password) {
        throw new Error('Set VIEWDOOR_PASSWORD (or --password) to the numeric device password');
    }
    const common = {
        host: args.host,
        password,
        fingerprint: args.fingerprint || '',
        port: args.port ? intArg(args, 'port', 1, 65535) : 443,
        timeoutMs: args.timeout ? intArg(args, 'timeout', 500, 60000) : 8000,
        allowLegacyTls: !!args['legacy-tls'],
    };

    let command;
    let contentXml = '';
    switch (action) {
        case 'status':
            command = 'get.device.status';
            break;
        case 'attachinfo':
            command = 'get.device.attachInfo';
            break;
        case 'qrcode':
            command = 'get.device.qrcode';
            break;
        case 'get':
            command = args._[1];
            if (!command || !/^get\.[a-zA-Z0-9.]+$/.test(command)) {
                throw new Error('"get" only accepts read commands (get.*)');
            }
            break;
        case 'open': {
            if (!common.fingerprint) {
                throw new Error('For "open" pass --fingerprint (run "status" first to see it)');
            }
            const door = intArg(args, 'door', 0, 255);
            const lock = intArg(args, 'lock', 1, 16);
            let pw = device.hashPassword(password);
            let pwLabel = 'SHA-256 of device password';
            if (args['unlock-code'] !== undefined) {
                if (!/^\d+$/.test(args['unlock-code'])) {
                    throw new Error('--unlock-code must be digits');
                }
                pw = args['unlock-hash'] ? device.hashPassword(args['unlock-code']) : args['unlock-code'];
                pwLabel = args['unlock-hash'] ? 'SHA-256 of unlock code' : 'unlock code (plain)';
            }
            command = 'set.device.opendoor';
            contentXml = `<door>${door}</door><locknumber>${lock}</locknumber><password>${pw}</password>`;
            console.log(`Request: ${command}  door=${door}  lock=${lock}  content password: ${pwLabel}`);
            if (!args['confirm-open']) {
                console.log(mask(device.buildEnvelope(password, command, contentXml)));
                console.log('\nDry run - nothing sent. Add --confirm-open to really open the door.');
                return;
            }
            break;
        }
        case 'records': {
            // Probe the device's local call/ring/record log. Dumps raw XML so we
            // can see which command lists a ring and in what format.
            const pad = n => String(n).padStart(2, '0');
            const now = new Date();
            const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            const ch = args.channel ? intArg(args, 'channel', 1, 16) : 1;
            const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
            const day2 = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
            // 1) Open a picture search -> returns a session <id>.
            const sessContent = `<record><filetype>picture</filetype><occurtype>all</occurtype><channels>${ch}</channels>` +
                `<starttime>${day}T00:00:00</starttime><endtime>${day2}T00:00:00</endtime><stream>all</stream></record>`;
            const sess = await device.sendCommand({ ...common, command: 'get.record.session', contentXml: sessContent });
            console.log(`\n===== get.record.session  (http ${sess.status}, error=${sess.error ?? 'n/a'}) =====`);
            console.log(mask(sess.body));
            const sessionId = (sess.body.match(/<id>([^<]+)<\/id>/) || [])[1];
            if (sess.error === '0' && sessionId) {
                // 2) Page through the session with the id (NOT the channel) - this is
                //    where the ring pictures actually show up.
                console.log(`\n(session id = ${sessionId}; reading get.record.message pages)`);
                for (let page = 1; page <= 6; page++) {
                    const r = await device.sendCommand({ ...common, command: 'get.record.message', contentXml: `<record><id>${sessionId}</id></record>` });
                    const datas = (r.body.match(/<data>/g) || []).length;
                    console.log(`\n----- get.record.message page ${page}  (http ${r.status}, error=${r.error ?? 'n/a'}, ${datas} entr${datas === 1 ? 'y' : 'ies'}) -----`);
                    console.log(mask(r.body));
                    if (r.error !== '0' || datas === 0) { break; }
                }
            } else {
                console.log('\n(no session id -> cannot read get.record.message; see error above)');
            }
            // Fallbacks worth comparing on firmwares that do not log rings as pictures.
            const extra = [
                {
                    cmd: 'get.record.alarmrecord',
                    content: `<record><filetype>all</filetype><stream>all</stream><occurtype>all</occurtype>` +
                        `<channel>${ch}</channel><timestamp>${day} 00:00:00</timestamp></record>`,
                },
                { cmd: 'get.voice.message', content: `<record><channel>${ch}</channel></record>` },
                { cmd: 'get.record.config', content: '' },
            ];
            for (const p of extra) {
                try {
                    const r = await device.sendCommand({ ...common, command: p.cmd, contentXml: p.content });
                    console.log(`\n===== ${p.cmd}  (http ${r.status}, error=${r.error ?? 'n/a'}) =====`);
                    console.log(mask(r.body));
                } catch (e) {
                    console.log(`\n===== ${p.cmd}: ERROR ${e.message} =====`);
                }
            }
            console.log('\nRing the doorbell, then run this again and compare which command gained a new entry.');
            return;
        }
        default:
            throw new Error(`Unknown action "${action}" (status | attachinfo | qrcode | get <cmd> | records | open)`);
    }

    const res = await device.sendCommand({ ...common, command, contentXml });
    if (!common.fingerprint) {
        console.log(`Certificate fingerprint (NOT pinned yet, verify and pass with --fingerprint):\n  ${res.fingerprint}`);
    }
    console.log(`HTTP ${res.status}   error=${res.error ?? 'n/a'}${res.error === '0' ? '  (OK)' : ''}`);
    if (args.raw || action !== 'attachinfo') {
        console.log(mask(res.body));
    }
    if (action === 'attachinfo') {
        if (!args.raw) {
            console.log('(use --raw for the full reply)');
        }
        summariseAttachInfo(res.body);
    }
    if (['401', '-3', '-4', '-45'].includes(String(res.error))) {
        console.log('\nPassword rejected. For "open" try --unlock-code (with and without --unlock-hash).');
    }
}

main().catch(err => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
});
