# ioBroker.vimar-viewdoor

Local camera adapter for Vimar / Elvox **View Door** video door phones - no cloud, no Python.
It is a Node.js port of the Home Assistant integration
[vimar-viewdoor](https://github.com/zepedropaixao/vimar-viewdoor) and inherits its limits.

> **Experimental.** The original was validated on one monitor only
> (Vimar K42955, indoor unit IDS9457AW, firmware `V100.R001.A344.00.G0078.B003`, channel 1, stream 2).
> This port was tested against a simulated monitor and byte-compared with the original Python
> implementation - **not against real hardware**. Please report your results.

## What works

| Feature | Status |
| --- | --- |
| Local authentication, certificate pinning | ported |
| Live video as RTSP (H.264) | ported, on demand |
| JPEG snapshot (needs `ffmpeg`) | new in this adapter |
| `events.callCandidate` | experimental, unverified, only while video is open |
| Door opener test tool (`tools/door-test.js`) | new |
| Doorbell ring detection via the cloud call log (`doorbell.*`) | working |
| Audio, talking, answering | **not available** (also not in the original) |

## How it works

* The adapter reads the device status over HTTPS (443) and pins the certificate fingerprint on the
  first connection (trust on first use). A changed certificate stops everything before credentials are sent.
* An RTSP server (default `127.0.0.1:8554/live`) is always available, but the connection to the monitor
  (TCP 34567) is only opened while an RTSP client is connected, a snapshot is taken, or
  `stream.keepOpen` is on. It closes after the idle time. The monitor may allow only one viewer, so close
  other viewers (e.g. the phone app) first.
* Browsers cannot play RTSP. For vis use a converter such as go2rtc (WebRTC/HLS/MJPEG) with the RTSP URL
  as source, or use the snapshot (`snapshot.url`, served by the web adapter).

## Doorbell ring detection (cloud call log)

The monitor does not expose a local ring signal, and the vendor's push/video path runs over a
native P2P library that cannot be reproduced. Every ring is, however, written to the vendor's
cloud **call log**, and that log is reachable over plain HTTPS. The adapter polls it and sets
`doorbell.ring` (plus `lastRing`, `lastRingName`, `lastRingChannel`, `lastRingUrl`) on a new
entry. Latency is about the poll interval (default 5 s).

How a poll works:

1. **Sign-in** (`lib/cloud-userauth.js`): userauth login on `r<region>-<lb>-sec.qvcloud.net`
   with the internal Quvii credentials, returning a session + account id.
2. **Server discovery** (`lib/cloud-discovery.js`): one HTTPS request to `global.qvcloud.net`
   (`query-hlrv2`) returns the per-account server map; the `alarmapp` entry is the call-log server.
3. **Alarm login + query** (`lib/cloud-alarm.js`): `client-login` to the alarm server yields a
   session cookie, then `client-query-recordlist` returns the call log. New entries (compared by
   record id, BigInt) fire the ring.

### Getting the cloud credentials (one-time, like the app)

Vimar accounts are not native Quvii accounts: the app signs in through a Vimar SSO page
(`vimar/usrpwd/authorize`) and gets back internal Quvii credentials bound to the client id the
URL was built with. The adapter mirrors this with one interactive step:

1. The adapter publishes an authorize URL in **`doorbell.authorizeUrl`**.
2. Open it in a browser, sign in to Vimar; the browser lands on a redirect URL.
3. Paste that redirect URL into **`doorbell.loginRedirect`**.
4. The adapter exchanges it (`getAccount`) for the internal account + password, stores them in the
   instance config and (re)starts the poller. **`doorbell.loginStatus`** reports progress.

Alternatively (preferred), enter the **Direct Quvii account/password** directly in the settings. The client id
is derived from a stable per-install id (`push-device-id.json`) and must match the one the account
was created with, so keep the same instance.

> Unofficial and cloud-dependent; reconstructed from static analysis of the app and the
> open-source Golmar/Balter/Allo Quvii projects. It can break with any vendor server change.
> Covered for interoperability under §69e UrhG; no vendor code is included. Use a **separate Vimar
> account** shared to the monitor if you don't want your phone logged out.

## Door opener (test tool)

`tools/door-test.js` exercises the local `set.device.opendoor` command (`get.device.attachInfo`,
`get.device.qrcode`, dry-run and real open) without touching the adapter's states. It pins the
certificate exactly like the adapter. See the comment header in the file. Not yet tested on real
hardware; which password the `<content>` expects (device-password hash vs. a separate unlock code)
is confirmed only once it runs against a monitor.

## Settings

Monitor IP address and the **numeric View Door device password** (not Wi-Fi/account password) are required.
The RTSP server has **no authentication**: keep it on `127.0.0.1` unless access is restricted elsewhere.

## States

`info.*` (connection, model, firmware, mac), `stream.*` (rtspUrl, active, clients,
keepOpen, resolution, fps), `snapshot.*` (trigger, url, lastUpdate), `events.*` (experimental call
candidate), `doorbell.*` (ring, lastRing, lastRingChannel, lastRingName, lastRingUrl, lastEvent,
authorizeUrl, loginRedirect, loginStatus).

## Development

```sh
npm install
npm test   # needs ffmpeg
```

## License

MIT. Built on the work of zepedropaixao (vimar-viewdoor) and the quii-helper contributors, see
`THIRD_PARTY_NOTICES.md`. Not affiliated with Vimar or Qualvision.
