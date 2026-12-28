import { byId as $, node, button, display } from './desktop-dom.mjs';

export function archivePreview(proposal) {
  const p = proposal.preview;
  return [
    ['归档版本', 'v' + proposal.newVersion + ' · ' + proposal.coveredTurns.length + ' 个剧情片段'],
    ['故事日期', p.storyDate], ['当前停点', p.stopPoint], ['历史记录', p.historyEntry],
    ['关系追加', p.relationsAppend], ['约定变更', p.hasArrangementsUpdate ? '有更新' : '无更新'],
    ['状态与记忆操作', p.ops], ['剧情记录容量', p.recordBytes + ' / ' + p.recordBudgetBytes + ' 字节']
  ];
}

export function createDirector(api, context, setDraft, refresh, report) {
  let epoch = 0, proposal, committing = false, drawerEpoch = 0;
  function close() {
    ++epoch; proposal = null; committing = false;
    $('archive-modal-overlay').hidden = true;
    $('archive-modal-body').replaceChildren();
    $('btn-archive-commit').disabled = true;
    $('btn-archive-cancel').disabled = false;
  }
  function clear() {
    close(); ++drawerEpoch;
    $('director-drawer').replaceChildren();
    $('director-drawer').hidden = true;
  }
  function archiveError(msg) {
    $('archive-modal-error').textContent = msg;
    $('archive-modal-error').hidden = !msg;
  }
  async function propose() {
    const ctx = context();
    if (!ctx?.canSend || ctx.busy || committing) return;
    close();
    const generation = epoch;
    $('archive-modal-overlay').hidden = false;
    $('archive-modal-body').textContent = '正在生成存档提案…';
    archiveError('');
    try {
      const result = await api.post('desktop/archive/propose', { project: ctx.project, sessionId: ctx.sessionId, model: ctx.model });
      if (generation !== epoch || context()?.key !== ctx.key) return;
      const dl = node('dl', '', 'kv-dl');
      for (const [label, value] of archivePreview(result)) dl.append(node('dt', label), node('dd', display(value) || '—'));
      $('archive-modal-body').replaceChildren(dl);
      proposal = result;
      $('btn-archive-commit').disabled = false;
    } catch (e) { if (generation === epoch) archiveError(e.message); }
  }
  async function commit() {
    if (!proposal || committing) return;
    const generation = epoch, ctx = context();
    if (!ctx || ctx.project !== proposal.projectId || ctx.sessionId !== proposal.sessionId) return;
    committing = true;
    $('btn-archive-commit').disabled = $('btn-archive-cancel').disabled = true;
    try {
      const { coveredTurns, rawEnvelope } = proposal;
      const { receipt } = await api.post('desktop/archive/commit', { project: ctx.project, sessionId: ctx.sessionId, coveredTurns, rawEnvelope });
      if (generation !== epoch) return;
      close();
      report('存档已写入 v' + receipt.newVersion);
      await refresh();
    } catch (e) {
      if (generation !== epoch) return;
      committing = false;
      $('btn-archive-cancel').disabled = false;
      $('btn-archive-commit').disabled = e.code === 'EXTERNAL_CONFLICT';
      archiveError(e.message + (e.code === 'EXTERNAL_CONFLICT' ? '，请重新预演。' : ''));
    }
  }
  async function direct(path) {
    const ctx = context();
    if (!ctx?.canSend || ctx.busy) return;
    const generation = ++drawerEpoch, drawer = $('director-drawer');
    drawer.hidden = false;
    drawer.textContent = '正在推演…';
    const body = { project: ctx.project, sessionId: ctx.sessionId, model: ctx.model };
    if (path === 'suggest') Object.assign(body, { mode: 'options', draftHint: ctx.text });
    else body.draftAction = ctx.text;
    try {
      const result = await api.post(path, body);
      if (generation !== drawerEpoch || context()?.key !== ctx.key) return;
      drawer.replaceChildren();
      if (path === 'suggest') {
        for (const item of result.items || result.suggestions || []) {
          const text = item.text || String(item);
          drawer.append(button([item.label, text].filter(Boolean).join(' · '), () => {
            setDraft(text); drawer.hidden = true;
          }, 'suggest-option-row'));
        }
      } else {
        drawer.append(node('p', result.reaction), node('p', [result.moodShift, result.riskNote, result.direction].filter(Boolean).join(' · ')));
      }
      drawer.append(button('收起', () => { drawer.hidden = true; }));
    } catch (e) { if (generation === drawerEpoch) drawer.textContent = e.message; }
  }
  $('btn-propose-archive').onclick = propose;
  $('btn-archive-cancel').onclick = close;
  $('btn-archive-commit').onclick = commit;
  $('btn-suggest').onclick = () => direct('suggest');
  $('btn-rehearse').onclick = () => direct('rehearse');
  return { propose, clear };
}
