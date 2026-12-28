'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { resolveRpDataDir } = require('../services/scene-bridge.cjs');
const crypto = require('node:crypto');

function removeStaleSessionLock(lockDir) {
  try {
    const st = fs.lstatSync(lockDir);
    if (st.isSymbolicLink() || !st.isDirectory() || Date.now() - st.mtimeMs <= 10000) return false;
    const names = fs.readdirSync(lockDir);
    for (const name of names) {
      if (name !== 'owner' && !/^owner_[a-zA-Z0-9_-]{8,96}$/.test(name)) return false;
      const entStat = fs.lstatSync(path.join(lockDir, name));
      if (entStat.isSymbolicLink() || !entStat.isFile() || Date.now() - entStat.mtimeMs <= 10000) return false;
    }
    const current = fs.lstatSync(lockDir);
    if (current.isSymbolicLink() || !current.isDirectory() || current.ino !== st.ino ||
        Date.now() - current.mtimeMs <= 10000) return false;
    for (const name of names) fs.unlinkSync(path.join(lockDir, name));
    fs.rmdirSync(lockDir);
    return true;
  } catch {
    return false; // Another process may have changed the lock while inspecting it.
  }
}

function mirrorTrustedSessionToRpPlugin(convId, patch, options = {}) {
  const dataDir = options.configuredDataDir || options.dataDir || resolveRpDataDir(options.STATE);
  const fp = path.join(dataDir, 'trusted_sessions.json');
  const lockDir = path.join(dataDir, '.sessions.lock');
  let locked = false;
  let token = '';
  let ownerPath = '';
  let tmp = '';
  try {
    const deadline = Date.now() + 3000;
    while (!locked) {
      if (Date.now() >= deadline) return;
      try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let st;
        try { st = fs.lstatSync(lockDir); } catch (statErr) {
          if (statErr.code === 'ENOENT') continue;
          throw statErr;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) return;
        if (Date.now() - st.mtimeMs > 10000 && removeStaleSessionLock(lockDir)) continue;
        if (Date.now() >= deadline) return;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      token = `${process.pid}_${crypto.randomBytes(8).toString('hex')}`;
      ownerPath = path.join(lockDir, `owner_${token}`);
      try {
        fs.writeFileSync(ownerPath, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      } catch (err) {
        try { fs.rmdirSync(lockDir); } catch { /* another owner changed it */ }
        if (err && err.code === 'ENOENT') {
          if (Date.now() >= deadline) return;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          continue;
        }
        throw err;
      }
      locked = true;
    }
    if (fs.lstatSync(lockDir).isSymbolicLink()) return;
    if (!fs.existsSync(fp)) return;
    const st = fs.lstatSync(fp);
    if (st.isSymbolicLink() || !st.isFile()) return;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    if (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) raw.sessions = {};
    const prev = raw.sessions[convId] && typeof raw.sessions[convId] === 'object' ? raw.sessions[convId] : {};
    if (Number(prev.lastModifiedMs || 0) > Number(patch.lastModifiedMs || 0)) return;
    raw.sessions[convId] = { ...prev, ...patch };
    raw.updatedAt = Date.now();
    tmp = `${fp}.phone.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, fp);
  } catch {
    /* non-fatal best-effort mirror */
  } finally {
    if (tmp) { try { fs.unlinkSync(tmp); } catch { /* renamed or absent */ } }
    if (locked) {
      try {
        const ownerStat = fs.lstatSync(ownerPath);
        if (!ownerStat.isSymbolicLink() && ownerStat.isFile() && fs.readFileSync(ownerPath, 'utf8') === token) {
          fs.unlinkSync(ownerPath);
          fs.rmdirSync(lockDir);
        }
      } catch { /* A missing token means this process no longer owns the lock. */ }
    }
  }
}

async function checkProtectedSidecarConversation(current, conversationId, deps) {
  const [sc, got] = await Promise.all([
    deps.getSameGenSidecars(current),
    deps.lsPostJson(current, '/product.v1.ConversationService/GetConversation',
      { conversationId }, { 'Connect-Protocol-Version': '1' }, 6000),
  ]);
  const convProjId = got?.metadata?.projectId || got?.conversation?.metadata?.projectId || '';
  return convProjId && sc?.sidecarProjectIds?.has(convProjId)
    ? { blocked: true, error: '拒绝修改系统插件内部会话' }
    : { blocked: false };
}


module.exports = { mirrorTrustedSessionToRpPlugin, checkProtectedSidecarConversation };
