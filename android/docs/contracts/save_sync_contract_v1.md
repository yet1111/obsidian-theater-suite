# 指尖剧场 · 项目存档与同步契约 v1（Save & Sync Contract v1）

> **单一真源**：本契约同时约束 Mac 网关（Node.js `AntigravityPhone`）与 Android 端（Kotlin `zhijian-theater-android`），并由共享跨语言测试夹具 `fixtures/save_core_v1/cases.json` 机械验证。
> **核心铁律**：模型永不直接产出最终存档文件；模型只产出**无删除词表的结构化增量提案信封**，由确定性纯函数内核 `save-core` 校验并合成新档案，再由仓外 WAL 事务引擎原子落盘。

---

## 一、稳定身份与内容哈希修订（`bookId` & `rev`）

1. **永久书目 ID（`bookId`）**
   - 格式：`bk_<16位小写十六进制>`。
   - 不再以磁盘绝对路径哈希（旧 `projectId`）充当跨端主键；旧 `projectId` 与磁盘路径仅保存在网关仓外映射表（`AntigravityPhone/sync-state/books.json`），严禁写入用户小说目录。
2. **规范化内容哈希修订（`rev`）**
   - `normalizeLineEndings(s)`：将 `\r\n` 与 `\r` 统一规范为 `\n`。
   - 对当前存在的规范文件按固定顺序 `["record.md", "state.json", "cast_memory.json"]` 拼接：
     ```text
     <key>\n<utf8ByteLength>\n<normalizedUtf8Text>\n
     ```
   - `rev = "sha256:" + lowercaseHex(SHA256(concatenatedUtf8Bytes))`。
   - 任何 1 字节磁盘手改或 IDE 修改都会立即改变 `rev`，彻底消除目录外计数器漂移。
3. **不可变节点与唯一冲突面（Git-like 极简模型）**
   - **不可变节点（集合并、永不冲突）**：
     - 消息节点：`{ id, parentId, role, text, tsMs, sourceDevice, kind, tombstone }`；Swipe 与编辑末句均生成新兄弟节点，绝不原地覆盖已被存档引用的原问答或截断历史变体。
     - 存档提交节点：`{ saveId, opId, bookId, parentRev, newRev, coversUpToMsgId, coveredTurnRefs[], envelope, createdAtMs, sourceDevice }`。
     - 未归档区间由 `coversUpToMsgId` 推导，不单独存易错乱的布尔标记。
   - **唯一可变冲突面**：每本书的 `{ activeTipMsgId, archiveRev }` 指针；同步时按四象限判定：
     1. `P === M`：双端已一致（`ALREADY_SYNCED`）；
     2. `P` 位于 Mac 提交历史（`P` 是 `M` 的祖先）：手机侧合法快进至 `M`；
     3. `M` 是手机待回传提交链首的 `baseRev`（`M` 是 `P` 的祖先且磁盘无外部改动）：Mac 侧由 `save-core` 逐步确定性复算并经仓外 WAL 原子快进至 `P`（`FAST_FORWARD`）；
     4. 互不为祖先（Mac 已在别处推进或人工改盘）：整支分叉双留（`DIVERGED`），Mac 将手机分支快照写入仓外 `STATE/archive-tx/<bookId>/forks/<forkId>.json`，手机同时保留 `P`（本机头）与 `M`（Mac 分支快照），提供另存导出人工合并与保留分支切回 Mac 头入口，绝不静默覆盖。
   - **密钥隔离**：中转站 API Key 永不进入常态同步流，仅同步逻辑 profile 名称。

---

## 二、两种真实小说盘面能力（`archetype`）

| 字段 | `rich_tri_v2`（完整 v2 三文件态，如 `静海-林雾`） | `classic_dual`（经典双文件态，如 `霜院-苏晚`） |
| :--- | :--- | :--- |
| 托管档案文件 | `剧情记录.md` + `关系状态.json` +（可选）`角色智能体/配角记忆.json` | 仅 `剧情记录.md`（严禁凭空创建 JSON 文件） |
| 默认 `剧情记录.md` UTF-8 上限 | `12000` 字节 | `48000` 字节 |
| 允许的 `ops` 集合 | 白名单 `state` / `cast` 增量操作 | **必须为空数组 `[]`**（非空即拒 `UNSUPPORTED_OPS_FOR_CLASSIC`） |
| `剧情记录.md` 合并语义 | 头部版本号 `vN→v(N+1)`；`## 1 停点` 更新；`## 4 历史` **严格字节前缀追加**；`## 5 末条（勿重演）` 由内核从 `coveredTurns` 确定性渲染 | **旧文件全文作为精确字节前缀**，尾部追加 `## 增量存档 · vN` 块（含停点、历史条目与末轮切片） |

---

## 三、模型增量提案信封（`SaveProposalEnvelope` v1）

模型单次调用只返回 JSON（内核支持裸 JSON 或单个 ` ```json ... ``` ` 代码块提取，后接严格结构校验）：

