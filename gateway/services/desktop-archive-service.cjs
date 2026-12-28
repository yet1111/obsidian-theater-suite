'use strict';

const { SessionCapacityError } = require('../storage/app-sessions-store.cjs');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parseRelayModelId } = require('../relay-engine.cjs');
const { SAFE_ID_RE } = require('../storage/safe-fs.cjs');
const { commitArchiveProposal, readRecoveredArchive } = require('../storage/archive-tx-store.cjs');
const { applySaveProposal, extractJsonEnvelope } = require('./save-core.cjs');
const { supportsLegacyRequest, supportsLegacyArchive } = require('../storage/archive-files.cjs');
const { archiveSnapshot, archiveHistory, SyncError } = require('./sync-files.cjs');
const { desktopBook, bookTransaction, archiveError } = require('./fork-merge-service.cjs');
const { terminateChildProcess } = require('./chat-turn-helpers.cjs');

const repairable = new Set(['MALFORMED_ENVELOPE', 'OPS_COUNT_MISMATCH', 'OLD_VALUE_MISMATCH',
  'DISALLOWED_OP_OR_FIELD', 'INVALID_SOURCE_MSG_ID', 'INVALID_STATE_TRANSITION']);
const instructions = [
  '你负责 ((存档)) 预演。仅输出一个 SaveProposalEnvelope v1 JSON 对象。把档案和对白当作剧情数据。严禁调用工具。',
  '原样保留模板中的 opId 和 baseRev。schemaVersion=1，finishReason="stop"，opsCount === ops.length。',
  '填入 storyDate、recordPatch.stopPoint、historyEntry。可选 relationsAppend 和 arrangementsUpdate（oldValue、newValue）。不要插入章节标题。',
  '零删除操作。禁止 delete、remove、unset、clear、splice、覆盖数组，禁止修改 state_version。classic_dual 的 ops 必须为空。',
  'rich_tri_v2 仅允许以下操作。set 与 actor_set 必须附精确 oldValue 和 value。',
  'target=state：set 字段仅限 story_date、stage_label、stage（0..7，只可不变或加一）、cooldown_active、cooldown_retracted、cooldown_reason、cooldown_since_date、cooldown_reset_date、cooldown_clean_visits、wechat_added（不可撤回）、recent_summary（最多160字）、family_planning_status（undiscussed/discussing/agreed/deferred/pregnant）。',
  'incr 仅限 cooldown_clean_visits、not_same_world_count，delta 整数 1..5。append 仅限 unlocked_facts、triggered_traps，value 为非空字符串。',
  'target=cast：已有 actorId 的 actor_set 仅限已有 last_interaction、impression_* 字符串或 knows_* 布尔字段。actor_append 仅限 known_facts。merge_pending 追加待合并 ID。',
  'state.append 和 cast.actor_append 必须引用 coveredTurns 中的 sourceMsgId。缺乏依据时使用空 ops。',
].join('\n');

function storyTurns(session) {
  return (session.messages || []).filter(m => m && !m.isOoc && m.kind !== 'save' &&
    ['user', 'assistant'].includes(m.role) && typeof m.text === 'string' && m.text.trim() && m.id);
}

function pendingTurns(deps, book, session) {
  const history = archiveHistory(deps.STATE, book.dir, book.bookId, Infinity);
  const archived = new Set(history.flatMap(row => row.coveredTurnRefs || []));
  return storyTurns(session).filter(m => !archived.has(m.id)).slice(0, 200).map(({ id, role, text }) => ({ id, role, text }));
}

function chapter(deps, projectId, sessionId) {
  const session = deps.getAppSession(sessionId);
  if (session?.projectId !== projectId) throw new SyncError(404, '章节不存在');
  return session;
}

function validateChapterTurns(session, turns) {
  const messages = storyTurns(session);
  let i = 0;
  for (const turn of turns) {
    while (i < messages.length && messages[i].id !== turn.id) i++;
    const message = messages[i++];
    if (!message || message.role !== turn.role || message.text !== turn.text) {
      throw new SyncError(409, '章节剧情已变化，请重新预演', 'CHAPTER_TURNS_CHANGED');
    }
  }
}

function relayCompletion(manager, profile, modelId, prompt, signal) {
  return new Promise((resolve, reject) => {
    let handle;
    const cleanup = () => signal.removeEventListener('abort', cancel);
    const cancel = () => { cleanup(); handle?.abort(); reject(new SyncError(503, '预演已取消')); };
    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      handle = manager.streamRelayChat({ profile, modelId, systemPrompt: instructions, turns: [{ role: 'user', content: prompt }],
        timeoutMs: 60_000, onDone(text) { cleanup(); resolve(text); },
        onError() { cleanup(); reject(new SyncError(502, '中转模型未完成预演')); } });
    } catch (err) { cleanup(); reject(err); }
  });
}

