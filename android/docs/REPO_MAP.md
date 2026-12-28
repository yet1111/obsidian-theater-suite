# 指尖剧场 Android 热点链地图（REPO_MAP）

> 定位入口后用 `rg -n <Sym> <Path>`（无 `rg` 改用 `grep -nF <Sym> <Path>` 或 `git grep -n <Sym>`）分段精读。**每行符号均声明于该行路径内**，不写行号；红线见 [AGENTS.md](../AGENTS.md)。
> 风味 `edition`：`author`（`com.ye.zhijiantheater`）｜`public`（`com.ye.zhijiantheater.reader`）；Room v10；`★` = 高危白名单。
> 前缀：`P/`=`app/src/main/java/com/ye/zhijiantheater/`，`T/`=`app/src/test/java/com/ye/zhijiantheater/`，`AT/`=`app/src/androidTest/java/com/ye/zhijiantheater/`。

## 1. 全局、风味与主题

| 入口符号 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| `MainActivity` | `P/MainActivity.kt` | 120Hz、路由、返回栈、伪装与护眼浮层 |
| `IntentLaunchLogic` | `P/IntentLaunchLogic.kt` | Intent 防重放与 120.5Hz 同分辨率高刷筛选 |
| `adjustResize` | `app/src/main/AndroidManifest.xml` | 软键盘视口收窄与 Activity 声明 |
| `AppEdition` | `P/data/workspace/AppEdition.kt` | 风味开关（`isPublicEdition`/`allowMacGateway`） |
| `WorkspaceRoutingLogic` | `P/data/workspace/Workspace.kt` | 本机/Mac 双工作区隔离与启动路由 |
| `TheaterModeCapabilities` | `P/data/workspace/TheaterModeCapabilities.kt` | 模式能力声明（替代散落工作区布尔判断） |
| `TheaterUiState` | `P/ui/TheaterUiState.kt` | 冻结根状态壳与五大切片入口 |
| `TheaterController` | `P/ui/TheaterControllerPorts.kt` | 冻结控制器端口集合（新能力拆独立窄接口） |
| `ScopedTheaterStateWriters` | `P/ui/TheaterStateWriters.kt` | Coordinator 受限状态写入口 |
| `SheetState`, `Async` | `P/ui/TheaterStateSlices.kt` | 五大领域切片、抽屉路由与保留旧值 `Async` |
| `TheaterViewModel` | `P/ui/TheaterViewModel.kt` | Coordinator 装配根（副作用见 `TheaterEffects.kt`） |
| `TheaterCoordinatorHost` | `P/ui/TheaterSessionHost.kt` | ★ 窄端口、`localMutex`、草稿与流槽控制 |
| `ZhijianTheaterTheme` | `P/ui/theme/TheaterTheme.kt` | 调色板/玻璃边线（色阶见 `TheaterAtmosphere.kt`） |
| `SolidTopBar`, `SolidBottomNavBar` | `P/ui/designsystem/glass/SolidBarPrimitives.kt` | 实底顶底栏/卡片原语 |
| `pressScale`, `glassCardSurface` | `P/ui/designsystem/glass/GlassModifiers.kt` | 按压缩放（须在背景前）与光学玻璃修饰符 |
| `twoFingerSwipeDownDisguise` | `P/ui/components/DisguiseGesture.kt` | 全屏与全弹窗双指下滑伪装手势 |

## 2. 阅读页（Reader）

