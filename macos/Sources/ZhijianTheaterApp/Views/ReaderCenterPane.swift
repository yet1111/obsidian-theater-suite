import SwiftUI
import ZhijianCore

private let readerColumnWidth: CGFloat = 780

/// 中栏主阅读舞台：回顾卡 → 逐轮消息 → 实时吐字卡，底部悬浮黑曜输入舱。
struct ReaderCenterPane: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        if let view = store.view {
            ReaderTranscript(store: store, view: view, palette: palette)
        } else {
            ReaderEmptyState(store: store, palette: palette).frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

/// 阅读滚动区：贴底时自动跟进新消息与流式吐字；用户向上回看即暂停强拉，并浮出「回到底部」胶囊。
private struct ReaderTranscript: View {
    let store: TheaterStore
    let view: TheaterView
    let palette: AtmospherePalette
    @State private var nearBottom = true
    @State private var dockHeight: CGFloat = 0
    @State private var scrollToBottomTrigger = 0

    var body: some View {
        let style = NativeReaderStyle(palette: palette, size: store.fontSize, mode: store.readerLayoutMode)
        let roles = NativeReaderRoles(player: view.playerName.isEmpty ? "你" : view.playerName,
                                      playerAvatar: view.playerAvatarUrl,
                                      heroine: view.heroineName.isEmpty ? "女主" : view.heroineName,
                                      heroineAvatar: view.heroineAvatarUrl, generation: store.connectionGeneration)
        ZStack(alignment: .bottom) {
            if style.editorial { columnVeil }
            NativeTranscriptView(store: store, messages: view.messages, recap: view.recap, stream: store.streamState,
                                 chapterKey: store.chapterKey, style: style, roles: roles, metrics: store.turnCacheMetrics,
                                 canCompose: store.canCompose, canStop: view.canSend, bottomInset: dockHeight,
                                 scrollToBottomTrigger: scrollToBottomTrigger) { nearBottom = $0 }
            if view.messages.isEmpty, view.recap?.text.isEmpty != false, !store.isStreaming {
                ReaderEmptyState(store: store, palette: palette)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.bottom, dockHeight)
            }
            ComposerDock(store: store, view: view, palette: palette)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { dockHeight = $0 }
                .overlay(alignment: .top) {
                    if !nearBottom {
                        backToBottom { scrollToBottomTrigger &+= 1 }
                            .offset(y: -42).transition(.opacity.combined(with: .move(edge: .bottom)))
                    }
                }
                .animation(ObsidianMotion.soft, value: nearBottom)
        }
    }

    /// 无框书页模式：中轴背后一层只靠水平渐变的羽化微暗幕，底图仍通透、正文对比度更高。
    private var columnVeil: some View {
        LinearGradient(stops: [
            Gradient.Stop(color: .clear, location: 0),
            Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.32), location: 0.24),
            Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.32), location: 0.76),
            Gradient.Stop(color: .clear, location: 1)
        ], startPoint: .leading, endPoint: .trailing)
        .frame(maxWidth: readerColumnWidth + 260)
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }

    private func backToBottom(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down").font(.system(size: 10.5, weight: .bold))
                Text(!store.isStreaming ? "回到底部" : "回到底部 · 正在续写")
                    .font(.system(size: 11.5, weight: .semibold))
            }
            .foregroundStyle(Color(rgb: palette.ink))
            .padding(.horizontal, 13).frame(height: 28)
            .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.92)))
            .overlay(Capsule().strokeBorder(Color(rgb: palette.accent, opacity: 0.35), lineWidth: 1))
            .shadow(color: Color(rgb: palette.bgBottom, opacity: 0.5), radius: 10, y: 4)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

}

private struct ReaderEmptyState: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        let loading = store.connectionState == .connecting || store.statusHint.contains("正在")
        let hasView = store.view != nil
        let hint = store.statusHint.isEmpty ? "从左侧书架选择一部作品与章节。" : store.statusHint
        ObsidianEmptyStateCard(symbol: hasView ? "sparkles" : "books.vertical",
                               title: hasView ? "幕布已拉开" : (loading ? "正在展开书页…" : "尚未打开书目"),
                               message: hasView ? "写下第一句行动或对白，故事从这里开始。" : hint,
                               loading: loading && !hasView, palette: palette)
    }
}

// MARK: - 悬浮输入舱

private struct ComposerDock: View {
    let store: TheaterStore
    let view: TheaterView
    let palette: AtmospherePalette

    var body: some View {
        VStack(spacing: 10) {
            if store.directorDrawerOpen {
                DirectorDrawer(store: store, palette: palette).transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if !store.editingUserMsgId.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "pencil.line").foregroundStyle(Color(rgb: palette.accent))
                    Text("正在改写上一轮输入").font(.system(size: 12, weight: .medium))
                        .foregroundStyle(Color(rgb: palette.secondary))
                    Spacer()
                    ObsidianPillButton(title: "取消改写", systemImage: "arrow.uturn.backward", compact: true,
                                       palette: palette) { store.cancelEditing() }
                }
                .padding(.horizontal, 14).padding(.vertical, 6)
                .background(Capsule().fill(Color(rgb: palette.accent, opacity: 0.1)))
            }
            ObsidianGlassCard(palette: palette, cornerRadius: 20, strong: true, lightweightShadow: true, padding: 12) {
                VStack(spacing: 10) {
                    ComposerToolbar(store: store, palette: palette)
                    ComposerEditor(store: store, view: view, palette: palette)
                }
            }
        }
        .frame(maxWidth: readerColumnWidth)
        .padding(.horizontal, 28).padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .animation(ObsidianMotion.soft, value: store.directorDrawerOpen)
        .animation(ObsidianMotion.soft, value: store.editingUserMsgId)
    }
}