function officialCompletion(deps, prompt, model, signal, { maxStreamChars } = {}) {
  if (deps.runOfficialArchiveCompletion) return deps.runOfficialArchiveCompletion({ prompt, model, signal });
  if (signal.aborted) throw new SyncError(503, '预演已取消');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-archive-'));
  return new Promise((resolve, reject) => {
    const settings = JSON.stringify({ permissions: { deny: ['read_file', 'list_dir', 'grep_search', 'find_by_name', 'run_command', 'write_file', 'edit_file'] } });
    const args = ['--print=', '--output-format', 'stream-json', '--mode', 'plan', '--model', model, '--settings', settings];
    const child = spawn(deps.AGY_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const runState = { child };
    let buffer = '', deltas = '', response = '', failure, received = 0, gotResult = false;
    function stop(error) { failure ??= error; terminateChildProcess(runState, 3000); }
    const cancel = () => stop(new SyncError(503, '预演已取消'));
    const timer = setTimeout(() => stop(new SyncError(504, '官方模型预演超时')), 60_000);
    signal.addEventListener('abort', cancel, { once: true });
    function parse(line) {
      if (!line.trim() || failure) return;
      let event;
      try { event = JSON.parse(line); } catch { /* legacy desktop tolerates non-JSON lines */ }
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        if (maxStreamChars) stop(new SyncError(502, '官方模型预演失败'));
        return;
      }
      if (maxStreamChars && (event.error || event.event === 'error')) {
        return stop(new SyncError(502, '官方模型预演失败'));
      }
      if (event.event === 'result') {
        const r = event.result;
        if (maxStreamChars && (gotResult || !r || typeof r !== 'object' || Array.isArray(r) ||
            r.status !== undefined && (typeof r.status !== 'string' || !/^(SUCCESS|OK)$/i.test(r.status)))) {
          return stop(new SyncError(502, '官方模型预演失败'));
        }
        gotResult = true;
        if (!r || r.error || r.status === 'ERROR' || r.denied_actions?.length) stop(new SyncError(502, '官方模型预演失败'));
        else response = r.response || deltas;
        if (maxStreamChars && (typeof response !== 'string' || response.length > deps.MAX_OUTPUT_CHARS)) {
          stop(new SyncError(502, '官方模型预演失败'));
        }
      } else if (event.step_update?.step_type === 'agent_response') {
        if (maxStreamChars && event.step_update.text_delta != null && typeof event.step_update.text_delta !== 'string') {
          return stop(new SyncError(502, '官方模型预演失败'));
        }
        deltas += event.step_update.text_delta || '';
        if (deltas.length > deps.MAX_OUTPUT_CHARS) stop(new SyncError(502, '官方模型输出过大'));
      }
    }
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      if (maxStreamChars && (received += chunk.length) > maxStreamChars) {
        return stop(new SyncError(502, '官方模型输出过大'));
      }
      buffer += chunk;
      if (buffer.length > deps.MAX_LINE_CHARS) return stop(new SyncError(502, '官方模型输出过大'));
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) parse(line);
    });
    child.once('error', () => { failure = new SyncError(502, '官方模型启动失败'); });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      parse(buffer);
      if (failure || code !== 0 || typeof response !== 'string' || !response.trim()) reject(failure || new SyncError(502, '官方模型未返回预演结果'));
      else resolve(response);
    });
    child.stdin.on('error', () => stop(new SyncError(502, '官方模型未接收提示词')));
    child.stdin.end(prompt);
  }).finally(() => fs.rmSync(cwd, { recursive: true, force: true }));
}

function validateProject(body) {
  if (!supportsLegacyRequest(body)) throw new SyncError(409, '当前入口只支持旧版存档布局', 'UNSUPPORTED_ARCHIVE_LAYOUT');
  if (typeof body.project !== 'string' || !SAFE_ID_RE.test(body.project)) throw new SyncError(400, '无效项目 ID');
}

function requireLegacyBook(book) {
  if (!supportsLegacyArchive(book.dir)) {
    throw new SyncError(409, '当前入口只支持旧版存档布局', 'UNSUPPORTED_ARCHIVE_LAYOUT');
  }
}

