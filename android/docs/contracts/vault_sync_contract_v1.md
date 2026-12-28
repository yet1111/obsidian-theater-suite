# 指尖剧场 v3.0 · 本地小说金库与双向同步契约（Vault & Sync Contract v1 · Stage 1–3）

> **单一真源**：本契约在 [save_sync_contract_v1.md](./save_sync_contract_v1.md) 之上锁定双端增量拉取协议、显式一次性中转 Key 导出协议、Stage 2 手机独立直连与本地存档规范，以及 **Stage 3 手机↔Mac 双向回传、原子快进与分叉冲突保护协议**。

---

## 一、核心安全与数据不变量

1. **零目录污染**：任何同步操作均严禁向用户 RP 小说工作区目录写入运行态文件；永久 `bookId` 映射仅存 `AntigravityPhone/sync-state/books.json`（`0600`）。
2. **零路径与密钥泄露**：
   - `/__app_api/sync/manifest` 与 `/__app_api/sync/bundle` 的所有结构化元数据字段严禁返回 Mac 本地绝对路径（`canonicalDir`/`projectPath`）、`access-key` 或任何明文中转站 `apiKey`；用户手写的文档与聊天正文（`GEMINI.md`、`AGENTS.md`、存档文件、世界书 Markdown、消息文本）原样同步不做路径改写；
   - 中转站明文 Key **永不进入常态同步流**，仅通过显式双步授权接口（`prepare` → `claim`，响应携带 `gatewayId` 且客户端仅在 HTTPS 或本机 USB 环回通道领取）一次性导出，并在 Android 端直接经原生 AndroidKeyStore AES-GCM（AAD 绑定 `gatewayId + profileId + baseUrl`）加密落盘，绝不以明文存入 Room、DataStore 或日志。
3. **只读文件安全边界**：Mac 端所有项目文件与图片读取均执行 `resolveCanonicalDir` + `O_NOFOLLOW` + 体积上限校验；Android 端所有 Blob 读写均强校验 `^[0-9a-f]{64}$` 防路径遍历，落盘前流式计算 SHA-256 校验通过后原子 `rename`。
4. **模式读写护栏**：离线只读态（`isOfflineCache && !standaloneMode`）严格设 `canSend = false`；手机独立模式（`standaloneMode == true`）仅允许对 `source == "local"`（`local_<12位hex>`）章节追加不可变父链节点与本地 `save-core` 存档，连回 Mac 后经 `POST /__app_api/sync/push` 回传并对齐为标准 `app` 章节。

---

## 二、Mac 网关同步接口（`routes/sync-routes.cjs` + `services/sync-service.cjs`）

所有接口均挂在既有的 `isAuthenticated === true` 鉴权屏障之后（未认证返回 `401`），并设 `Cache-Control: no-store`。

### 1. `GET /__app_api/sync/manifest`

可选查询参数：
- `bookId`（精确匹配 `^bk_[0-9a-f]{16}$`，非法返回 `400`）
- `project`（旧版 `SAFE_ID_RE`，非法返回 `400`）

