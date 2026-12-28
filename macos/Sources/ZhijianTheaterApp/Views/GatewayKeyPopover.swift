import AppKit
import SwiftUI
import ZhijianCore

/// 顶栏钥匙弹窗：连接状态、本机 / 局域网地址、脱敏密钥卡（按需显形）、一键复制、访达定位与重连。
struct GatewayKeyPopover: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @State private var revealed = ""
    @State private var reading = false
    @State private var copied = false
    @State private var copyTick = 0
    @State private var notice = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            VStack(alignment: .leading, spacing: 7) {
                ObsidianKeyValueRow(title: "本机", value: "http://127.0.0.1:\(store.httpPort)",
                                    titleWidth: 44, palette: palette)
                if !store.lanIp.isEmpty {
                    ObsidianKeyValueRow(title: "局域网", value: "https://\(store.lanIp):\(store.httpsPort)",
                                        titleWidth: 44, palette: palette)
                }
            }
            keyCard
            ObsidianPillButton(title: copied ? "已复制 ✓" : "一键复制密钥",
                               systemImage: copied ? "checkmark.circle.fill" : "doc.on.doc", style: .primary,
                               isDisabled: reading, palette: palette, action: copyKey)
                .frame(maxWidth: .infinity)
            if !notice.isEmpty {
                Text(notice).font(.system(size: 11.5)).foregroundStyle(Color(rgb: palette.danger))
            }
            ObsidianHairline(palette: palette)
            HStack(spacing: 8) {
                ObsidianPillButton(title: "在访达中显示", systemImage: "folder", compact: true, palette: palette) {
                    revealKeyFileInFinder(store)
                }
                Spacer()
                ObsidianPillButton(title: "重连", systemImage: "arrow.clockwise", compact: true,
                                   isDisabled: store.connectionState == .connecting, palette: palette) {
                    Task { await store.connect() }
                }
            }
        }
        .padding(18)
        .frame(width: 340)
        .background(Color(rgb: palette.surfaceStrong, opacity: 0.96))
        .animation(ObsidianMotion.soft, value: copied)
        .animation(ObsidianMotion.soft, value: revealed.isEmpty)
        .onDisappear {
            revealed = ""
            copied = false
            copyTick += 1
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle().fill(Color(rgb: statusTint)).frame(width: 7, height: 7)
            Text("本机网关").font(.system(size: 14, weight: .semibold, design: .serif))
                .foregroundStyle(Color(rgb: palette.ink))
            Spacer()
            if !store.gatewayId.isEmpty {
                Text(store.gatewayId).font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Color(rgb: palette.muted)).lineLimit(1).truncationMode(.middle)
                    .frame(maxWidth: 150, alignment: .trailing).textSelection(.enabled)
            }
        }
    }

    private var statusTint: RGBColor {
        switch store.connectionState {
        case .connected: palette.success
        case .connecting: palette.accent
        case .offline, .authError: palette.danger
        }
    }

    private var keyCard: some View {
        ObsidianGlassCard(palette: palette, cornerRadius: 12, strong: true, highlightEdge: .leading,
                          edgeTint: palette.accent, padding: 12) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 5) {
                    ObsidianSectionLabel(title: "访问密钥", systemImage: "key.horizontal", palette: palette)
                    Text(revealed.isEmpty ? "•••••••• •••••••• ••••••••" : revealed)
                        .font(.system(size: 12.5, design: .monospaced))
                        .foregroundStyle(Color(rgb: revealed.isEmpty ? palette.muted : palette.ink))
                        .lineLimit(2).truncationMode(.middle).textSelection(.enabled)
                }
                Spacer(minLength: 4)
                if reading {
                    ProgressView().controlSize(.small)
                } else {
                    ObsidianIconButton(systemImage: revealed.isEmpty ? "eye" : "eye.slash",
                                       help: revealed.isEmpty ? "临时显示明文" : "隐藏", isOn: !revealed.isEmpty,
                                       palette: palette, action: toggleReveal)
                }
            }
        }
    }

    private func toggleReveal() {
        guard revealed.isEmpty else {
            revealed = ""
            return
        }
        Task {
            guard let value = await readKey() else { return }
            revealed = value
        }
    }

    private func copyKey() {
        Task {
            guard let value = await readKey() else { return }
            let board = NSPasteboard.general
            board.clearContents()
            board.setString(value, forType: .string)
            copyTick += 1
            let tick = copyTick
            copied = true
            try? await Task.sleep(for: .seconds(2))
            if tick == copyTick { copied = false }
        }
    }

    /// 仅在用户主动点击时读取；失败只给出本地化提示，不回显任何底层错误内容。
    private func readKey() async -> String? {
        reading = true
        notice = ""
        defer { reading = false }
        do {
            let value = try await store.readAccessKeyForUserAction()
            guard !value.isEmpty else {
                notice = "本机密钥文件为空"
                return nil
            }
            return value
        } catch {
            notice = "无法读取本机密钥文件"
            return nil
        }
    }
}

