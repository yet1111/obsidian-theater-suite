'use strict';
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { createSidecarDiscovery } = require('./sidecar-discovery.cjs');

function createDesktopBridge(ctx) {
  const {
    STATE, UPSTREAM, PROXY_REV, CDP_PORT, APP, DEFAULT_PROJECT, PROJECTS_DIR, httpsAgent, log, lifecycle
  } = ctx;
  let session = null;
  let sessionPromise;
  let lastRefresh = 0;
  let lastAppCheck = 0;
  function generation(port, token) {
    return crypto.createHash('sha256').update(`${PROXY_REV}:${port}:${token}`).digest('hex').slice(0, 20);
  }

  function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  }

  const sidecars = createSidecarDiscovery({ ...ctx, isLoopbackHost, getSession: () => session });
  const { fetchSidecars } = sidecars;

  function getDesktopToken(tab) {
    return new Promise((resolve, reject) => {
      const debuggerURL = new URL(tab.webSocketDebuggerUrl);
      if (!isLoopbackHost(debuggerURL.hostname) || Number(debuggerURL.port) !== CDP_PORT) {
        return reject(new Error('Unexpected debugger endpoint'));
      }
      const { WebSocket } = require('../vendor/ws');
      const socket = new WebSocket(debuggerURL.href, { handshakeTimeout: 4000 });
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.terminate();
        error ? reject(error) : resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('Desktop session lookup timed out')), 4500);
      socket.once('error', (error) => finish(error));
      socket.once('close', () => finish(new Error('Desktop debugger disconnected')));
      socket.once('open', () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: 'window.__APP_CONFIG__?.csrfToken || localStorage.getItem("agy_session_csrf_token")',
              returnByValue: true,
            },
          }),
        ),
      );
      socket.on('message', (data) => {
        try {
          const r = JSON.parse(data);
          if (r.id === 1) {
            const token = r.result?.result?.value;
            finish(typeof token === 'string' && token ? null : new Error('Desktop session is not ready'), token);
          }
        } catch (e) {
          finish(e);
        }
      });
    });
  }

  function lsPostJson(current, rpcPath, bodyObj, extraHeaders = {}, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const payload = JSON.stringify(bodyObj || {});
      const request = https.request(
        {
          hostname: UPSTREAM,
          port: current.port,
          path: rpcPath,
          method: 'POST',
          agent: httpsAgent,
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': current.token,
            'x-antigravity-csrf-token': current.token,
            ...extraHeaders,
          },
          timeout: timeoutMs,
        },
        (incoming) => {
          const chunks = [];
          let totalBytes = 0;
          incoming.on('data', (data) => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
            totalBytes += buf.length;
            if (totalBytes > 16 * 1024 * 1024) {
              incoming.destroy(new Error('LS JSON response too large'));
              return;
            }
            chunks.push(buf);
          });
          incoming.on('error', reject);
          incoming.on('end', () => {
            try {
              if (incoming.statusCode !== 200) throw new Error(`LS RPC HTTP ${incoming.statusCode}`);
              const text = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
              resolve(text ? JSON.parse(text) : {});
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      request.on('error', reject);
      request.on('timeout', () => request.destroy(new Error('LS RPC timed out')));
      request.end(payload);
    });
  }

  function trajectories(current) {
    return lsPostJson(current, '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {});
  }

  function listConversations(current) {
    return lsPostJson(
      current,
      '/product.v1.ConversationService/ListConversations',
      { pageSize: 80, includeArchived: false },
      { 'Connect-Protocol-Version': '1' },
    ).catch(() => ({ conversations: [] }));
  }

  function restartSidecarRpc(current, sidecarId) {
    return lsPostJson(current, '/exa.language_server_pb.LanguageServerService/ManageSidecar', {
      sidecarId,
      action: 4,
    });
  }

  function isRpWorkspaceDir(dirPath) {
    try {
      if (!dirPath || !fs.existsSync(path.join(dirPath, 'GEMINI.md'))) return false;
      return fs.existsSync(path.join(dirPath, '剧情记录.md')) || fs.existsSync(path.join(dirPath, '关系状态.json'));
    } catch {
      return false;
    }
  }

  function readUserProjects(sidecarProjectIds) {
    const out = [];
    try {
      for (const file of fs.readdirSync(PROJECTS_DIR)) {
        if (!file.endsWith('.json')) continue;
        try {
          const data = JSON.parse(fs.readFileSync(path.join(PROJECTS_DIR, file), 'utf8'));
          if (!data || !data.id || data.sidecar || sidecarProjectIds.has(data.id)) continue;
          if (data.id === 'default-cli-project') continue;
          let isRpProject = false;
          const localDirs = [];
          const resources = Array.isArray(data?.projectResources?.resources) ? data.projectResources.resources : [];
          for (const r of resources) {
            const uri = r?.gitFolder?.folderUri || r?.localFolder?.folderUri || r?.folderUri || '';
            if (typeof uri === 'string' && uri.startsWith('file://')) {
              try {
                const localDir = decodeURIComponent(new URL(uri).pathname);
                localDirs.push(localDir);
                if (isRpWorkspaceDir(localDir)) {
                  isRpProject = true;
                }
              } catch {
                /* ignore invalid URI */
              }
            }
          }
          out.push({ id: String(data.id), name: String(data.name || data.id), isRpProject, localDirs });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    return out;
  }

  async function ensureDesktopApp() {
    if (lifecycle.shuttingDown || process.env.AGY_AUTO_START === '0' || Date.now() - lastAppCheck < 60000) return;
    lastAppCheck = Date.now();
    const running = await new Promise((resolve) =>
      execFile('/usr/bin/pgrep', ['-x', 'Antigravity'], { timeout: 3000 }, (error, stdout) => resolve(!error && !!stdout.trim())),
    );
    if (running || !fs.existsSync(APP)) return;
    const env = {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    const fd = fs.openSync(path.join(STATE, 'desktop.log'), 'a', 0o600);
    try {
      const child = spawn(APP, [`--remote-debugging-port=${CDP_PORT}`], {
        cwd: os.homedir(),
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      child.on('error', () => log('Desktop application launch failed; retrying on next check'));
      child.unref();
      log('Started desktop application for phone access');
    } finally {
      fs.closeSync(fd);
    }
  }

  async function desktopSession(force = false, { allowLaunch = true } = {}) {
    if (!force && session && Date.now() - lastRefresh < 5000) return session;
    if (sessionPromise) return sessionPromise;
    sessionPromise = (async () => {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(4000) });
      if (!response.ok) throw new Error('Desktop debugger is unavailable');
      const tabs = (await response.json()).filter((t) => {
        try {
          const u = new URL(t.url);
          return t.type === 'page' && u.protocol === 'https:' && isLoopbackHost(u.hostname) && u.port;
        } catch {
          return false;
        }
      });
      if (DEFAULT_PROJECT) {
        tabs.sort((a, b) => Number(b.url.includes(DEFAULT_PROJECT)) - Number(a.url.includes(DEFAULT_PROJECT)));
      } else {
        tabs.sort((a, b) => Number(b.url.includes('/c/')) - Number(a.url.includes('/c/')));
      }
      let current = null;
      for (const tab of tabs) {
        try {
          const token = await getDesktopToken(tab);
          const port = Number(new URL(tab.url).port);
          const candidate = { port, token, tabURL: tab.url, generation: generation(port, token) };
          if (force || !session || session.generation !== candidate.generation) {
            await trajectories(candidate);
          }
          current = candidate;
          break;
        } catch {
          /* try next tab */
        }
      }
      if (!current) throw new Error('Desktop session is not ready');
      if (!session || session.generation !== current.generation) {
        const sc = await fetchSidecars(current, true).catch(() => null);
        log(`Desktop upstream ready on loopback port ${current.port}${sc ? ` (${sc.byPort.size} UI sidecars discovered)` : ''}`);
      }
      session = current;
      lastRefresh = Date.now();
      return current;
    })()
      .catch(async (error) => {
        lastRefresh = 0;
        if (allowLaunch) await ensureDesktopApp();
        throw error;
      })
      .finally(() => {
        sessionPromise = undefined;
      });
    return sessionPromise;
  }


  return { desktopSession, ensureDesktopApp, getDesktopToken, lsPostJson, trajectories, listConversations, restartSidecarRpc, readUserProjects, ...sidecars, invalidateDesktop: () => { lastRefresh = 0; } };
}

module.exports = { createDesktopBridge };
