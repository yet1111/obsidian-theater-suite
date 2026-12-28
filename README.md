# 指尖剧场全套源码（ZhijianTheater Suite）

> **深度脱敏空白壳套件**：本仓库包含「指尖剧场」**Android 双风味全量源码（个人联机版 `author` + 纯离线公开版 `public`）**、**macOS 纯原生客户端（Swift 6 + SwiftUI + AppKit）**，以及配套 **Mac 网关与 `/desktop` 黑曜网页工作台（Node.js）**。
>
> 仓库已彻底剔除所有个人小说/角色数据、运行态记录、API 密钥、签名证书及私有局域网 CA 证书，仅保留干净可运行的源码与全量自动化测试。

---

## 目录结构

| 目录 | 模块 | 核心技术与职责 |
| :--- | :--- | :--- |
| [`android/`](android/) | **Android 双风味客户端** | Kotlin + Jetpack Compose + Material 3 + Haze + Room 离线金库 + OkHttp SSE + R8。`author` 风味支持连接本机/局域网 Mac 网关（USB ADB 转发、Wi-Fi HTTPS、mDNS 发现、双向同步、分叉合并、官方/中转双引擎）与离线金库；`public` 风味为纯离线 BYOK 空白壳阅读器（与公开版 `obsidian-theater` 同源）。已包含 BytePlus/Volcengine ModelArk（Seedream 4.0/4.5/5.0）与 OpenAI/Gemini 剧照锁脸适配。 |
| [`macos/`](macos/) | **macOS 纯原生客户端** | Swift 6 + SwiftUI + AppKit（`NSTableView` 120Hz 原生渲染、零 WebView、零外部第三方包），`ZhijianCore` 纯逻辑层 + Swift Testing 架构棘轮，直连本机网关 `http://127.0.0.1:8788/__app_api/*`。 |
| [`gateway/`](gateway/) | **Mac 网关与 `/desktop` 工作台** | 纯 Node.js（零重型构建链）提供 `/__app_api/*`、`/desktop` 黑曜三栏工作台、回家分叉审阅合并台、分层存档 WAL 与跨进程锁、`rp-core/` 剧照与世界书内核、以及第三方中转/官方双引擎流式编排。 |

---

## 快速开始

### 1. 启动 Mac 网关（`gateway/`）

- 环境要求：Node.js 20+（推荐 Node 22+，需内置 `node:sqlite` 支持 CC-Switch 桥接测试）。
- 首次启动会自动在状态目录（默认 `~/Library/Application Support/AntigravityPhone`，可通过 `AGY_STATE_DIR` 自定义）生成随机 `access-key` 与自签名局域网 HTTPS 证书（`certs/`）：

```bash
cd gateway
# 运行全量单测
node --test test-*.cjs

# 启动网关（默认监听 USB 回环 8788 与局域网 HTTPS 8789）
node antigravity-lan-proxy.cjs

# 打开本机 /desktop 黑曜工作台（签发 45s 单次即焚启动令牌）
node open-desktop.cjs --open
```

### 2. 编译与运行 macOS 原生客户端（`macos/`）

- 环境要求：macOS 14+、Swift 6（Xcode 或 Command Line Tools）。
- 运行时默认从 `~/Library/Application Support/AntigravityPhone/access-key` 读取本机网关凭据：

```bash
cd macos
# 运行全量 Swift Testing 单元测试与架构棘轮
bash scripts/run_tests.sh

# 构建 Release .app（追加 --install 安装到 /Applications/指尖剧场.app）
bash scripts/build_app.sh
```

### 3. 编译 Android 个人版 / 公开版（`android/`）

- 环境要求：JDK 17、Android SDK API 35（`compileSdk = 35`，`minSdk = 29`）。
- 复制 `android/local.properties.example` 为 `android/local.properties` 并填写 `sdk.dir`（签名 Release 另通过环境变量或 `local.properties` 提供你自己的 keystore，切勿提交到 Git）。

```bash
cd android
# 个人联机版（author）单元测试与 Debug 构建
./gradlew :app:testAuthorDebugUnitTest :app:assembleAuthorDebug

# 纯离线公开版（public）单元测试与 Debug 构建
./gradlew :app:testPublicDebugUnitTest :app:assemblePublicDebug
```

#### Android 个人版连接 Mac 网关说明
- **USB 有线直连（免证书，推荐）**：运行 `adb reverse tcp:8788 tcp:8788`，在 App 内填写网关 `access-key` 即可直连 `http://127.0.0.1:8788`。
- **Wi-Fi 局域网 HTTPS**：`author` 风味默认信任系统根证书与用户安装证书（`<certificates src="user" />`）。可将 Mac 网关首次启动生成的自签名根证书导入 Android「系统设置 → 安全 → 安装证书」，或放入 `android/app/src/author/res/raw/gateway_ca.crt` 并在 `network_security_config.xml` 中启用 `@raw/gateway_ca` 后自行重新编译。

---

## 隐私与安全说明

- 本仓库不包含任何真实 API Key、访问令牌、CA 私钥/证书、签名 keystore、个人书目、对话历史或存档文件。
- `.gitignore` 已屏蔽所有运行态目录与密钥文件；二次开发或部署时请勿提交 `local.properties`、`*.jks`、`gateway/access-key`、`gateway/certs/`、`gateway/relay-profiles.json`、`gateway/rp-data/` 等敏感文件。

## License

本项目以 [GNU General Public License v3.0](LICENSE) 开源。
