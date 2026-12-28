#!/usr/bin/env node
'use strict';

const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { readDisk, readSource, layeredKeys, fileLimit } = require('../storage/archive-files.cjs');
const { resolveCanonicalDir } = require('../storage/safe-fs.cjs');
const { preserveBaseline, commitLayeredArchive, verifyArchive, restoreVaultSnapshot,
  recoverArchive } = require('../storage/archive-tx-store.cjs');

const usage = [
  'node scripts/seal-archive.cjs <command> --project DIR --book-id bk_… [--state DIR] [--branch main]',
  '  preserve-baseline  [--expect-snapshot ID] [--expect-hashes JSON]',
  '  verify             [--snapshot main/v000038/rev_01_…]',
  '  recover            恢复本书未完成事务，清理本分支已过 24 小时的无主底本暂存目录',
  '  seal               --candidate DIR --base-rev sha256:… --op-id ID [--layout layered_v2|legacy_v1] [--check]',
  '  restore            --snapshot ID --base-rev sha256:… --op-id ID [--check]',
  '候选目录沿用小说文件名，或使用 record.md、near.md、state.json 等逻辑键。请勿提供 AGENTS.md。',
  'verify 和 --check 只读。ID 相同的重试请保留原基线、候选与操作 ID。'
].join('\n');

function candidate(dir, project) {
  const root = resolveCanonicalDir(dir);
  if (!root || root === resolveCanonicalDir(project)) throw Error('请提供独立候选目录');
  const { files, utf8 } = readDisk(root, 'layered_v2');
  if (!utf8 || Object.hasOwn(files, 'AGENTS.md')) throw Error('候选必须是 UTF-8 且不含镜像');
  for (const key of layeredKeys) {
    const raw = readSource(path.join(root, key), fileLimit(key));
    if (raw === null) continue;
    if (Object.hasOwn(files, key) || !Buffer.from(raw.toString('utf8')).equals(raw)) throw Error('候选文件重复或编码无效');
    files[key] = raw.toString('utf8');
  }
  return files;
}

async function main(argv) {
  const strings = ['project', 'state', 'state-dir', 'book-id', 'branch', 'snapshot', 'op-id', 'base-rev',
    'candidate', 'layout', 'expect-hashes', 'expect-snapshot', 'covered-range'];
  const options = Object.fromEntries(strings.map(k => [k, { type: 'string' }]));
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { ...options, check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (v.help) return console.log(usage);
  const [command] = positionals;
  if (positionals.length !== 1 || !v.project || !v['book-id']) throw Error(usage);
  const args = { projectDir: v.project, bookId: v['book-id'], branchId: v.branch ?? 'main',
    stateDir: v.state ?? v['state-dir'] ?? process.env.AGY_STATE_DIR ?? path.join(os.homedir(), 'Library/Application Support/AntigravityPhone'),
    snapshot: v.snapshot, opId: v['op-id'], baseRev: v['base-rev'], layout: v.layout,
    checkOnly: v.check === true, coveredRange: v['covered-range'] ? JSON.parse(v['covered-range']) : null };
  if (command === 'verify') return verifyArchive(args);
  if (command === 'recover') return recoverArchive(args);
  if (command === 'preserve-baseline') {
    if (v.check) throw Error('只读检查请使用 verify');
    return preserveBaseline({ ...args, expectedSnapshot: v['expect-snapshot'],
      expectedHashes: v['expect-hashes'] ? JSON.parse(v['expect-hashes']) : null });
  }
  if (!['seal', 'restore'].includes(command)) throw Error(usage);
  if (args.checkOnly) {
    if (!args.baseRev) args.baseRev = verifyArchive({ ...args, snapshot: null }).newRev;
    args.opId ??= 'check-only';
  }
  if (!args.baseRev || !args.opId) throw Error('提交需要 --base-rev 和 --op-id');
  if (command === 'restore') return restoreVaultSnapshot(args);
  return commitLayeredArchive({ ...args, files: candidate(v.candidate, v.project) });
}

main(process.argv.slice(2)).then(result => {
  if (!result) return;
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
}).catch(err => {
  const error = err instanceof SyntaxError ? 'JSON 解析失败' : err.message;
  process.stderr.write(JSON.stringify({ ok: false, error }) + '\n');
  process.exitCode = 1;
});
