'use strict';
const https = require('node:https');
const { gunzipBounded } = require('./decoded-stream.cjs');

function createSidecarDiscovery(ctx) {
  const { UPSTREAM, httpsAgent, SIDECAR_CACHE_TTL_MS, SIDECAR_HARD_TTL_MS, isLoopbackHost, getSession } = ctx;
  let sidecarCache = {
    generation: '',
    fetchedAt: 0,
    byPort: new Map(),
    bySlug: new Map(),
    list: [],
    sidecarProjectIds: new Set(),
  };
  let sidecarPromise = null;
  let sidecarPromiseGen = '';
  let lastForcedSidecarRefresh = 0;
  function querySidecarSnapshot(current) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const payload = Buffer.from('{}', 'utf8');
      const frame = Buffer.alloc(5 + payload.length);
      frame[0] = 0;
      frame.writeUInt32BE(payload.length, 1);
      payload.copy(frame, 5);

      const request = https.request(
        {
          hostname: UPSTREAM,
          port: current.port,
          path: '/exa.language_server_pb.LanguageServerService/SubscribeToSidecars',
          method: 'POST',
          agent: httpsAgent,
          headers: {
            'Content-Type': 'application/connect+json',
            'x-codeium-csrf-token': current.token,
          },
          timeout: 5000,
        },
        (incoming) => {
          if (incoming.statusCode !== 200) {
            finish(new Error(`Sidecar stream HTTP ${incoming.statusCode}`));
            return;
          }
          let buf = Buffer.alloc(0);
          incoming.on('data', (chunk) => {
            if (settled) return;
            buf = Buffer.concat([buf, chunk]);
            if (buf.length > 8 * 1024 * 1024) {
              finish(new Error('Sidecar stream buffer exceeded limit'));
              return;
            }
            while (buf.length >= 5) {
              const flags = buf[0];
              const len = buf.readUInt32BE(1);
              if (len > 4 * 1024 * 1024) {
                finish(new Error('Sidecar frame too large'));
                return;
              }
              if (buf.length < 5 + len) break;
              const body = buf.subarray(5, 5 + len);
              buf = buf.subarray(5 + len);
              if ((flags & 2) !== 0) {
                finish(new Error('Sidecar stream ended without snapshot'));
                return;
              }
              if (flags === 0) {
                try {
                  const parsed = JSON.parse(body.toString('utf8'));
                  finish(null, Array.isArray(parsed.sidecars) ? parsed.sidecars : []);
                } catch (e) {
                  finish(e);
                }
                return;
              }
              if (flags === 1) {
                gunzipBounded(body, 4 * 1024 * 1024)
                  .then((decoded) => {
                    const parsed = JSON.parse(decoded.toString('utf8'));
                    finish(null, Array.isArray(parsed.sidecars) ? parsed.sidecars : []);
                  })
                  .catch((e) => finish(e));
                return;
              }
            }
          });
          incoming.on('error', (err) => finish(err));
          incoming.on('end', () => finish(new Error('Sidecar stream closed before snapshot')));
        },
      );

      const timer = setTimeout(() => finish(new Error('Sidecar snapshot timed out')), 5000);
      function finish(err, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          request.destroy();
        } catch {
          /* ignore */
        }
        err ? reject(err) : resolve(value);
      }

      request.on('error', (err) => finish(err));
      request.on('timeout', () => finish(new Error('Sidecar snapshot timed out')));
      request.end(frame);
    });
  }

  function sidecarSlug(sidecarId) {
    return String(sidecarId || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  async function fetchSidecars(current, force = false) {
    const now = Date.now();
    if (!force && sidecarCache.generation === current.generation && now - sidecarCache.fetchedAt < SIDECAR_CACHE_TTL_MS) {
      return sidecarCache;
    }
    if (sidecarPromise && sidecarPromiseGen === current.generation) return sidecarPromise;
    const targetGen = current.generation;
    const promise = (async () => {
      const rawList = await querySidecarSnapshot(current);
      const byPort = new Map();
      const bySlug = new Map();
      const list = [];
      const sidecarProjectIds = new Set();
      for (const sc of rawList) {
        if (sc?.userConfig?.projectId) sidecarProjectIds.add(String(sc.userConfig.projectId));
        if (!sc || !sc.baseUrl) continue;
        let parsed;
        try {
          parsed = new URL(sc.baseUrl);
        } catch {
          continue;
        }
        if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) continue;
        const portNum = Number(parsed.port);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;
        const entry = {
          port: portNum,
          token: parsed.searchParams.get('token') || '',
          sidecarId: String(sc.sidecarId || ''),
          displayName: String(sc.config?.displayName || sc.sidecarId || ''),
          status: String(sc.status || ''),
          slug: sidecarSlug(sc.sidecarId),
        };
        byPort.set(String(portNum), entry);
        if (entry.slug) bySlug.set(entry.slug, entry);
        const shortSlug = sidecarSlug(String(sc.sidecarId || '').split('/')[0]);
        if (shortSlug && !bySlug.has(shortSlug)) bySlug.set(shortSlug, entry);
        list.push(entry);
      }
      const nextCache = {
        generation: targetGen,
        fetchedAt: Date.now(),
        byPort,
        bySlug,
        list,
        sidecarProjectIds,
      };
      if (!getSession() || getSession().generation === targetGen) {
        sidecarCache = nextCache;
      }
      return nextCache;
    })()
      .catch((err) => {
        const age = Date.now() - sidecarCache.fetchedAt;
        if (sidecarCache.generation === targetGen && age < SIDECAR_HARD_TTL_MS && sidecarCache.byPort.size > 0) {
          return sidecarCache;
        }
        throw err;
      })
      .finally(() => {
        if (sidecarPromise === promise) {
          sidecarPromise = null;
          sidecarPromiseGen = '';
        }
      });
    sidecarPromise = promise;
    sidecarPromiseGen = targetGen;
    return promise;
  }

  async function getSameGenSidecars(current) {
    try {
      const sc = await fetchSidecars(current, false);
      return sc && sc.generation === current.generation ? sc : null;
    } catch {
      return null;
    }
  }

  async function getSidecarEntry(current, portStr) {
    if (!/^\d{1,5}$/.test(String(portStr || ''))) return null;
    const cache = await getSameGenSidecars(current);
    let entry = cache ? cache.byPort.get(portStr) : null;
    if (entry) return entry;
    const now = Date.now();
    if (now - lastForcedSidecarRefresh >= 1000) {
      lastForcedSidecarRefresh = now;
      try {
        const refreshed = await fetchSidecars(current, true);
        if (refreshed.generation === current.generation) entry = refreshed.byPort.get(portStr) || null;
      } catch {
        entry = null;
      }
    }
    return entry || null;
  }


  return { fetchSidecars, getSameGenSidecars, getSidecarEntry, sidecarSlug, getSidecarCache: () => sidecarCache, invalidateSidecars: () => { sidecarCache.fetchedAt = 0; } };
}

module.exports = { createSidecarDiscovery };
