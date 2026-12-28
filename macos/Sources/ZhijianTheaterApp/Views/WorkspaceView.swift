import AppKit
import SwiftUI
import ZhijianCore

private let topBarHeight: CGFloat = 52

/// 根舞台：黑曜背景 + 与红绿灯同行的顶栏 + 全屏沉浸阅读 + 左右浮层抽屉 + 连接引导 / 灯箱浮层 + 两张 sheet。
struct WorkspaceView: View {
    @Bindable var store: TheaterStore

    var body: some View {
        let palette = store.atmosphere.palette
        ZStack {
            ObsidianBackdropStage(store: store, palette: palette, imageUrl: backdropUrl,
                                  imageOpacity: store.backdropDim.opacity)
                .animation(ObsidianMotion.atmosphere, value: store.atmosphere)
            VStack(spacing: 0) {
                WorkspaceTopBar(store: store, palette: palette)
                ZStack {
                    if !store.errorBanner.isEmpty {
                        ErrorBannerStrip(message: store.errorBanner, palette: palette) { store.errorBanner = "" }
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }
                }
                .animation(ObsidianMotion.soft, value: store.errorBanner)
                stage(palette)
            }
            .ignoresSafeArea(.container, edges: .top)
            ZStack {
                if store.connectionState != .connected {
                    ConnectionGateOverlay(store: store, palette: palette)
                        .transition(.opacity.combined(with: .scale(scale: 0.98)))
                }
            }
            .animation(ObsidianMotion.soft, value: store.connectionState)
            ZStack {
                if let item = store.selectedLightboxItem {
                    LightboxOverlay(store: store, item: item, palette: palette)
                        .transition(.opacity)
                }
            }
            .animation(ObsidianMotion.soft, value: store.selectedLightboxItem?.id)
        }
        .frame(minWidth: 960, minHeight: 640)
        .preferredColorScheme(.dark)
        .tint(Color(rgb: palette.accent))
        .sheet(isPresented: archiveBinding) {
            ArchiveProposalSheet(store: store, palette: palette)
        }
        .sheet(isPresented: mergeBinding) {
            MergeDeskSheet(store: store, palette: palette)
        }
        .task {
            if store.connectionState == .offline, store.novels.isEmpty { await store.connect() }
        }
        .onChange(of: store.wideFocusMode, initial: true) { _, focused in
            if focused { closeDrawers() }
        }
    }

    /// 正文始终占满舞台、身份稳定；抽屉以浮层滑出，不挤压正文，开合时阅读区不重建、不闪烁。
    private func stage(_ palette: AtmospherePalette) -> some View {
        let drawerOpen = store.showLeftSidebar || store.showRightInspector
        return ZStack {
            ReaderCenterPane(store: store, palette: palette)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            ZStack {
                if drawerOpen {
                    Color(rgb: palette.bgBottom, opacity: 0.34)
                        .contentShape(Rectangle())
                        .onTapGesture { closeDrawers() }
                        .transition(.opacity)
                    if store.selectedLightboxItem == nil {
                        Button("收起抽屉", action: closeDrawers).keyboardShortcut(.cancelAction)
                            .opacity(0).frame(width: 0, height: 0).accessibilityHidden(true)
                    }
                }
                HStack(spacing: 0) {
                    if store.showLeftSidebar {
                        LeftNavigationPane(store: store, palette: palette)
                            .frame(width: 300).frame(maxHeight: .infinity, alignment: .top)
                            .background(DrawerChrome(palette: palette, edge: .leading))
                            .transition(.move(edge: .leading))
                    }
                    Spacer(minLength: 0)
                    if store.showRightInspector {
                        RightInspectorPane(store: store, palette: palette)
                            .frame(width: 356).frame(maxHeight: .infinity, alignment: .top)
                            .background(DrawerChrome(palette: palette, edge: .trailing))
                            .transition(.move(edge: .trailing))
                    }
                }
            }
            .animation(ObsidianMotion.pane, value: store.showLeftSidebar)
            .animation(ObsidianMotion.pane, value: store.showRightInspector)
        }
        .clipped()
    }

