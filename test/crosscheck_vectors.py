"""Generate reference vectors with the ORIGINAL Python implementation
(quii-helper 0.2.0 + vimar-viewdoor backend) for byte-level comparison.

Usage: python crosscheck_vectors.py <path to vimar-viewdoor repo> > vectors.json
"""
import hashlib
import json
import random
import sys

import importlib.util  # noqa: E402
from pathlib import Path  # noqa: E402

repo = Path(sys.argv[1])
# Load backend.py directly: the package __init__ needs Home Assistant.
_spec = importlib.util.spec_from_file_location(
    "viewdoor_backend", repo / "custom_components/vimar_viewdoor/backend.py")
_backend = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _backend
_spec.loader.exec_module(_backend)
ViewDoorPacketBuilder = _backend.ViewDoorPacketBuilder
from quii_helper.device.security.auth import encode_device_password  # noqa: E402
from quii_helper.protocols.quii.crypto import aes_cbc_crypt  # noqa: E402
from quii_helper.protocols.quii.live_envelope import build_live_play_packet_from_body  # noqa: E402
from quii_helper.protocols.tcp.codec.message_codec import decode_tcp_header, decode_tcp_payload  # noqa: E402
from quii_helper.media.frames.parsing import QuiiCFramePack  # noqa: E402
from quii_helper.streaming.rtp.h264 import packetize_h264_access_unit  # noqa: E402

rnd = random.Random(1234)
KEY = "0123456789abcdefABCDEF0123456789"
KEYB = KEY.encode()
out = {"key": KEY}

# --- 1. live open + keepalive packets
cases = []
for password, channel, stream, ts in [
    ("123456", 1, 2, 1700000000),
    ("987654321", 1, 1, 1700000123),
    ("4711", 300, 2, 1799999999),
]:
    path = f"/mode=real&idc={channel}&ids={stream}&ap=2"
    builder = ViewDoorPacketBuilder(
        username="adminapp2", password=encode_device_password(password),
        path=path, key=KEY, channel=channel, stream=stream,
    )
    packet = builder.build_live_open_packet(crypto_mode=2, timestamp_ms=ts)
    cases.append({"password": password, "channel": channel, "stream": stream,
                  "ts": ts, "hex": packet.hex()})
out["liveOpen"] = cases
out["keepalive"] = {"ts": 1700000042, "hex": build_live_play_packet_from_body(
    b"", packet_type=0, play_param=0, crypto_mode=2, key=KEYB, encrypt=True,
    timestamp_ms=1700000042)[2].hex()}

# --- 2. decode of device -> client messages
def enc(data):
    return aes_cbc_crypt(data, KEYB, crypto_mode=2)

msgs = []
# command reply type 1: status 0, accepted
raw = bytearray(32); raw[0] = 1; raw[9:11] = (32).to_bytes(2, "little"); raw[11] = 0; raw[12] = 1
payload = hashlib.sha256(bytes(raw)).digest()
msgs.append({"kind": "cmd", "header": enc(bytes(raw)).hex(), "payload": enc(payload).hex()})
# transparent 0xFE message with body (call candidate shaped)
body = bytes([1]) + b"name\x00" + bytes(10)
raw = bytearray(32); raw[0] = 0xFE; raw[13] = 23
raw[11:13] = len(body).to_bytes(2, "little")
total = len(body) + 32; padded = (total + 15) // 16 * 16
raw[9:11] = padded.to_bytes(2, "little")
tr = hashlib.sha256(bytes(raw) + body).digest()
pl = (body + tr).ljust(padded, b"\0")
msgs.append({"kind": "cmd", "header": enc(bytes(raw)).hex(), "payload": enc(pl).hex()})
# media packet with encrypted 16 byte prefix and media offset 16
media = bytes(rnd.randrange(256) for _ in range(777))
prefix = bytes(rnd.randrange(256) for _ in range(16))
raw = bytearray(32); raw[0] = 0xA0
raw[9:11] = (16).to_bytes(2, "little")
raw[11:15] = (16 + len(media)).to_bytes(4, "little")
raw[16] = 16; raw[17] = 0
msgs.append({"kind": "media", "header": enc(bytes(raw)).hex(),
             "payload": (enc(prefix) + media).hex()})
