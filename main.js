'use strict';
/**
 * ioBroker adapter for Vimar / Elvox View Door video door phones (local, no cloud).
 *
 * Port of the Home Assistant integration "vimar-viewdoor" (MIT, zepedropaixao) with a pure
 * Node.js implementation of the QUII live protocol (derived from quii-helper, MIT).
 */
const utils = require('@iobroker/adapter-core');
const net = require('node:net');
const device = require('./lib/device');
const { CameraStream } = require('./lib/camera');
const { RtspH264Server } = require('./lib/rtsp-server');
const { grabSnapshot } = require('./lib/snapshot');
const cloudLogin = require('./lib/cloud-login');
const { DoorbellCloudPoll } = require('./lib/doorbell-cloud-poll');

const RECONNECT_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
const STATUS_RETRY_MS = 30000;
const CALL_PULSE_MS = 3000;
const RING_PULSE_MS = 3000;

/** Multilingual object names. */
const L = (en, de) => ({ en, de });

/** @type {Array<[string, 'channel'|'state', object]>} */
const OBJECTS = [
    ['info', 'channel', { name: L('Device information', 'Geräteinformationen') }],
    [
        'info.connection',
        'state',
        { name: L('Monitor reachable', 'Monitor erreichbar'), type: 'boolean', role: 'indicator.connected', read: true, write: false, def: false },
    ],
    ['info.model', 'state', { name: L('Model', 'Modell'), type: 'string', role: 'text', read: true, write: false, def: '' }],
    ['info.firmware', 'state', { name: L('Firmware', 'Firmware'), type: 'string', role: 'text', read: true, write: false, def: '' }],
    ['info.mac', 'state', { name: L('MAC address', 'MAC-Adresse'), type: 'string', role: 'text', read: true, write: false, def: '' }],
    [
        'info.lastRecordId',
        'state',
        { name: L('Last processed cloud record id', 'Zuletzt verarbeitete Cloud-Record-ID'), type: 'string', role: 'text', read: true, write: false, def: '' },
    ],

    ['stream', 'channel', { name: L('Video stream', 'Videostream') }],
    [
        'stream.rtspUrl',
        'state',
        { name: L('RTSP URL (H.264)', 'RTSP-URL (H.264)'), type: 'string', role: 'url', read: true, write: false, def: '' },
    ],
    [
        'stream.active',
        'state',
        { name: L('Receiving video', 'Video wird empfangen'), type: 'boolean', role: 'indicator', read: true, write: false, def: false },
    ],
    [
        'stream.clients',
        'state',
        { name: L('Connected RTSP clients', 'Verbundene RTSP-Clients'), type: 'number', role: 'value', read: true, write: false, def: 0 },
    ],
    [
        'stream.keepOpen',
        'state',
        {
            name: L('Keep connection to monitor open', 'Verbindung zum Monitor dauerhaft offen halten'),
            type: 'boolean',
            role: 'switch',
            read: true,
            write: true,
            def: false,
        },
    ],
    ['stream.resolution', 'state', { name: L('Resolution', 'Auflösung'), type: 'string', role: 'text', read: true, write: false, def: '' }],
    ['stream.fps', 'state', { name: L('Frames per second', 'Bilder pro Sekunde'), type: 'number', role: 'value', read: true, write: false, def: 0 }],

    ['snapshot', 'channel', { name: L('Snapshot', 'Standbild') }],
    [
        'snapshot.trigger',
        'state',
        { name: L('Take snapshot', 'Standbild aufnehmen'), type: 'boolean', role: 'button', read: false, write: true },
    ],
    [
        'snapshot.url',
        'state',
        { name: L('Snapshot URL (web adapter)', 'Standbild-URL (Web-Adapter)'), type: 'string', role: 'url', read: true, write: false, def: '' },
    ],
    [
        'snapshot.lastUpdate',
        'state',
        { name: L('Last snapshot', 'Letztes Standbild'), type: 'number', role: 'value.time', read: true, write: false, def: 0 },
    ],

    ['events', 'channel', { name: L('Events (experimental)', 'Ereignisse (experimentell)') }],
    [
        'events.callCandidate',
        'state',
        {
            name: L('Call candidate (EXPERIMENTAL, unverified)', 'Anruf-Kandidat (EXPERIMENTELL, unverifiziert)'),
            type: 'boolean',
            role: 'indicator',
            read: true,
            write: false,
            def: false,
        },
    ],
    [
        'events.lastCallCandidate',
        'state',
        { name: L('Last call candidate', 'Letzter Anruf-Kandidat'), type: 'number', role: 'value.time', read: true, write: false, def: 0 },
    ],
    [
        'events.callCandidateChannel',
        'state',
        { name: L('Call candidate channel', 'Kanal des Anruf-Kandidaten'), type: 'number', role: 'value', read: true, write: false, def: 0 },
    ],

    ['doorbell', 'channel', { name: L('Doorbell (cloud)', 'Türklingel (Cloud)') }],
    [
        'doorbell.ring',
        'state',
        {
            name: L('Doorbell ringing', 'Es klingelt'),
            type: 'boolean',
            role: 'sensor.door',
            read: true,
            write: false,
            def: false,
        },
    ],
    [
        'doorbell.lastRing',
        'state',
        { name: L('Last ring', 'Letztes Klingeln'), type: 'number', role: 'value.time', read: true, write: false, def: 0 },
    ],
    [
        'doorbell.lastRingChannel',
        'state',
        { name: L('Last ring channel', 'Kanal des letzten Klingelns'), type: 'number', role: 'value', read: true, write: false, def: 0 },
    ],
    [
        'doorbell.lastRingName',
        'state',
        { name: L('Last ring entrance/camera', 'Eingang/Kamera des letzten Klingelns'), type: 'string', role: 'text', read: true, write: false, def: '' },
    ],
    [
        'doorbell.lastRingUrl',
        'state',
        { name: L('Last ring snapshot URL (cloud)', 'Snapshot-URL des letzten Klingelns (Cloud)'), type: 'string', role: 'text.url', read: true, write: false, def: '' },
    ],
    [
        'doorbell.lastEvent',
        'state',
        {
            name: L('Last ring event (JSON, for diagnostics)', 'Letztes Klingel-Ereignis (JSON, zur Diagnose)'),
            type: 'string',
            role: 'json',
            read: true,
            write: false,
            def: '',
        },
    ],
    [
        'doorbell.authorizeUrl',
        'state',
        {
            name: L('Vimar login URL (open in a browser)', 'Vimar-Login-URL (im Browser öffnen)'),
            type: 'string',
            role: 'text.url',
            read: true,
            write: false,
            def: '',
        },
    ],
    [
        'doorbell.loginRedirect',
        'state',
        {
            name: L('Paste the redirect URL after Vimar sign-in', 'Redirect-URL nach Vimar-Anmeldung hier einfügen'),
            type: 'string',
            role: 'text',
            read: true,
            write: true,
            def: '',
        },
    ],
    [
        'doorbell.loginStatus',
        'state',
        { name: L('Login status', 'Login-Status'), type: 'string', role: 'text', read: true, write: false, def: '' },
    ],
];