| 入口符号 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| `TheaterScreen` | `P/ui/screens/TheaterScreen.kt` | 阅读主屏：底图、顶栏、点击区、insets、收键盘、撤销 |
| `ReaderBottomModeLogic` | `P/ui/screens/reader/ReaderBottomModeLogic.kt` | 单槽三态状态机、边缘避让区与 5s 撤销 |
| `ReaderBottomSlot`, `ReaderSettingsNav` | `P/ui/screens/reader/ReaderBottomSlot.kt` | 底部单槽、撤销条、只读胶囊与设置五键栏 |
| `ReaderDockContent` | `P/ui/screens/reader/ReaderDockContent.kt` | 三态槽内容桥接（序章/设置/执笔） |
| `ReaderSettingsSubpanel` | `P/ui/screens/reader/ReaderSettingsSubpanel.kt` | 设置展开面板（进度滑块见 `ReaderProgressRow.kt`） |
| `readerDossierGesture` | `P/ui/screens/reader/ReaderDossierGesture.kt` | 左缘右滑档案与系统返回手势排斥区 |
| `ReaderScrollController` | `P/ui/screens/reader/ReaderScrollController.kt` | 不抢滚跟随与视口补偿（副作用 `ReaderSessionEffects.kt`） |
| `ReaderTimelineList` | `P/ui/screens/reader/ReaderTimelineList.kt` | 阅读主 `LazyColumn`（投影 `ReaderTimelineModel.kt`） |
| `TheaterAction` | `P/ui/screens/reader/ReaderContracts.kt` | 阅读切片与密封动作契约 |
| `dispatchTheaterAction` | `P/ui/screens/reader/ReaderActionDispatcher.kt` | 阅读页全量动作分发入口 |
| `PrologueDockSection` | `P/ui/screens/reader/PrologueDockSection.kt` | 试读序章底部抉择与接棒续写栏 |
| `HeroineMessageBubble` | `P/ui/screens/reader/ReaderMessageBubbles.kt` | 女主气泡/变体脚栏（玩家见 `ReaderPlayerBubbles.kt`） |
| `StreamingHeroineBubble` | `P/ui/screens/reader/StreamingTurnBubble.kt` | 120Hz 隔离流式气泡（仅按 `live.active`） |
| `VariantSwipeableContainer` | `P/ui/screens/reader/VariantSwipeGesture.kt` | 末轮切变体/重写（撤销 `ReaderRewriteLogic.kt`） |
| `FloatingTheaterComposerDock` | `P/ui/components/FloatingComposerDock.kt` | 执笔输入坞壳与导演扩展面板 |
| `ComposerTextEditor` | `P/ui/components/composer/ComposerTextEditor.kt` | 中文 IME 零跳光标编辑器状态 |
| `ComposerCapsule` | `P/ui/components/composer/ComposerCapsuleWidgets.kt` | 执笔胶囊输入框与发送/停止按钮 |
| `FloatingTheaterTopBar` | `P/ui/components/TheaterTopBar.kt` | 顶浮栏（头像 `topbar/TopBarIdentity.kt`，搜索 `topbar/TopBarSearch.kt`） |
| `TheaterProseBlock` | `P/ui/components/ProseRenderer.kt` | 正文与流式排版真源（解析 `ProseParser.kt`，发言接力 `ProseSpeakerContinuityLogic.kt`） |
| `CinemaBackdropLayer` | `P/ui/components/BackdropLayer.kt` | 无模糊底图渐隐幕布与护眼层 |
| `BackdropVeilLogic` | `P/ui/components/BackdropVeilLogic.kt` | 底图垂直渐变罩透明度停靠曲线 |
| `DisplayImageQualityLogic` | `P/ui/components/DisplayImageQualityLogic.kt` | 底图 2K 解码目标像素尺寸计算 |
| `TheaterSheetsHost` | `P/ui/screens/TheaterSheetsHost.kt` | 全应用抽屉宿主（弹窗见 `ReaderDialogs.kt`） |

## 3. 书斋、珍藏与我的（Home）

