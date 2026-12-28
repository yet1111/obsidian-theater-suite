import { byId as $, node, button, listItem, markGroup } from './desktop-dom.mjs';
import { visibleChapters, chapterKind } from './theater-state.mjs';
import { renderSafeProseInto } from './prose-format.mjs';

export function renderNavigation(state, navigate) {
  const view = state.view;
  $('bookshelf-list').replaceChildren(...state.novels.map(book => listItem(book.title || book.name,
    [book.stageLabel, book.storyDate].filter(Boolean).join(' · '), view?.project.id === book.id, () => navigate(book.id))));
  const labels = { app: '联动章', desktop: '旧桌面', fork: '手机分支' };
  $('chapters-list').replaceChildren(...visibleChapters(view?.sessions || [], state.filter).map(s =>
    listItem(s.title, labels[chapterKind(s)] + ' · ' + s.turns + ' 回合', s.id === view.activeSessionId,
      () => navigate(view.project.id, s.id, s.source))));
  markGroup('[data-chapter-filter]', 'chapterFilter', state.filter);
}

export function renderModels(groups, selected) {
  const select = $('model-select');
  select.replaceChildren();
  for (const group of groups) {
    const el = node('optgroup'); el.label = group.label;
    for (const model of group.models) {
      const opt = node('option', model.label); opt.value = model.id; el.append(opt);
    }
    select.append(el);
  }
  if (selected && ![...select.options].some(o => o.value === selected)) {
    const opt = node('option', selected); opt.value = selected; select.append(opt);
  }
  if (selected) select.value = selected;
}

const readers = new WeakMap();

function updateArticle(article, m, speaker, editable, actions) {
  const isUser = m.role === 'user';
  article.className = 'turn-article' + (isUser ? ' turn-article-user' : '');
  const header = node('header', '', 'turn-header');
  header.append(node('span', speaker, 'turn-speaker'), node('span', [m.model, m.time].filter(Boolean).join(' · '), 'turn-time'));
  const prose = node('div', '', 'turn-prose');
  renderSafeProseInto(prose, m.text);
  article.replaceChildren(header, prose);
  if (!editable) return;
  const bar = node('div', '', 'turn-toolbar');
  if (isUser) bar.append(button('改末句', () => actions.edit(m)));
  else {
    bar.append(button('换一种续写', () => actions.swipe(m.id)));
    for (const [i, variant] of (m.variants || []).entries()) {
      const el = button('版本 ' + (i + 1), () => actions.selectVariant(m.id, variant.id, m.activeVariantId || ''));
      el.setAttribute('aria-pressed', String(variant.id === m.activeVariantId));
      bar.append(el);
    }
  }
  article.append(bar);
}

function scrollKeeper(timeline, list, retained) {
  if (!list.children.length) return () => {};
  const top = timeline.getBoundingClientRect().top;
  const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 3;
  if (atEnd) return () => { timeline.scrollTop = timeline.scrollHeight; };
  const anchor = Array.from(list.children).find(el => retained.has(el.dataset.messageId) && el.getBoundingClientRect().bottom > top);
  const before = anchor?.getBoundingClientRect().top;
  const offset = timeline.scrollTop;
  return () => {
    if (anchor) timeline.scrollTop += anchor.getBoundingClientRect().top - before;
    else timeline.scrollTop = offset;
  };
}

export function renderReader(view, actions) {
  $('active-book-headline').textContent = view?.project.title || '请选择书目';
  $('active-book-meta').textContent = view?.sessions.find(s => s.id === view.activeSessionId)?.title || '';
  const list = $('messages-container'), messages = view?.messages || [];
  const key = JSON.stringify([view?.project.id, view?.activeSource, view?.activeSessionId]);
  let reader = readers.get(list);
  if (reader?.key !== key) {
    list.replaceChildren();
    reader = { key, rows: new Map(), recap: null };
    readers.set(list, reader);
  }
  const retained = new Set();
  const ids = messages.map((m, i) => {
    let id = String(m.id || '@' + i);
    // Legacy imports can contain duplicate IDs. Keep every message visible.
    while (retained.has(id)) id += '@' + i;
    retained.add(id);
    return id;
  });
  const restore = scrollKeeper($('reader-timeline'), list, retained);
  const recap = view?.recap?.text || '';
  if (reader.recap !== recap) {
    $('recap-fold').hidden = !recap;
    renderSafeProseInto($('recap-body'), recap);
    reader.recap = recap;
  }
  const latest = role => messages.findLast(m => m.role === role && !m.isOoc && m.kind !== 'save');
  const user = latest('user'), assistant = latest('assistant');
  for (const [id, row] of reader.rows) {
    if (retained.has(id)) continue;
    list.removeChild(row.article);
    reader.rows.delete(id);
  }
  messages.forEach((m, i) => {
    const id = ids[i];
    const editable = view.canSend && (m === user || m === assistant);
    const speaker = m.kind === 'save' ? '存档' : m.role === 'user' ? view.playerName : view.heroineName;
    const signature = JSON.stringify([m.role, m.text, speaker, m.model, m.time, editable, m.activeVariantId, m.variants?.map(v => v.id)]);
    const prior = reader.rows.get(id);
    const article = prior?.article || node('article');
    if (prior?.signature !== signature) {
      article.dataset.messageId = id;
      updateArticle(article, m, speaker, editable, actions);
      reader.rows.set(id, { article, signature });
    }
    if (list.children[i] !== article) list.insertBefore(article, list.children[i] || null);
  });
  restore();
}
export function installAppearance() {
  const grid = $('workspace-grid');
  function choice(selector, key, pref, apply) {
    const elements = [...document.querySelectorAll(selector)];
    const select = value => { apply(value); markGroup(selector, key, value, 'aria-pressed'); };
    try {
      const saved = localStorage.getItem(pref);
      if (elements.some(el => el.dataset[key] === saved)) select(saved);
    } catch { /* Browser storage may be disabled. */ }
    for (const el of elements) el.onclick = () => {
      select(el.dataset[key]);
      try { localStorage.setItem(pref, el.dataset[key]); } catch { /* Session-only appearance. */ }
    };
  }
  choice('[data-atmo]', 'atmo', 'atmosphere', value => { document.documentElement.dataset.atmosphere = value; });
  choice('[data-reader-font]', 'readerFont', 'readerFont', value => { $('reader-sheet').dataset.font = value; });
  for (const side of ['left', 'right']) $('btn-toggle-' + side).onclick = () => {
    if (matchMedia(side === 'left' ? '(max-width: 780px)' : '(max-width: 1120px)').matches) {
      grid.dataset.mobileDrawer = grid.dataset.mobileDrawer === side ? '' : side;
    } else {
      const key = side + 'Collapsed'; grid.dataset[key] = String(grid.dataset[key] !== 'true');
    }
  };
  $('btn-wide-focus').onclick = () => {
    grid.dataset.focus = grid.dataset.focus === 'wide' ? '' : 'wide';
    $('btn-wide-focus').setAttribute('aria-pressed', String(grid.dataset.focus === 'wide'));
  };
}
