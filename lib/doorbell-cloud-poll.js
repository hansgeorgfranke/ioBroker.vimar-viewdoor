'use strict';
/**
 * Cloud ring detection: poll the Quvii cloud call log and fire onRing when a new
 * entry appears. This is the path that works on monitors that do not record
 * locally (the common case) and needs neither the native P2P channel nor FCM.
 *
 *   1. userauth login (lib/cloud-userauth) -> session + the sec server/region.
 *   2. client-query-recordlist (lib/cloud-alarm) every intervalMs.
 *   3. The newest record id ("maxid") is a monotonic high-water mark; a strictly
 *      larger value than the warmed-up baseline means a new call was logged = a
 *      ring. The first poll only establishes the baseline (no ring).
 *
 * Session handling: on an auth-style failure (empty/expired session) we re-login
 * once and retry on the next tick, so a dropped session heals itself.
 */
const cloudUserAuth = require('./cloud-userauth');
const cloudAlarm = require('./cloud-alarm');
const cloudDiscovery = require('./cloud-discovery');

/** Derive a 16-hex discovery client-id from whatever clientId we have. */
function clientId16(clientId) {
    const hex = String(clientId || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    if (hex.length >= 16) { return hex.slice(0, 16); }
    return require('node:crypto').createHash('sha256').update(String(clientId || 'viewdoor')).digest('hex').slice(0, 16);
}

const AUTH_RESULTS = new Set(['401', '100100003', '100100002']); // userauth session invalid/expired
const ALARM_SESSION_ERR = new Set(['1012', '1021']); // alarm-server session/account error -> re-login

/** Compare record ids newest-first. Ids are huge (>2^53), so use BigInt when both
 *  are plain integer strings; fall back to numeric, then lexical. */
function idNewer(a, b) {
    const sa = String(a), sb = String(b);
    if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
        try { return BigInt(sa) > BigInt(sb); } catch { /* fall through */ }
    }
    const na = Number(a), nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) { return na > nb; }
    return sa > sb;
}
function maxId(records, fallback) {
    let m = fallback != null ? fallback : null;
    for (const r of records) {
        if (m === null || idNewer(r.id, m)) { m = r.id; }
    }
    return m;
}

class DoorbellCloudPoll {
    /**
     * @param {object} o
     * @param {object} o.creds {account,password,appId,oemId,clientId,clientType,region}
     * @param {(evt:object)=>void} o.onRing
     * @param {object} [o.log] {debug,info,warn}
     * @param {number} [o.intervalMs]
     * @param {number} [o.warmupPolls]
     * @param {string} [o.deviceId]
     * @param {Function} [o.loginFn]  (for tests) returns {sessionId,region,lb,...}
     * @param {Function} [o.queryFn]  (for tests) returns {result,maxId,records}
     */
    constructor(o) {
        this.creds = o.creds || {};
        this.onRing = o.onRing || (() => {});
        this.onStatus = o.onStatus || (() => {});
        this.log = o.log || { debug() {}, info() {}, warn() {} };
        this.intervalMs = Math.max(1000, (o.intervalPollSec || 5) * 1000);
        this.warmupPolls = o.warmupPolls != null ? o.warmupPolls : 1;
        this.deviceId = o.deviceId || '';
        this.pageLineNum = o.pageLineNum || 20;
        this.alarmUrl = o.alarmUrl || '';       // explicit alarm server base (P2P-discovered host)
        this.insecureTls = !!o.insecureTls;     // allow a private CA on that host
        this._loginFn = o.loginFn || (c => cloudUserAuth.login(c));
        this._queryFn = o.queryFn || (q => cloudAlarm.queryRecordList(q));
        this._discoverFn = o.discoverFn || (d => cloudDiscovery.discoverServers(d));
        this._loginAlarmFn = o.loginAlarmFn || (a => cloudAlarm.alarmLogin(a));
        this._resolvedAlarmUrl = null;
        this._alarmCookie = null;
        this._lastWarn = null;

        this.session = null;     // {sessionId, host}
        this.highWater = null;   // last seen maxid
        this.pollsDone = 0;
        this._timer = null;
        this._busy = false;
    }

    /** Log a warning only when the message changes, so a persistent fault does not flood the log. */
    _warnOnce(msg) {
        if (this._lastWarn === msg) { this.log.debug(`doorbell cloud poll: ${msg}`); return; }
        this._lastWarn = msg;
        this.log.warn(`Doorbell cloud poll: ${msg}`);
    }

    async _ensureSession() {
        if (this.session) { return this.session; }
        let r;
        try {
            r = await this._loginFn({
                account: this.creds.account,
                password: this.creds.password,
                appId: this.creds.appId,
                oemId: this.creds.oemId,
                clientId: this.creds.clientId,
                region: this.creds.region,
                log: msg => this.log.debug(`cloud-poll login: ${msg}`),
            });
        } catch (e) {
            // Credentials rejected (e.g. no region accepts the account). Keep retrying,
            // but make it visible and don't spam every tick.
            this._warnOnce(`login failed (${e.message}) - check the cloud credentials / re-run the Vimar login`);
            this.onStatus('login-failed');
            return null;
        }
        const host = r.host || cloudUserAuth.SEC_HOST(r.region, r.lb);
        this.session = { sessionId: r.sessionId, host, region: r.region, lb: r.lb, accountId: r.accountId };
        this._alarmCookie = null; // a fresh userauth session needs a fresh alarm login
        this._lastWarn = null;    // recovered
        this.log.info(`Doorbell cloud poll: logged in (session on ${host})`);
        this.onStatus('registered');
        return this.session;
    }

