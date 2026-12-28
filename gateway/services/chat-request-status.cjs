'use strict';

const { isOocInput } = require('./chat-turn-helpers.cjs');

// edit_last and swipe stage their changes privately. Check for a committed
// reply or variant first. A missing normal input, by itself, proves nothing.
function needsVerification(job) {
  if (job?.status !== 'interrupted' && job?.status !== 'error') return false;
  if (job.mode === 'edit_last' || job.mode === 'swipe') return false;
  if (job.status === 'error') return job.terminalEvent?.payload?.rolledBack !== true;
  return job.rolledBack !== true;
}

function pairedReply(messages, userIndex, requestId, findPairedUserIndex) {
  for (let i = userIndex + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === 'user') break;
    if (message?.role === 'assistant' && findPairedUserIndex(messages, i) === userIndex &&
        (!message.replyToRequestId || message.replyToRequestId === requestId)) return message;
  }
}

function requestStatus(deps, { sessionId, requestId }, job, allowRollback = false) {
  const { activeStreams, getAppSession, findPairedUserIndex, rollbackOrphanUserMessage, streamJobs } = deps;
  const active = activeStreams.get(sessionId);
  const task = { taskId: job?.taskId || '', seq: job?.seq || 0 };
  if (active && active.requestId === requestId) {
    return { status: 'running', ...task, taskId: active.taskId || task.taskId };
  }

  const session = getAppSession(sessionId);
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  const bound = messages.findIndex(m => m?.role === 'assistant' && (m.replyToRequestId === requestId ||
    (Array.isArray(m.variants) && m.variants.some(v => v?.requestId === requestId))));
  if (bound >= 0) {
    const paired = findPairedUserIndex(messages, bound);
    return { status: 'completed', ...task, userMsgId: messages[paired]?.id || '', assistantMsgId: messages[bound].id || '' };
  }
  if (job?.status === 'done') {
    return { status: 'completed', ...task, assistantMsgId: job.terminalEvent?.payload?.msgId || '' };
  }
  if (!session) return { status: needsVerification(job) ? 'accepted_incomplete' : 'unknown' };

  const index = messages.findIndex(m => m?.role === 'user' && m.requestId === requestId);
  if (index < 0) {
    if (job?.status !== 'interrupted' && job?.status !== 'error') return { status: 'unknown' };
    if (job.mode === 'edit_last' || job.mode === 'swipe') {
      return { status: job.status === 'error' ? 'failed' : 'rolled_back',
        error: job.terminalEvent?.payload?.error || '本轮改写未提交，可重新发送' };
    }
    if (active || !Array.isArray(session.messages) || needsVerification(job)) return { status: 'accepted_incomplete' };
    return {
      status: job.status === 'error' ? 'failed' : 'rolled_back',
      error: job.terminalEvent?.payload?.error || '网关重启导致本轮续写中断，可重新发送',
    };
  }

  const user = messages[index];
  const reply = pairedReply(messages, index, requestId, findPairedUserIndex);
  if (reply) return { status: 'completed', userMsgId: user.id || '', assistantMsgId: reply.id || '' };

  // Only request-status can remove a verified orphan. A resume is always read-only.
  if (allowRollback && !active && job?.status === 'interrupted' && job.mode === 'normal' &&
      index === messages.length - 1 && !user.isOoc && !isOocInput(user.text) &&
      !deps.isArchiveLikeOoc?.(user.text)) {
    const marked = job.rolledBack === true || streamJobs.markRolledBack?.(job.taskId);
    if (marked && rollbackOrphanUserMessage?.(sessionId, user.id)) {
      return { status: 'rolled_back', error: '网关刚重启，本轮未完成输入已安全回滚，可重新发送' };
    }
  }
  return { status: 'accepted_incomplete', userMsgId: user.id || '' };
}

module.exports = { requestStatus, needsVerification };