响应（`200`）：
```json
{
  "ok": true,
  "schemaVersion": 1,
  "gatewayId": "gw_...",
  "generatedAtMs": 1796099356000,
  "books": [
    {
      "bookId": "bk_0123456789abcdef",
      "legacyProjectId": "proj_1",
      "archetype": "rich_tri_v2",
      "name": "静海-林雾",
      "title": "静海 · 林雾",
      "heroineName": "林雾",
      "playerName": "我",
      "stage": 3,
      "stageLabel": "拉扯",
      "storyDate": "周五 12.13 08:30",
      "version": 12,
      "stopPoint": "停点摘要",
      "suggestedChapterTitle": "雨夜归途",
      "archiveRev": "sha256:...",
      "archiveFileHashes": {
        "record.md": "sha256:...",
        "state.json": "sha256:...",
        "cast_memory.json": "sha256:..."
      },
      "geminiSha256": "sha256:...",
      "geminiBytes": 17550,
      "agentsSha256": "sha256:...",
      "loreManifestHash": "sha256:...",
      "loreEntries": [
        {
          "entryId": "lore_01",
          "file": "01.md",
          "title": "条目标题",
          "category": "background",
          "priority": 100,
          "minStage": 0,
          "maxStage": 7,
          "contentSha256": "sha256:...",
          "metaSha256": "sha256:...",
          "sizeBytes": 512
        }
      ],
      "sessions": [
        {
          "sessionId": "app_a1b2c3",
          "source": "app",
          "title": "章节名",
          "model": "gemini-4-neon-medium",
          "archived": false,
          "turns": 6,
          "messageCount": 12,
          "headMsgId": "m_12",
          "updatedAtMs": 1796099300000,
          "contentSha256": "sha256:..."
        }
      ],
      "heroineAvatarAssetKey": "gallery:heroine.png",
      "playerAvatarAssetKey": "gallery:player.png",
      "coverBgAssetKey": "gallery:cover.png",
      "bgEnabled": true,
      "assets": [
        {
          "assetKey": "gallery:heroine.png",
          "kind": "gallery",
          "fileParam": "heroine.png",
          "label": "heroine.png",
          "group": "heroine",
          "mime": "image/png",
          "sha256": "64位小写hex",
          "sizeBytes": 123456,
          "downloadPath": "/__app_api/image?project=proj_1&file=heroine.png",
          "sceneId": "",
          "msgId": "",
          "caption": ""
        }
      ],
      "lastUpdatedMs": 1796099300000
    }
  ],
  "relayProfiles": [
    {
      "id": "rp_...",
      "name": "...",
      "protocol": "openai",
      "baseUrl": "https://...",
      "apiKeyMasked": "sk-••••1234",
      "hasApiKey": true,
      "defaultModel": "...",
      "models": [],
      "reasoningEffort": "auto",
      "enabled": true
    }
  ]
}
```
注：`archiveRev` 必须调用 `services/save-core.cjs` 的 `canonicalRev(archiveFiles)`；`archetype` 由磁盘是否存在普通文件 `关系状态.json` 决定（存在 `rich_tri_v2`，否则 `classic_dual`）；`bookId` 由 `storage/book-registry.cjs` 的 `ensureBookBinding` 分配/复查。

### 2. `GET /__app_api/sync/bundle`

查询参数：
- 必须提供 `bookId`（`^bk_[0-9a-f]{16}$`）或 `project`（`SAFE_ID_RE`）之一；非法格式 → `400`，未找到 → `404`。
- 可选增量参数：
  - `sinceArchiveRev`：若与当前 `archiveRev` 相等，返回 `archive.unchanged = true` 且 `archive.files = {}`；
  - `sinceGeminiSha256`：若与当前 `geminiSha256` 相等，返回 `gemini.unchanged = true` 且 `gemini.content = null`；
  - `sinceAgentsSha256`：同上；
  - `sinceLoreManifestHash`：若与当前 `loreManifestHash` 相等，返回 `lore.unchanged = true`、`lore.entries = []`；
  - `loreIds`：可选逗号分隔条目 ID 列表（最多 200 项，空串表示跳过正文拉取）；省略且 `sinceLoreManifestHash` 不匹配时返回全量条目；
  - `sessionIds`：可选逗号分隔会话 ID 列表（最多 100 项，空串表示跳过会话正文拉取）；省略时返回全部 App 会话 + 最近最多 8 条桌面会话（每条最多 500 条消息）。