```json
{
  "schemaVersion": 1,
  "opId": "op_unique_id",
  "baseRev": "sha256:...",
  "finishReason": "stop",
  "storyDate": "周五 12.13 08:30",
  "recordPatch": {
    "stopPoint": "非空当前停点摘要",
    "historyEntry": "非空本轮追加历史条目（不含前导 - ）",
    "relationsAppend": "可选：追加到 ## 2 关系与知情 末尾",
    "arrangementsUpdate": {
      "oldValue": "可选：必须精确匹配当前 ## 3 有效安排 全文",
      "newValue": "新的有效安排非空全文"
    }
  },
  "opsCount": 2,
  "ops": [
    { "target": "state", "op": "set", "field": "story_date", "oldValue": "...", "value": "..." },
    { "target": "state", "op": "append", "field": "unlocked_facts", "value": "...", "sourceMsgId": "m_002" }
  ]
}
```

### 白名单操作词表（零 `delete` / `remove` / `clear` 操作）

1. **`target = "state"`**（仅 `rich_tri_v2`）：
   - `op = "set"`：须携带 `oldValue` 且严格深等于当前值。白名单字段：
     - `story_date`（非空字符串）
     - `stage`（整数 `0..7`，且必须满足 `prev <= next <= prev + 1`，禁跳级、禁倒退）
     - `stage_label`（非空字符串）
     - `cooldown_active`（boolean）、`cooldown_reason`（string）、`cooldown_since_date`（string）、`cooldown_reset_date`（string）、`cooldown_clean_visits`（整数 `>= 0`）、`cooldown_retracted`（boolean）
     - `wechat_added`（boolean；若原值为 `true` 禁止改回 `false`）
     - `recent_summary`（非空字符串，Unicode 码点数 `<= 160`）
     - `family_planning_status`（枚举：`undiscussed | discussing | agreed | deferred | pregnant`）
     - **严禁修改**：`state_version`（由内核自动 `prev + 1`）、`stage_rules`（只读静态规则）、任何未列入白名单的字段。
   - `op = "incr"`：仅允许 `cooldown_clean_visits`、`not_same_world_count`，`delta` 须为整数 `1..5`。
   - `op = "append"`：仅允许 `unlocked_facts`、`triggered_traps`，`value` 须为非空字符串且必须携带合法 `sourceMsgId`（必须存在于 `coveredTurnRefs` 中）；已有完全相同元素时幂等去重跳过。
2. **`target = "cast"`**（仅 `rich_tri_v2` 且存在 `cast_memory.json`）：
   - `op = "actor_append"`：`actorId` 必须已存在于 `actors`（严禁凭空造假角色），`field` 仅允许 `known_facts`，`value` 非空且携带合法 `sourceMsgId`，幂等去重追加。
   - `op = "actor_set"`：`actorId` 必须已存在，`field` 仅允许 `last_interaction`、以 `impression_` 开头的既有字符串键、或以 `knows_` 开头的既有布尔键（严禁改 `name` / `model` / `profile`），必须携带严格匹配当前值的 `oldValue`。
   - `op = "merge_pending"`：`value` 为非空字符串，幂等追加至根数组 `merged_pending_ids`。

---

## 四、确定性校验不变量与标准错误码

任一校验失败即整批拒绝（`ok: false`），零落盘副作用：

| 错误码 | 触发条件 |
| :--- | :--- |
| `MALFORMED_ENVELOPE` | 非法 JSON、缺少必填字段、`schemaVersion !== 1`、空 `stopPoint` / `historyEntry` / `opId` |
| `TRUNCATED_OUTPUT` | `finishReason !== "stop"` |
| `OPS_COUNT_MISMATCH` | `opsCount !== ops.length` |
| `BASE_REV_MISMATCH` | `envelope.baseRev !== currentRev` |
| `UNSUPPORTED_OPS_FOR_CLASSIC` | `classic_dual` 盘面收到非空 `ops` |
| `DISALLOWED_OP_OR_FIELD` | 出现 `delete` 等非白名单 op、修改 `state_version` / `stage_rules` / `actor.profile` 或访问不存在的 `actorId` |
| `OLD_VALUE_MISMATCH` | `set` / `actor_set` / `arrangementsUpdate` 的 `oldValue` 与当前值不严格相等 |
| `INVALID_STATE_TRANSITION` | `stage` 跳级/倒退/越界、`wechat_added` 由 `true` 改回 `false`、非法 `family_planning_status`、`recent_summary` 过长或非法 `incr.delta` |
| `INVALID_SOURCE_MSG_ID` | `append` / `actor_append` 缺少 `sourceMsgId` 或该 ID 不在 `coveredTurnRefs` 中 |
| `RECORD_BUDGET_EXCEEDED` | 合成后的 `剧情记录.md` UTF-8 字节数超过上限（绝不静默截断） |
| `OP_ID_CONFLICT` | 同一 `opId` 重试但提案规范化哈希与已提交记录不同 |
| `EXTERNAL_CONFLICT` | 事务锁内复核发现磁盘已被外部编辑，或崩溃恢复遇到既非 `before` 也非 `after` 的第三种内容 |

### 幂等 `saveId` 计算
```text
saveId = "sv_" + lowercaseHex(SHA256(bookId + "\n" + baseRev + "\n" + coveredMsgIds.join(","))).slice(0, 16)
```

