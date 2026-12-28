// 回家分叉审阅合并台（Diff & Merge Desk）：确定性行级差异对比纯函数模块

const MAX_LCS_CELLS = 1_600_000;

function normalizeLines(text) {
  if (text == null || text === '') return [];
  return String(text).replace(/\r\n?/g, '\n').split('\n');
}

/**
 * 计算左（Mac 当前头）与右（手机离线分支）的行级差异操作序列。
 * 超大文件自动切换前后公共前后缀裁剪 + 线性窗口对比，绝不卡死主线程。
 * @param {string} macText
 * @param {string} phoneText
 * @returns {{ stats: { added: number, removed: number, unchanged: number }, hunks: Array<{ type: 'eq' | 'del' | 'add', line: string, macLineNo: number | null, phoneLineNo: number | null }> }}
 */
export function computeLineDiff(macText, phoneText) {
  const a = normalizeLines(macText);
  const b = normalizeLines(phoneText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const hunks = [];
  for (let i = 0; i < prefix; i += 1) {
    hunks.push({ type: 'eq', line: a[i], macLineNo: i + 1, phoneLineNo: i + 1 });
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const midOps = diffMiddle(aMid, bMid, prefix);
  for (const op of midOps) hunks.push(op);

  for (let i = 0; i < suffix; i += 1) {
    const macIdx = a.length - suffix + i;
    const phoneIdx = b.length - suffix + i;
    hunks.push({ type: 'eq', line: a[macIdx], macLineNo: macIdx + 1, phoneLineNo: phoneIdx + 1 });
  }

  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const h of hunks) {
    if (h.type === 'add') added += 1;
    else if (h.type === 'del') removed += 1;
    else unchanged += 1;
  }
  return { stats: { added, removed, unchanged }, hunks };
}

function diffMiddle(aMid, bMid, offset) {
  const n = aMid.length;
  const m = bMid.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return bMid.map((line, j) => ({ type: 'add', line, macLineNo: null, phoneLineNo: offset + j + 1 }));
  }
  if (m === 0) {
    return aMid.map((line, i) => ({ type: 'del', line, macLineNo: offset + i + 1, phoneLineNo: null }));
  }
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...aMid.map((line, i) => ({ type: 'del', line, macLineNo: offset + i + 1, phoneLineNo: null })),
      ...bMid.map((line, j) => ({ type: 'add', line, macLineNo: null, phoneLineNo: offset + j + 1 })),
    ];
  }

  const cols = m + 1;
  const dp = new Uint32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (aMid[i] === bMid[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (aMid[i] === bMid[j]) {
      ops.push({ type: 'eq', line: aMid[i], macLineNo: offset + i + 1, phoneLineNo: offset + j + 1 });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      ops.push({ type: 'del', line: aMid[i], macLineNo: offset + i + 1, phoneLineNo: null });
      i += 1;
    } else {
      ops.push({ type: 'add', line: bMid[j], macLineNo: null, phoneLineNo: offset + j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', line: aMid[i], macLineNo: offset + i + 1, phoneLineNo: null });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'add', line: bMid[j], macLineNo: null, phoneLineNo: offset + j + 1 });
    j += 1;
  }
  return ops;
}