响应（`200`）：
```json
{
  "ok": true,
  "schemaVersion": 1,
  "gatewayId": "gw_...",
  "generatedAtMs": 1796099356000,
  "bookId": "bk_...",
  "legacyProjectId": "proj_1",
  "archetype": "rich_tri_v2",
  "novel": {
    "name": "...",
    "title": "...",
    "heroineName": "...",
    "playerName": "我",
    "stage": 3,
    "stageLabel": "拉扯",
    "storyDate": "...",
    "version": 12,
    "stopPoint": "...",
    "suggestedChapterTitle": "...",
    "heroineAvatarAssetKey": "gallery:heroine.png",
    "playerAvatarAssetKey": "",
    "coverBgAssetKey": "gallery:cover.png",
    "bgEnabled": true,
    "prefs": {},
    "moment": null,
    "highlights": [],
    "lastUpdatedMs": 1796099300000
  },
  "gemini": { "sha256": "sha256:...", "unchanged": false, "content": "..." },
  "agents": { "sha256": "", "unchanged": true, "content": null },
  "archive": {
    "rev": "sha256:...",
    "unchanged": false,
    "version": 12,
    "files": {
      "record.md": "...",
      "state.json": "...",
      "cast_memory.json": "..."
    },
    "history": [
      {
        "saveId": "sv_...",
        "opId": "op_...",
        "parentRev": "sha256:...",
        "newRev": "sha256:...",
        "newVersion": 12,
        "coversUpToMsgId": "m_12",
        "coveredTurnRefs": ["m_11", "m_12"],
        "sourceDevice": "mac",
        "createdAtMs": 1796099300000
      }
    ]
  },
  "lore": {
    "manifestHash": "sha256:...",
    "unchanged": false,
    "incremental": false,
    "entries": [
      {
        "entryId": "lore_01",
        "file": "01.md",
        "title": "...",
        "category": "background",
        "priority": 100,
        "minStage": 0,
        "maxStage": 7,
        "keywords": ["咖啡"],
        "regexPatterns": [],
        "excludeRegex": [],
        "minScore": 1,
        "keywordWeight": 1,
        "reminder": "",
        "content": "...",
        "contentSha256": "sha256:...",
        "metaSha256": "sha256:...",
        "sizeBytes": 512
      }
    ]
  },
  "sessions": {
    "incremental": false,
    "items": [
      {
        "sessionId": "app_a1b2c3",
        "source": "app",
        "title": "...",
        "model": "...",
        "archived": false,
        "turns": 6,
        "createdAtMs": 1796099000000,
        "updatedAtMs": 1796099300000,
        "recapSnapshot": "",
        "recapVersion": null,
        "recapStoryDate": "",
        "contentSha256": "sha256:...",
        "messages": [
          {
            "id": "m_01",
            "parentId": "",
            "role": "user",
            "text": "...",
            "time": "12:00",
            "tsMs": 1796099000000,
            "sourceDevice": "mac",
            "isOoc": false,
            "kind": "",
            "tombstone": false,
            "model": "",
            "requestId": "",
            "turnId": "m_01",
            "activeVariantId": "",
            "variants": [],
            "usage": null,
            "saveSummary": ""
          }
        ]
      }
    ]
  },
  "assets": []
}
```

### 3. 显式授权一次性中转 Key 导出（双步协议）

- **传输安全前置条件**：客户端仅允许在 `https://` 通道或 USB 本地环回通道（`http://127.0.0.1` / `localhost` / `[::1]`）发起 `prepare` 与 `claim`，严禁在局域网明文 `http://` 下申请导出令牌或领取明文密钥；两步响应均携带 `gatewayId` 供客户端核对未切网关。

1. **`POST /__app_api/sync/relay-export/prepare`**
   - 请求体：`{ "confirmExplicitExport": true, "profileIds": ["rp_..."] }`（`profileIds` 省略表示所有含有效 `apiKey` 且启用的配置；`confirmExplicitExport !== true` 返回 `400`；找不到可导出的配置返回 `404`）。
   - 行为：生成 24 字节加密随机 `exportToken`（仅驻留内存，保存 SHA-256 哈希，TTL = `60_000ms`，内存最多保留 4 枚待领令牌，过期自动清理；`shutdown()` 立即清空）。
   - 响应（`200`，不含明文 Key）：
     `{ "ok": true, "exportToken": "...", "expiresAtMs": 1796099416000, "ttlSec": 60, "confirmPhrase": "EXPORT_RELAY_KEYS_ONCE", "profiles": [ /* masked summaries */ ] }`