| 入口符号 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| `BookshelfScreen` | `P/ui/screens/BookshelfScreen.kt` | 四格实体底栏、书斋列表、搜索与删书弹窗 |
| `HomeShelfLogic`, `HomeTab` | `P/ui/screens/home/HomeShelfLogic.kt` | Tab/子页路由、返回栈、置顶与排序逻辑 |
| `HomeState`, `HomeActions` | `P/ui/screens/home/HomeContracts.kt` | 首页四 Tab 与子页窄状态/动作契约 |
| `ContinueReadingCard`, `NovelBookGridCard` | `P/ui/screens/bookshelf/BookshelfCards.kt` | 续读卡、书格卡与分组书单（顶栏见 `BookshelfHeader.kt`） |
| `HomeTreasuryRepository` | `P/data/vault/HomeTreasuryRepository.kt` | 跨书珍藏聚合与删书级联（页 `ui/screens/home/HomeTreasureTab.kt`） |
| `HomeMyTab` | `P/ui/screens/home/HomeMyTab.kt` | 「我的」Tab（二级子页见 `HomeSubpages.kt`） |
| `StudyVaultController` | `P/ui/StudyVaultController.kt` | 角色卡/备份/珍藏/清缓存（序章 `LocalWorkspaceCoordinator.kt`） |

## 4. 引擎、直连与金库（Engine / Vault）

| 入口符号 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| `HomeEngineTab` | `P/ui/screens/home/HomeEngineTab.kt` | 「引擎」Tab（切模型 `ui/screens/sheets/ModelsSheet.kt`） |
| `ChannelCoordinator` | `P/ui/ChannelCoordinator.kt` | 模型/中转/CCS/测速（UI `ui/components/relay/RelayModelsTab.kt`） |
| `DirectRelayClient` | `P/data/relay/DirectRelayClient.kt` | 三协议直连（构造 `DirectRelayLogic.kt`，解析 `DirectRelayParser.kt`） |
| `DirectImageClient` | `P/data/relay/DirectImageClient.kt` | 本机直连三协议生图（`DirectImageLogic.kt` / `ScenePromptLogic.kt`） |
| `OfflineDb` | `P/data/local/OfflineDb.kt` | Room v10（金库 `VaultDao.kt`，图库 `VaultGalleryDao.kt`，偏好 `AppPreferences.kt`） |
| `VaultRelayCredentialStore` | `P/data/vault/VaultRelayCredentialStore.kt` | 加密中转密钥（生图密钥 `VaultImageRelayStore.kt`，图仓 `VaultBlobStore.kt`） |
| `LocalSceneGenerator` | `P/data/vault/LocalSceneGenerator.kt` | 本机单飞剧照生成、参考图锁脸与 LRU-60 落盘（控制器 `ui/LocalImageRelayController.kt`） |
| `StandaloneVaultEngine` | `P/data/vault/StandaloneVaultEngine.kt` | 离线续写引擎（世界书 `LocalLorebookEngine.kt`，存档 `data/savecore/SaveCore.kt`） |

## 5. 发送、流式与同步回执（Send / Sync）

