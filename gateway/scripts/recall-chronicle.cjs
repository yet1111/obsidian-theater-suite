#!/usr/bin/env node
'use strict';

const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { recallChronicle, invalidInput } = require('../services/chronicle-recall.cjs');

function parse(argv) {
  const keys = ['project', 'book-id', 'state', 'state-dir', 'branch', 'query', 'volume', 'context', 'limit', 'model'];
  const options = Object.fromEntries(keys.map(name => [name, { type: 'string' }]));
  const { values: v, tokens } = parseArgs({ args: argv, tokens: true,
    options: { ...options, summary: { type: 'boolean' } } });
  if (tokens.some(token => token.kind !== 'option') || new Set(tokens.map(t => t.name)).size !== tokens.length ||
      v.state !== undefined && v['state-dir'] !== undefined) return null;
  for (const key of ['volume', 'context', 'limit']) {
    if (v[key] === undefined) continue;
    if (!/^(0|[1-9][0-9]*)$/.test(v[key])) return null;
    v[key] = Number(v[key]);
  }
  return { projectDir: v.project, bookId: v['book-id'], branchId: v.branch,
    stateDir: v.state ?? v['state-dir'] ?? process.env.AGY_STATE_DIR ??
      path.join(os.homedir(), 'Library/Application Support/AntigravityPhone'),
    query: v.query, volume: v.volume, context: v.context, limit: v.limit, summary: v.summary, model: v.model };
}

async function main(argv) {
  let input;
  try { input = parse(argv); } catch { return invalidInput(); }
  if (!input) return invalidInput();
  const controller = new AbortController(), cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try { return await recallChronicle(input, { signal: controller.signal }); }
  finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

main(process.argv.slice(2)).then(result => {
  (result.ok ? process.stdout : process.stderr).write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
});
