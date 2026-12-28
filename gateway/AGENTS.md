# AntigravityPhone Mac 网关开发规范与防屎山硬门禁

> 适用范围：`~/Library/Application Support/AntigravityPhone`（为纯原生 Android App「指尖剧场」与 `/desktop` 黑曜工作台提供 `/__app_api/*` 接口、官方 `agy` / 第三方中转双引擎流式编排，以及内置 `rp-core/` + `rp-data/` 剧照/世界书/偏好内核）。

## 一、六条防屎山硬门禁

1. **体积红线**：`routes/`、`services/`、`storage/`、`gateway/` 下**单文件上限 500 行**，单个业务函数上限 **150 行**；超线目录加新功能必须先拆再加，严禁把逻辑塞回 `app-api.cjs`（纯装配壳）或 `antigravity-lan-proxy.cjs`（纯鉴权/TLS/转发/生命周期壳）。
2. **契约与参数红线**：禁止破坏既有 `/__app_api/*` 路由方法、状态码（如 `413` 体过大 / `400` 非法 JSON / `401` 鉴权失败）与 SSE 帧序；新增或调整接口必须同步更新 `test-app-api-contract.cjs` 黄金契约测试。
3. **存储与并发隔离**：
   - 所有 JSON 状态落盘必须走 `storage/` 原子写（`crypto.randomBytes` 随机 `.tmp` + `flag: 'wx'` + 失败清理残余）；
   - 磁盘存档写入（`((存档))`）必须走 `storage/project-archive-lock.cjs` 按 `projectId` 串行化，排队中止必须及时触发 `cancelArchiveWait`；
   - 落盘失败必须进入 `error` 终态，**严禁静默吞错后仍发 `done`**。
4. **流式与背压安全**：
   - SSE 订阅连接（`/__app_api/events` 与聊天流）必须有最大连接上限与 `res.write()` 背压淘汰；
   - 上游中转 SSE 必须限制单条事件最大字节数与最大行数，防恶意无换行帧 OOM；
   - 子进程超时或服务关机必须执行 `SIGTERM → 3s → SIGKILL` 回收，防孤儿进程。
5. **单一真源与旧包袱隔离**：
   - 世界书读取、剧照 `rp-core/image_engine.mjs` 加载、桌面会话保护校验全仓仅保留一套共享服务实现，禁止复制分叉，严禁重新引入外部 `rp-companion` 目录或 Sidecar HTTP 双跳；
   - `legacy/` 旧 PWA 默认保持关闭（仅设 `AGY_ENABLE_LEGACY_PWA=1` 启用），`/__lan_kit/sw.js` 保持安全自注销脚本，禁止遗留 `.bak` 文件在运行目录。
6. **禁止补丁叠补丁与安全红线**：
   - 严禁用 `M2`、`v2`、`Extension` 等里程碑词命名新文件；同一函数第 3 次打补丁必须先提取重构；纯业务逻辑必须拆出并配 `node --test` 单测；
   - **绝不泄露密钥与污染小说目录**：严禁在源码、日志打印 `access-key` 或中转 API Key；严禁向任何用户 RP 小说工作区写入网关运行态文件；
   - **无头权限最小化**：无头 `agy` 存档调用放行仅限会话级 `--settings` 的 `write_file(<canonicalProjectDir>/*)`，继续封禁 `run_command`。

## 二、高危审查与分层验收命令

- **高危路径白名单（触及必配先红单测并走跨核交叉审）**：`storage/*`、`stream-jobs.cjs`、`gateway/network-auth.cjs`、`services/chat-turn-persistence.cjs`、`routes/chat-routes.cjs`。
- **同步与跨进程锁长期护栏（Phase 4 沉淀，后续开发严守）**：
  1. `stream-jobs.cjs` 终态单写者不可翻转：`appendEvent` 对已存在 `terminalEvent` 的任务直接拒绝写回；
  2. `.sessions.lock` 由网关 `gateway/trusted-sessions.cjs` 与内置 `rp-core/theater_store.mjs` 共用 `owner_<pid>_<hex>` 目录锁协议（落于 `rp-data/`，陈旧阈值 10s、写 token 遇 `ENOENT` 重试、锁内回调必须纯同步且禁止 `await`）；新增外部写者前须先抽共享模块并补跨进程联测；
  3. 存档变化判定 `hasArchiveChanged` 严禁依赖 `mtimeMs`，仅认 `stateVersion` 严格递增、新增目标文件或 `hash`/`size` 变化。
- **验证分层**：迭代期只跑受影响单测文件，交付前跑全量单测并重启服务验活 `/__app_api/ping`。

```bash
# 1. 迭代期定向单测
node --test \
  "~/Library/Application Support/AntigravityPhone/test-phase1-modules.cjs"

# 2. 交付前全量验收并重启网关
node --test \
  "~/Library/Application Support/AntigravityPhone"/test-*.cjs && \
launchctl kickstart -k gui/$(id -u)/local.antigravity.phone
```