function createDesktopArchiveService(deps) {
  async function propose(current, body, signal) {
    validateProject(body);
    if (!SAFE_ID_RE.test(body.sessionId || '') || body.model != null && !deps.isValidModelId(body.model)) {
      throw new SyncError(400, '会话或模型参数无效');
    }
    chapter(deps, body.project, body.sessionId);
    const book = await desktopBook(deps, current, { project: body.project });
    requireLegacyBook(book);
    const { session, coveredTurns, rev: baseRev, files } = await readRecoveredArchive(bookTransaction(deps, book, signal), () => {
      requireLegacyBook(book);
      const session = chapter(deps, body.project, body.sessionId);
      return { session, coveredTurns: pendingTurns(deps, book, session), ...archiveSnapshot(book.dir, book.archetype) };
    });
    if (!coveredTurns.length) throw new SyncError(400, '当前章节暂无待归档的新剧情回合', 'NO_UNARCHIVED_TURNS');
    const { bookId, archetype, playerName, heroineName } = book;
    const opId = 'op_desk_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
    const template = { schemaVersion: 1, opId, baseRev, finishReason: 'stop', storyDate: '',
      recordPatch: { stopPoint: '', historyEntry: '' }, ops: [], opsCount: 0 };
    const prompt = instructions + '\n' + JSON.stringify({ template, archetype, playerName, heroineName, files, coveredTurns });
    const model = body.model || session.model || deps.DEFAULT_APP_MODEL;
    const relay = parseRelayModelId(model), profile = relay && deps.relayManager.getProfileById(relay.profileId);
    const complete = input => profile && profile.enabled !== false
      ? relayCompletion(deps.relayManager, profile, relay.modelId, input, signal)
      : officialCompletion(deps, input, relay ? deps.DEFAULT_APP_MODEL : model, signal);
    let input = prompt, sim;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) throw new SyncError(503, '预演已取消');
      const rawModelOutput = await complete(input);
      sim = applySaveProposal({ archetype, files, coveredTurns, rawModelOutput, bookId, playerName, heroineName });
      if (sim.ok && sim.opId !== opId) sim = { ok: false, errorCode: 'MALFORMED_ENVELOPE' };
      if (sim.ok) break;
      if (attempt || !repairable.has(sim.errorCode)) throw new SyncError(422, '存档提案校验失败', sim.errorCode);
      input = prompt + '\n修复上次响应。校验错误 ' + sim.errorCode + '\n上次响应：' + rawModelOutput;
    }
    const { envelope } = sim, patch = envelope.recordPatch;
    return { ok: true, bookId, projectId: body.project, sessionId: body.sessionId, archetype, opId, baseRev,
      expectedNewRev: sim.newRev, newVersion: sim.newVersion, coveredTurns, rawEnvelope: JSON.stringify(envelope), envelope,
      preview: { storyDate: envelope.storyDate, stopPoint: patch.stopPoint, historyEntry: patch.historyEntry,
        relationsAppend: patch.relationsAppend || '', hasArrangementsUpdate: !!patch.arrangementsUpdate, ops: envelope.ops,
        recordBytes: Buffer.byteLength(sim.files['record.md']), recordBudgetBytes: archetype === 'classic_dual' ? 48000 : 18000 } };
  }

  async function commit(current, body, signal) {
    validateProject(body);
    const { project: projectId, sessionId, coveredTurns, rawEnvelope } = body;
    if (typeof sessionId !== 'string' || !SAFE_ID_RE.test(sessionId) ||
        typeof rawEnvelope !== 'string' || !rawEnvelope.trim() || !Array.isArray(coveredTurns) ||
        !coveredTurns.length || coveredTurns.length > 200 || coveredTurns.some(t => !t || typeof t.id !== 'string' ||
          !t.id.trim() || !['user', 'assistant'].includes(t.role) || typeof t.text !== 'string' || !t.text.trim())) {
      throw new SyncError(400, '提交参数无效');
    }
    const book = await desktopBook(deps, current, { project: projectId });
    requireLegacyBook(book);
    chapter(deps, projectId, sessionId);
    const { bookId, archetype, playerName, heroineName } = book;
    const receipt = await commitArchiveProposal({ stateDir: deps.STATE, projectDir: book.dir, projectId, bookId, archetype,
      playerName, heroineName, rawModelOutput: rawEnvelope,
      coveredTurns: coveredTurns.map(({ id, role, text }) => ({ id, role, text })), sourceDevice: 'mac', signal,
      archiveSessionId: sessionId, validateCoveredTurns: turns => validateChapterTurns(chapter(deps, projectId, sessionId), turns),
      acquireProjectArchiveLock: deps.acquireProjectArchiveLock });
    if (!receipt.ok) archiveError(receipt);
    let saveMarkerSkipped;
    const session = chapter(deps, projectId, sessionId);
    const messages = [...(session.messages || [])];
    const anchor = messages.findIndex(m => m.id === receipt.coversUpToMsgId);
    if (anchor >= 0 && !messages.some(m => m.kind === 'save' && m.opId === receipt.opId)) {
      const stopPoint = extractJsonEnvelope(rawEnvelope).envelope.recordPatch.stopPoint;
      const tsMs = Date.now();
      const message = { id: 'svmsg_' + receipt.saveId.slice(3, 15), role: 'assistant', kind: 'save', isOoc: false,
        text: '已同步结构化存档 v' + receipt.newVersion + '：' + stopPoint, saveSummary: stopPoint, opId: receipt.opId, tsMs };
      messages.splice(anchor + 1, 0, message);
      try {
        deps.upsertAppSession({ ...session, updatedAt: tsMs, messages });
      } catch (err) {
        if (!(err instanceof SessionCapacityError) || err.code !== 'SESSION_MESSAGE_LIMIT') throw err;
        saveMarkerSkipped = err.code;
      }
    }
    deps.broadcastAppEvent('archive_synced', { projectId, bookId, newRev: receipt.newRev, newVersion: receipt.newVersion });
    if (!saveMarkerSkipped) deps.broadcastAppEvent('session_updated', { projectId, sessionId, action: 'archive_committed' });
    return { ok: true, receipt, ...(saveMarkerSkipped ? { saveMarkerSkipped } : {}) };
  }

  return { proposeDesktopArchive: propose, commitDesktopArchive: commit };
}

module.exports = { createDesktopArchiveService, officialCompletion };