2. **`POST /__app_api/sync/relay-export/claim`**
   - 请求体：`{ "exportToken": "...", "confirmPhrase": "EXPORT_RELAY_KEYS_ONCE" }`
   - 校验：缺少/错误 `confirmPhrase` 或格式非法 → `400`；令牌不存在、已过期或已使用 → `410`（使用 SHA-256 + `crypto.timingSafeEqual` 校验，命中即先删除后返回，保证严格单次消费）。
   - 响应（`200`，`Cache-Control: no-store, no-cache, must-revalidate`、`Pragma: no-cache`）：
     `{ "ok": true, "oneTime": true, "exportedAtMs": ..., "credentials": [ { "id", "name", "protocol", "baseUrl", "apiKey", "defaultModel", "models", "reasoningEffort", "temperature", "maxTokens", "enabled" } ] }`

### 4. Stage 3 双向回传接口：`POST /__app_api/sync/push`

- **鉴权与请求体上限**：挂在 `isAuthenticated === true` 鉴权屏障后（未认证 `401`，`GET` 返回 `405`，非法 JSON 返回 `400`，超出回传请求体上限 `2 MiB` 返回 `413`），响应设 `Cache-Control: no-store` 且携带 `gatewayId` 供客户端核验网关身份。
- **请求体（`SyncPushRequest`）**：
```json
{
  "schemaVersion": 1,
  "bookId": "bk_0123456789abcdef",
  "sessions": [
    {
      "localSessionId": "local_0123456789ab",
      "title": "雨夜新章",
      "model": "relay:rp_1:gpt-4o",
      "archived": false,
      "createdAtMs": 1796099000000,
      "updatedAtMs": 1796099300000,
      "recapSnapshot": "前情摘要",
      "recapVersion": 12,
      "recapStoryDate": "周五 12.13 08:30",
      "headMsgId": "m_004",
      "nodes": [
        {
          "id": "m_001",
          "parentId": "",
          "orderIndex": 0,
          "role": "user",
          "text": "推开门",
          "time": "20:15",
          "tsMs": 1796099001000,
          "sourceDevice": "android",
          "isOoc": false,
          "kind": "",
          "tombstone": false,
          "model": "relay:rp_1:gpt-4o",
          "requestId": "req_01",
          "turnId": "turn_01",
          "usage": null,
          "saveSummary": ""
        }
      ]
    }
  ],
  "archive": {
    "commits": [
      {
        "saveId": "sv_...",
        "opId": "req_save_01",
        "baseRev": "sha256:...",
        "expectedNewRev": "sha256:...",
        "coversUpToMsgId": "m_002",
        "coveredTurnRefs": ["m_001", "m_002"],
        "coveredTurns": [
          { "id": "m_001", "role": "user", "text": "推开门" },
          { "id": "m_002", "role": "assistant", "text": "她抬起头。" }
        ],
        "rawEnvelope": "{...SaveProposalEnvelope v1 JSON...}",
        "createdAtMs": 1796099200000
      }
    ],
    "tipFiles": {
      "record.md": "...",
      "state.json": "..."
    }
  }
}
```
- **不可变会话合并、分批续推与双端并发分叉保护**：
  - `localSessionId` 须匹配 `^local_[0-9a-f]{12}$`（每次请求最多 32 个会话、单批每会话最多 500 个节点，客户端对超 500 节点会话按拓扑父前子后切片分批续推，单会话总节点上限 2048；客户端将 `sessions` 回传请求与 `archive` 回传请求物理拆分为独立请求互不阻断）；
  - Mac 端默认按 `remoteSessionId = "app_" + sha256(bookId + "\n" + localSessionId).slice(0, 12)` 确定性映射至 `AntigravityPhone/app-sessions.json`（`0600` 原子写，零小说目录污染），记录 `originLocalSessionId`；
  - 若目标 `app_<12位hex>` 已在 Mac 端发生在线改写或在线续写分歧（存在在线原地 Swipe/`edit_last` 变体，或在线末尾节点与手机 `headMsgId` 互不为无损前缀），严禁静默覆盖任一端消息或变体：Mac 保持原在线 `app_<12位hex>` 100% 原样不动，同时将手机分支确定性落为独立兄弟章节 `remoteSessionId = "app_f_" + sha256(bookId + "\n" + localSessionId + "\n" + headMsgId).slice(0, 10)`（标题附 `（手机分支）`），双端章节列表同时可见、零消息隐藏；
  - 按 `node.id` 幂等并集 `immutableNodes`：同 `id` 不可变正文/父指针一致则幂等跳过，篡改已有节点正文/角色/父指针则整单拒绝 `409 NODE_CONFLICT`；校验 `headMsgId` 存在且父链无环后，按与客户端一致的兄弟变体规则投影出线性 `messages`（含 `variants`、`activeVariantId`、`replyToRequestId`），使 Mac `/__app_api/theater` 与后续在线续写立即可用。
