'use strict';
const zlib = require('node:zlib');

function gunzipBounded(buf, maxBytes) {
  return new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    const chunks = [];
    let total = 0;
    gunzip.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        gunzip.destroy(new Error('Decompressed frame too large'));
        return;
      }
      chunks.push(c);
    });
    gunzip.on('error', reject);
    gunzip.on('end', () => resolve(Buffer.concat(chunks)));
    gunzip.end(buf);
  });
}

function readDecodedStream(incoming, encoding, maxBytes, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const enc = String(encoding || '').toLowerCase().trim();
    let stream = incoming;
    let decoder = null;
    if (enc && enc !== 'identity') {
      if (enc === 'gzip') decoder = zlib.createGunzip();
      else if (enc === 'deflate') decoder = zlib.createInflate();
      else if (enc === 'br') decoder = zlib.createBrotliDecompress();
      else {
        incoming.destroy();
        return reject(new Error(`Unsupported content-encoding: ${enc}`));
      }
      stream = incoming.pipe(decoder);
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => fail(new Error('Body read timed out')), timeoutMs);

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        incoming.destroy();
        decoder?.destroy();
      } catch {
        /* ignore */
      }
      reject(err);
    }

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) return fail(new Error('Decoded body exceeded size limit'));
      chunks.push(chunk);
    });
    incoming.on('error', fail);
    decoder?.on('error', fail);
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
  });
}


module.exports = { gunzipBounded, readDecodedStream };