### 跨端逐字节等价与抗注入硬化规则（经 Fable 5.2 交叉终审锁定）
- **孤立代理与换行统一**：`normalizeLineEndings(s)` 先将孤立 UTF-16 代理替换为 `U+FFFD`，再将 `\r\n`/`\r` 归一为 `\n`，确保 Node 与 Android JVM UTF-8 字节长度与哈希完全一致。
- **JSON 键序对齐 ECMA-262**：pretty JSON（2 空格缩进）须按规范数组索引键（`0..2^32-2` 升序）优先、其余键按插入序输出，确保混合整数/字符串键时双端 `newRev` 零分叉。
- **标题注入与版本号防护**：`stopPoint` / `historyEntry` / `relationsAppend` / `arrangementsUpdate.newValue` 禁止含行首 `## [1-5] ` 或 `## 增量存档`（命中报 `DISALLOWED_OP_OR_FIELD`）；`rich_tri_v2` 渲染后执行重拆校验；`classic_dual` 仅认头部与行首 `^## 增量存档 · v(\d{1,15})（` 版本号，多行字段缩进 2 空格防伪标题注入。

---

## 五、仓外 WAL 事务与崩溃恢复协议（Mac 网关落盘）

1. 模型调用与 `save-core.applySaveProposal()` 全部在锁外完成。
2. 持 `project-archive-lock` 锁后：
   - 校验同 `opId` 幂等台账（同提案哈希直接返原提交回执，异哈希拒绝 `OP_ID_CONFLICT`）；
   - 重新读取磁盘真实三文件并计算 `diskRev`，若 `diskRev !== baseRev` 立刻报 `EXTERNAL_CONFLICT`；
   - 在小说目录之外（`STATE/archive-tx/<bookId>/<txId>.json`，`0600` 原子写）持久化完整 WAL（含 `beforeFiles`、`afterFiles`、`beforeHashes`、`afterHashes`、`status: "prepared"`）；
   - 在仓外同卷暂存目录（`STATE/archive-tx/<bookId>/.stage-<txId>-<rand>.tmp`）写盘并 `fsync`，再直接 `rename` 原子覆盖目标文件（正常同卷下小说目录**零临时文件残留，即使 `SIGKILL` 也绝不污染工作区**；仅遇跨盘 `EXDEV` 时才降级并清理）；中途若检测外部改动或遇文件系统错误（如 `ENOSPC`），须先回滚己方已替换且未被外部改动的文件至 `beforeFiles`（绝不留半套撕裂态，且绝不碰外部改动文件）；所有目标文件写完后逐一回读计算 SHA-256 与 `afterHashes` 逐一比对；
   - 全量回读一致后，原子更新 WAL 为 `status: "committed"`、记入 `opId` 台账并写入历史备份快照，最后才发 `done`。
3. 进程重启恢复（`recoverPendingTransactions`）：
   - 扫描 `status === "prepared"` 的未完成 WAL（不以会随 macOS 重启变化的 `st_dev`/inode 阻断恢复，严格以文件 SHA-256 校验）：
     - 磁盘每份目标文件均匹配 `afterHashes` → 补标 `committed`；
     - 每份文件均属于 `{beforeHash, afterHash}` 且至少一份未达 `afterHash`（半写崩溃现场）→ 确定性回滚全部文件至 `beforeFiles` 并校验回读，标 `rolled_back`；
     - 任意文件出现第三种哈希（崩溃后被人工编辑过）→ 先回滚己方已写且未被手改的文件至 `beforeFiles`（消解撕裂态），**绝不覆盖任何外部改动文件**，标 `conflict_preserved`。

---

## 六、世界书可移植正则子集（Node V8 ↔ Android JVM）

`isPortableSafeRegex(pattern)` 同时在 Node 与 Kotlin 实现并跑同一批测试向量：
- 长度 `1..320`，非空；
- 禁止所有零宽断言（`(?=`, `(?!`, `(?<=`, `(?<!`）与命名捕获/内联标志（仅允许非捕获 `(?:...)` 与普通 `(...)`，嵌套深度 ≤ 4）；
- **转义白名单**：仅允许标准元字符转义、`n/r/t/f`、`\uXXXX`、`\xXX`；禁止反向引用（`\1`..`\9`, `\k`）、禁止跨端语义分叉的 `\d\D\w\W\s\S\b\B\p\P\h\H\v\V\z\Z\A\G\Q\E`；
- **字符类约束**：禁止 `[...]` 内嵌 `[`、`&&`（Java 交集语法）及歧义空类 `[]` / `[^]]`；
- **防回溯量词门禁**：禁止对含重复量词或交替分支的分组施加重复量词（允许 `?` 可选分组如 `(?:了|过)?`）；总量词数 ≤ 12、无界量词（`*`/`+`）≤ 2、禁止直接相邻重复量词及跨越可选原子的重复量词（`rep-opt-rep`，如 `a+b?a+`、`a*b?c?d+`，因中间可选原子可匹配空串退化为相邻重复回溯）、连续 `?` ≤ 2；花括号量词限 `min <= 64` 且 `max <= 128`。
