'use strict';
const http = require('node:http');
const https = require('node:https');
const { readDecodedStream } = require('../gateway/decoded-stream.cjs');

function createPwaProxy(ctx) {
  const {
    UPSTREAM, DEFAULT_PROJECT, SIDECAR_PREFIX, SIDECAR_RE, httpAgent, httpsAgent, hop, trajectories,
    getSameGenSidecars, getSidecarEntry, requestOrigin, isSameOriginHeader, MAX_HTML_BYTES,
    MAX_CSS_BYTES, rewriteSidecarHtml, rewriteSidecarCss, headBootstrapParts, unavailable,
    invalidateSidecars, invalidateDesktop
  } = ctx;
  function appendKitParam(urlStr, preserveKitZero) {
    if (!preserveKitZero) return urlStr;
    return urlStr + (urlStr.includes('?') ? '&kit=0' : '?kit=0');
  }

  async function landing(current, preferredProjectId = '', preserveKitZero = false) {
    try {
      const [result, sc] = await Promise.all([trajectories(current), getSameGenSidecars(current)]);
      const sidecarProjectIds = sc?.sidecarProjectIds || new Set();
      const all = Object.entries(result.trajectorySummaries || {});
      const targetProject = preferredProjectId || DEFAULT_PROJECT;

      if (targetProject) {
        const pinned = all
          .filter(([, item]) => item.trajectoryMetadata?.projectId === targetProject)
          .sort((a, b) => String(b[1].lastModifiedTime || '').localeCompare(String(a[1].lastModifiedTime || '')));
        if (pinned[0]) {
          return appendKitParam(`/c/${encodeURIComponent(pinned[0][0])}?project=${encodeURIComponent(targetProject)}&useWebSocket=true`, preserveKitZero);
        }
        return appendKitParam(`/?project=${encodeURIComponent(targetProject)}&useWebSocket=true`, preserveKitZero);
      }

      try {
        const tabUrl = new URL(current.tabURL);
        const activeConv = tabUrl.pathname.split('/c/')[1]?.split('/')[0];
        const activeProj = tabUrl.searchParams.get('project') || '';
        if (activeConv && (!activeProj || !sidecarProjectIds.has(activeProj))) {
          const q = activeProj ? `project=${encodeURIComponent(activeProj)}&useWebSocket=true` : 'project=outside-of-project&useWebSocket=true';
          return appendKitParam(`/c/${encodeURIComponent(activeConv)}?${q}`, preserveKitZero);
        }
      } catch {
        /* ignore */
      }

      const regular = all
        .filter(([, item]) => {
          const pid = item.trajectoryMetadata?.projectId || '';
          return !pid || !sidecarProjectIds.has(pid);
        })
        .sort((a, b) => String(b[1].lastModifiedTime || '').localeCompare(String(a[1].lastModifiedTime || '')));
      const selected = regular[0];
      if (selected) {
        const pid = selected[1].trajectoryMetadata?.projectId || 'outside-of-project';
        return appendKitParam(`/c/${encodeURIComponent(selected[0])}?project=${encodeURIComponent(pid)}&useWebSocket=true`, preserveKitZero);
      }
      return appendKitParam('/?project=outside-of-project&useWebSocket=true', preserveKitZero);
    } catch {
      const fallbackProj = preferredProjectId || DEFAULT_PROJECT || 'outside-of-project';
      return appendKitParam(`/?project=${encodeURIComponent(fallbackProj)}&useWebSocket=true`, preserveKitZero);
    }
  }

  function mainHeaders(req, current) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) if (!hop.has(k)) h[k] = v;
    h.host = `${UPSTREAM}:${current.port}`;
    if (h.origin) h.origin = `https://${UPSTREAM}:${current.port}`;
    if (h.referer) h.referer = h.referer.replace(/^https?:\/\/[^/]+/, `https://${UPSTREAM}:${current.port}`);
    if (h.cookie) {
      const cleaned = h.cookie
        .split(';')
        .filter((x) => {
          const t = x.trim();
          return !t.startsWith('agy_lan_access=') && !t.startsWith('agy_lan_session=');
        })
        .join(';');
      if (cleaned) h.cookie = cleaned;
      else delete h.cookie;
    }
    if (h['x-codeium-csrf-token']) h['x-codeium-csrf-token'] = current.token;
    if (h['x-antigravity-csrf-token']) h['x-antigravity-csrf-token'] = current.token;
    const pathname = req.url.split('?')[0];
    if (pathname === '/' || pathname.startsWith('/c/')) h['accept-encoding'] = 'identity';
    return h;
  }

  function sidecarHeaders(req, entry, forceIdentity) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (hop.has(k) || k === 'cookie') continue;
      h[k] = v;
    }
    h.host = `${UPSTREAM}:${entry.port}`;
    if (entry.token) h['x-sidecar-token'] = entry.token;
    if (h.origin) h.origin = `http://${UPSTREAM}:${entry.port}`;
    if (h.referer) {
      try {
        const r = new URL(h.referer);
        const m = r.pathname.match(SIDECAR_RE);
        const rp = m ? m[2] || '/' : r.pathname;
        h.referer = `http://${UPSTREAM}:${entry.port}${rp}${r.search}`;
      } catch {
        delete h.referer;
      }
    }
    if (forceIdentity) h['accept-encoding'] = 'identity';
    return h;
  }

  function refererSidecarPort(req, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return null;
    if (
      pathname === '/' ||
      pathname.startsWith('/c/') ||
      pathname.startsWith('/__lan_') ||
      pathname.startsWith('/manifest.webmanifest') ||
      pathname.startsWith(SIDECAR_PREFIX) ||
      pathname.startsWith('/exa.') ||
      pathname.startsWith('/product.') ||
      pathname.startsWith('/voice/')
    ) {
      return null;
    }
    const ref = req.headers.referer;
    if (!ref) return null;
    try {
      const refUrl = new URL(ref);
      if (`${refUrl.protocol}//${refUrl.host.toLowerCase()}` !== requestOrigin(req)) return null;
      const m = refUrl.pathname.match(SIDECAR_RE);
      return m ? m[1] : null;
    } catch {
      return null;
    }
  }

  async function proxySidecar(req, res, current, portStr, subPath) {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !isSameOriginHeader(req, false)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('非法来源请求');
    }
    const entry = await getSidecarEntry(current, portStr);
    if (!entry) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('该插件端口未注册或已重启，请刷新页面重试。');
    }

    let responseTimer;
    const upstream = http.request(
      {
        hostname: UPSTREAM,
        port: entry.port,
        path: subPath,
        method: req.method,
        headers: sidecarHeaders(req, entry, true),
        agent: httpAgent,
      },
      (incoming) => {
        clearTimeout(responseTimer);
        const h = {};
        for (const [k, v] of Object.entries(incoming.headers)) {
          if (hop.has(k) || k === 'set-cookie' || k === 'x-frame-options' || k === 'service-worker-allowed') continue;
          h[k] = v;
        }
        if (h.location) {
          const loc = String(h.location);
          const absPrefixRe = new RegExp(`^http://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${entry.port}(?=/|$)`, 'i');
          if (absPrefixRe.test(loc)) {
            h.location = loc.replace(absPrefixRe, `${SIDECAR_PREFIX}${entry.port}`);
          } else if (loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith(SIDECAR_PREFIX)) {
            h.location = `${SIDECAR_PREFIX}${entry.port}${loc}`;
          }
        }

        const ct = String(h['content-type'] || '').toLowerCase();
        if (incoming.statusCode === 200 && ct.includes('text/html')) {
          readDecodedStream(incoming, h['content-encoding'], MAX_HTML_BYTES)
            .then((rawBuf) => {
              if (res.writableEnded) return;
              const html = rewriteSidecarHtml(rawBuf.toString('utf8'), String(entry.port));
              delete h['content-length'];
              delete h['content-encoding'];
              delete h.etag;
              delete h.digest;
              delete h['content-md5'];
              delete h['content-digest'];
              h['cache-control'] = 'no-store';
              h['referrer-policy'] = 'same-origin';
              res.writeHead(incoming.statusCode, h);
              res.end(html);
            })
            .catch(() => {
              if (!res.headersSent) res.writeHead(502);
              res.end('插件 HTML 解码失败');
            });
        } else if (incoming.statusCode === 200 && ct.includes('text/css')) {
          readDecodedStream(incoming, h['content-encoding'], MAX_CSS_BYTES)
            .then((rawBuf) => {
              if (res.writableEnded) return;
              const css = rewriteSidecarCss(rawBuf.toString('utf8'), String(entry.port));
              delete h['content-length'];
              delete h['content-encoding'];
              delete h.etag;
              delete h.digest;
              delete h['content-md5'];
              delete h['content-digest'];
              res.writeHead(incoming.statusCode, h);
              res.end(css);
            })
            .catch(() => {
              if (!res.headersSent) res.writeHead(502);
              res.end('');
            });
        } else {
          res.writeHead(incoming.statusCode, h);
          incoming.pipe(res);
        }
        incoming.on('error', () => res.destroy());
      },
    );

    responseTimer = setTimeout(() => upstream.destroy(new Error('Sidecar upstream headers timed out')), 20000);
    upstream.on('error', () => {
      clearTimeout(responseTimer);
      invalidateSidecars();
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('插件服务正在重新连接，请稍后刷新。');
      } else {
        res.destroy();
      }
    });
    upstream.on('close', () => clearTimeout(responseTimer));
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }


  async function proxyDesktop(req, res, u, current, preserveKitZero, migrationCookies) {
    const isHttps = Boolean(req.socket?.encrypted);
    const isPage = u.pathname === '/' || u.pathname.startsWith('/c/');
    if (u.pathname === '/' && !u.searchParams.has('project')) {
      res.writeHead(302, { Location: await landing(current, '', preserveKitZero), 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (isPage && u.searchParams.get('useWebSocket') !== 'true') {
      u.searchParams.set('useWebSocket', 'true');
      res.writeHead(302, { Location: u.pathname + u.search, 'Cache-Control': 'no-store' });
      return res.end();
    }

    const enableKit = !preserveKitZero;
    let responseTimer;
    const upstream = https.request(
      {
        hostname: UPSTREAM,
        port: current.port,
        path: req.url,
        method: req.method,
        headers: mainHeaders(req, current),
        agent: httpsAgent,
      },
      (incoming) => {
        clearTimeout(responseTimer);
        const h = {};
        for (const [k, v] of Object.entries(incoming.headers)) if (!hop.has(k)) h[k] = v;
        if (h.location) h.location = h.location.replace(`https://${UPSTREAM}:${current.port}`, '');
        if (h['set-cookie'] && !isHttps) {
          h['set-cookie'] = h['set-cookie'].map((c) => c.replace(/;\s*Secure\b/gi, ''));
        }
        if (isPage && incoming.statusCode === 200 && String(h['content-type']).includes('text/html')) {
          readDecodedStream(incoming, h['content-encoding'], MAX_HTML_BYTES)
            .then((rawBuf) => {
              if (res.writableEnded) return;
              const rawHtml = rawBuf.toString('utf8');
              const { headStart, headEnd } = headBootstrapParts(current, enableKit, req);
              let html = /<head(?:\s[^>]*)?>/i.test(rawHtml)
                ? rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => m + headStart)
                : headStart + rawHtml;
              html = /<\/head>/i.test(html)
                ? html.replace(/<\/head>/i, (m) => headEnd + m)
                : html + headEnd;
              delete h['content-length'];
              delete h['content-encoding'];
              delete h.etag;
              delete h.digest;
              delete h['content-md5'];
              delete h['content-digest'];
              h['cache-control'] = 'no-store';
              h['referrer-policy'] = 'no-referrer';
              if (migrationCookies.length) {
                h['set-cookie'] = [...(h['set-cookie'] || []), ...migrationCookies];
              }
              res.writeHead(incoming.statusCode, h);
              res.end(html);
            })
            .catch(() => {
              if (!res.headersSent) res.writeHead(502);
              res.end('主页面解码失败，请刷新重试。');
            });
        } else {
          if (migrationCookies.length) {
            h['set-cookie'] = [...(h['set-cookie'] || []), ...migrationCookies];
          }
          res.writeHead(incoming.statusCode, h);
          incoming.pipe(res);
        }
        incoming.on('error', () => res.destroy());
      },
    );
    responseTimer = setTimeout(() => upstream.destroy(new Error('Upstream response headers timed out')), 20000);
    upstream.on('error', () => {
      clearTimeout(responseTimer);
      invalidateDesktop();
      if (!res.headersSent && isPage) return unavailable(res);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('反重力正在重新连接，请稍后刷新。');
      } else {
        res.destroy();
      }
    });
    upstream.on('close', () => clearTimeout(responseTimer));
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }

  return { landing, mainHeaders, sidecarHeaders, refererSidecarPort, proxySidecar, proxyDesktop };
}

module.exports = { createPwaProxy };