    private func closeDrawers() {
        if store.showLeftSidebar { store.showLeftSidebar = false }
        if store.showRightInspector { store.showRightInspector = false }
    }

    private var backdropUrl: String {
        guard let view = store.view, view.bgEnabled else { return "" }
        return view.bgImageUrl
    }

    private var archiveBinding: Binding<Bool> {
        Binding(get: { store.archiveSheetOpen }, set: { open in if !open { store.closeArchiveSheet() } })
    }

    private var mergeBinding: Binding<Bool> {
        Binding(get: { store.mergeDeskOpen }, set: { open in if !open { store.closeMergeDesk() } })
    }
}

/// 浮层抽屉玻璃底：近不透明黑曜色面 + 顶部光泽 + 朝向正文的发丝高光与深度投影。
private struct DrawerChrome: View {
    let palette: AtmospherePalette
    let edge: HorizontalEdge

    var body: some View {
        Rectangle()
            .fill(Color(rgb: palette.surfaceStrong, opacity: 0.94))
            .overlay(LinearGradient(colors: [Color(rgb: palette.glint, opacity: 0.04), .clear],
                                    startPoint: .top, endPoint: .center))
            .overlay(alignment: edge == .leading ? .trailing : .leading) {
                Rectangle().fill(Color(rgb: palette.glint, opacity: 0.1)).frame(width: 1)
            }
            .shadow(color: Color(rgb: palette.bgBottom, opacity: 0.6), radius: 24, x: edge == .leading ? 8 : -8)
    }
}

// MARK: - 顶栏

private struct WorkspaceTopBar: View {
    @Bindable var store: TheaterStore
    let palette: AtmospherePalette
    @State private var showKey = false

    var body: some View {
        let focused = store.wideFocusMode
        HStack(spacing: 14) {
            brand
            ObsidianHairline(palette: palette, vertical: true).frame(height: 18)
            bookMeta
            Spacer(minLength: 12)
            if !focused {
                AtmosphereSwitcher(store: store)
                ReadingPrefsMenu(store: store, palette: palette)
            }
            HStack(spacing: 2) {
                ObsidianIconButton(systemImage: "sidebar.left", help: "书架与章节", isOn: store.showLeftSidebar,
                                   palette: palette) { openDrawer(left: true) }
                if !focused {
                    ObsidianIconButton(systemImage: "arrow.up.left.and.arrow.down.right", help: "专注模式",
                                       palette: palette) { store.wideFocusMode = true }
                }
                ObsidianIconButton(systemImage: "sidebar.right", help: "状态与剧照", isOn: store.showRightInspector,
                                   palette: palette) { openDrawer(left: false) }
            }
            if focused {
                ObsidianPillButton(title: "退出专注", systemImage: "arrow.down.right.and.arrow.up.left", compact: true,
                                   palette: palette) { store.wideFocusMode = false }
            } else {
                secondaryTools
            }
        }
        .padding(.leading, 76).padding(.trailing, 16)
        .frame(height: topBarHeight)
        .background {
            ZStack {
                Color(rgb: palette.surfaceStrong, opacity: 0.78)
                TitlebarDragRegion(barHeight: topBarHeight)
            }
        }
        .overlay(alignment: .bottom) { ObsidianHairline(palette: palette) }
        .animation(ObsidianMotion.soft, value: focused)
    }

    @ViewBuilder private var secondaryTools: some View {
        ObsidianIconButton(systemImage: "key.horizontal", help: "网关密钥与连接信息", isOn: showKey,
                           palette: palette) { showKey.toggle() }
            .popover(isPresented: $showKey, arrowEdge: .bottom) {
                GatewayKeyPopover(store: store, palette: palette).preferredColorScheme(.dark)
            }
        ForkBadgeButton(store: store, palette: palette)
        ObsidianIconButton(systemImage: "arrow.clockwise", help: "刷新书架与分叉", palette: palette) {
            Task {
                await store.refreshShelf()
                await store.refreshForks()
            }
        }
    }