- **离线 `((存档))` 提交链、快进与分叉双留语义**：
  - 全程持与实时聊天共享的 `acquireProjectArchiveLock(legacyProjectId)` 串行锁：
  - `commits`（1..16 条）须满足连续父子链 `commits[i].baseRev === commits[i - 1].expectedNewRev`，`coveredTurnRefs` 允许 `1..500` 条（手机生成本地存档提案时对未归档剧情轮次取最近 `<= 200` 条），且 `coveredTurns.map(t => t.id)` 与 `coveredTurnRefs` 精确一致；若提供 `tipFiles`，其键集合须符合 `archetype` 且 `canonicalRev(tipFiles) === commits.at(-1).expectedNewRev`；
  - **幂等已同步（`ALREADY_SYNCED`）**：若当前磁盘 `diskRev === commits.at(-1).expectedNewRev` 或该 `expectedNewRev` 已存在于本书 `archiveHistory`，直接返回 `status: "ALREADY_SYNCED"`；
  - **原子快进（`FAST_FORWARD`）**：若在 `commits` 中命中 `commits[startIdx].baseRev === diskRev`（支持断点续传跳过已生效前缀），先在内存对后缀全部提交逐步执行 `save-core.applySaveProposal()` 预演并逐条核对 `applied.newRev === expectedNewRev` 及 `opId` 台账（同 `opId` 异哈希拒 `409 OP_ID_CONFLICT`，`save-core` 校验或 `newRev` 不匹配拒 `422` 且零写盘）；全部通过后逐条经 `archive-tx-store.commitArchiveProposal()` 仓外 WAL 原子落盘并广播 `archive_synced`；
  - **分叉保护（`DIVERGED`）**：若 `diskRev` 既不匹配任一 `commits[i].baseRev` 也未包含末条 `expectedNewRev`（说明 Mac 已在别处推进或人工手改文件），**严禁覆盖小说目录任何文件**！Mac 校验信封格式与 `tipFiles` 哈希后，将手机分叉快照原子保存在仓外 `STATE/archive-tx/<bookId>/forks/<forkId>.json`（`0600`，`forkId = "fk_" + sha256(bookId + "\n" + commits[0].baseRev + "\n" + commits.at(-1).expectedNewRev).slice(0, 16)`），并在 `200` 响应中返回 `status: "DIVERGED"` 及当前 Mac 头快照（`headRev`、`version`、`macFiles`、`forkId`）。
- **响应体（`200 SyncPushResponse`）**：
```json
{
  "ok": true,
  "schemaVersion": 1,
  "gatewayId": "gw_...",
  "bookId": "bk_0123456789abcdef",
  "legacyProjectId": "proj_1",
  "sessions": [
    {
      "localSessionId": "local_0123456789ab",
      "remoteSessionId": "app_a1b2c3d4e5f6",
      "headMsgId": "m_004",
      "nodeCount": 4
    }
  ],
  "archive": {
    "status": "FAST_FORWARD",
    "baseRev": "sha256:...",
    "phoneHeadRev": "sha256:...",
    "headRev": "sha256:...",
    "version": 13,
    "appliedCount": 1,
    "forkId": "",
    "macFiles": {}
  }
}
```
（当请求不含 `archive` 时，返回 `archive: null`。）

