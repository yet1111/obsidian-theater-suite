# 指尖剧场（ZhijianTheater macOS）纯原生开发规范与防屎山硬门禁

> 适用范围：`./macos`（Bundle ID `com.ye.zhijiantheater.macos`，纯原生 Swift 6 + SwiftUI + AppKit，零 WebView、零外部第三方包，直连本机 `AntigravityPhone` 网关 `http://127.0.0.1:8788/__app_api/*`）。

## 一、六条防屎山硬门禁（由 `ArchitectureRatchetTests` 机械锁死）

1. **纯原生红线（零 WebView）**：全仓严禁 `import WebKit` 或使用 `WKWebView`，严禁退化为网页套壳。
2. **体积与分层红线**：单文件上限 **550 行**（新增目标 ≤ 480 行），单个 View `body` 或业务函数上限 **150 行**；`ZhijianCore` 纯库严禁反向导入 `SwiftUI` 或 `AppKit`。
3. **视觉与排版铁律**：
   - 5 套黑曜暗夜氛围严格同步 Android `TheaterAtmosphere.kt` 色板，禁止在业务视图里散落硬编码色值（统一走 `TheaterAtmospherePalette`）；
   - **严禁中文假斜体**（全仓源码禁止使用 `.italic()` 修饰中文正文/旁白）；
   - **2K 原图底图严禁高斯模糊**（禁止对底图使用 `.blur(...)`，仅通过光学暗角梯度保障前景对比度）。
4. **安全与零污染红线**：
   - 严禁在源码、日志或错误提示中打印/落盘 `access-key` 或中转 API Key；密钥仅从 `~/Library/Application Support/AntigravityPhone/access-key` 按需读入内存；
   - 严禁向任何用户 RP 小说工作区直接写文件（所有读写、存档与分叉合并统一经网关 `/__app_api/*` 走 WAL 与跨进程锁）。
5. **并发与状态机不变量**：
   - 切换小说/章节递增 `viewEpoch`，所有在途请求返回时若 `epoch != viewEpoch` 必须静默丢弃，严禁跨章串写；
   - SSE 流式帧仅接受严格递增 `seq`，一旦进入 `done` / `cancelled` / `error` 终态不可翻转；
   - 分叉合并与存档提交携带幂等 `opId`，遇 `409 EXTERNAL_CONFLICT` 自动重拉基线且不清空用户手动编辑缓冲。
6. **禁止补丁叠补丁与强解包**：
   - 严禁滥用强制解包 `!` / `try!`（测试夹具除外）；纯逻辑（SSE 帧解析、行级 Diff、正文分词、草稿与流式状态机、合并校验）一律沉淀在 `ZhijianCore` 并配 Swift Testing 单测。

## 二、高危白名单与验收命令

- **高危白名单（改动必配先红单测并走跨核交叉审查）**：`SseFrameParser.swift`、`TheaterStateLogic.swift`、`GatewayClient.swift`、`TheaterStore.swift`、`LineDiffLogic.swift`、`MergeValidationLogic.swift`。

```bash
# 1. 迭代期跑全量核心单测 + 架构棘轮
bash ./scripts/run_tests.sh

# 2. 交付构建 Release .app 并在本机签名（追加 --install 复制到 /Applications/指尖剧场.app）
bash ./scripts/build_app.sh --install
```
