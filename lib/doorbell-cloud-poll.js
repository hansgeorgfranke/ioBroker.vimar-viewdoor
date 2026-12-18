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
        this.maxBackoffMs = Math.max(this.intervalMs, (o.maxBackoffSec || 60) * 1000);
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

        // Baseline id. Seeded from the persisted value so rings during downtime are
        // caught after a restart; kept across reconnects so old entries never re-fire.
        this.highWater = o.initialHighWater || null;
        this.onHighWater = o.onHighWater || (() => {});
        this.pollsDone = 0;
        this._timer = null;
        this._busy = false;
        this._stopped = true;
        this._healthy = false;   // last poll succeeded?
        this._backoffMs = this.intervalMs;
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
        if (!s) { this._fail(); return this.highWater; }           // login failed; retry (with backoff)
        const alarmUrl = await this._ensureAlarmUrl();
        const cookie = await this._ensureAlarmCookie(alarmUrl, s);
        if (!cookie) { this._fail(); return this.highWater; }      // alarm session not (yet) established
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
        // Transport/endpoint failure: the alarm server is load-balanced and the
        // once-discovered node can drop out (HTTP 502 then 404, i.e. no parseable
        // <result>). Discard the cached alarm URL and cookie so the next tick
        // re-discovers a healthy node and logs in there again.
        if ((res.status && res.status !== 200) || res.result == null) {
            this._warnOnce(`alarm query failed (http ${res.status || '?'}, result=${res.result}); re-discovering alarm server`);
            this._resolvedAlarmUrl = null;
            this._alarmCookie = null;
            this._fail();
            return this.highWater;
        }
        if (AUTH_RESULTS.has(String(res.result))) {
            this._warnOnce(`userauth session rejected (result=${res.result}); re-logging in`);
            this.session = null;
            this._alarmCookie = null;
            this._fail();
            return this.highWater;
        }
        if (ALARM_SESSION_ERR.has(String(res.result))) {
            this._warnOnce(`alarm session expired (result=${res.result}); re-logging in to alarm server`);
            this._alarmCookie = null;
            this._fail();
            return this.highWater;
        }
        this._lastWarn = null; // a successful query clears any standing fault
        this._ok();
        const newest = res.maxId != null ? res.maxId : maxId(res.records, this.highWater);
        this._lastRecords = res.records;
        return newest;
    }

    /**
     * Apply a poll result. With no known baseline yet (first ever start, nothing
     * persisted) adopt the newest id without firing. Otherwise fire on any strictly
     * newer id - which also covers rings that arrived while the connection was down
     * or the adapter was restarted, because the baseline is persisted via onHighWater
     * and reloaded as initialHighWater on start.
     */
    _apply(newest) {
        this.pollsDone += 1;
        if (newest == null) { return; }
        if (this.highWater == null) {
            this.highWater = newest;
            this.onHighWater(newest);
            this.log.debug(`doorbell cloud poll: baseline id=${this.highWater}`);
            return;
        }
        if (idNewer(newest, this.highWater)) {
            const recs = (this._lastRecords || []).filter(r => idNewer(r.id, this.highWater));
            const newestRec = recs.length ? recs.reduce((a, b) => (idNewer(b.id, a.id) ? b : a)) : null;
            this.highWater = newest;
            this.onHighWater(newest);
            this.log.info(`Doorbell ring detected via cloud (record id ${newest})`);
            try {
                this.onRing(newestRec || { id: newest, event: null, chno: null, chname: '', answered: null, resUrl: '', time: '' });
            } catch (e) {
                this.log.warn(`onRing handler failed: ${e.message}`);
            }
        }
    }

    /** Mark a poll healthy: reset the backoff and report connected. */
    _ok() {
        this._healthy = true;
        this._backoffMs = this.intervalMs;
        this.onStatus('connected');
    }

    /** Mark a poll failed: grow the backoff (capped) and report reconnecting. */
    _fail() {
        this._healthy = false;
        this._backoffMs = Math.min(this._backoffMs * 2, this.maxBackoffMs);
        this.onStatus('reconnecting');
    }

    async _tick() {
        if (this._busy) { return; }
        this._busy = true;
        try {
            this._apply(await this.pollOnce());
        } catch (e) {
            this._fail();
            this.log.debug(`doorbell cloud poll error: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    /** Self-scheduling loop: normal interval while healthy, exponential backoff on faults. */
    _schedule() {
        if (this._stopped) { return; }
        const delay = this._healthy ? this.intervalMs : this._backoffMs;
        this._timer = setTimeout(() => {
            this._tick().finally(() => this._schedule());
        }, delay);
        if (this._timer.unref) { this._timer.unref(); }
    }

    start() {
        if (!this._stopped) { return; }
        this._stopped = false;
        this._backoffMs = this.intervalMs;
        this.log.info(`Doorbell cloud polling started (every ${Math.round(this.intervalMs / 1000)}s, backoff up to ${Math.round(this.maxBackoffMs / 1000)}s on errors)`);
        this._tick().finally(() => this._schedule());
    }

    stop() {
        this._stopped = true;
        if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    }
}

module.exports = { DoorbellCloudPoll, maxId, idNewer };