class VimarViewdoor extends utils.Adapter {
    /** @param {Partial<utils.AdapterOptions>} [options] */
    constructor(options = {}) {
        super({ ...options, name: 'vimar-viewdoor' });

        /** @type {RtspH264Server|null} */
        this.rtsp = null;
        /** @type {CameraStream|null} */
        this.camera = null;
        /** @type {DoorbellCloudPoll|null} */
        this.doorbellCloudPoll = null;
        this.cloudPollEnabled = false;
        this.ringTimer = null;
        this.starting = false;
        this.keepOpen = false;
        this.snapshotBusy = false;
        this.unloaded = false;
        this.blocked = false; // fatal device error (auth / certificate / wrong device)
        this.networkDown = false;
        this.reconnectAttempt = 0;
        this.streamActive = false;
        this.lastResolution = '';
        this.lastFps = -1;

        this.idleTimer = null;
        this.reconnectTimer = null;
        this.statusTimer = null;
        this.pollTimer = null;
        this.snapshotTimer = null;
        this.callTimer = null;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // ---------------------------------------------------------------- lifecycle

    async onReady() {
        try {
            await this._createObjects();
            await this.setState('info.connection', false, true);
            await this.setState('stream.active', false, true);
            await this.setState('stream.clients', 0, true);
            await this.setState('events.callCandidate', false, true);
            await this.setState('doorbell.ring', false, true);

            const problems = this._validateConfig();
            if (problems.length) {
                problems.forEach(p => this.log.error(p));
                return;
            }

            const keep = await this.getStateAsync('stream.keepOpen');
            this.keepOpen = !!(keep && keep.val);
            await this.subscribeStatesAsync('stream.keepOpen');
            await this.subscribeStatesAsync('snapshot.trigger');
            await this.subscribeStatesAsync('doorbell.loginRedirect');
            await this.setForeignObjectNotExistsAsync(this.namespace, {
                type: 'meta',
                common: { name: 'Vimar View Door snapshot files', type: 'meta.user' },
                native: {},
            });

            // Cloud ring detection is independent of the camera: publish the
            // authorize URL (for obtaining/refreshing credentials) and start the
            // poller. Never let it block startup.
            await this._publishAuthorizeUrl();
            await this._startDoorbellCloudPoll();

            await this._startRtspServer();
            if (this.unloaded || !this.rtsp) {
                return;
            }

            await this._refreshDevice();
            const pollSec = Number(this.config.pollIntervalSec);
            if (pollSec > 0) {
                this.pollTimer = setInterval(() => {
                    if (!this.blocked && !this.starting) {
                        this._refreshDevice();
                    }
                }, Math.max(15, pollSec) * 1000);
            }
            const snapSec = Number(this.config.snapshotIntervalSec);
            if (snapSec > 0) {
                this.snapshotTimer = setInterval(() => this._takeSnapshot(), Math.max(5, snapSec) * 1000);
            }
            this._evaluate();
        } catch (err) {
            this.log.error(`Startup failed: ${err && err.message ? err.message : err}`);
        }
    }

    onUnload(callback) {
        this.unloaded = true;
        try {
            for (const key of ['idleTimer', 'reconnectTimer', 'statusTimer', 'callTimer', 'ringTimer']) {
                if (this[key]) {
                    clearTimeout(this[key]);
                    this[key] = null;
                }
            }
            for (const key of ['pollTimer', 'snapshotTimer']) {
                if (this[key]) {
                    clearInterval(this[key]);
                    this[key] = null;
                }
            }
            if (this.doorbellCloudPoll) {
                this.doorbellCloudPoll.stop();
                this.doorbellCloudPoll = null;
            }
            this._stopStream();
            if (this.rtsp) {
                this.rtsp.close();
                this.rtsp = null;
            }
            this.setState('info.connection', false, true);
        } catch {
            /* ignore errors while shutting down */
        } finally {
            callback();
        }
    }

    /**
     * @param {string} id
     * @param {ioBroker.State | null | undefined} state
     */
    async onStateChange(id, state) {
        if (!state || state.ack) {
            return;
        }
        const local = id.startsWith(`${this.namespace}.`) ? id.slice(this.namespace.length + 1) : id;
        if (local === 'stream.keepOpen') {
            this.keepOpen = !!state.val;
            await this.setState('stream.keepOpen', this.keepOpen, true);
            this._evaluate();
        } else if (local === 'snapshot.trigger' && state.val) {
            try {
                await this._takeSnapshot();
            } finally {
                // one-shot trigger: reset it so it can be fired again
                await this.setState('snapshot.trigger', false, true);
            }
        } else if (local === 'doorbell.loginRedirect' && state.val) {
            const url = String(state.val).trim();
            await this.setState('doorbell.loginRedirect', '', true); // clear so it isn't re-used
            await this._completeWebLogin(url);
        }
    }

    // ------------------------------------------------------------ configuration

    _validateConfig() {
        const c = this.config;
        const problems = [];
        if (!c.host || !net.isIP(String(c.host).trim())) {
            problems.push('Monitor address is missing or not an IP address (host names are not supported).');
        }
        if (!c.password || !/^\d+$/.test(String(c.password))) {
            problems.push('Enter the numeric View Door device password (not the Wi-Fi or account password).');
        }
        const channel = Number(c.channel);
        if (!Number.isInteger(channel) || channel < 1 || channel > 255) {
            problems.push('Camera channel must be an integer from 1 to 255.');
        }
        if (![1, 2].includes(Number(c.stream))) {
            problems.push('Stream must be 1 or 2.');
        }
        const port = Number(c.rtspPort);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
            problems.push('RTSP port must be an integer from 0 to 65535 (0 = pick a free port).');
        }
        if (!net.isIP(String(c.rtspBindHost || '').trim())) {
            problems.push('RTSP bind address must be an IP address, e.g. 127.0.0.1.');
        }
        return problems;
    }

