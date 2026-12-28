'use strict';

const { MODEL_ID_RE } = require('../storage/safe-fs.cjs');
const { parseRelayModelId } = require('../relay-engine.cjs');

function isValidModelId(id) {
  return typeof id === 'string' && (MODEL_ID_RE.test(id) || Boolean(parseRelayModelId(id)));
}

const MAX_PROMPT_CHARS = 8000;
const MAX_DIRECTOR_NOTES = 12;
const DEFAULT_APP_MODEL = 'gemini-4-neon-medium';
const MAX_DIRECTOR_NOTE_CHARS = 260;
const MAX_DIRECTOR_NOTES_TOTAL = 1400;
const MAX_SESSIONS_TOTAL = 200;
const MAX_MSGS_PER_SESSION = 400;
const MAX_CONCURRENT_STREAMS = 4;
const MAX_STREAM_MS = 10 * 60 * 1000; // 10 min hard timeout
const MAX_OUTPUT_CHARS = 300_000;
const MAX_LINE_CHARS = 2 * 1024 * 1024;
const MAX_VARIANTS_PER_TURN = 12;

module.exports = {
  isValidModelId, DEFAULT_APP_MODEL, MAX_PROMPT_CHARS, MAX_DIRECTOR_NOTES,
  MAX_DIRECTOR_NOTE_CHARS, MAX_DIRECTOR_NOTES_TOTAL, MAX_SESSIONS_TOTAL, MAX_MSGS_PER_SESSION,
  MAX_CONCURRENT_STREAMS, MAX_STREAM_MS, MAX_OUTPUT_CHARS, MAX_LINE_CHARS, MAX_VARIANTS_PER_TURN
};
