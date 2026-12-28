'use strict';

// Kept outside legacy/ so disabling the PWA never loads its implementation.
const LEGACY_SW_UNREGISTER_SCRIPT = `'use strict';
self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map(key => caches.delete(key)));
    } finally {
      try { await self.registration.unregister(); }
      finally { await self.clients.claim(); }
    }
  })());
});
`;

function retireLegacyRequest(req, res, u, sendJson) {
  if (req.method === 'GET' && u.pathname === '/__lan_kit/sw.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Service-Worker-Allowed': '/', 'Cache-Control': 'no-store',
    });
    return res.end(LEGACY_SW_UNREGISTER_SCRIPT);
  }
  const error = '旧版 PWA 网页入口已停用，请使用「指尖剧场」原生 App。';
  if (u.pathname.startsWith('/__lan_api/') || /application\/json/i.test(req.headers.accept || '')) {
    return sendJson(res, 410, { ok: false, legacyDisabled: true, error });
  }
  res.writeHead(410, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(error);
}

module.exports = { LEGACY_SW_UNREGISTER_SCRIPT, retireLegacyRequest };