| 入口符号 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| `SendOrchestrator` | `P/ui/SendOrchestrator.kt` | ★ 发送/重写/存档总编排、变体切换与回执清理 |
| `SendTurnTransaction` | `P/ui/SendTurnTransaction.kt` | ★ 单次 POST 事务与 `storeReceipt` 主写口 |
| `StreamingCoordinator` | `P/ui/StreamingCoordinator.kt` | ★ 120Hz 流式真源、覆盖回执清理、`matchesTask`、断线 `resume` |
| `ReceiptSyncCoordinator` | `P/ui/ReceiptSyncCoordinator.kt` | ★ 回执轮询、`updateExistingReceipt`、切回续接 |
| `StreamSlotLogic` | `P/ui/SendLifecycleLogic.kt` | ★ 流槽独占、新建章归属、模式回执隔离 |
| `SendReceiptStateMachine` | `P/ui/TheaterEngineLogic.kt` | ★ 回执跃迁机（`afterStatus`）、导演笔记、搜索 |
| `GatewayTransport` | `P/data/network/GatewayTransport.kt` | ★ USB/Wi-Fi 回退、鉴权快照、`gatewayId` 锁定 |
| `ChatStreamEvent`, `readSseFrames` | `P/data/network/GatewaySse.kt` | ★ SSE 帧读取（防 OOM）、聊天流与总线解析 |
| `GatewayClient` | `P/data/network/GatewayClient.kt` | 网关 API（`theater` 接在线回执，配对 `PairingCoordinator.kt`，发送路由 `ui/RoutingSendGateway.kt`） |
| `TheaterWireMapper` | `P/data/network/TheaterWireMapper.kt` | 在线 theater JSON → `MountReceipt`，story assistant/variant 投影，OOC/desktop 隔离 |
| `MountReceipt`, `visibleMountReceipt` | `P/data/model/MountReceiptModels.kt`, `P/data/model/ApiModels.kt` | 统一离线/在线契约，在线 bound 与 `@Transient` 缓存边界 |
| `MessageLongPressSheet` | `P/ui/screens/MessageLongPressSheet.kt` | 在线 channel、reason、导演笔记和 guards 的中文展示 |
| `TheaterRepository` | `P/data/TheaterRepository.kt` | 统一仓库（后端路由 `TheaterBackend.kt`，排空 `GatewayWorkScope.kt`，缓存 `TheaterCacheStore.kt`） |
| `VaultSyncEngine` | `P/data/vault/VaultSyncEngine.kt` | 先推后拉同步（水位 `VaultPushLogic.kt`，编排 `ui/VaultCoordinator.kt`） |

## 6. 门禁与标杆测试

| 入口符号 / 名称 | 相对路径 | 单行职责 |
| :--- | :--- | :--- |
| 发布与真机门禁 | `scripts/verify_release_gate.sh` | 双风味单测+4 变体 Lint+签名 R8+公开版审计（默认单 worker，开发审计走 `--unsigned-audit`） |
| `cmd_audit_release`, `cmd_archive_release` | `scripts/resolve_verified_apk.py` | 发布策略、逐风味签名、runId 与 APK/mapping 双摘要归档 |
| `parse_am_instrument_raw`, `installed_snapshot` | `scripts/instrument_gate_helper.py` | 插桩事件配对、设备原包与恢复身份核验 |
| `PublicEditionSecurityRatchetTest` | `T/PublicEditionSecurityRatchetTest.kt` | 580 行/150 行函数/禁 `!!`/假斜体/硬编码色/`data↛ui` 与 `ui↛json`/公开版棘轮 |
| `ReaderBottomModeLogicTest` | `T/ReaderBottomModeLogicTest.kt` | 单槽三态与色阶（发言接力 `ProseSpeakerContinuityTest.kt`，撤销 `ReaderStage3BehaviorTest.kt`） |
| `Phase5AtmosphereAndImageTest` | `T/Phase5AtmosphereAndImageTest.kt` | 高分屏 2K 解码与 3 套外观色盘对比度测试 |
| `Phase4SyncHardeningTest` | `T/Phase4SyncHardeningTest.kt` | 高危回执加固（发送 `Phase2SendOrchestratorTest.kt`，网关 `Phase45GatewayAndLifecycleTest.kt`） |
| `TheaterWireMapperTest` | `T/TheaterWireMapperTest.kt` | 在线解码、variant/top-level 投影、OOC/save/desktop 隔离与 transient 序列化 |
| `M1EngineLogicTest` | `T/M1EngineLogicTest.kt` | 流式 `SWIPE`/`EDIT_LAST`/`NORMAL` 覆盖时清理旧回执 |
| `StreamingArchiveEligibilityTest` | `T/StreamingArchiveEligibilityTest.kt` | 切变体清理旧回执（刷新前不显示）与流式存档门禁 |
| `Stage3BidirectionalSyncTest` | `T/Stage3BidirectionalSyncTest.kt` | 双向同步（直连 `DirectRelayClientTest.kt`，存档 `SaveCoreContractTest.kt`） |
| `ReaderScrollArbitrationUiTest` | `AT/ReaderScrollArbitrationUiTest.kt` | 真机阅读拖动分离与待跳滚动仲裁插桩测试 |
