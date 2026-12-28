// One billable request, including a possible second (GET) image download.
// The director runs before these clocks, but inside the process-wide generation lock.
export const SCENE_TOTAL_MS = 300_000;
export const SCENE_LOCK_STALE_MS = SCENE_TOTAL_MS + 60_000;
const FIRST_BYTE_MS = 210_000;
const IDLE_MS = 45_000;
const PROGRESS_INTERVAL_MS = 500;

export function createSceneTransfer({timeoutMs, onProgress, now = Date.now} = {}) {
  const limit = Math.min(SCENE_TOTAL_MS, Math.max(15_000, Number(timeoutMs) || SCENE_TOTAL_MS));
  const controller = new AbortController();
  let stage = 'preparing';
  let bytes = 0;
  let lastBytes = -1;
  let reportedAt = -Infinity;
  let startedAt = 0;
  let firstByteMs = null;
  let relayBytes = 0;
  let phaseTimer, totalTimer;
  let error = '';

  function report(force = false) {
    const at = now();
    if (!force && at - reportedAt < PROGRESS_INTERVAL_MS) return;
    if (lastBytes === bytes || controller.signal.aborted) return;
    reportedAt = at;
    lastBytes = bytes;
    try { onProgress?.({stage, bytes}); } catch { /* A closed viewer cannot invalidate a billed result. */ }
  }

  function enter(next) {
    stage = next;
    lastBytes = -1;
    bytes = 0;
    reportedAt = -Infinity;
    report(true);
  }

  function stop() {
    clearTimeout(phaseTimer);
    clearTimeout(totalTimer);
  }

  function expire(message) {
    if (controller.signal.aborted) return;
    error = message;
    stop();
    controller.abort();
  }

  function waitForData() {
    clearTimeout(phaseTimer);
    const label = stage === 'downloading' ? '下载图片' : '接收剧照';
    phaseTimer = setTimeout(() => expire(label + '已停滞 45 秒，未自动重试'), IDLE_MS);
  }

  function received(total) {
    controller.signal.throwIfAborted();
    if (total <= bytes) return;
    const first = stage === 'drawing';
    if (first) {
      firstByteMs = Math.max(0, now() - startedAt);
      stage = 'receiving';
    }
    bytes = total;
    if (stage === 'receiving') relayBytes = total;
    waitForData();
    report(first);
  }

  return {
    signal:controller.signal,
    get error() { return error; },
    prepare() { enter('preparing'); },
    start() {
      startedAt = now();
      totalTimer = setTimeout(() => expire('生图已达总时限 ' + Math.round(limit / 1000) + ' 秒，未自动重试'), limit);
      phaseTimer = setTimeout(() => expire('等待中转出图超过 210 秒，未自动重试'), FIRST_BYTE_MS);
      enter('drawing');
    },
    downloading() {
      controller.signal.throwIfAborted();
      enter('downloading');
      waitForData();
    },
    received,
    bodyComplete() {
      controller.signal.throwIfAborted();
      report(true);
    },
    saving() {
      controller.signal.throwIfAborted();
      stop();
      enter('saving');
    },
    snapshot() {
      return {stage, firstByteMs, relayBytes, downloadBytes:stage === 'downloading' ? bytes : 0};
    },
    stop,
  };
}