    /// 专注模式下点抽屉图标：先退出专注，再展开对应抽屉；否则在开 / 合之间切换。
    private func openDrawer(left: Bool) {
        if store.wideFocusMode {
            store.wideFocusMode = false
            if left { store.showLeftSidebar = true } else { store.showRightInspector = true }
        } else if left {
            store.showLeftSidebar.toggle()
        } else {
            store.showRightInspector.toggle()
        }
    }

    private var brand: some View {
        HStack(spacing: 8) {
            ZStack {
                Circle().fill(RadialGradient(colors: [Color(rgb: palette.accent), Color(rgb: palette.ambientGlow, opacity: 0.4)],
                                             center: .topLeading, startRadius: 0, endRadius: 14))
                Image(systemName: "theatermasks.fill").font(.system(size: 10, weight: .bold))
                    .foregroundStyle(Color(rgb: palette.inkOnAccent))
            }
            .frame(width: 22, height: 22)
            .overlay(alignment: .bottomTrailing) { connectionDot }
            Text("指尖剧场").font(.system(size: 14.5, weight: .semibold, design: .serif)).tracking(2.4)
                .foregroundStyle(Color(rgb: palette.ink))
        }
        .help(store.sseStatusText.isEmpty ? "本机网关" : store.sseStatusText)
    }

    private var connectionDot: some View {
        let tint: RGBColor = switch store.connectionState {
        case .connected: store.sseStatusText.contains("中断") ? palette.accent : palette.success
        case .connecting: palette.accent
        case .offline, .authError: palette.danger
        }
        return Circle().fill(Color(rgb: tint)).frame(width: 6, height: 6)
            .overlay(Circle().strokeBorder(Color(rgb: palette.surfaceStrong), lineWidth: 1.2))
            .offset(x: 2, y: 2)
    }

    private var bookMeta: some View {
        let project = store.view?.project
        let title = project.map { $0.title.isEmpty ? $0.name : $0.title } ?? ""
        return HStack(spacing: 8) {
            Text(title.isEmpty ? "未打开书目" : title).font(.system(size: 13, weight: .medium))
                .foregroundStyle(Color(rgb: title.isEmpty ? palette.muted : palette.secondary)).lineLimit(1)
            if let version = project?.version { ObsidianTag(text: "v\(version)", tint: palette.accent, palette: palette) }
            if let date = project?.storyDate, !date.isEmpty {
                Text(date).font(.system(size: 11.5)).foregroundStyle(Color(rgb: palette.muted)).lineLimit(1)
            }
            if let summary = store.sessionCacheSummary, let rate = summary.hitRatePct {
                ObsidianTag(text: summary.badgeText,
                            tint: rate >= 70 ? palette.success : (rate >= 30 ? palette.accent : palette.danger),
                            palette: palette)
                    .help(summary.tooltipText)
            }
        }
    }
}

/// 连体 5 氛围色点分段切换器。
private struct AtmosphereSwitcher: View {
    @Bindable var store: TheaterStore