    async _createObjects() {
        for (const [id, type, common] of OBJECTS) {
            await this.extendObjectAsync(id, { type, common, native: {} });
        }
    }

    // ------------------------------------------------------------- RTSP server

    async _startRtspServer() {
        const c = this.config;
        const server = new RtspH264Server({
            host: String(c.rtspBindHost).trim(),
            port: Number(c.rtspPort),
            path: String(c.rtspPath || '/live'),
            advertisedHost: String(c.rtspAdvertisedHost || '').trim(),
        });
        server.on('clients', count => {
            this.setStateChanged('stream.clients', count, true);
            this._evaluate();
        });
        server.on('activity', () => this._evaluate());
        try {
            await server.start();
        } catch (err) {
            this.log.error(`Cannot start the RTSP server on ${c.rtspBindHost}:${c.rtspPort}: ${err.message}`);
            return;
        }
        this.rtsp = server;
        if (!['127.0.0.1', '::1', 'localhost'].includes(String(c.rtspBindHost).trim())) {
            this.log.warn(
                `The RTSP server listens on ${c.rtspBindHost} WITHOUT authentication. ` +
                    'Anyone who can reach this port can watch the door camera.',
            );
        }
        await this.setState('stream.rtspUrl', server.url, true);
        this.log.info(`RTSP stream available at ${server.url} (connects to the monitor on demand)`);
    }

