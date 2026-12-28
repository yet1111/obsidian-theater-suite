import { byId as $, node, button, listItem, markGroup, display } from './desktop-dom.mjs';
import { renderSafeProseInto } from './prose-format.mjs';

export function relationOverview(view, files = {}) {
  const warnings = [];
  function read(name) {
    if (files?.[name] == null) return {};
    try {
      const value = JSON.parse(files[name]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* Keep the other file and the theater summary visible. */ }
    warnings.push(['档案提示', name + ' 格式异常，已跳过']);
    return {};
  }
  const state = read('state.json'), cast = read('cast_memory.json');
  const m = view.moment || {};
  const fields = [['阶段', state.stage_label || view.project.stageLabel || (state.stage ?? view.project.stage)],
    ['故事日期', m.storyDate || view.project.storyDate], ['当前停点', m.stopPoint],
    ['关系', m.relationSummary], ['冷静期', state.cooldown_active == null ? '' : state.cooldown_active ? '进行中' : '未开启'],
    ['冷静原因', state.cooldown_reason], ['冷静期开始', state.cooldown_since_date], ['重置日期', state.cooldown_reset_date]];
  const list = value => Array.isArray(value) ? value : [];
  return { fields: [...warnings, ...fields.filter(([, v]) => v !== '' && v != null)],
    facts: [...list(m.arrangements), ...list(state.unlocked_facts || m.unlockedFacts)],
    actors: Object.entries(cast.actors || {}).filter(([, actor]) => actor && typeof actor === 'object') };
}

export function galleryItems(view) {
  const items = new Map();
  for (const [file, label] of [[view.heroineAvatarFile, view.heroineName], [view.playerAvatarFile, view.playerName]]) {
    if (!file) continue;
    const url = '/__app_api/image?' + new URLSearchParams({ project: view.project.id, file });
    items.set(file, { file, label, fullUrl: url, thumbUrl: url + '&thumb=1' });
  }
  for (const item of [...(view.gallery || []), ...(view.scenes || [])]) {
    const file = item.filename || 'scene:' + item.id;
    items.set(file, { file, label: item.label || item.title || item.caption || file,
      fullUrl: item.fullUrl, thumbUrl: item.thumbUrl });
  }
  return [...items.values()];
}

function showRelations(view, files) {
  const { fields, facts, actors } = relationOverview(view, files);
  const dl = $('state-overview-dl');
  dl.replaceChildren();
  for (const [label, value] of fields) dl.append(node('dt', label), node('dd', display(value)));
  $('state-facts-list').replaceChildren(...(facts.length ? facts : ['暂无有效约定或已解锁事实']).map(f => node('li', display(f))));
  const box = $('cast-memory-box');
  box.replaceChildren();
  for (const [key, actor] of actors) {
    const block = node('details', '', 'cast-actor-block');
    block.append(node('summary', actor.name || actor.display_name || key));
    for (const [field, value] of Object.entries(actor)) {
      if (field !== 'name') block.append(node('p', field + ' · ' + display(value)));
    }
    box.append(block);
  }
  if (!actors.length) box.textContent = '暂无配角记忆';
}

export function createInspector(api, refresh, report) {
  let view, selected, epoch = 0, loreEpoch = 0, sceneBusy = false;
  function closeLore() { ++loreEpoch; $('lore-entry-viewer').hidden = true; }
  async function readLore(card) {
    const request = ++loreEpoch;
    $('lore-entry-viewer').hidden = false;
    $('lore-viewer-title').textContent = card.title;
    $('lore-viewer-content').textContent = '正在读取…';
    try {
      const entry = await api.get('lore/entry', { project: view.project.id, entry: card.id || card.file });
      if (request === loreEpoch) renderSafeProseInto($('lore-viewer-content'), entry.content);
    } catch (e) { if (request === loreEpoch) $('lore-viewer-content').textContent = e.message; }
  }
  function renderLore() {
    const lore = view.lore || {};
    $('lore-summary-stat').textContent = (lore.hitCount || 0) + ' 命中 / ' + (lore.totalCount || 0) + ' 条';
    $('lore-cards-list').replaceChildren(...(lore.cards || []).map(card => listItem(card.title,
      [card.lastHitTurn != null ? '第 ' + card.lastHitTurn + ' 回合命中' : '未命中',
        card.cooldownLeft ? '冷却 ' + card.cooldownLeft + ' 回合' : '', ...(card.keywords || [])].filter(Boolean).join(' · '),
      false, () => readLore(card))));
  }
  function closeLightbox() {
    selected = null; $('lightbox-overlay').hidden = true; $('lightbox-img').removeAttribute('src');
  }
  function backdrop(url) {
    const img = $('backdrop-photo');
    img.hidden = !url;
    if (url) img.src = url;
    else img.removeAttribute('src');
  }
  function tile(item) {
    const el = button('', () => {
      selected = item; $('lightbox-img').src = item.fullUrl; $('lightbox-img').alt = item.label;
      $('lightbox-caption').textContent = item.label; $('lightbox-overlay').hidden = false;
    }, 'gallery-tile');
    const img = node('img'); img.loading = 'lazy'; img.src = item.thumbUrl; img.alt = '';
    el.append(img, node('span', item.label, 'gallery-caption'));
    return el;
  }
  async function setBackground() {
    if (!view || !selected) return;
    const item = selected, project = view.project.id;
    await api.post('prefs', { project, bgEnabled: true, bgImage: item.file, mobileBgImage: item.file });
    if (view?.project.id !== project) return;
    backdrop(item.fullUrl); closeLightbox();
    if ($('bg-dim-select').value === 'off') {
      $('bg-dim-select').value = 'mid'; document.documentElement.dataset.bgDim = 'mid';
    }
  }
  async function generate() {
    if (!view || sceneBusy) return;
    const current = view, { project, activeSessionId } = view;
    sceneBusy = true; $('btn-generate-scene').disabled = true;
    try {
      await api.post('scene/generate', { project: project.id, sessionId: activeSessionId,
        style: $('scene-style-select').value, framing: $('scene-framing-select').value, aspect: $('scene-aspect-select').value });
      if (view?.project.id === project.id && view.activeSessionId === activeSessionId) await refresh();
    } catch (e) { if (view === current) report(e.message); }
    finally { sceneBusy = false; $('btn-generate-scene').disabled = !view; }
  }
  function clear() {
    view = null; ++epoch; closeLore(); closeLightbox(); backdrop('');
    for (const id of ['state-overview-dl', 'state-facts-list', 'cast-memory-box', 'lore-cards-list', 'gallery-grid']) $(id).replaceChildren();
    $('lore-summary-stat').textContent = '';
    $('btn-generate-scene').disabled = true;
  }
  async function update(next) {
    const request = ++epoch;
    view = next;
    showRelations(view, {});
    renderLore();
    backdrop(view.bgEnabled && view.bgImageUrl);
    const prefs = view.prefs || {};
    for (const [id, key] of [['scene-style-select', 'sceneStyle'], ['scene-framing-select', 'sceneFraming'], ['scene-aspect-select', 'sceneAspect']]) {
      if ([...$(id).options].some(o => o.value === prefs[key])) $(id).value = prefs[key];
    }
    document.documentElement.dataset.fontSize = ['sm', 'md', 'lg'].includes(prefs.fontSize) ? prefs.fontSize : 'md';
    $('btn-generate-scene').disabled = sceneBusy;
    $('gallery-grid').replaceChildren(...galleryItems(view).map(tile));
    try {
      const bundle = await api.get('sync/bundle', { project: view.project.id, sessionIds: '', loreIds: '', skipAssets: 1 });
      if (request === epoch) showRelations(view, bundle.archive.files);
    } catch (e) { if (request === epoch) $('cast-memory-box').textContent = '档案读取失败 · ' + e.message; }
  }
  for (const tab of document.querySelectorAll('[data-right-tab]')) tab.onclick = () => {
    markGroup('[data-right-tab]', 'rightTab', tab.dataset.rightTab);
    for (const name of ['state', 'lore', 'gallery']) $('tab-panel-' + name).hidden = name !== tab.dataset.rightTab;
  };
  $('btn-close-lore-viewer').onclick = closeLore;
  $('btn-lightbox-close').onclick = closeLightbox;
  $('btn-lightbox-set-bg').onclick = () => setBackground().catch(e => report(e.message));
  $('bg-dim-select').onchange = e => { document.documentElement.dataset.bgDim = e.target.value; };
  $('btn-generate-scene').onclick = generate;
  return { clear, update, closeLightbox };
}
