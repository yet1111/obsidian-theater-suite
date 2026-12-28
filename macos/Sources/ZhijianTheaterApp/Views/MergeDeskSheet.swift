import SwiftUI
import ZhijianCore

struct MergeDeskSheet: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    @State private var pendingDecision: (action: ForkResolveAction, detail: ForkDetailResponse)?
    @State private var showingConfirmation = false

    var body: some View {
        VStack(spacing: 12) {
            header
            ObsidianHairline(palette: palette)
            HStack(alignment: .top, spacing: 14) {
                forkList.frame(width: 260)
                ObsidianHairline(palette: palette, vertical: true)
                review
            }
            .frame(maxHeight: .infinity)
        }
        .padding(18).frame(width: 1040, height: 680)
        .background(ObsidianBackdropStage(store: store, palette: palette))
        .foregroundStyle(Color(rgb: palette.ink)).tint(Color(rgb: palette.accent))
        .interactiveDismissDisabled(store.mergeBusy)
    }

    private var header: some View {
        HStack(spacing: 12) {
            Text("回家分叉审阅合并台").font(.system(size: 21, weight: .semibold, design: .serif))
            ObsidianTag(text: "\(store.pendingForksCount) 待审", tint: palette.accent, palette: palette)
            Spacer()
            Toggle("显示已归档", isOn: Binding(get: { store.includeResolvedForks }, set: { include in
                Task { await store.setIncludeResolved(include) }
            }))
            .toggleStyle(.switch).controlSize(.small).disabled(store.mergeBusy)
            ObsidianIconButton(systemImage: "arrow.clockwise", help: "刷新分叉列表",
                               isDisabled: store.mergeBusy, palette: palette) {
                Task { await store.refreshForks() }
            }
            ObsidianIconButton(systemImage: "xmark", help: "关闭合并台", isDisabled: store.mergeBusy,
                               palette: palette, action: store.closeMergeDesk)
                .keyboardShortcut(.cancelAction)
        }
    }

    private var forkList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 9) {
                ObsidianSectionLabel(title: "离线分叉", systemImage: "arrow.triangle.branch", palette: palette)
                if store.forks.isEmpty {
                    ObsidianEmptyStateCard(symbol: "tray", title: "暂无分叉",
                                           message: "打开「显示已归档」可回看已处理的分叉。", palette: palette)
                }
                ForEach(store.forks, id: \.selectionKey) { row in forkRow(row) }
            }
        }
    }

    private func forkRow(_ row: ForkSummary) -> some View {
        let fork = store.selectedForkDetail?.fork
        let selected = fork?.bookId == row.bookId && fork?.forkId == row.forkId
        return Button {
            if !selected { Task { await store.selectFork(row) } }
        } label: {
            ObsidianGlassCard(palette: palette, cornerRadius: 13, strong: selected,
                              highlightEdge: selected ? .leading : nil, edgeTint: palette.accent, padding: 12) {
                VStack(alignment: .leading, spacing: 7) {
                    Text(row.bookTitle.isEmpty ? row.bookId : row.bookTitle).font(.headline).lineLimit(2)
                    HStack {
                        ObsidianTag(text: row.resolution == nil ? "待审阅" : "已归档",
                                    tint: row.resolution == nil ? palette.accent : palette.muted, palette: palette)
                        Text("\(row.commitCount) 次提交").font(.caption)
                    }
                    if row.createdAtMs > 0 {
                        Text(Date(timeIntervalSince1970: Double(row.createdAtMs) / 1000),
                             format: .dateTime.year().month().day().hour().minute())
                            .font(.caption.monospacedDigit()).foregroundStyle(Color(rgb: palette.muted))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .buttonStyle(.plain).disabled(store.mergeBusy)
    }

    private var review: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let detail = store.selectedForkDetail {
                let files = store.mergeAvailableFiles
                reviewControls(files)
                if let file = files.contains(store.mergeSelectedFile) ? store.mergeSelectedFile : files.first {
                    MergeFileReview(store: store, palette: palette, detail: detail, file: file)
                        .id([detail.fork.bookId, detail.fork.forkId, detail.currentMac.rev, detail.fork.phoneHeadRev, file])
                } else {
                    emptyReview("此分叉没有可对比的档案文件")
                }
            } else {
                emptyReview("从左侧选择要查看的离线分叉")
            }
            if !store.mergeStatusText.isEmpty {
                Label(store.mergeStatusText, systemImage: "info.circle")
                    .font(.callout).foregroundStyle(Color(rgb: palette.secondary)).textSelection(.enabled)
            }
            ObsidianHairline(palette: palette)
            if let detail = store.selectedForkDetail {
                decisions(for: detail)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func emptyReview(_ message: String) -> some View {
        ObsidianEmptyStateCard(symbol: "doc.on.doc", title: "分叉审阅", message: message, palette: palette)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func reviewControls(_ files: [String]) -> some View {
        @Bindable var store = store
        return HStack {
            if !files.isEmpty {
                Picker("档案文件", selection: $store.mergeSelectedFile) {
                    ForEach(files, id: \.self) { file in Text(fileTitle(file)).tag(file) }
                }
                .onChange(of: files, initial: true) {
                    if !files.contains(store.mergeSelectedFile), let first = files.first { store.mergeSelectedFile = first }
                }
            }
            Spacer()
            Picker("审阅模式", selection: $store.mergeViewMode) {
                Text("差异对比").tag(MergeViewMode.diff)
                Text("手动编辑").tag(MergeViewMode.edit)
            }
            .frame(width: 180)
        }
        .pickerStyle(.segmented).labelsHidden().disabled(store.mergeBusy)
    }

    private func fileTitle(_ file: String) -> String {
        switch file {
        case "record.md": "剧情记录"
        case "state.json": "关系状态"
        case "cast_memory.json": "配角记忆"
        default: file
        }
    }

    private func decisions(for detail: ForkDetailResponse) -> some View {
        HStack {
            ObsidianPillButton(title: "忽略此分叉", style: .danger, isDisabled: !store.canResolveFork,
                               palette: palette) { confirm(.ignore, detail: detail) }
            Spacer()
            if store.mergeBusy { ProgressView().controlSize(.small) }
            ObsidianPillButton(title: "采纳手机版", systemImage: "iphone", isDisabled: !store.canResolveFork,
                               palette: palette) { confirm(.adoptPhone, detail: detail) }
            ObsidianPillButton(title: "保存手动合并", systemImage: "checkmark", style: .primary,
                               isDisabled: !store.canResolveFork || store.mergeViewMode != .edit || store.mergeAvailableFiles.isEmpty,
                               palette: palette) { Task { await store.resolveFork(.manualMerge) } }
        }
        .confirmationDialog("处理当前分叉", isPresented: $showingConfirmation, titleVisibility: .visible,
                            presenting: pendingDecision) { decision in
            Button(decision.action == .adoptPhone ? "覆盖 Mac 档案" : "忽略此分叉", role: .destructive) {
                Task {
                    guard store.selectedForkDetail == decision.detail else { return }
                    await store.resolveFork(decision.action)
                }
            }
            Button("取消", role: .cancel) {}
        } message: { decision in
            Text(decision.action == .adoptPhone ? "采纳手机版会覆盖当前 Mac 档案。" : "忽略后，此分叉会标记为已处理。")
        }
        .onChange(of: detail) { showingConfirmation = false }
    }

    private func confirm(_ action: ForkResolveAction, detail: ForkDetailResponse) {
        pendingDecision = (action, detail)
        showingConfirmation = true
    }
}

private extension ForkSummary {
    var selectionKey: [String] { [bookId, forkId] }
}

private struct MergeFileReview: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    let detail: ForkDetailResponse
    let file: String
    @State private var diff: LineDiffResult?
    @State private var page = 0
    private let pageSize = 300

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(detail.bookTitle.isEmpty ? detail.fork.bookId : detail.bookTitle).lineLimit(1).font(.headline)
                Text("\(detail.fork.commits.count) 次离线提交").font(.caption).foregroundStyle(Color(rgb: palette.muted))
                if let diff {
                    ObsidianTag(text: "+\(diff.stats.added)", tint: palette.success, palette: palette)
                    ObsidianTag(text: "−\(diff.stats.removed)", tint: palette.danger, palette: palette)
                    Spacer()
                    if store.mergeViewMode == .diff { pagination(diff.hunks.count) }
                }
            }
            if store.mergeViewMode == .edit {
                editor
            } else if let diff {
                diffPage(diff)
            } else {
                ProgressView("正在对比档案…").frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task {
            let mac = detail.currentMac.files[file] ?? ""
            let phone = detail.fork.forkFiles[file] ?? ""
            let result = await Task.detached(priority: .userInitiated) {
                computeLineDiff(macText: mac, phoneText: phone)
            }.value
            if !Task.isCancelled { diff = result }
        }
    }

    private func pagination(_ count: Int) -> some View {
        let pages = max(1, (count + pageSize - 1) / pageSize)
        return HStack(spacing: 4) {
            ObsidianIconButton(systemImage: "chevron.left", help: "上一页", isDisabled: page == 0,
                               palette: palette) { page -= 1 }
            Text("\(page + 1) / \(pages)").font(.caption.monospacedDigit())
            ObsidianIconButton(systemImage: "chevron.right", help: "下一页", isDisabled: page + 1 >= pages,
                               palette: palette) { page += 1 }
        }
    }

    private func diffPage(_ diff: LineDiffResult) -> some View {
        let start = min(page * pageSize, diff.hunks.count)
        let end = min(start + pageSize, diff.hunks.count)
        let digits = max(3, String(diff.hunks.count).count)
        return VStack(alignment: .leading, spacing: 6) {
            ObsidianSectionLabel(title: "Mac 行号  /  手机行号  /  内容", palette: palette)
            ScrollView([.horizontal, .vertical]) {
                if start == end {
                    Text("两端文件均为空").font(.callout)
                } else {
                    Text(render(diff.hunks[start..<end], digits: digits))
                        .font(.system(size: 12, design: .monospaced)).fixedSize().textSelection(.enabled)
                }
            }
            .id(page)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .padding(10).obsidianFieldChrome(palette)
        }
    }

    private func render(_ rows: ArraySlice<LineDiffHunk>, digits: Int) -> AttributedString {
        var text = AttributedString()
        for (index, row) in rows.enumerated() {
            let sign: String
            let tint: RGBColor
            switch row.type {
            case .eq: (sign, tint) = (" ", palette.secondary)
            case .add: (sign, tint) = ("+", palette.success)
            case .del: (sign, tint) = ("-", palette.danger)
            }
            let numbers = lineNumber(row.macLineNo, digits) + " │ " + lineNumber(row.phoneLineNo, digits)
            var line = AttributedString(numbers + " │ " + sign + " " + row.line)
            line.swiftUI.foregroundColor = Color(rgb: tint)
            if row.type != .eq { line.swiftUI.backgroundColor = Color(rgb: tint, opacity: 0.12) }
            if index > 0 { text.append(AttributedString("\n")) }
            text.append(line)
        }
        return text
    }

    private func lineNumber(_ number: Int?, _ digits: Int) -> String {
        let value = number.map(String.init) ?? ""
        return String(repeating: " ", count: max(0, digits - value.count)) + value
    }

    private var editor: some View {
        @Bindable var store = store
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                ObsidianSectionLabel(title: file, palette: palette)
                Spacer()
                ObsidianPillButton(title: "重置为当前 Mac 版", systemImage: "arrow.uturn.backward",
                                   compact: true, isDisabled: !store.canResolveFork, palette: palette) {
                    store.mergeEditorText = detail.currentMac.files[file] ?? ""
                }
            }
            TextEditor(text: $store.mergeEditorText)
                .font(.system(size: 13, design: .monospaced))
                .scrollContentBackground(.hidden).padding(8).obsidianFieldChrome(palette)
                .disabled(!store.canResolveFork || store.mergeSelectedFile != file)
        }
    }
}
