# AntigravityPhone Mac 网关工程地图（REPO_MAP）

> 仅记录代码入口与硬命令，不写小说正文、存档内容或凭据；六条防屎山红线与高危路径见 [AGENTS.md](../AGENTS.md)。

## 1. 顶层壳与外部入口

| 入口 | 职责 |
| :--- | :--- |
| `antigravity-lan-proxy.cjs` | 鉴权、TLS/热重签（`gateway/tls-cert-manager.cjs`）、局域网代理与优雅停机壳 |
| `app-api.cjs` | `/__app_api/*` 薄装配壳（串联 `routes/`、`services/`、`storage/`） |
| `relay-engine.cjs` | 第三方中转三协议（OpenAI / Gemini / Anthropic）流式引擎与提示词拼装 |
| `stream-jobs.cjs` | ★ 断线续传任务槽与终态单写者事件流 |
| `open-desktop.cjs` | `/desktop` 黑曜工作台 45s 单次即焚启动链接签发 |
| `ccs-bridge.cjs` | CC-Switch 只读配置桥接（零明文密钥泄露） |

## 2. 核心目录模块

| 目录 | 关键文件与职责 |
| :--- | :--- |
| `gateway/` | `config.cjs`、`network-auth.cjs`（★ 鉴权/配对）、`desktop-auth.cjs`（`/desktop` 会话与 CSRF）、`trusted-sessions.cjs`（★ `.sessions.lock`）、`tls-cert-manager.cjs`、`mac-host-tools.cjs` |
| `routes/` | `chat-routes.cjs`（★ 聊天/重摇/变体选择）、`theater-routes.cjs`、`session-routes.cjs`、`director-scene-routes.cjs`（剧照流）、`sync-routes.cjs`、`fork-routes.cjs`、`desktop-routes.cjs`、`desktop-novel-routes.cjs`、`lore-routes.cjs`、`relay-routes.cjs`、`bootstrap-routes.cjs`、`tools-routes.cjs` |
| `services/`（聊天与回执） | `chat-turn-prepare.cjs`、`chat-turn-service.cjs`、`chat-turn-helpers.cjs`（OOC/v0 回顾守卫）、`chat-turn-persistence.cjs`（★ assistant/user/variants 落盘）、`chat-relay-runner.cjs`、`chat-official-runner.cjs` / `prompt` / `events` / `archive`、`agy-hot-process-pool.cjs`、`chat-mount-receipt.cjs`（A1 双通道安全挂载回执）、`theater-view-service.cjs`（仅投影 active app story 回执） |
| `services/`（同步/存档/桌面） | `sync-service.cjs`、`sync-push.cjs`、`sync-files.cjs`、`save-core.cjs`、`archive-scenes.cjs`（近场合并与整场轮转）、`archive-duplicate-guard.cjs`（热舱/近场/冻结卷防抄重）、`archive-resume.cjs`、`chronicle-recall.cjs`（冻结卷只读历史召回）、`desktop-archive-service.cjs`、`fork-merge-service.cjs`、`desktop-novel-service.cjs`、`worldbook-service.cjs`、`lore-rules.cjs`、`scene-bridge.cjs` / `scene-response.cjs`、`card-import-service.cjs` |
| `storage/` | ★ `app-sessions-store.cjs`（会话/变体/公开投影）、`archive-tx-store.cjs`（WAL 分叉事务）、`archive-files.cjs`（布局与 `128 KiB` 软翻卷校验）、`archive-vault.cjs`、`archive-snapshots.cjs`、`archive-lineage.cjs`、`archive-volumes.cjs`（父快照冻结链与自动翻卷）、`project-archive-lock.cjs`、`cross-process-lock.cjs`、`book-registry.cjs`、`safe-fs.cjs` |
| `scripts/` | `seal-archive.cjs`（桌面分舱 `verify/preserve-baseline/seal/restore/recover`）、`recall-chronicle.cjs`（只读冻结编年史查卷 CLI） |
| `rp-core/` | 内置 ESM 内核：`image_engine.mjs`、`scene_cast.mjs`、`scene_director.mjs`、`scene_transfer.mjs`、`suggest_engine.mjs`、`rp_loader.mjs`、`theater_store.mjs` |
| `desktop/` | `/desktop` 黑曜三栏工作台与回家分叉合并台（`index.html`、`assets/`） |

## 3. 常用验收命令

```bash
# 定向单测（A1 在线回执、OOC 与同步防泄漏）
node --test \
  "~/Library/Application Support/AntigravityPhone"/{test-chat-mount-receipt,test-chat-ooc-persistence,test-phase4-sync-hardening,test-app-api-contract,test-sync-api}.cjs

# 交付前全量验收 + 重启验活
node --test "~/Library/Application Support/AntigravityPhone"/test-*.cjs && \
launchctl kickstart -k gui/$(id -u)/local.antigravity.phone && \
curl --noproxy '*' -sf --max-time 4 http://127.0.0.1:8788/__app_api/ping
```
