const ROOT = '/__app_api/';

export function takeLaunchToken(location, history) {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has('launch')) return '';
  const token = params.get('launch');
  params.delete('launch');
  const tail = params.toString();
  history.replaceState(history.state, '', location.pathname + location.search + (tail ? '#' + tail : ''));
  return token;
}

// SSE uses blank lines as record boundaries. A disconnect may leave a partial JSON record.
export function createSseFrameParser(onFrame, maxBytes = 4 * 1024 * 1024, maxLines = 4096) {
  let line = '', event = '', id = '', data = [], bytes = 0, lines = 0, skipLF = false;
  const encoder = new TextEncoder();
  function finishLine() {
    if (!line) {
      if (data.length) onFrame({ event: event || 'message', id, data: JSON.parse(data.join('\n')) });
      event = id = '';
      data = [];
      bytes = lines = 0;
      return;
    }
    if (++lines > maxLines) throw Error('事件行数超限');
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'id') id = value;
    if (field === 'data') data.push(value);
    line = '';
  }
  function push(chunk) {
    for (const part of chunk.split(/([\r\n])/)) {
      if (!part) continue;
      if (skipLF && part === '\n') { skipLF = false; continue; }
      skipLF = part === '\r';
      bytes += encoder.encode(part).length;
      if (bytes > maxBytes) throw Error('事件大小超限');
      if (part === '\r' || part === '\n') finishLine();
      else line += part;
    }
  }
  return { push };
}

export function createApiClient(fetcher = globalThis.fetch, onExpired = () => {}) {
  let csrfToken = '';
  async function request(path, { query, body, signal } = {}) {
    if (!/^[a-z][a-z0-9/-]*$/.test(path)) throw Error('接口路径无效');
    const headers = {};
    const method = body === undefined ? 'GET' : 'POST';
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      if (csrfToken) headers['X-ZJ-CSRF-Token'] = csrfToken;
    }
    const response = await fetcher(ROOT + path + (query ? '?' + new URLSearchParams(query) : ''), {
      method, headers, body: JSON.stringify(body), credentials: 'same-origin', redirect: 'error', signal
    });
    if (!response.ok) {
      const info = await response.json().catch(() => ({}));
      if (response.status === 401 && path !== 'desktop/auth/login') {
        csrfToken = '';
        onExpired();
      }
      throw Object.assign(Error(info.error || '请求失败 (' + response.status + ')'), {
        status: response.status, code: info.errorCode || info.code
      });
    }
    return response;
  }
  async function json(path, options) {
    const result = await (await request(path, options)).json();
    if (result.ok === false) throw Error(result.error || '请求失败');
    if (['desktop/auth/session', 'desktop/auth/login', 'desktop/auth/logout'].includes(path)) {
      csrfToken = result.csrfToken || '';
    }
    return result;
  }
  async function stream(path, options, onFrame) {
    const response = await request(path, options);
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw Error('未收到事件流');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createSseFrameParser(onFrame);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { parser.push(decoder.decode()); break; }
        parser.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  return { get: (p, query, signal) => json(p, { query, signal }),
    post: (p, body, signal) => json(p, { body, signal }), stream };
}
