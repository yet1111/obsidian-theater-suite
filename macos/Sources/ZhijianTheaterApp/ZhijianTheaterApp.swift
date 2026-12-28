import AppKit
import SwiftUI
import ZhijianCore

@main
struct ZhijianTheaterApp: App {
    @NSApplicationDelegateAdaptor(TheaterAppDelegate.self) private var delegate
    @Environment(\.openWindow) private var openWindow
    @State private var store = TheaterStore()

    var body: some Scene {
        WindowGroup("指尖剧场", id: "workspace") {
            WorkspaceView(store: store)
                .frame(minWidth: 1020, minHeight: 660)
                .onAppear {
                    let open = openWindow
                    delegate.openWorkspace = { open(id: "workspace") }
                }
        }
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1380, height: 860)
        .commands { TheaterCommands(store: store) }
    }
}

@MainActor private final class TheaterAppDelegate: NSObject, NSApplicationDelegate {
    var openWorkspace: (() -> Void)?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSApp.appearance = NSAppearance(named: .darkAqua)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        guard !hasVisibleWindows else { return true }
        if let window = sender.windows.first(where: { $0.isMiniaturized && $0.canBecomeMain }) {
            window.deminiaturize(nil)
            window.makeKeyAndOrderFront(nil)
        } else if let openWorkspace {
            openWorkspace()
        } else {
            return true
        }
        return false
    }
}

private struct ComposerEpochKey: FocusedValueKey {
    typealias Value = Int
}

extension FocusedValues {
    var composerEpoch: Int? {
        get { self[ComposerEpochKey.self] }
        set { self[ComposerEpochKey.self] = newValue }
    }
}

private struct TheaterCommands: Commands {
    @FocusedValue(\.composerEpoch) private var composerEpoch
    @Bindable var store: TheaterStore

    private var modalOpen: Bool {
        store.archiveSheetOpen || store.mergeDeskOpen || store.selectedLightboxItem != nil
    }

    private var composerAcceptsSend: Bool {
        guard composerEpoch == store.viewEpoch, !modalOpen, !store.directorDrawerOpen,
              let editor = NSApp.keyWindow?.firstResponder as? NSTextView else { return false }
        return !editor.isFieldEditor && !editor.hasMarkedText()
    }

    var body: some Commands {
        CommandGroup(replacing: .newItem) {}
        CommandMenu("剧场") {
            Button("新建章节") { Task { await store.createChapter() } }
                .keyboardShortcut("n").disabled(store.view == nil || modalOpen)
            Divider()
            Button("发送续写") {
                guard composerAcceptsSend else { return }
                let epoch = store.viewEpoch
                Task { @MainActor in
                    guard store.isCurrent(epoch), composerAcceptsSend else { return }
                    await store.send()
                }
            }
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(!store.canCompose || store.currentDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || modalOpen || store.directorDrawerOpen || composerEpoch != store.viewEpoch)
            Button("停止生成") { Task { await store.stopGenerating() } }
                .keyboardShortcut(".").disabled(store.view?.canSend != true || (!store.isStreaming && store.view?.isGenerating != true))
            Divider()
            Button("结构化存档预演") { Task { await store.proposeArchive() } }
                .keyboardShortcut("s").disabled(!store.canCompose || modalOpen)
            Button("打开回家分叉合并台") { Task { await store.openMergeDesk() } }
                .keyboardShortcut("m").disabled(store.connectionState != .connected || modalOpen)
            Button("刷新书架") { Task { await store.refreshShelf() } }
                .keyboardShortcut("r").disabled(store.connectionState != .connected || modalOpen)
            Divider()
            Button("复制本机网关密钥") { Task { await copyGatewayKey() } }
                .keyboardShortcut("k", modifiers: [.command, .shift])
            Button("拉取最新模型与额度") { Task { await store.refreshModelsAndQuota() } }
                .keyboardShortcut("m", modifiers: [.command, .shift])
                .disabled(store.connectionState != .connected || store.isRefreshingModels || store.testingRelayId != nil)
        }
        CommandGroup(after: .toolbar) {
            Divider()
            Toggle("切换左侧书架", isOn: Binding(get: { store.showLeftSidebar }, set: { next in
                if next { store.wideFocusMode = false }
                store.showLeftSidebar = next
            }))
                .keyboardShortcut("\\")
            Toggle("切换右侧状态栏", isOn: Binding(get: { store.showRightInspector }, set: { next in
                if next { store.wideFocusMode = false }
                store.showRightInspector = next
            }))
                .keyboardShortcut("\\", modifiers: [.command, .shift])
            Toggle("专注宽屏模式", isOn: $store.wideFocusMode)
                .keyboardShortcut("f", modifiers: [.command, .shift])
            let nextLayout: ReaderLayoutMode = store.readerLayoutMode == .crystalBubble ? .editorialBook : .crystalBubble
            Button("切换为" + nextLayout.label) { store.readerLayoutMode = nextLayout }
                .keyboardShortcut("b", modifiers: [.command, .shift])
            Divider()
            ForEach(Array(AtmosphereId.allCases.enumerated()), id: \.element.id) { index, atmosphere in
                Toggle(atmosphere.label, isOn: Binding(get: { store.atmosphere == atmosphere },
                                                       set: { _ in store.atmosphere = atmosphere }))
                    .keyboardShortcut(KeyEquivalent(Character(String(index + 1))))
            }
        }
        // Keep the native window actions available while reserving Command-M for fork review.
        CommandGroup(replacing: .windowSize) {
            Button("最小化") { NSApp.keyWindow?.performMiniaturize(nil) }
            Button("缩放") { NSApp.keyWindow?.performZoom(nil) }
        }
    }

    @MainActor private func copyGatewayKey() async {
        do {
            let key = try await store.readAccessKeyForUserAction()
            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            store.statusHint = pasteboard.setString(key, forType: .string) ? "已复制本机网关密钥" : "写入剪贴板失败"
        } catch {
            store.statusHint = store.message(for: error)
        }
    }
}
