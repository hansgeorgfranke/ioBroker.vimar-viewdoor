'use strict';
/**
 * JPEG snapshot of the live stream using an external ffmpeg binary.
 * (Decoding H.264 needs a decoder; Node.js has none built in.)
 */
const { spawn } = require('node:child_process');

/**
 * @param {object} o
 * @param {string} o.ffmpegPath
 * @param {string} o.rtspUrl
 * @param {number} [o.timeoutMs]
 * @returns {Promise<Buffer>} JPEG data
 */
function grabSnapshot({ ffmpegPath, rtspUrl, timeoutMs = 25000 }) {
    return new Promise((resolve, reject) => {
        const args = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-rtsp_transport',
            'tcp',
            '-i',
            rtspUrl,
            '-an',
            '-frames:v',
            '1',
            '-pix_fmt',
            'yuvj420p',
            '-c:v',
            'mjpeg',
            '-q:v',
            '3',
            '-f',
            'image2pipe',
            'pipe:1',
        ];
        let child;
        try {
            child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
            reject(err);
            return;
        }
        const out = [];
        let outSize = 0;
        let errText = '';
        let settled = false;
        const finish = (err, data) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (err) {
                reject(err);
            } else {
                resolve(data);
            }
        };
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish(new Error('ffmpeg timed out waiting for a frame'));
        }, timeoutMs);
        child.stdout.on('data', chunk => {
            outSize += chunk.length;
            if (outSize > 20 * 1024 * 1024) {
                child.kill('SIGKILL');
                finish(new Error('ffmpeg produced unexpectedly large output'));
                return;
            }
            out.push(chunk);
        });
        child.stderr.on('data', chunk => {
            if (errText.length < 2000) {
                errText += chunk.toString();
            }
        });
        child.on('error', err =>
            finish(
                err.code === 'ENOENT'
                    ? new Error(`ffmpeg not found at "${ffmpegPath}" - install ffmpeg or set its path`)
                    : err,
            ),
        );
        child.on('close', code => {
            const data = Buffer.concat(out);
            if (data.length > 2 && data[0] === 0xff && data[1] === 0xd8) {
                finish(null, data);
            } else {
                finish(new Error(`ffmpeg returned no image (exit ${code}): ${errText.trim().slice(0, 300)}`));
            }
        });
    });
}

module.exports = { grabSnapshot };
