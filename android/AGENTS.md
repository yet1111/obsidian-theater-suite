# 指尖剧场（ZhijianTheater Android）开发规范与防屎山硬门禁

> 适用范围为 `./android`，采用 Kotlin、Jetpack Compose、Material 3、Room 与 OkHttp SSE。
> `author` 包名为 `com.ye.zhijiantheater`，`public` 包名为 `com.ye.zhijiantheater.reader`。
> 热点入口地图：[docs/REPO_MAP.md](docs/REPO_MAP.md)（改码前先按地图定位入口符号，再 `rg -n` / `grep -nF` 分段精读，禁整文件盲读）。

## 一、六条防屎山硬门禁

1. **体积与行宽红线**：单文件硬上限 **580 行**、单个 `@Composable` / 业务函数硬上限 **150 行**（均由源码棘轮锁死）；**新增代码单行严禁超过 140 字符**（禁止为了凑行数压扁多语句或多参数；超长剧情文案放资产文件），超线必须按职责拆独立文件。
2. **参数红线**：`@Composable` 不超过 **8 个参数**（不含 `modifier` / 末尾 `content`），回调 lambda 不超过 **3 个参数**；超限强制改为领域 `State` 切片 + `sealed interface Action` 或 `Draft` 数据类；禁止向子 Sheet 透传完整 `(state: TheaterUiState, vm: TheaterController)`。
   - **冻结 God 接口与反向依赖**：不再向 `TheaterController` 堆新方法或新增 `by host` 委托，新领域操作拆独立窄接口/子控制器，Coordinator 状态写入口统一走 `ScopedTheaterStateWriters`；仓库多工作区分发统一走 `TheaterBackend` + `TheaterModeCapabilities`（禁止在业务层散落 `isLocalWorkspace` 分支）；新 DAO 只写纯 SQL 与事务边界，严禁 `data/local` 反向 import `data/vault` 等业务层；新状态机一律用 `enum`/`sealed interface` 替代裸字符串；新测试只写纯 Kotlin Fake 测行为（禁引 Mockito、禁钉源码正则）。
3. **冻结大状态对象**：禁止继续向扁平 `TheaterUiState` 堆新字段（状态一律归入 `ConnectionState` / `RelayState` / `SessionState` / `ReaderState` / `DirectorState` 五大切片）；异步加载统一用带 `previous` 缓存保留的 `Async<T>`；禁止用字符串充当枚举或用魔法整数当 Tab ID（使用 `SheetState`、`ModelsTab`、`TreasuryTab` 等类型安全定义）。
4. **高频状态物理隔离**：任何变化频率 ≥ 10Hz 的数据（流式吐字、输入草稿、滚动偏移）严禁放进全局 `TheaterUiState`，只能在叶子组件收集（流式唯一真源为 `StreamingCoordinator.liveState`，低频活动态同步投影至 `SessionState.activeStream`；输入草稿独立走 `composerTextFlow` + 单调版本号 `composerSyncFlow`）。
5. **设计原语单一真源**：
   - 禁止在业务文件里复制新的玻璃壳、胶囊按钮、徽章、按压缩放、区块标题或 Markdown 解析器，必须复用 `ui/designsystem/glass/`（`GlassModifiers`、`GlassPill`、`GlassSectionHeader`、`AsyncContent`、`GlassSheetScaffold`）与 `ui/components/ProseRenderer.kt` / `MarkdownBlockRenderer.kt`；
   - UI 层禁止手拼 `/__app_api/image?project=` URL（统一走 `TheaterImagePaths`）或硬编码模型名（统一走 `ModelDefaults`）；
   - 守住视觉与交互铁律：底图原图无高斯模糊（按 `DisplayImageQualityLogic` 最高适配 2K 解码上限）、暗黑光学玻璃顶边高光、`Modifier.pressScale` 必须位于玻璃/背景修饰符之前、绝不用中文假斜体（`FontStyle.Normal`）、申请同分辨率最高 120Hz 刷新率、微信同款视口收窄跟进 + 像素级 `scrollBy` 不抢滚 + 发送自动收键盘 + 中文 IME 零跳光标 + 开新局不丢未发草稿。