for m in msgs:
    hdr = decode_tcp_header(bytes.fromhex(m["header"]), crypto_mode=2, key=KEYB)
    pl = decode_tcp_payload(hdr, bytes.fromhex(m["payload"]), crypto_mode=2, key=KEYB)
    m["expect"] = {
        "packetType": hdr.header.packet_type, "isMedia": hdr.is_media,
        "readSize": hdr.read_size, "rawSize": hdr.header.raw_size,
        "raw": hdr.header.raw.hex(), "payload": pl.hex(),
    }
out["messages"] = msgs

# --- 3. CFramePack
def cpacket(tag, bitstream, codec=1, fps_raw=100, w=1280, h=720, stamp=0):
    hdr = bytearray(20)
    hdr[0:3] = b"\x00\x00\x01"; hdr[3] = tag
    hdr[4:8] = len(bitstream).to_bytes(4, "little")
    hdr[8:12] = stamp.to_bytes(4, "little")
    hdr[0x0E] = codec; hdr[0x0F] = fps_raw
    hdr[16:18] = w.to_bytes(2, "little"); hdr[18:20] = h.to_bytes(2, "little")
    return bytes(hdr) + bitstream

def nal(kind, size):
    body = bytes(rnd.randrange(1, 255) for _ in range(size))  # no zero bytes: no accidental start codes
    return bytes([0, 0, 0, 1, kind]) + body

stream = bytes(rnd.randrange(1, 255) for _ in range(37))  # garbage before first frame
for i in range(60):
    tag = [0xE1, 0xE0, 0xE0, 0xE3, 0xE9][rnd.randrange(5)] if i else 0xE1
    if tag == 0xE3:
        bs = bytes(rnd.randrange(1, 255) for _ in range(rnd.randrange(30, 300)))
    elif tag == 0xE1:
        bs = nal(0x67, 20) + nal(0x68, 6) + nal(0x65, rnd.randrange(500, 6000))
    else:
        bs = nal(0x41, rnd.randrange(50, 4000))
    stream += cpacket(tag, bs, stamp=i * 40)
chunks, pos = [], 0
while pos < len(stream):
    n = rnd.choice([1, 5, 13, 19, 20, 21, 100, 1400, 4096])
    chunks.append(stream[pos:pos + n]); pos += n
packer = QuiiCFramePack()
frames = []
for c in chunks:
    for f in packer.feed(c):
        frames.append({"tag": f["frame_tag"], "frameType": f["frame_type"], "len": f["frame_len"],
                       "stamp": f["frame_stamp"], "codec": f["codec"], "fps": f["fps"],
                       "w": f["width"], "h": f["height"], "nal": f["nal_offset"],
                       "fragments": f["cframe_fragments"], "bitstream": f["bitstream"].hex()})
out["cframe"] = {"chunks": [c.hex() for c in chunks], "frames": frames, "stats": packer.stats}

# --- 4. RTP packetizer
aus = []
for i in range(25):
    au = b""
    for k in range(rnd.randrange(1, 5)):
        au += nal(rnd.choice([0x67, 0x68, 0x65, 0x41, 0x06]), rnd.choice([3, 50, 1199, 1200, 1201, 2398, 2399, 2400, 9000]))
    aus.append(au)
seq, rtp = 65500, []
for i, au in enumerate(aus):
    res = packetize_h264_access_unit(au, sequence_number=seq, timestamp=1000 + i * 3600,
                                     ssrc=0xDEADBEEF, payload_type=96, max_payload_size=1200)
    seq = res.next_sequence_number
    rtp.append({"au": au.hex(), "seq": seq, "packets": [p.hex() for p in res.packets]})
out["rtp"] = {"start": 65500, "units": rtp}
json.dump(out, sys.stdout)