/// 在访达中选中本机密钥文件（不读取文件内容）。
@MainActor func revealKeyFileInFinder(_ store: TheaterStore) {
    NSWorkspace.shared.activateFileViewerSelecting([store.accessKeyFileURL])
}

// MARK: - 启动 / 离线引导浮层

/// `.connecting` 时只显示干净的加载卡；`.offline` / `.authError` 才展示重试、访达定位与折叠式手动密钥。
struct ConnectionGateOverlay: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @State private var manualKey = ""
    @State private var showManual = false

    var body: some View {
        ZStack {
            Color(rgb: palette.bgBottom, opacity: 0.58).ignoresSafeArea()
            if store.connectionState == .connecting {
                ObsidianGlassCard(palette: palette, cornerRadius: 20, strong: true, padding: 24) {
                    HStack(spacing: 14) {
                        ProgressView().controlSize(.small)
                        VStack(alignment: .leading, spacing: 4) {
                            Text("正在连接本机网关…").font(.system(size: 15, weight: .semibold, design: .serif))
                                .foregroundStyle(Color(rgb: palette.ink))
                            Text("http://127.0.0.1:\(store.httpPort)").font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(Color(rgb: palette.muted))
                        }
                    }
                    .frame(width: 280, alignment: .leading)
                }
                .transition(.opacity.combined(with: .scale(scale: 0.97)))
            } else {
                failureCard.transition(.opacity.combined(with: .scale(scale: 0.97)))
            }
        }
        .animation(ObsidianMotion.soft, value: store.connectionState)
        .animation(ObsidianMotion.soft, value: showManual)
    }

    private var failureCard: some View {
        let authError = store.connectionState == .authError
        return ObsidianGlassCard(palette: palette, cornerRadius: 22, strong: true, padding: 26) {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 10) {
                    Image(systemName: authError ? "key.horizontal.fill" : "antenna.radiowaves.left.and.right")
                        .font(.system(size: 18, weight: .medium))
                        .foregroundStyle(Color(rgb: authError ? palette.danger : palette.accent))
                    Text(authError ? "密钥校验未通过" : "本机网关未连接")
                        .font(.system(size: 17, weight: .semibold, design: .serif))
                        .foregroundStyle(Color(rgb: palette.ink))
                }
                Text(authError ? "本机密钥已失效或不匹配。可重新读取本机密钥，或展开下方粘贴手机端显示的密钥。"
                               : "确认网关已在本机运行后重试；重试会自动读取本机密钥文件。")
                    .font(.system(size: 13)).foregroundStyle(Color(rgb: palette.secondary))
                    .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    ObsidianPillButton(title: "一键重试", systemImage: "arrow.clockwise", style: .primary,
                                       palette: palette) { Task { await store.connect() } }
                    ObsidianPillButton(title: "在访达中显示密钥文件", systemImage: "folder", palette: palette) {
                        revealKeyFileInFinder(store)
                    }
                }
                manualSection
            }
            .frame(width: 400)
        }
    }

    private var manualSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { showManual.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(showManual ? 90 : 0))
                    ObsidianSectionLabel(title: "手动输入密钥", systemImage: "key", palette: palette)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(Color(rgb: palette.muted))
            if showManual {
                HStack(spacing: 8) {
                    SecureField("粘贴密钥", text: $manualKey)
                        .textFieldStyle(.plain).font(.system(size: 13, design: .monospaced))
                        .foregroundStyle(Color(rgb: palette.ink))
                        .padding(.horizontal, 12).frame(height: 30)
                        .obsidianFieldChrome(palette, cornerRadius: 9)
                        .onSubmit(submitManual)
                    ObsidianPillButton(title: "登录", systemImage: "arrow.right", isDisabled: trimmedKey.isEmpty,
                                       palette: palette, action: submitManual)
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
    }

    private var trimmedKey: String { manualKey.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func submitManual() {
        let value = trimmedKey
        guard !value.isEmpty else { return }
        manualKey = ""
        Task { await store.connect(manualKey: value) }
    }
}