    var body: some View {
        let current = store.atmosphere.palette
        HStack(spacing: 4) {
            ForEach(AtmosphereId.allCases) { id in
                let selected = id == store.atmosphere
                Button { store.atmosphere = id } label: {
                    Circle()
                        .fill(LinearGradient(colors: [Color(rgb: id.palette.accent), Color(rgb: id.palette.bgTop)],
                                             startPoint: .topLeading, endPoint: .bottomTrailing))
                        .frame(width: 12, height: 12)
                        .overlay(Circle().strokeBorder(Color(rgb: id.palette.glint, opacity: 0.25), lineWidth: 0.5))
                        .padding(3)
                        .overlay(Circle().strokeBorder(Color(rgb: current.ink, opacity: selected ? 0.75 : 0), lineWidth: 1))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .help(id.label)
            }
        }
        .padding(.horizontal, 5).frame(height: 26)
        .background(Capsule().fill(Color(rgb: current.surfaceElevated, opacity: 0.7)))
        .overlay(Capsule().strokeBorder(Color(rgb: current.borderBase, opacity: 0.08), lineWidth: 1))
    }
}

/// 底图压暗 / 字号的简洁弹出菜单。
private struct ReadingPrefsMenu: View {
    @Bindable var store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        Menu {
            Picker("阅读版式", selection: $store.readerLayoutMode) {
                ForEach(ReaderLayoutMode.allCases) { mode in Text(mode.label).tag(mode) }
            }
            Picker("底图压暗", selection: $store.backdropDim) {
                ForEach(BackdropDimLevel.allCases, id: \.self) { level in
                    Text(Self.dimLabel(level)).tag(level)
                }
            }
            Picker("正文字号", selection: $store.fontSize) {
                ForEach(ReaderFontSize.allCases, id: \.self) { size in
                    Text(Self.fontLabel(size)).tag(size)
                }
            }
        } label: {
            Image(systemName: "textformat.size").font(.system(size: 13, weight: .medium))
                .foregroundStyle(Color(rgb: palette.muted)).frame(width: 28, height: 26)
        }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .help("底图压暗与字号")
    }

    private static func dimLabel(_ level: BackdropDimLevel) -> String {
        switch level {
        case .off: "隐藏底图"
        case .low: "深压 · 底图隐约"
        case .mid: "适中"
        case .high: "浅压 · 底图清晰"
        }
    }

    private static func fontLabel(_ size: ReaderFontSize) -> String {
        let pt = ReaderTypography(size).size
        let number = pt.rounded() == pt ? String(Int(pt)) : String(format: "%.1f", pt)
        let name = switch size {
        case .sm: "小"
        case .md: "中"
        case .lg: "大"
        }
        return "\(name) · \(number)"
    }
}

/// 待合并分叉徽章：有待审分叉时 accent 点亮 + 静态高光描边 + 红点计数（禁用无限脉冲，避免后台空转重绘）。
private struct ForkBadgeButton: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        let count = store.pendingForksCount
        Button { Task { await store.openMergeDesk() } } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.triangle.merge").font(.system(size: 12, weight: .semibold))
                Text("分叉").font(.system(size: 12, weight: .semibold))
            }
            .foregroundStyle(Color(rgb: count > 0 ? palette.accent : palette.muted))
            .padding(.horizontal, 10).frame(height: 26)
            .background(Capsule().fill(Color(rgb: count > 0 ? palette.accent : palette.surfaceElevated,
                                             opacity: count > 0 ? 0.14 : 0.6)))
            .overlay {
                if count > 0 {
                    Capsule().strokeBorder(Color(rgb: palette.accent, opacity: 0.48), lineWidth: 1)
                }
            }
            .overlay(alignment: .topTrailing) {
                if count > 0 {
                    Text(count > 99 ? "99+" : "\(count)").font(.system(size: 9, weight: .bold, design: .rounded))
                        .foregroundStyle(Color(rgb: palette.ink)).padding(.horizontal, 4)
                        .frame(minWidth: 15, minHeight: 15)
                        .background(Capsule().fill(Color(rgb: palette.danger))).offset(x: 5, y: -5)
                }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(count > 0 ? "\(count) 个分叉待合并" : "回家分叉合并台")
    }
}

// MARK: - 横幅与浮层

