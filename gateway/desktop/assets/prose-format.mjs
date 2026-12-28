const SEGMENT_RE = /(\*\*(?:“[^”\n]+”|"[^"\n]+"|「[^」\n]+」|『[^』\n]+』|[^*\n]+)\*\*|\*[^*\n]+\*|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|（[^）\n]*）)/g;

function classifyMatch(seg) {
  if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
    return { kind: 'dialogue', text: seg.slice(2, -2) };
  }
  if (seg.startsWith('*') && seg.endsWith('*') && seg.length > 2) {
    return { kind: 'thought', text: seg.slice(1, -1) };
  }
  if (seg.startsWith('（')) {
    return { kind: 'thought', text: seg };
  }
  return { kind: 'dialogue', text: seg };
}

export function tokenizeProseParagraph(paragraph) {
  const raw = String(paragraph || '').replace(/^\s*>\s?/, '');
  if (!raw) return [];
  const tokens = [];
  let lastIndex = 0;
  for (const match of raw.matchAll(SEGMENT_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      tokens.push({ kind: 'plain', text: raw.slice(lastIndex, idx) });
    }
    tokens.push(classifyMatch(match[0]));
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < raw.length) {
    tokens.push({ kind: 'plain', text: raw.slice(lastIndex) });
  }
  return tokens;
}

export function splitProseParagraphs(rawText) {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  return normalized
    .split(/\n{2,}/)
    .map(p => p.split('\n').map(line => line.replace(/^\s*>\s?/, '')).join('\n').trim())
    .filter(Boolean);
}

export function renderSafeProseInto(container, rawText) {
  container.replaceChildren();
  const paragraphs = splitProseParagraphs(rawText);
  const doc = container.ownerDocument;
  for (const para of paragraphs) {
    const p = doc.createElement('p');
    for (const tok of tokenizeProseParagraph(para)) {
      if (tok.kind === 'plain') {
        p.appendChild(doc.createTextNode(tok.text));
      } else {
        const span = doc.createElement('span');
        span.className = tok.kind === 'dialogue' ? 'prose-dialogue' : 'prose-thought';
        span.textContent = tok.text;
        p.appendChild(span);
      }
    }
    container.appendChild(p);
  }
}
