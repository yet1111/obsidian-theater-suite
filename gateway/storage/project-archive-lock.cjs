'use strict';

const fs = require('fs');
const { filePath, names, layeredKeys, hash } = require('./archive-files.cjs');

function createProjectArchiveLock(deps) {
  const { lifecycle, readBoundedFileNoFollow } = deps;
  const projectArchiveQueues = new Map();
  function acquireProjectArchiveLock(projectId, runState, onWait) {
    return new Promise((resolve) => {
      let queue = projectArchiveQueues.get(projectId);
      if (!queue) projectArchiveQueues.set(projectId, queue = []);
      const waiter = { grant: null };
      let released = false;
      const remove = () => {
        if (released) return;
        released = true;
        const wasHead = queue[0] === waiter;
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        runState.cancelArchiveWait = null;
        if (!queue.length) projectArchiveQueues.delete(projectId);
        else if (wasHead) queue[0].grant();
      };
      waiter.grant = () => {
        runState.cancelArchiveWait = null;
        if (runState.aborted || lifecycle.shuttingDown) {
          remove();
          resolve(null);
          return;
        }
        resolve(remove);
      };
      queue.push(waiter);
      runState.cancelArchiveWait = () => { remove(); resolve(null); };
      if (runState.aborted || lifecycle.shuttingDown) runState.cancelArchiveWait();
      else if (queue.length === 1) waiter.grant();
      else onWait();
    });
  }
  function readArchiveFingerprint(canonicalProjectDir) {
    const files = {};
    let stateVersion = null;
    let storyDate = '';
    for (const key of layeredKeys) {
      const rel = names[key];
      try {
        const fp = filePath(canonicalProjectDir, key);
        const st = fs.lstatSync(fp);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const r = readBoundedFileNoFollow(fp, 512 * 1024);
        files[rel] = { mtimeMs: Math.round(st.mtimeMs), size: st.size, hash: r.ok ? hash(r.content).slice(0, 16) : '' };
        if (rel === '关系状态.json' && r.ok) {
          try {
            const obj = JSON.parse(r.content);
            if (Number.isFinite(Number(obj?.state_version))) stateVersion = Number(obj.state_version);
            if (typeof obj?.story_date === 'string') storyDate = obj.story_date;
          } catch {
            /* ignore malformed json */
          }
        }
      } catch {
        /* optional archive file may not exist */
      }
    }
    return { files, stateVersion, storyDate };
  }

  function hasArchiveChanged(before, after) {
    if (!before || !after) return false;
    if (before.stateVersion != null && after.stateVersion != null && after.stateVersion > before.stateVersion) {
      return true;
    }
    const keys = new Set([...Object.keys(before.files || {}), ...Object.keys(after.files || {})]);
    for (const k of keys) {
      const a = before.files?.[k];
      const b = after.files?.[k];
      if (!a && b) return true;
      if (a && b && (a.hash !== b.hash || a.size !== b.size)) return true;
    }
    return false;
  }

  return { acquireProjectArchiveLock, readArchiveFingerprint, hasArchiveChanged };
}

module.exports = { createProjectArchiveLock };