private struct ErrorBannerStrip: View {
    let message: String
    let palette: AtmospherePalette
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Color(rgb: palette.danger))
            Text(message).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Color(rgb: palette.ink))
                .lineLimit(2).textSelection(.enabled)
            Spacer(minLength: 8)
            ObsidianIconButton(systemImage: "xmark", help: "关闭提示", palette: palette, action: dismiss)
        }
        .padding(.horizontal, 16).padding(.vertical, 7)
        .background(Color(rgb: palette.danger, opacity: 0.13))
        .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: palette.danger, opacity: 0.3)).frame(height: 1) }
    }
}

/// 顶栏拖拽区：空白处拖动窗口、双击缩放；并把系统红绿灯垂直居中对齐到 52pt 顶栏（仅用公开 AppKit 接口）。
private struct TitlebarDragRegion: NSViewRepresentable {
    let barHeight: CGFloat

    func makeNSView(context: Context) -> TitlebarDragView {
        let view = TitlebarDragView()
        view.barHeight = barHeight
        return view
    }

    func updateNSView(_ view: TitlebarDragView, context: Context) {
        view.barHeight = barHeight
        view.alignTrafficLights()
    }
}

final class TitlebarDragView: NSView {
    var barHeight: CGFloat = 52
    private var observers: [NSObjectProtocol] = []

    override var mouseDownCanMoveWindow: Bool { true }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 { window?.performZoom(nil) } else { window?.performDrag(with: event) }
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        guard let newWindow else { return }
        let names: [Notification.Name] = [NSWindow.didResizeNotification, NSWindow.didEndLiveResizeNotification,
                                          NSWindow.didExitFullScreenNotification, NSWindow.didBecomeKeyNotification]
        observers = names.map { name in
            NotificationCenter.default.addObserver(forName: name, object: newWindow, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.alignTrafficLights() }
            }
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        alignTrafficLights()
    }

    override func layout() {
        super.layout()
        alignTrafficLights()
    }

    func alignTrafficLights() {
        guard let window, !window.styleMask.contains(.fullScreen),
              let close = window.standardWindowButton(.closeButton),
              let titlebar = close.superview, let container = titlebar.superview else { return }
        window.titlebarAppearsTransparent = true
        let target = NSRect(x: 0, y: window.frame.height - barHeight, width: 76, height: barHeight)
        if container.frame != target { container.frame = target }
        if titlebar.frame != container.bounds { titlebar.frame = container.bounds }
        for kind in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            guard let button = window.standardWindowButton(kind) else { continue }
            let y = ((barHeight - button.frame.height) / 2).rounded()
            if button.frame.minY != y { button.setFrameOrigin(NSPoint(x: button.frame.minX, y: y)) }
        }
    }
}

/// 全屏高清灯箱：适配原图 + 「设为剧场底图」「关闭」。
private struct LightboxOverlay: View {
    let store: TheaterStore
    let item: GalleryImage
    let palette: AtmospherePalette

    var body: some View {
        ZStack {
            Color(rgb: palette.bgBottom, opacity: 0.94)
                .ignoresSafeArea()
                .onTapGesture { store.selectedLightboxItem = nil }
            VStack(spacing: 16) {
                GatewayAsyncImage(store: store, urlPath: item.fullUrl, palette: palette, tier: .original, focus: .center,
                                  contentMode: .fit, placeholderSymbol: "photo.on.rectangle")
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .shadow(color: Color(rgb: palette.bgBottom, opacity: 0.8), radius: 30, y: 16)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                HStack(spacing: 12) {
                    Text(item.label.isEmpty ? item.file : item.label)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(Color(rgb: palette.secondary))
                        .lineLimit(1)
                    Spacer()
                    ObsidianPillButton(title: "设为剧场底图", systemImage: "photo.artframe", style: .primary,
                                       palette: palette) {
                        Task { await store.setBackground(item, enabled: true) }
                    }
                    ObsidianPillButton(title: "关闭", systemImage: "xmark", style: .subtle, palette: palette) {
                        store.selectedLightboxItem = nil
                    }
                    .keyboardShortcut(.cancelAction)
                }
                .frame(maxWidth: 720)
            }
            .padding(40)
        }
    }
}
