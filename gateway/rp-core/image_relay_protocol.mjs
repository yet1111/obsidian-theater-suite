/**
 * Relay image protocol adapter for Mac Gateway (`rp-core/image_engine.mjs`).
 *
 * Keeps standard OpenAI `/images/edits` (multipart) & `/images/generations` untouched,
 * while adding first-class support for:
 * - BytePlus / Volcengine ModelArk (`/api/v3/images/generations` with JSON `image[]`,
 *   2K pixel floor mapping for Seedream 4.5 / 5.x, and explicit `watermark: false`),
 * - OpenAI-compatible Seedream relays (`/v1/images/generations` with JSON `image[]`),
 * - Opt-in `preferUrlResponse` for portrait edits where callers want out-of-band URL download,
 * - Clean Chinese error reporting for reverse-proxy HTML error pages (524/502/503/504).
 */

const VERSION_SUFFIX_RE = /\/v\d+(?:alpha|beta)?$/i;
const IMAGE_ENDPOINT_TAIL_RE = /\/images\/(?:edits|generations)$/i;
const HTML_DOC_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const MAX_RAW_TEXT_ERROR_BYTES = 4096;

const ARK_2K_SIZES = Object.freeze({
  landscape: '2496x1664',
  portrait: '1440x3200',
  square: '2048x2048',
});

const ARK_SEEDREAM3_SIZES = Object.freeze({
  landscape: '1536x1024',
  portrait: '1024x1536',
  square: '1024x1024',
});

function parseRelayUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || '').trim());
  } catch {
    return null;
  }
}

export function isArkImageHost(baseUrl) {
  const host = parseRelayUrl(baseUrl)?.hostname.toLowerCase() || '';
  return host === 'bytepluses.com' || host.endsWith('.bytepluses.com') ||
    host === 'volces.com' || host.endsWith('.volces.com');
}

export function isSeedreamModel(model) {
  return /seedream/i.test(String(model || ''));
}

export function isTextOnlySeedreamModel(model) {
  const s = String(model || '');
  return /seedream-3/i.test(s) && /t2i/i.test(s);
}

export function resolveImageApiBase(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '').replace(IMAGE_ENDPOINT_TAIL_RE, '');
  if (!trimmed) return '';
  if (VERSION_SUFFIX_RE.test(trimmed)) return trimmed;
  if (isArkImageHost(trimmed)) {
    const pathname = (parseRelayUrl(trimmed)?.pathname || '').replace(/\/+$/, '').toLowerCase();
    if (!pathname) return `${trimmed}/api/v3`;
    if (pathname === '/api') return `${trimmed}/v3`;
  }
  return `${trimmed}/v1`;
}

export function usesJsonGenerationsWithRefs(baseUrl, model) {
  return isArkImageHost(baseUrl) || (isSeedreamModel(model) && !isTextOnlySeedreamModel(model));
}

export function resolveRelayImageSize({ baseUrl, model, aspect, defaultSizes }) {
  const fallback = defaultSizes[aspect] || defaultSizes.landscape || '1536x1024';
  if (isArkImageHost(baseUrl)) {
    if (/seedream-3/i.test(String(model || ''))) {
      return ARK_SEEDREAM3_SIZES[aspect] || ARK_SEEDREAM3_SIZES.landscape;
    }
    return ARK_2K_SIZES[aspect] || ARK_2K_SIZES.landscape;
  }
  return fallback;
}

export function buildRelayImageRequest({ relay, prompt, refs, model, aspect, defaultSizes }) {
  const apiBase = resolveImageApiBase(relay.baseUrl);
  const size = resolveRelayImageSize({ baseUrl: relay.baseUrl, model, aspect, defaultSizes });
  const ark = isArkImageHost(relay.baseUrl);
  const jsonRefs = usesJsonGenerationsWithRefs(relay.baseUrl, model);

  if (jsonRefs) {
    const payload = ark
      ? {
          model,
          prompt,
          size,
          sequential_image_generation: 'disabled',
          response_format: 'url',
          watermark: false,
        }
      : { model, prompt, size, n: 1 };
    if (refs.length > 0) {
      payload.image = refs.map((r) => `data:${r.mime};base64,${r.bytes.toString('base64')}`);
    }
    return {
      url: `${apiBase}/images/generations`,
      headers: {
        Authorization: `Bearer ${relay.apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'rp-companion/1.8.0',
      },
      body: JSON.stringify(payload),
      isUrlPreferred: ark,
    };
  }

  // Opt-in portrait edit URL transfer for relays that return separate image download URLs.
  const requestImageUrl =
    refs.length > 0 &&
    Boolean(relay.preferUrlResponse) &&
    size === defaultSizes.portrait;

  if (refs.length > 0) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    form.append('n', '1');
    if (requestImageUrl) form.append('response_format', 'url');
    for (const r of refs) {
      form.append('image[]', new Blob([r.bytes], { type: r.mime }), r.filename || `ref${r.ext}`);
    }
    return {
      url: `${apiBase}/images/edits`,
      headers: {
        Authorization: `Bearer ${relay.apiKey}`,
        'User-Agent': 'rp-companion/1.8.0',
      },
      body: form,
      isUrlPreferred: requestImageUrl,
    };
  }

  return {
    url: `${apiBase}/images/generations`,
    headers: {
      Authorization: `Bearer ${relay.apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'rp-companion/1.8.0',
    },
    body: JSON.stringify({ model, prompt, size, n: 1 }),
    isUrlPreferred: false,
  };
}

export function formatRelayHttpError({ status, json, rawText, isUrlPreferred }) {
  const apiMsg =
    (typeof json?.error?.message === 'string' && json.error.message) ||
    (typeof json?.message === 'string' && json.message) ||
    (typeof json?.error === 'string' && json.error) ||
    '';
  if (apiMsg.trim()) {
    return apiMsg;
  }
  const text = typeof rawText === 'string' ? rawText : '';
  if (HTML_DOC_RE.test(text)) {
    if (status === 524) {
      return '中转网关等待出图超时（HTTP 524），上游可能仍在出图或已计费，未自动重试，请先核对后台记录';
    }
    if (status === 502 || status === 503 || status === 504) {
      return `中转生图网关暂时不可用（HTTP ${status}），未自动重试，请稍后再试`;
    }
    return '';
  }
  if (isUrlPreferred) return '';
  // Never pre-slice rawText before secret redaction; pass bounded plain text intact to safeShortError.
  return text.length <= MAX_RAW_TEXT_ERROR_BYTES ? text : '';
}
