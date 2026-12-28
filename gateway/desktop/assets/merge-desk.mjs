import { computeLineDiff } from './line-diff.mjs';
import { byId as $, node, button, listItem, markGroup, operationId } from './desktop-dom.mjs';

const names = ['record.md', 'state.json', 'cast_memory.json'];
export function checkMergedFiles(files) {
  for (const [name, text] of Object.entries(files)) {
    if (!names.includes(name) || typeof text !== 'string') throw Error('档案文件无效');
    if (name.endsWith('.json')) {
      let value;
      try { value = JSON.parse(text); } catch { throw Error(name + ' JSON 语法错误'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(name + ' 必须是 JSON 对象');
    }
  }
  if (!Object.hasOwn(files, 'record.md')) throw Error('缺少剧情记录');
  return files;
}

function renderDiff(diff, detail, start = 0) {
  const end = Math.min(start + 300, diff.hunks.length);
  const box = $('merge-diff-scroll');
  box.replaceChildren(...diff.hunks.slice(start, end).map(h =>
    node('div', (h.macLineNo ?? '·') + ' │ ' + (h.phoneLineNo ?? '·') + '   ' + h.line, 'diff-line diff-line-' + h.type)));
  box.scrollTop = 0;
  const banner = $('merge-commits-banner');
  banner.replaceChildren();
  if (!detail) return;
  banner.append(node('span', detail.bookTitle + ' · ' + detail.fork.commits.length + ' 次提交 · +' + diff.stats.added + ' / −' + diff.stats.removed));
  if (start > 0) banner.append(button('上一页', () => renderDiff(diff, detail, start - 300)));
  if (end < diff.hunks.length) banner.append(button('下一页', () => renderDiff(diff, detail, end)));
}

export function createMergeDesk(api, changed) {
  let detail, edits = {}, rows = [], file = names[0], mode = 'diff';
  let listEpoch = 0, detailEpoch = 0, busy = false, pending;
  const status = text => { $('merge-status-msg').textContent = text; };
  const run = fn => () => Promise.resolve().then(fn).catch(e => status(e.message));
  function renderList() {
    $('merge-forks-list').replaceChildren(...rows.map(row => listItem(row.bookTitle,
      (row.resolution ? '已归档' : '待审阅') + ' · ' + row.commitCount + ' 次提交',
      row.forkId === detail?.fork.forkId, run(() => !busy && select(row)))));
  }
  function render() {
    const mac = detail?.currentMac.files || {}, phone = detail?.fork.forkFiles || {};
    for (const el of document.querySelectorAll('[data-merge-file]')) {
      el.disabled = !Object.hasOwn(mac, el.dataset.mergeFile) && !Object.hasOwn(phone, el.dataset.mergeFile);
    }
    markGroup('[data-merge-file]', 'mergeFile', file);
    markGroup('[data-merge-mode]', 'mergeMode', mode, 'aria-pressed');
    const writable = detail && !detail.fork.resolution && !busy;
    $('btn-fork-adopt-phone').disabled = $('btn-fork-ignore').disabled = !writable;
    $('btn-fork-save-manual').disabled = !writable || mode !== 'edit';
    $('merge-editor-textarea').disabled = !writable || !Object.hasOwn(mac, file);
    $('merge-diff-scroll').hidden = mode === 'edit';
    $('merge-editor-wrap').hidden = mode !== 'edit';
    $('merge-editor-textarea').value = edits[file] ?? mac[file] ?? '';
    renderDiff(computeLineDiff(mac[file], phone[file]), detail);
    renderList();
  }
  async function refresh() {
    const epoch = ++listEpoch;
    const result = await api.get('desktop/forks', { includeResolved: $('chk-show-resolved-forks').checked ? 1 : 0 });
    if (epoch !== listEpoch) return;
    rows = result.forks;
    $('pending-forks-count').textContent = result.totalPendingCount;
    $('btn-open-merge-desk').hidden = !result.totalPendingCount;
    if (detail && !busy && !rows.some(r => r.forkId === detail.fork.forkId && r.bookId === detail.fork.bookId)) {
      detail = null; edits = {}; ++detailEpoch; render();
    } else if (detail && !busy && !detail.fork.resolution && rows.some(r => r.forkId === detail.fork.forkId && r.resolution)) {
      await select(detail.fork);
    } else renderList();
  }
  async function select({ bookId, forkId }, preserve = false) {
    const epoch = ++detailEpoch;
    if (!preserve) { detail = pending = null; edits = {}; file = names[0]; mode = 'diff'; }
    render();
    status('正在读取分叉…');
    const result = await api.get('desktop/forks/detail', { bookId, forkId });
    if (epoch !== detailEpoch) return;
    detail = result;
    render();
    if (preserve) status('检测到外部新改动，已刷新对比基线，请核对差异后再次提交');
    else status(detail.fork.resolution ? '此分支已归档' : '已载入当前 Mac 版本 ' + detail.currentMac.rev);
  }
  function close() {
    ++detailEpoch; ++listEpoch;
    detail = pending = null; edits = {}; rows = []; busy = false;
    $('merge-desk-overlay').hidden = true;
    render();
  }
  async function resolve(action) {
    if (!detail || detail.fork.resolution || busy) return;
    const { bookId, forkId } = detail.fork;
    const body = { action, bookId, forkId, expectedMacRev: detail.currentMac.rev };
    if (action === 'manual_merge') body.mergedFiles = checkMergedFiles({ ...detail.currentMac.files, ...edits });
    const signature = JSON.stringify(body);
    if (pending?.signature !== signature) pending = { signature, opId: operationId() };
    const epoch = detailEpoch;
    busy = true; render();
    try {
      await api.post('desktop/forks/resolve', { ...body, opId: pending.opId });
      if (epoch !== detailEpoch) return;
      detail = pending = null; edits = {}; status('分叉处理完成');
      await refresh();
      await changed();
    } catch (e) {
      if (epoch !== detailEpoch) return;
      if (e.status === 409 && e.code === 'EXTERNAL_CONFLICT') {
        await select({ bookId, forkId }, true);
      } else throw e;
    } finally { busy = false; render(); }
  }
  for (const el of document.querySelectorAll('[data-merge-file]')) el.onclick = () => { file = el.dataset.mergeFile; render(); };
  for (const el of document.querySelectorAll('[data-merge-mode]')) el.onclick = () => { mode = el.dataset.mergeMode; render(); };
  $('merge-editor-textarea').oninput = e => {
    if (!detail?.currentMac?.files || busy || detail.fork.resolution) return;
    if (e.target.value === detail.currentMac.files[file]) delete edits[file];
    else edits[file] = e.target.value;
  };
  for (const [id, action] of [['fork-adopt-phone', 'adopt_phone'], ['fork-ignore', 'ignore'], ['fork-save-manual', 'manual_merge']]) {
    $('btn-' + id).onclick = run(() => resolve(action));
  }
  $('btn-open-merge-desk').onclick = $('btn-open-merge-footer').onclick = run(async () => {
    $('merge-desk-overlay').hidden = false;
    await refresh();
    if (rows.length && !detail) await select(rows[0]);
    else if (!rows.length) status('当前没有分叉');
  });
  $('btn-close-merge-desk').onclick = () => { if (!busy) close(); };
  $('chk-show-resolved-forks').onchange = run(refresh);
  return { refresh, close };
}
