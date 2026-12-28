'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { Worker, MessageChannel, parentPort, workerData } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { stateDirectory, writeAtomicJson } = require('./book-registry.cjs');
const { readSource } = require('./archive-files.cjs');

const ownership = new AsyncLocalStorage();
const leaseMs = 60_000;
const graceMs = 2 * leaseMs;
const heartbeatMs = 5_000;
const missing = err => err.code === 'ENOENT';
const inUse = err => ['EEXIST', 'ENOTEMPTY'].includes(err.code);

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

// A non-empty directory can never be replaced by rename on our POSIX hosts.
// Its unique marker fences the check/unlink of a stale lease: two simultaneous
// reapers cannot unlink the next owner's marker or remove its populated guard.
function clearGuard(guard, marker) {
  try { fs.unlinkSync(path.join(guard, marker)); }
  catch (err) { if (!missing(err)) throw err; }
  try { fs.rmdirSync(guard); }
  catch (err) { if (!missing(err) && !inUse(err)) throw err; }
}

function canReap(file, marker, owner) {
  if (!alive(Number(owner[1]))) return true;
  // A live PID alone is not proof of ownership after a crash and PID reuse.
  const cutoff = Date.now() - graceMs;
  const st = fs.lstatSync(marker);
  if (!st.isFile()) throw Error('存档锁标记异常');
  if (st.mtimeMs > cutoff) return false;
  const lease = readLease(file);
  if (lease?.token === owner[2] && (!Number.isFinite(lease.expiresAtMs) || lease.expiresAtMs > cutoff)) return false;
  // A heartbeat touches this token-specific marker before renewing the lease.
  return fs.lstatSync(marker).mtimeMs === st.mtimeMs;
}

function tryGuard(file, token) {
  const guard = file + '.guard';
  const entry = fs.lstatSync(guard, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isDirectory()) throw Error('存档锁路径异常');
    try {
      const entries = fs.readdirSync(guard);
      if (entries.length) {
        const owner = /^(\d+)_([0-9a-f]{32})$/.exec(entries[0]);
        if (entries.length !== 1 || !owner) throw Error('存档锁持有者无效');
        if (!canReap(file, path.join(guard, entries[0]), owner)) return false;
        clearGuard(guard, entries[0]);
      } // An empty guard after a crash is atomically replaced below.
    } catch (err) { if (!missing(err)) throw err; }
  }
  const prepared = guard + '.' + token;
  const marker = process.pid + '_' + token;
  fs.mkdirSync(prepared, { mode: 0o700 });
  try {
    fs.closeSync(fs.openSync(path.join(prepared, marker), 'wx', 0o600));
    fs.renameSync(prepared, guard);
    return () => clearGuard(guard, marker);
  } catch (err) {
    clearGuard(prepared, marker);
    if (!inUse(err)) throw err;
    return false;
  }
}

function readLease(file) {
  const bytes = readSource(file, 4096);
  if (!bytes) return null;
  try { return JSON.parse(bytes.toString('utf8')); }
  catch {
    // A killed process can leave a partial O_EXCL file. Give legacy writers a grace period.
    return { pid: process.pid, expiresAtMs: fs.statSync(file).mtimeMs + 1000 };
  }
}

function tryLease(file, token) {
  const previous = readLease(file);
  if (previous !== null) {
    if (alive(previous.pid) && (!Number.isFinite(previous.expiresAtMs) || previous.expiresAtMs > Date.now())) return false;
    fs.unlinkSync(file);
  }
  const now = Date.now();
  const lease = { pid: process.pid, token, acquiredAtMs: now, expiresAtMs: now + leaseMs };
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(lease));
    fs.fsyncSync(fd);
  } catch (err) {
    fs.unlinkSync(file);
    throw err;
  } finally { fs.closeSync(fd); }
  return true;
}

// WAL publication can occupy the main thread in synchronous I/O. A single unref'd worker
// services this process's leases. Stop is acknowledged only after any in-flight rename.
function watchLease({ file, token, port }) {
  const marker = path.join(file + '.guard', process.pid + '_' + token);
  let failure;
  const timer = setInterval(() => {
    try {
      const lease = readLease(file);
      if (lease?.token !== token || lease.pid !== process.pid) throw Error('持有者已变更');
      const now = Date.now();
      const fd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try { fs.futimesSync(fd, now / 1000, now / 1000); }
      finally { fs.closeSync(fd); }
      writeAtomicJson(file, { ...lease, expiresAtMs: now + leaseMs });
    } catch (err) {
      clearInterval(timer);
      failure = err.code || err.message;
    }
  }, heartbeatMs).unref();
  port.once('message', () => {
    clearInterval(timer);
    port.postMessage(failure);
    port.close();
  });
}

if (workerData?.archiveHeartbeat === __filename) parentPort.on('message', watchLease);
let heartbeatWorker;
function startHeartbeat(file, token) {
  if (!heartbeatWorker) {
    const worker = new Worker(__filename, { workerData: { archiveHeartbeat: __filename }, execArgv: [] });
    worker.on('error', () => { /* A worker exit closes the ports and rejects the affected leases. */ });
    worker.once('exit', () => { if (heartbeatWorker === worker) heartbeatWorker = undefined; });
    worker.unref();
    heartbeatWorker = worker;
  }
  const { port1, port2 } = new MessageChannel();
  const stopped = new Promise(resolve => {
    port1.once('message', resolve);
    port1.once('close', () => resolve('续约线程已退出'));
  });
  port1.unref();
  heartbeatWorker.postMessage({ file, token, port: port2 }, [port2]);
  return async () => {
    port1.ref();
    port1.postMessage('stop');
    const failure = await stopped;
    if (failure) throw Error('存档锁续约失败：' + failure);
  };
}

async function withArchiveFileLock(ctx, runState, action) {
  if (!/^bk_[0-9a-f]{16}$/.test(ctx.bookId)) throw Error('无效 bookId');
  const dir = stateDirectory(ctx.stateDir, ctx.project, ['archive-locks']);
  const file = path.join(dir, ctx.bookId + '.lock');
  // A sync push may run recovery and multiple WAL commits inside the same lease.
  const parent = ownership.getStore();
  if (parent?.file === file && parent.active) return action();
  const token = crypto.randomBytes(16).toString('hex');
  const until = Date.now() + leaseMs;
  for (;;) {
    if (runState.aborted) throw Error('存档操作已取消');
    let unlock;
    try { unlock = tryGuard(file, token); }
    catch (err) {
      if (!missing(err)) throw err;
      // A one-off baseline preservation can remove its empty lock directory.
      stateDirectory(ctx.stateDir, ctx.project, ['archive-locks']);
    }
    if (unlock) {
      try {
        if (tryLease(file, token)) {
          const owner = { file, active: true };
          let stop;
          try {
            stop = startHeartbeat(file, token);
            return await ownership.run(owner, action);
          } finally {
            owner.active = false;
            try { await stop?.(); }
            finally { if (readLease(file)?.token === token) fs.unlinkSync(file); }
          }
        }
      } finally { unlock(); }
    }
    if (Date.now() >= until) throw Error('等待存档文件锁超时');
    await delay(12 + crypto.randomInt(15));
  }
}

module.exports = { withArchiveFileLock };
