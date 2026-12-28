'use strict';

const { STAGE_LABELS, openChatResponse } = require('./chat-sse.cjs');

function createChatTurnStream({ streamJobs }) {
  function openChatStream({ req, res, taskId }) {
    const job = streamJobs.findJob({ taskId });
    const connection = openChatResponse(req, res);
    connection.startPulse(job);

    function emit(event, payload) {
      if (job.terminalEvent) {
        connection.sendRecords(job.terminalEvent);
        connection.end();
        return;
      }
      payload = payload ?? {};
      if (event === 'delta' && payload.text && job.stage !== 'writing') {
        emit('status', { stage: 'writing' });
      }
      if (event === 'status') {
        const { stage, label = STAGE_LABELS[stage], hotPool = job.hotPool } = payload;
        if (stage === job.stage && label === job.lastStatusLabel && hotPool === job.hotPool) return;
        payload = { ...payload, label, hotPool };
      }
      const record = streamJobs.appendEvent(taskId, event, payload);
      if (record) connection.sendRecords(record);
      if (job.terminalEvent) connection.end();
    }
    return { emit };
  }
  return { openChatStream };
}

module.exports = { createChatTurnStream };