    /** Resolve the alarm server base URL: explicit config, else cloud discovery. */
    async _ensureAlarmUrl() {
        if (this.alarmUrl) { return this.alarmUrl; }
        if (this._resolvedAlarmUrl) { return this._resolvedAlarmUrl; }
        try {
            const { servers } = await this._discoverFn({
                oemId: this.creds.oemId,
                clientId16: clientId16(this.creds.clientId),
                log: msg => this.log.debug(`cloud-poll ${msg}`),
            });
            const base = cloudDiscovery.toBaseUrl(servers.alarmapp);
            if (base) {
                this._resolvedAlarmUrl = base;
                this.log.info(`Doorbell cloud poll: discovered alarm server ${base}`);
            } else {
                this.log.warn('Doorbell cloud poll: discovery returned no alarmapp server');
            }
        } catch (e) {
            this.log.warn(`Doorbell cloud poll: discovery failed (${e.message})`);
        }
        return this._resolvedAlarmUrl || '';
    }

    /** Log in to the alarm server (once) to get the session cookie the query needs. */
    async _ensureAlarmCookie(alarmUrl, session) {
        if (this._alarmCookie) { return this._alarmCookie; }
        if (!alarmUrl) { return ''; }
        const res = await this._loginAlarmFn({
            alarmUrl,
            insecureTls: this.insecureTls || (!!alarmUrl && !this.alarmUrl),
            session: session.sessionId,
            accountId: session.accountId,
            clientId: this.creds.clientId,
            appId: this.creds.appId,
            oemId: this.creds.oemId,
            clientType: this.creds.clientType,
            log: msg => this.log.debug(msg),
        });
        if (res.cookie && (!res.result || res.result === '0')) {
            this._alarmCookie = res.cookie;
            this.log.debug(`doorbell cloud poll: alarm login ok (cookie set)`);
            return this._alarmCookie;
        }
        // Alarm login failed. Its header carries the userauth session, so the most
        // common cause is an expired userauth session. Drop BOTH the session and the
        // cookie so the next tick re-logs in completely (self-healing).
        this._warnOnce(`alarm login failed (result=${res.result}); re-logging in`);
        this.session = null;
        this._alarmCookie = null;
        this.onStatus('reconnecting');
        return '';
    }

    /** One poll. Returns the newest id seen, or null. Sets this.highWater via _apply. */
    async pollOnce() {
        const s = await this._ensureSession();
        if (!s) { return this.highWater; }                 // login failed; retry next tick
        const alarmUrl = await this._ensureAlarmUrl();
        const cookie = await this._ensureAlarmCookie(alarmUrl, s);
        if (!cookie) { return this.highWater; }             // alarm session not (yet) established
        const res = await this._queryFn({
            host: s.host,
            alarmUrl: alarmUrl,
            insecureTls: this.insecureTls || (!!alarmUrl && !this.alarmUrl),
            cookie,
            appId: this.creds.appId,
            oemId: this.creds.oemId,
            clientId: this.creds.clientId,
            clientType: this.creds.clientType,
            session: s.sessionId,
            pageLineNum: this.pageLineNum,
            deviceId: this.deviceId,
            log: msg => this.log.debug(msg),
        });
        if (res.result && AUTH_RESULTS.has(String(res.result))) {
            this.log.warn(`Doorbell cloud poll: userauth session rejected (result=${res.result}); will re-login`);
            this.session = null;
            return this.highWater;
        }
        if (res.result && ALARM_SESSION_ERR.has(String(res.result))) {
            this.log.warn(`Doorbell cloud poll: alarm session expired (result=${res.result}); will re-login to alarm server`);
            this._alarmCookie = null;
            return this.highWater;
        }
        this._lastWarn = null; // a successful query clears any standing fault
        const newest = res.maxId != null ? res.maxId : maxId(res.records, this.highWater);
        this._lastRecords = res.records;
        return newest;
    }

    /** Apply a poll result: set baseline during warm-up, else fire on a newer id. */
    _apply(newest) {
        this.pollsDone += 1;
        if (newest == null) { return; }
        if (this.pollsDone <= this.warmupPolls || this.highWater == null) {
            this.highWater = newest;
            this.log.debug(`doorbell cloud poll: baseline id=${this.highWater}`);
            return;
        }
        if (idNewer(newest, this.highWater)) {
            const recs = (this._lastRecords || []).filter(r => idNewer(r.id, this.highWater));
            const newestRec = recs.length ? recs.reduce((a, b) => (idNewer(b.id, a.id) ? b : a)) : null;
            this.highWater = newest;
            this.log.info(`Doorbell ring detected via cloud (record id ${newest})`);
            try {
                this.onRing(newestRec || { id: newest, event: null, chno: null, chname: '', answered: null, resUrl: '', time: '' });
            } catch (e) {
                this.log.warn(`onRing handler failed: ${e.message}`);
            }
        }
    }

    async _tick() {
        if (this._busy) { return; }
        this._busy = true;
        try {
            this._apply(await this.pollOnce());
        } catch (e) {
            this.log.debug(`doorbell cloud poll error: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    start() {
        if (this._timer) { return; }
        this.log.info(`Doorbell cloud polling started (every ${Math.round(this.intervalMs / 1000)}s)`);
        this._tick();
        this._timer = setInterval(() => this._tick(), this.intervalMs);
        if (this._timer.unref) { this._timer.unref(); }
    }

    stop() {
        if (this._timer) { clearInterval(this._timer); this._timer = null; }
    }
}

module.exports = { DoorbellCloudPoll, maxId, idNewer };
