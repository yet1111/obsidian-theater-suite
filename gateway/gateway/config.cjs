'use strict';
const path = require('node:path');
const os = require('node:os');

function createConfig(options = {}) {
  const STATE = options.STATE || process.env.AGY_STATE_DIR || path.join(os.homedir(), 'Library/Application Support/AntigravityPhone');
  const BIND = process.env.AGY_LAN_IP || '::';
  const HTTP_PORT = Number(process.env.AGY_LAN_PORT || 8788);
  const HTTPS_PORT = Number(process.env.AGY_HTTPS_PORT || 8789);
  const HTTP_LOOPBACK_ONLY = process.env.AGY_HTTP_LOOPBACK_ONLY === '1';
  const CDP_PORT = Number(process.env.AGY_CDP_PORT || 19222);
  const UPSTREAM = '127.0.0.1';
  const DEFAULT_PROJECT = process.env.AGY_DEFAULT_PROJECT || '';
  const EXTRA_ALLOWED_HOSTS = new Set(
    String(process.env.AGY_ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const APP = '/Applications/Antigravity.app/Contents/MacOS/Antigravity';
  const ADB_BIN = path.join(os.homedir(), '.local/bin/adb');
  const PROJECTS_DIR = path.join(os.homedir(), '.gemini/config/projects');
  const UPLOAD_ROOT = path.join(os.homedir(), '.gemini/antigravity/scratch/phone-uploads');
  const CERTS_DIR = path.join(STATE, 'certs');
  const ICONS_DIR = path.join(STATE, 'icons');
  const KIT_DIR = path.join(STATE, 'kit');

  const PROXY_REV = 'v4.1.2-pro';
  const KIT_VER = '4.1.2';
  const MAX_CLIPBOARD_BYTES = 32 * 1024;
  const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
  const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
  const MAX_SESSIONS = 32;
  const SIDECAR_PREFIX = '/__sidecar/';
  const SIDECAR_RE = /^\/__sidecar\/(\d+)(\/.*)?$/;
  const SIDECAR_CACHE_TTL_MS = 5000;
  const SIDECAR_HARD_TTL_MS = 30000;
  const MAX_HTML_BYTES = 16 * 1024 * 1024;
  const MAX_CSS_BYTES = 8 * 1024 * 1024;
  const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
  const MAX_JSON_BODY = 256 * 1024;
  const MAX_WS_CLIENTS = 32;
  const MAX_WS_PAYLOAD = 16 * 1024 * 1024;
  const MAX_WS_BUFFERED = 8 * 1024 * 1024;
  const WS_PROTO_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

  return {
    STATE, BIND, HTTP_PORT, HTTPS_PORT, HTTP_LOOPBACK_ONLY, CDP_PORT, UPSTREAM, DEFAULT_PROJECT,
    EXTRA_ALLOWED_HOSTS, APP, ADB_BIN, PROJECTS_DIR, UPLOAD_ROOT, CERTS_DIR, ICONS_DIR, KIT_DIR,
    PROXY_REV, KIT_VER, MAX_CLIPBOARD_BYTES, SESSION_TTL_SEC, SESSION_TTL_MS, MAX_SESSIONS,
    SIDECAR_PREFIX, SIDECAR_RE, SIDECAR_CACHE_TTL_MS, SIDECAR_HARD_TTL_MS, MAX_HTML_BYTES,
    MAX_CSS_BYTES, MAX_UPLOAD_BYTES, MAX_JSON_BODY, MAX_WS_CLIENTS, MAX_WS_PAYLOAD, MAX_WS_BUFFERED,
    WS_PROTO_RE, ...options
  };
}

module.exports = { createConfig };
