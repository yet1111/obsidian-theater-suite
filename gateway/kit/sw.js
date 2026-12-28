'use strict';
const SW_VERSION = 'agy-phone-sw-v3';
const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#111318">
<title>反重力 · 正在重连</title>
<style>
  html,body{margin:0;height:100%;background:#111318;color:#f3ede6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center}
  .box{max-width:320px;padding:24px;border-radius:20px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);text-align:center}
  h2{margin:0 0 8px;font-size:18px;font-weight:600}
  p{margin:0 0 18px;font-size:13px;line-height:1.6;color:#b8b2aa}
  button{border:0;border-radius:999px;padding:10px 22px;background:#e09b6b;color:#141210;font-size:14px;font-weight:600}
</style>
</head>
<body>
  <div class="box">
    <h2>暂时连不上电脑上的反重力</h2>
    <p>请确认手机与 Mac 在同一 Wi-Fi（或已插 USB），且 Mac 未进入深度休眠。</p>
    <button onclick="location.reload()">立即重试</button>
  </div>
  <script>setTimeout(function(){location.reload()},5000);</script>
</body>
</html>`;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Never cache auth, conversations, APIs, or sidecar data.
// Only provide a clean offline fallback for top-level page navigations.
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(OFFLINE_HTML, {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        }),
    ),
  );
});