    _localRtspUrl() {
        const bind = String(this.config.rtspBindHost).trim();
        let host = ['', '0.0.0.0', '::'].includes(bind) ? '127.0.0.1' : bind;
        if (net.isIPv6(host)) {
            host = `[${host}]`;
        }
        return `rtsp://${host}:${this.rtsp.port}${this.rtsp.path}`;
    }

    // ------------------------------------------------------------ device status

    /** Reads the device status; maintains info.* states and the certificate pin. */
    async _refreshDevice() {
        if (this.unloaded) {
            return null;
        }
        try {
            const info = await device.readStatus({
                host: String(this.config.host).trim(),
                password: String(this.config.password),
                fingerprint: String(this.config.certificateFingerprint || ''),
                allowLegacyTls: !!this.config.allowLegacyTls,
                port: Number(this.config.httpsPort) || 443,
            });
            if (this.unloaded) {
                return info;
            }
            if (this.networkDown) {
                this.log.info('Monitor is reachable again');
            }
            this.networkDown = false;
            // When the cloud poll is active it owns info.connection; the device check
            // still refreshes model/firmware/mac but must not fight over the indicator.
            if (!this.cloudPollEnabled) {
                await this.setStateChanged('info.connection', true, true);
            }
            await this.setStateChanged('info.model', info.model, true);
            await this.setStateChanged('info.firmware', info.firmware, true);
            await this.setStateChanged('info.mac', info.identifier, true);
            await this._pinCertificate(info.fingerprint);
            return info;
        } catch (err) {
            this._handleDeviceError(err);
            return null;
        }
    }

