export const byId = id => document.getElementById(id);
export function node(tag, text = '', className = '') {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text;
  return el;
}
export function button(label, action, cls = 'ghost-link') {
  const el = node('button', label, cls);
  el.type = 'button';
  el.onclick = action;
  return el;
}
export function listItem(title, subtitle, selected, action) {
  const li = node('li');
  const control = button('', action, 'item-row');
  const body = node('span', '', 'item-row-body');
  body.append(node('span', title, 'item-row-title'), node('span', subtitle, 'item-row-sub'));
  control.setAttribute('aria-current', String(selected));
  control.append(body);
  li.append(control);
  return li;
}
export function markGroup(selector, key, value, attr = 'aria-selected') {
  for (const el of document.querySelectorAll(selector)) el.setAttribute(attr, String(el.dataset[key] === value));
}
export function display(value) {
  if (value == null) return '';
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}
export function operationId() {
  return 'op_' + Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}
