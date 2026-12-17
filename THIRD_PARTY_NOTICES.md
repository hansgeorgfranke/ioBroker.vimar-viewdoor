# Third-party notices

This integration depends on **quii-helper 0.2.0**, by the quii-helper contributors,
licensed under the MIT License: https://github.com/xaer981/quii-helper.

The device-specific packet adapter calls quii-helper's packet builder and was
checked against Vimar View Door Android V2.2.11. No vendor application code,
binaries, credentials, keys or artwork are included in this distribution.

The quii-helper MIT notice follows:

MIT License

Copyright (c) 2026 quii-helper contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

This ioBroker adapter is a Node.js port of the Home Assistant integration
"vimar-viewdoor" (MIT, Copyright (c) 2026 zepedropaixao). Its QUII packet,
frame-assembly, RTP and RTSP code (lib/quii.js, lib/cframe.js, lib/rtp.js,
lib/rtsp-server.js, lib/session.js) is a re-implementation of parts of
quii-helper 0.2.0 (MIT, Copyright (c) 2026 quii-helper contributors), verified
byte-for-byte against the original (see test/crosscheck.test.js). The MIT
notice for quii-helper is reproduced above.