---

## 三、Android Room v4 表结构、双向对齐与分叉裁决

数据库 `OfflineDb` 由 `version = 3` 升级至 `version = 4`：
- `MIGRATION_2_3`：创建 6 张金库基础表（`vault_novels`、`vault_lore_entries`、`vault_sessions`、`vault_messages`、`vault_archive_snapshots`、`vault_assets`）；
- `MIGRATION_3_4`：为 `vault_archive_snapshots` 无损新增两列非空默认列：
  - `envelopeJson TEXT NOT NULL DEFAULT ''`（保存本机 `SaveProposalEnvelope` 原始 JSON 供回传 Mac `save-core` 复算）；
  - `coveredTurnsJson TEXT NOT NULL DEFAULT '[]'`（保存覆盖轮次的 `{ id, role, text }[]` 快照，防止会话归档/晋升后缺失原文引用）。

### 连回检测、一键回传对齐与安全分叉裁决闭环
1. **自动检测与汇总**：`VaultLocalSummary` 实时统计当前网关下待回传本机章节数（`pendingPushSessionCount`）、待回传本机存档提交数（`pendingPushSaveCount`）与分叉书目列表（`divergedBooks`）；连回 Mac 后自动刷新并在书架、剧场提示条与「Mac 工具页 · 本地小说金库」展示。
2. **先推后拉原子收敛**：执行「一键回传同步」时，先对非分叉待回传书目调用 `POST /__app_api/sync/push`：
   - 会话回传成功后写入已回传水位标记（`vault.push.session.<bookId>.<localSessionId>`）；随后拉取 `manifest` + `bundle` 将 `remoteSessionId`（`source = "app"`）落入 Room，当确认 `localSessionId` 无新增未回传节点时，在同一事务内干净退役 `localSessionId` 并将当前阅读指针平滑切至 `remoteSessionId`；
   - 存档 `FAST_FORWARD` / `ALREADY_SYNCED` 成功后，将本机对应提交头标记为已与 Mac 对齐，后续 Mac 继续推进时由于 `book.history` 包含该 `rev` 不会误判分叉。
3. **分叉安全裁决与另存导出（零静默覆盖）**：
   - 发生 `DIVERGED` 时，手机同时保留本机头快照（`isHead = true, sourceDevice = "android"`）与 Mac 当前头快照（`isHead = false, sourceDevice = "mac"`），并记录 `vault.fork.<bookId>`；
   - 提供两个非破坏性裁决动作：
     1. **导出手机分支存档（供另存/人工合并）**：将本机分叉档案（`剧情记录`、`关系状态`、`配角记忆` 及修订摘要）导出到 `Documents/指尖剧场/` 并支持系统分享；
     2. **保留手机分支快照并切回 Mac 头**：将手机分支快照永久转为历史归档（`isHead = false, sourceDevice = "android_fork"`，双端快照均不丢失），将当前头原子切换至 Mac 最新头并清理分叉告警。

持久化资产与加密密钥库：
- **Blob 存储**：`filesDir/vault/blobs/<sha256>`（严格 64 位小写十六进制文件名；流式 SHA-256 校验通过后原子 rename；上限 25 MiB；支持按引用集合安全 GC）。
- **加密密钥库**：原生 `AndroidKeyStore` 256-bit `AES/GCM/NoPadding`（`setRandomizedEncryptionRequired(true)`），每条中转 Key 使用独立随机 12 字节 IV 与 AAD（`"zhijian.vault.relay.v1:" + gatewayId + ":" + profileId + ":" + baseUrl`）加密写入 `filesDir/vault/relay_secrets.enc.json`（原子写 + 私有权限；已由 `backup_rules.xml` 与 `data_extraction_rules.xml` 全量排除云备份和换机传输）。
