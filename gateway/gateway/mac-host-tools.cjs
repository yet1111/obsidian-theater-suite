'use strict';
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');

function createMacHostTools(ctx) {
  const { ADB_BIN, HTTP_PORT, HTTPS_PORT, MAX_CLIPBOARD_BYTES, log, lifecycle } = ctx;
  let caffeinateProc = null;
  let caffeinateUntil = 0;
  let caffeinateTimer = null;
  let lastAdbSerial = '';
  let macPowerCache = { fetchedAt: 0, data: { known: false } };
  function detectImageType(buf) {
    if (!buf || buf.length < 12) return null;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
      return { ext: 'webp', mime: 'image/webp' };
    }
    if (buf.subarray(0, 6).toString('ascii') === 'GIF89a' || buf.subarray(0, 6).toString('ascii') === 'GIF87a') {
      return { ext: 'gif', mime: 'image/gif' };
    }
    return null;
  }

  function stopCaffeinate() {
    if (caffeinateTimer) {
      clearTimeout(caffeinateTimer);
      caffeinateTimer = null;
    }
    if (caffeinateProc) {
      try {
        caffeinateProc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      caffeinateProc = null;
    }
    caffeinateUntil = 0;
  }

  function setCaffeinate(minutes) {
    const allowedMinutes = new Set([0, 30, 60, 120, 240]);
    if (!allowedMinutes.has(minutes)) throw new Error('Invalid caffeinate duration');
    stopCaffeinate();
    if (minutes === 0) return { active: false, remainingSec: 0 };
    const secs = minutes * 60;
    const child = spawn('/usr/bin/caffeinate', ['-i', '-d', '-t', String(secs)], {
      stdio: 'ignore',
      detached: false,
    });
    caffeinateProc = child;
    caffeinateUntil = Date.now() + secs * 1000;
    child.on('error', () => {
      if (caffeinateProc === child) stopCaffeinate();
    });
    child.on('exit', () => {
      if (caffeinateProc === child) {
        caffeinateProc = null;
        caffeinateUntil = 0;
      }
    });
    caffeinateTimer = setTimeout(() => {
      if (caffeinateProc === child) stopCaffeinate();
    }, secs * 1000 + 2000);
    caffeinateTimer.unref();
    return { active: true, remainingSec: secs };
  }

  function caffeinateStatus() {
    if (!caffeinateProc || caffeinateUntil <= Date.now()) {
      return { active: false, remainingSec: 0 };
    }
    return { active: true, remainingSec: Math.max(0, Math.ceil((caffeinateUntil - Date.now()) / 1000)) };
  }

  function syncAdbReverse() {
    if (lifecycle.shuttingDown || !fs.existsSync(ADB_BIN)) return;
    execFile(ADB_BIN, ['get-serialno'], { timeout: 3000 }, (err, stdout) => {
      const serial = !err ? String(stdout || '').trim() : '';
      if (!serial || serial === 'unknown') {
        lastAdbSerial = '';
        return;
      }
      if (serial === lastAdbSerial) return;
      execFile(ADB_BIN, ['reverse', `tcp:${HTTP_PORT}`, `tcp:${HTTP_PORT}`], { timeout: 3000 }, (e1) => {
        if (e1) return;
        execFile(ADB_BIN, ['reverse', `tcp:${HTTPS_PORT}`, `tcp:${HTTPS_PORT}`], { timeout: 3000 }, () => {
          lastAdbSerial = serial;
          log(`USB ADB reverse synced for device (${HTTP_PORT}/${HTTPS_PORT})`);
        });
      });
    });
  }

  function readMacPower() {
    const now = Date.now();
    if (now - macPowerCache.fetchedAt < 15000) return Promise.resolve(macPowerCache.data);
    return new Promise((resolve) => {
      execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 1500, maxBuffer: 16384 }, (err, stdout) => {
        if (err || !stdout) {
          macPowerCache = { fetchedAt: now, data: { known: false } };
          return resolve(macPowerCache.data);
        }
        const txt = String(stdout);
        const srcMatch = txt.match(/Now drawing from '([^']+)'/i);
        const pctMatch = txt.match(/(\d{1,3})%/);
        const remMatch = txt.match(/(\d+:\d+)\s+remaining/i);
        const charging = /;\s*(charging|finishing charge)\b/i.test(txt);
        const charged = /;\s*charged\b/i.test(txt);
        const ac = Boolean(srcMatch && /AC Power/i.test(srcMatch[1]));
        const data = pctMatch
          ? {
              known: true,
              percent: Math.max(0, Math.min(100, Number(pctMatch[1]))),
              charging,
              charged,
              ac,
              remaining: remMatch ? remMatch[1] : '',
            }
          : { known: false };
        macPowerCache = { fetchedAt: now, data };
        resolve(data);
      });
    });
  }

  function trimUtf8ToByteLimit(buf, maxBytes) {
    if (buf.length <= maxBytes) return buf;
    let end = maxBytes;
    // Walk back past UTF-8 continuation bytes (10xxxxxx)
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    // Verify leading byte at `end` isn't itself incomplete when sliced to maxBytes
    if (end < maxBytes) {
      const b = buf[end];
      const seqLen = (b & 0x80) === 0 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
      if (end + seqLen <= maxBytes) return buf.subarray(0, end + seqLen);
    }
    return buf.subarray(0, end);
  }

  function readMacClipboard() {
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/pbpaste', [], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      });
      const chunks = [];
      let collected = 0;
      let truncated = false;
      let done = false;
      let killTimer = null;

      const killChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }, 600);
          killTimer.unref();
        }
      };

      const finish = (err, result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          try {
            child.stdout?.destroy();
          } catch {
            /* ignore */
          }
          killChild();
          return reject(err);
        }
        resolve(result);
      };

      const timer = setTimeout(() => finish(new Error('读取 Mac 剪贴板超时')), 2500);
      child.on('error', () => finish(new Error('读取 Mac 剪贴板失败')));
      child.stdout.on('data', (chunk) => {
        if (done) return;
        if (collected < MAX_CLIPBOARD_BYTES + 4) {
          const need = MAX_CLIPBOARD_BYTES + 4 - collected;
          chunks.push(chunk.length > need ? chunk.subarray(0, need) : chunk);
          collected += Math.min(chunk.length, need);
        }
        if (collected > MAX_CLIPBOARD_BYTES && !truncated) {
          truncated = true;
          try {
            child.stdout.destroy();
          } catch {
            /* ignore */
          }
          killChild();
          const combined = Buffer.concat(chunks);
          const safeBuf = trimUtf8ToByteLimit(combined, MAX_CLIPBOARD_BYTES);
          finish(null, { text: safeBuf.toString('utf8'), truncated: true, returnedBytes: safeBuf.length });
        }
      });
      child.on('exit', (code) => {
        clearTimeout(killTimer);
        if (done) return;
        if (code !== 0) return finish(new Error('读取 Mac 剪贴板失败'));
        const combined = Buffer.concat(chunks);
        const safeBuf = trimUtf8ToByteLimit(combined, MAX_CLIPBOARD_BYTES);
        finish(null, { text: safeBuf.toString('utf8'), truncated: combined.length > MAX_CLIPBOARD_BYTES, returnedBytes: safeBuf.length });
      });
    });
  }

  function writeMacClipboard(text) {
    return new Promise((resolve, reject) => {
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return reject(new Error('发送内容不能为空'));
      if (buf.length > MAX_CLIPBOARD_BYTES) return reject(new Error('剪贴板文本超过 32 KB 上限'));
      const child = spawn('/usr/bin/pbcopy', [], {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
      });
      let done = false;
      let killTimer = null;

      const killChild = () => {
        try {
          child.stdin?.destroy();
        } catch {
          /* ignore */
        }
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }, 600);
          killTimer.unref();
        }
      };

      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) killChild();
        err ? reject(err) : resolve({ byteLength: buf.length });
      };
      const timer = setTimeout(() => finish(new Error('写入 Mac 剪贴板超时')), 2500);
      child.on('error', () => finish(new Error('写入 Mac 剪贴板失败')));
      child.on('exit', (code) => {
        clearTimeout(killTimer);
        finish(code === 0 ? null : new Error('写入 Mac 剪贴板失败'));
      });
      child.stdin.on('error', () => finish(new Error('写入 Mac 剪贴板失败')));
      child.stdin.end(buf);
    });
  }


  return {
    stopCaffeinate, setCaffeinate, caffeinateStatus, syncAdbReverse, readMacPower, readMacClipboard,
    writeMacClipboard, detectImageType
  };
}

module.exports = { createMacHostTools };