private struct ComposerToolbar: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        let locked = !store.canCompose
        HStack(spacing: 8) {
            ModelPickerTrigger(store: store, palette: palette).layoutPriority(1)
            ObsidianPillButton(title: "灵感", systemImage: "lightbulb", compact: true, isDisabled: locked,
                               palette: palette) { Task { await store.requestSuggestions() } }
            ObsidianPillButton(title: "试走", systemImage: "figure.walk", compact: true, isDisabled: locked,
                               palette: palette) { Task { await store.rehearse() } }
            ObsidianPillButton(title: "((存档)) 预演", systemImage: "archivebox", compact: true,
                               isDisabled: locked || store.isCommittingArchive,
                               palette: palette) { Task { await store.proposeArchive() } }
            Spacer(minLength: 8)
            Text(store.statusHint).font(.system(size: 11)).foregroundStyle(Color(rgb: palette.muted)).lineLimit(1)
        }
    }
}

private struct ComposerEditor: View {
    let store: TheaterStore
    let view: TheaterView
    let palette: AtmospherePalette

    var body: some View {
        let type = ReaderTypography(store.fontSize)
        let key = store.chapterKey, epoch = store.viewEpoch
        let draft = Binding(get: { store.currentDraftText }, set: {
            store.updateDraft($0, expectedKey: key, expectedEpoch: epoch)
        })
        let readOnly = !view.canSend
        let empty = store.currentDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let editing = !store.editingUserMsgId.isEmpty
        HStack(alignment: .bottom, spacing: 10) {
            ZStack(alignment: .topLeading) {
                TextEditor(text: draft)
                    .focusedValue(\.composerEpoch, epoch)
                    .id("\(epoch)-\(store.draftResetRevision)")
                    .font(.system(size: type.size)).foregroundStyle(Color(rgb: palette.ink))
                    .scrollContentBackground(.hidden).lineSpacing(4).disabled(readOnly)
                if store.currentDraftText.isEmpty {
                    Text(readOnly ? "旧桌面章节 · 只读，无法续写" : "输入剧情行动、对白，或 ((存档))…")
                        .font(.system(size: type.size)).foregroundStyle(Color(rgb: palette.muted, opacity: 0.8))
                        .padding(.leading, 5).allowsHitTesting(false)
                }
            }
            .frame(minHeight: 56, maxHeight: 168)
            .fixedSize(horizontal: false, vertical: true)
            .padding(10)
            .obsidianFieldChrome(palette, cornerRadius: 13)
            VStack(alignment: .trailing, spacing: 6) {
                if readOnly {
                    Label("只读", systemImage: "lock.fill").font(.system(size: 11, weight: .medium)).foregroundStyle(Color(rgb: palette.muted))
                }
                ObsidianPillButton(title: editing ? "提交改写" : "发送",
                                   systemImage: editing ? "checkmark" : "paperplane.fill", style: .primary,
                                   isDisabled: readOnly || empty || !store.canCompose, palette: palette) {
                    Task { await store.send() }
                }
                .help("⌘↩ 发送")
            }
        }
    }
}

private struct DirectorDrawer: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        ObsidianGlassCard(palette: palette, cornerRadius: 18, lightweightShadow: true, highlightEdge: .leading, edgeTint: palette.accent,
                          padding: 14) {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        ObsidianSectionLabel(title: "导演抽屉", systemImage: "film", palette: palette)
                        Spacer()
                        ObsidianIconButton(systemImage: "chevron.down", help: "收起", palette: palette) { store.closeDirector() }
                    }
                    if store.directorLoading {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("导演正在构思…").font(.system(size: 12.5)).foregroundStyle(Color(rgb: palette.muted))
                        }
                    }
                    ForEach(Array(store.suggestions.enumerated()), id: \.offset) { _, item in suggestionRow(item) }
                    if let result = store.rehearseResult { rehearsal(result) }
                }
            }
            .frame(maxHeight: 280)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func suggestionRow(_ item: SuggestItem) -> some View {
        let tag = item.label.isEmpty ? item.tone : item.label
        return Button { store.chooseSuggestion(item) } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if !tag.isEmpty { ObsidianTag(text: tag, tint: palette.accent, palette: palette) }
                    Text(item.text).font(.system(size: 13)).foregroundStyle(Color(rgb: palette.ink))
                        .lineLimit(2).multilineTextAlignment(.leading)
                }
                if !item.reason.isEmpty {
                    Text(item.reason).font(.system(size: 11.5)).foregroundStyle(Color(rgb: palette.muted)).lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Color(rgb: palette.surfaceElevated, opacity: 0.6)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func rehearsal(_ result: RehearseResponse) -> some View {
        let level = result.riskLevel.lowercased()
        let risky = level.contains("high") || level.contains("高")
        let risk = [result.riskLevel, result.riskNote].filter { !$0.isEmpty }.joined(separator: " · ")
        let rows: [(String, String, RGBColor)] = [
            ("反应", result.reaction, palette.dialogue), ("情绪", result.moodShift, palette.secondary),
            ("风险", risk, risky ? palette.danger : palette.success), ("方向", result.direction, palette.narration)
        ]
        return VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(rows.filter { !$0.1.isEmpty }.enumerated()), id: \.offset) { _, row in
                ObsidianKeyValueRow(title: row.0, value: row.1, tint: row.2, palette: palette)
            }
        }
    }
}
