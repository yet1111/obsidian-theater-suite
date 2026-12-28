'use strict';

const STAGE_LABELS = Object.freeze({
  starting: '正在唤醒引擎 · 建立连接…',
  loading_world: '引擎已就绪 · 正在加载世界书与剧情…',
  thinking: '世界书已挂载 · 云端思考中…',
  tool: '正在调用工具…',
  writing: '正在流式输出正文…',
});

function openChatResponse(req, res, onDetach) {
  req.socket?.setNoDelay?.(true);
  res.socket?.setNoDelay?.(true);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let timer = null;
  let detached = false;
  function detach() {
    if (detached) return;
    detached = true;
    if (timer) clearInterval(timer);
    timer = null;
    res.off('close', detach);
    res.off('finish', detach);
    onDetach?.();
  }
  res.once('close', detach);
  res.once('finish', detach);

  function end() {
    detach();
    if (res.writableEnded || res.destroyed) return;
    try { res.end(); } catch { /* Connection is already detached. */ }
  }

  function write(frame, pulse = false) {
    if (detached) return false;
    try {
      if (!res.writableEnded && !res.destroyed && (res.writableLength || 0) <= 512 * 1024
          && !(pulse && res.writableNeedDrain)) {
        // A false return still accepts the frame. Check queued bytes on the next write.
        res.write(frame);
        return !detached;
      }
    } catch { /* Disconnected clients can resume from the last received id. */ }
    end();
    return false;
  }

  function sendRecords(...records) {
    if (detached) return false;
    const frame = records.map(({ seq, event, payload }) => {
      const body = payload && typeof payload === 'object' ? { ...payload, seq } : { value: payload, seq };
      return `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(body)}\n\n`;
    }).join('');
    return write(frame);
  }

  function startPulse(job) {
    if (detached || res.writableEnded || res.destroyed || job.status !== 'running') return false;
    timer = setInterval(() => {
      if (job.terminalEvent) {
        sendRecords(job.terminalEvent);
        end();
        return;
      }
      const ts = Date.now();
      const payload = {
        taskId: job.taskId, stage: job.stage, label: job.lastStatusLabel || STAGE_LABELS.starting,
        elapsedMs: Math.max(0, ts - job.createdAt), ts, hotPool: job.hotPool,
      };
      write(`event: ping\ndata: ${JSON.stringify(payload)}\n\n`, true);
    }, 5000);
    timer.unref?.();
    return true;
  }
  return { sendRecords, startPulse, end };
}

module.exports = { STAGE_LABELS, openChatResponse };