    /** Trust on first use: remember the certificate fingerprint (as the HA integration does). */
    async _pinCertificate(fingerprint) {
        if (String(this.config.certificateFingerprint || '').trim()) {
            return;
        }
        this.log.warn(
            `First connection: trusting the monitor certificate with SHA-256 fingerprint ${fingerprint}. ` +
                'Make sure this IP address really belongs to your monitor. The adapter restarts once to save it.',
        );
        this.config.certificateFingerprint = fingerprint;
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
            native: { certificateFingerprint: fingerprint },
        });
    }

    /** @param {Error} err */
    _handleDeviceError(err) {
        if (this.unloaded) {
            return;
        }
        if (!this.cloudPollEnabled) {
            this.setStateChanged('info.connection', false, true);
        }
        if (err instanceof device.CertificateChangedError) {
            this.blocked = true;
            this.log.error(
                'The monitor certificate changed - stopped before sending any credentials. Verify the device, then ' +
                    'clear the "Certificate fingerprint" field in the adapter settings to trust the new certificate.',
            );
        } else if (err instanceof device.AuthenticationError) {
            this.blocked = true;
            this.log.error('The monitor rejected the device password. Check the numeric View Door device password.');
        } else if (err instanceof device.InvalidDeviceError) {
            this.blocked = true;
            this.log.error(`This device is not supported: ${err.message}`);
        } else {
            if (!this.networkDown) {
                this.log.warn(`Cannot reach the monitor: ${err.message}`);
            } else {
                this.log.debug(`Monitor still unreachable: ${err.message}`);
            }
            this.networkDown = true;
            this._scheduleStatusRetry();
        }
        if (this.blocked) {
            this._stopStream();
        }
    }

    _scheduleStatusRetry() {
        if (this.statusTimer || this.unloaded) {
            return;
        }
        this.statusTimer = setTimeout(async () => {
            this.statusTimer = null;
            if (!this.blocked && !this.unloaded) {
                await this._refreshDevice();
                this._evaluate();
            }
        }, STATUS_RETRY_MS);
    }

    // -------------------------------------------------------- stream lifecycle

    _wanted() {
        return this.keepOpen || this.snapshotBusy || (!!this.rtsp && this.rtsp.clientCount > 0);
    }

    /** Opens the monitor connection while somebody needs video, closes it after an idle period. */
    _evaluate() {
        if (this.unloaded || this.blocked || !this.rtsp) {
            return;
        }
        if (this._wanted()) {
            if (this.idleTimer) {
                clearTimeout(this.idleTimer);
                this.idleTimer = null;
            }
            if (!this.camera && !this.starting && !this.reconnectTimer && !this.statusTimer) {
                this._startStream();
            }
            return;
        }
        if (this.camera) {
            if (!this.idleTimer) {
                const idleMs = Math.max(0, Number(this.config.idleSeconds ?? 90)) * 1000;
                this.idleTimer = setTimeout(() => {
                    this.idleTimer = null;
                    if (!this._wanted()) {
                        this.log.debug('No viewers - closing the connection to the monitor');
                        this._stopStream();
                    }
                }, idleMs);
            }
        } else if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
            this.reconnectAttempt = 0;
        }
    }

    async _startStream() {
        this.starting = true;
        let camera = null;
        try {
            // Refreshes the per-session key and re-checks the pinned certificate.
            const info = await this._refreshDevice();
            if (!info || this.unloaded || this.blocked) {
                // _refreshDevice() already scheduled a retry for network problems
                return;
            }
            camera = new CameraStream({
                host: String(this.config.host).trim(),
                password: String(this.config.password),
                key: info.key,
                port: Number(this.config.streamPort) || 34567,
                channel: Number(this.config.channel),
                stream: Number(this.config.stream),
            });
            this.camera = camera;
            camera.on('accessUnit', (au, frame) => this._onAccessUnit(au, frame));
            camera.on('callCandidate', candidate => this._onCallCandidate(candidate));
            camera.on('close', err => this._onCameraClosed(camera, err));
            await camera.open();
            this.reconnectAttempt = 0;
            this.log.debug('Connected to the monitor, waiting for the first key frame');
        } catch (err) {
            if (camera) {
                if (this.camera === camera) {
                    this.camera = null;
                }
                camera.close();
            }
            this._logStreamProblem(`Cannot open the video stream: ${err.message}`);
            this._scheduleReconnect();
        } finally {
            this.starting = false;
        }
    }

    _stopStream() {
        const camera = this.camera;
        this.camera = null;
        if (camera) {
            camera.close();
        }
        this._setActive(false);
    }

    _onCameraClosed(camera, err) {
        if (this.camera !== camera) {
            return;
        }
        this.camera = null;
        this._setActive(false);
        if (this.unloaded) {
            return;
        }
        if (err) {
            this._logStreamProblem(`Connection to the monitor lost: ${err.message}`);
        } else {
            this.log.debug('Connection to the monitor closed');
        }
        if (this._wanted()) {
            this._scheduleReconnect();
        }
    }

    _logStreamProblem(message) {
        if (this.reconnectAttempt <= 1) {
            this.log.warn(message);
        } else {
            this.log.debug(message);
        }
    }

    _scheduleReconnect() {
        if (this.reconnectTimer || this.unloaded || this.blocked) {
            return;
        }
        const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
        this.reconnectAttempt++;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this._evaluate();
        }, delay);
    }

    _setActive(active) {
        if (this.streamActive === active) {
            return;
        }
        this.streamActive = active;
        this.setStateChanged('stream.active', active, true);
        if (!active) {
            this.lastResolution = '';
            this.lastFps = -1;
        }
    }

    _onAccessUnit(accessUnit, frame) {
        if (this.rtsp) {
            this.rtsp.publish(accessUnit);
        }
        this._setActive(true);
        if (frame.width && frame.height) {
            const resolution = `${frame.width}x${frame.height}`;
            if (resolution !== this.lastResolution) {
                this.lastResolution = resolution;
                this.setStateChanged('stream.resolution', resolution, true);
            }
        }
        if (frame.fps !== this.lastFps) {
            this.lastFps = frame.fps;
            this.setStateChanged('stream.fps', frame.fps, true);
        }
    }

    // ----------------------------------------------------------- call candidate

    /**
     * EXPERIMENTAL: not verified against a real doorbell press and only visible while a
     * video connection is open (same limitation as the Home Assistant integration).
     *
     * @param {{channel:number}} candidate
     */
    _onCallCandidate(candidate) {
        this.log.info(`Call candidate on channel ${candidate.channel} (experimental, unverified)`);
        this.setState('events.callCandidateChannel', candidate.channel, true);
        this.setState('events.lastCallCandidate', Date.now(), true);
        this.setState('events.callCandidate', true, true);
        if (this.callTimer) {
            clearTimeout(this.callTimer);
        }
        this.callTimer = setTimeout(() => {
            this.callTimer = null;
            this.setState('events.callCandidate', false, true);
        }, CALL_PULSE_MS);
    }

    // ----------------------------------------------------------- cloud credentials

    /** Stable per-install id used inside the Quvii clientId; created once, then reused. */
    async _deviceSuffix() {
        const existing = await this._readJsonFile('push-device-id.json');
        if (existing && existing.suffix) {
            return existing.suffix;
        }
        // 16 bytes as upper-case hex, like the app's device id.
        const suffix = require('node:crypto').randomBytes(16).toString('hex').toUpperCase();
        try {
            await this.writeFileAsync(this.namespace, 'push-device-id.json', JSON.stringify({ suffix }));
        } catch (err) {
            this.log.warn(`Could not persist the device id: ${err.message}`);
        }
        return suffix;
    }

    /** The Quvii client id the account is bound to (authorize URL and login must share it). */
    async _clientId() {
        return `003-${String(this.config.pushAppId || '2078')}-${await this._deviceSuffix()}`;
    }

    /** Publish the Vimar authorize URL so the user can sign in and obtain cloud credentials. */
    async _publishAuthorizeUrl() {
        try {
            const url = cloudLogin.buildAuthorizeUrl({
                host: String(this.config.cloudServerAddress || 'sso.qvcloud.net'),
                oemId: String(this.config.pushOemId || 'G0078'),
                clientId: await this._clientId(),
                clientType: '3',
                region: String(this.config.cloudRegion || '1'),
            });
            await this.setStateChanged('doorbell.authorizeUrl', url, true);
            if (!this.config.cloudAccount || !this.config.cloudPassword) {
                await this.setStateChanged('doorbell.loginStatus', 'awaiting-login', true);
            }
        } catch (err) {
            this.log.warn(`Could not build the authorize URL: ${err.message}`);
        }
    }

    /**
     * Complete the Vimar web login: exchange the browser redirect URL for the
     * internal cloud credentials, store them in the instance config and (re)start
     * the cloud ring poller.
     * @param {string} redirectUrl
     */
    async _completeWebLogin(redirectUrl) {
        await this.setStateChanged('doorbell.loginStatus', 'exchanging', true);
        let creds;
        try {
            creds = await cloudLogin.fetchAccount(redirectUrl);
        } catch (err) {
            await this.setStateChanged('doorbell.loginStatus', `login-failed: ${err.message}`, true);
            this.log.warn(`Vimar web login failed: ${err.message}`);
            return;
        }
        try {
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { cloudAccount: creds.account, cloudPassword: creds.password },
            });
            this.config.cloudAccount = creds.account;
            this.config.cloudPassword = creds.password;
        } catch (err) {
            this.log.warn(`Could not store the cloud credentials: ${err.message}`);
        }
        this.log.info('Cloud credentials obtained from the Vimar login.');
        await this.setStateChanged('doorbell.loginStatus', 'credentials-stored', true);
        if (this.doorbellCloudPoll) {
            this.doorbellCloudPoll.stop();
            this.doorbellCloudPoll = null;
        }
        await this._startDoorbellCloudPoll();
    }

    /**
     * Start cloud doorbell-ring detection: log in, discover the alarm server and
     * poll the Quvii cloud call log, firing doorbell.ring on a new entry. Needs
     * only the cloud account credentials (no local recording, P2P or FCM).
     */
    async _startDoorbellCloudPoll() {
        const c = this.config;
        if (!c.doorbellCloudPoll) {
            return;
        }
        const account = c.cloudAccount ? String(c.cloudAccount) : '';
        const password = c.cloudPassword ? String(c.cloudPassword) : '';
        if (!account || !password) {
            this.log.warn('Cloud doorbell polling is enabled but cloud account/password are missing - not started.');
            return;
        }
        const appId = String(c.pushAppId || '2078');
        // The account is bound to the clientId used when it was created via the
        // authorize URL, so reuse the same stable per-install id here.
        const clientId = await this._clientId();
        const intervalSec = Math.max(2, Number(c.doorbellCloudPollIntervalSec) || 5);
        // Reload the persisted baseline so a ring that arrived while the adapter was
        // down/restarting is still reported on the first successful poll.
        const storedId = await this.getStateAsync('info.lastRecordId');
        const initialHighWater = storedId && storedId.val ? String(storedId.val) : null;
        this.doorbellCloudPoll = new DoorbellCloudPoll({
            creds: {
                account,
                password,
                appId,
                oemId: String(c.pushOemId || 'G0078'),
                clientId,
                clientType: '3',
                region: String(c.cloudRegion || '1'),
            },
            deviceId: String(c.doorbellCloudDeviceId || ''),
            alarmUrl: String(c.doorbellCloudAlarmUrl || ''),
            insecureTls: !!c.doorbellCloudAlarmInsecure,
            intervalPollSec: intervalSec,
            initialHighWater,
            onHighWater: id => this.setState('info.lastRecordId', String(id), true),
            log: {
                debug: m => this.log.debug(m),
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
            },
            onStatus: status => {
                this.setStateChanged('doorbell.loginStatus', status, true);
                // Reflect the cloud poll health on the instance's connection indicator
                // (green when polling, yellow while reconnecting / not logged in).
                this.setStateChanged('info.connection', status === 'connected' || status === 'registered', true);
            },
            onRing: rec =>
                this._onRing({
                    cameraName: rec.chname || null,
                    entranceKeyName: null,
                    channel: rec.chno != null ? Number(rec.chno) : null,
                    event: `cloud:${rec.event != null ? rec.event : '?'}`,
                    umid: rec.id,
                    resUrl: rec.resUrl || '',
                }),
        });
        this.cloudPollEnabled = true; // cloud poll now drives info.connection
        this.doorbellCloudPoll.start();
    }

    /** Read a JSON file from the adapter's file store; null if missing/invalid. */
    async _readJsonFile(name) {
        try {
            const res = await this.readFileAsync(this.namespace, name);
            const buf = res && (res.file !== undefined ? res.file : res.data !== undefined ? res.data : res);
            const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
            return JSON.parse(text);
        } catch {
            return null;
        }
    }

    /** A door ring was detected via the cloud call log. Pulses doorbell.ring and records details. */
    _onRing(evt) {
        const where = evt.cameraName || evt.entranceKeyName || (evt.channel != null ? `channel ${evt.channel}` : 'unknown');
        this.log.info(`Doorbell ring at ${where} (event=${evt.event}, umid=${evt.umid || '?'})`);
        this.setState('doorbell.lastRing', Date.now(), true);
        if (evt.channel != null) {
            this.setState('doorbell.lastRingChannel', evt.channel, true);
        }
        this.setState('doorbell.lastRingName', String(where), true);
        if (evt.resUrl) {
            this.setState('doorbell.lastRingUrl', String(evt.resUrl), true);
        }
        this.setState('doorbell.ring', true, true);
        if (this.ringTimer) {
            clearTimeout(this.ringTimer);
        }
        this.ringTimer = setTimeout(() => {
            this.ringTimer = null;
            this.setState('doorbell.ring', false, true);
        }, RING_PULSE_MS);
    }

    // ---------------------------------------------------------------- snapshots

    async _takeSnapshot() {
        if (this.unloaded || this.blocked || !this.rtsp) {
            return;
        }
        if (this.snapshotBusy) {
            this.log.debug('Snapshot already in progress');
            return;
        }
        this.snapshotBusy = true;
        this._evaluate();
        try {
            const jpeg = await grabSnapshot({
                ffmpegPath: String(this.config.ffmpegPath || 'ffmpeg'),
                rtspUrl: this._localRtspUrl(),
            });
            await this.writeFileAsync(this.namespace, 'snapshot.jpg', jpeg);
            await this.setState('snapshot.url', `/${this.namespace}/snapshot.jpg`, true);
            await this.setState('snapshot.lastUpdate', Date.now(), true);
            this.log.debug(`Snapshot saved (${jpeg.length} bytes)`);
        } catch (err) {
            this.log.warn(`Snapshot failed: ${err.message}`);
        } finally {
            this.snapshotBusy = false;
            this._evaluate();
        }
    }
}

if (require.main !== module) {
    // Export a constructor function (ioBroker convention)
    module.exports = options => new VimarViewdoor(options);
} else {
    // otherwise start the instance directly
    (() => new VimarViewdoor())();
}