6. **禁止补丁叠补丁**：
   - 严禁用 `M2`、`v2`、`Extension` 等里程碑词命名文件或公开组件；
   - 修 Bug 禁止靠新增布尔 Flag 绕路；同一函数第 3 次打补丁必须先提取重构；
   - 跨领域一次性 UI 副作用统一走单向 `SharedFlow<TheaterEffect>`，严禁在编排器直接写 `reader` 切片；
   - 纯业务逻辑必须拆入独立 `*Logic.kt` 并配纯 JVM 单元测试。

## 二、安全、高危审查与验证分层纪律

- 严禁在源码、日志打印 `access-key` 或中转 API Key；严禁向任何用户 RP 小说工作区写入 App 运行态文件。
- 手机静默安装只执行 `adb install -r -g`，严禁擅自 `am start` 抢占用户前台。
- **高危路径白名单（触及必写先红单测并走跨核交叉审）**：`StreamingCoordinator.kt`、`SendOrchestrator.kt`、`SendTurnTransaction.kt`、`ReceiptSyncCoordinator.kt`、`TheaterSessionHost.kt`、`SendLifecycleLogic.kt`、`GatewayTransport.kt`、`GatewaySse.kt`、`TheaterEngineLogic.kt`。
- **同步与状态机长期护栏（Phase 4 沉淀，后续开发严守）**：
  1. 流式缓冲匹配统一走 `StreamingCoordinator` 内部 `matchesTask(projectId, sessionId, taskId)`（空 `taskId` 绝不通配）；新 UI 只能用 `live.active` 判定可见性，严禁按 `text.isNotEmpty()` 渲染；`preserveBuffer = !terminal` 约束的是**终态 reset**（续接期 `reserve`/`prepare` 有意传 `true` 并交由 `matchesTask` 门禁）；
  2. `storeReceipt`（upsert）仅限持槽的回合 owner（`SendTurnTransaction.kt` / `SendOrchestrator.kt`）调用。
     跨网核验与恢复通过 `updateExistingReceipt` 更新已有记录。确认终态后走 `ReceiptSyncCoordinator.removeReceipt → repo.savePendingReceipts`。
     `localMutex` 不可重入，严禁在 `localWrite {}` 内再调回执写方法。
  3. 服务端如新增 `request-status` 状态枚举，必须同步更新 `SendReceiptStateMachine.afterStatus` 并明确出口（区分 `unknown` 12 次降级与未识别原串撞 36 次上限暂停）。
- **验证分层（8 GB Mac 提速防抖；一律在当前 checkout/worktree 内执行相对 `./gradlew`，禁硬编码 `-p` 主树路径）**：
  - 迭代中间阶段：仅跑受影响风味定向测试与单风味 Debug 包（保留 daemon，`--max-workers=1`）；
  - 交付封板前：必须跑 `GRADLE_MAX_WORKERS=1 bash scripts/verify_release_gate.sh` 全绿（双风味单测 + 4 变体 Lint + 双签名 Release R8 + 公开版审计）。

```bash
# 1. 迭代期定向快测（当前 checkout/worktree，保留 daemon，加 --rerun 防 UP-TO-DATE 跳过）
./gradlew :app:testAuthorDebugUnitTest --rerun \
  --tests "com.ye.zhijiantheater.<TargetTestClass>" --max-workers=1

# 2. 高分屏真机日常 Debug 编包（单风味，避免双风味并发抖动）
./gradlew :app:assembleAuthorDebug --max-workers=1

# 3. 交付封板全量门禁（8 GB Mac 固定单 worker 串行分阶段）
GRADLE_MAX_WORKERS=1 bash scripts/verify_release_gate.sh
```
