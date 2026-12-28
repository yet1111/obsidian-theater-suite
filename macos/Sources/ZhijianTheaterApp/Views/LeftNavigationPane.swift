import SwiftUI
import ZhijianCore

struct LeftNavigationPane: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @State private var addingChapter = false
    @State private var chapterTitle = ""
    @State private var creatingChapter = false
    @State private var refreshingQuota = false
    @State private var hoveredNovelId: String?
    @State private var hoveredTrashNovelId: String?
    @State private var pendingDeleteNovel: NovelSummary?

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 9) {
                    ObsidianSectionLabel(title: "书架", systemImage: "books.vertical", palette: palette)
                    ForEach(store.novels) { novel in novelCard(novel) }
                    if store.novels.isEmpty { hint("书架暂无小说") }
                    ObsidianHairline(palette: palette).padding(.vertical, 6)
                    chapterHeading
                    chapterFilter
                    if let project = store.view?.project.id {
                        ForEach(store.visibleChapters, id: \.navigationIdentity) { chapter in
                            chapterRow(chapter, project: project)
                        }
                        if store.visibleChapters.isEmpty { hint("当前筛选下暂无章节") }
                    }
                }
                .padding(14)
            }
            footer
        }
        .foregroundStyle(Color(rgb: palette.ink))
        .onChange(of: store.view?.project.id) { addingChapter = false }
        .alert(
            deleteAlertTitle,
            isPresented: deleteAlertBinding,
            presenting: pendingDeleteNovel
        ) { novel in
            Button("取消", role: .cancel) { pendingDeleteNovel = nil }
            Button("移至废纸篓", role: .destructive) {
                pendingDeleteNovel = nil
                Task { _ = await store.deleteNovel(novel) }
            }
        } message: { _ in
            Text("小说文件夹将移入废纸篓。关联的 App 会话和本机草稿会被删除，取回文件夹也无法恢复这些内容。")
        }
    }

    private var deleteAlertTitle: String {
        guard let novel = pendingDeleteNovel else { return "" }
        let title = novel.title.isEmpty ? novel.name : novel.title
        return "将《\(title)》移至废纸篓？"
    }

    private var deleteAlertBinding: Binding<Bool> {
        Binding(
            get: { pendingDeleteNovel != nil },
            set: { shown in if !shown { pendingDeleteNovel = nil } }
        )
    }

    private func novelCard(_ novel: NovelSummary) -> some View {
        let selected = store.view?.project.id == novel.id
        let generating = novel.isGenerating || (selected && store.isStreaming)
        let deleting = store.deletingNovelId == novel.id
        let deleteDisabled = generating || store.deletingNovelId != nil
        let title = novel.title.isEmpty ? novel.name : novel.title
        let stage = novel.stageLabel.isEmpty ? novel.stage?.displayString : novel.stageLabel
        let metadata = [stage, novel.storyDate, novel.version.map { "v\($0)" }]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        return ZStack(alignment: .topTrailing) {
            Button {
                guard !selected, !deleting else { return }
                Task { await store.navigate(project: novel.id) }
            } label: {
                ObsidianGlassCard(palette: palette, cornerRadius: 13, strong: selected, padding: 10) {
                    HStack(alignment: .top, spacing: 10) {
                        GatewayAsyncImage(store: store, urlPath: novel.heroineAvatarUrl, palette: palette, tier: .thumbnail,
                                          focus: UnitPoint(x: 0.5, y: 0.2), placeholderSymbol: "person.fill")
                            .frame(width: 45, height: 58)
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(title)
                                    .font(.system(size: 14, weight: .semibold, design: .serif)).lineLimit(2)
                                Spacer(minLength: 0)
                            }
                            .padding(.trailing, 24)
                            if !metadata.isEmpty { hint(metadata) }
                            if !novel.stopPoint.isEmpty { hint(novel.stopPoint).lineLimit(2) }
                        }
                    }
                }
                .overlay {
                    if selected {
                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                            .strokeBorder(Color(rgb: palette.accent, opacity: 0.55))
                    }
                }
            }
            .buttonStyle(.plain)
            novelTrailingControl(novel: novel, title: title, selected: selected,
                                 generating: generating, deleting: deleting, disabled: deleteDisabled)
                .padding(.top, 7)
                .padding(.trailing, 7)
        }
        .onHover { hovering in
            hoveredNovelId = hovering ? novel.id : (hoveredNovelId == novel.id ? nil : hoveredNovelId)
        }
        .contextMenu {
            Button(role: .destructive) { pendingDeleteNovel = novel } label: {
                Label("移至废纸篓…", systemImage: "trash")
            }
            .disabled(deleteDisabled)
        }
    }

    @ViewBuilder
    private func novelTrailingControl(novel: NovelSummary, title: String, selected: Bool,
                                      generating: Bool, deleting: Bool, disabled: Bool) -> some View {
        if generating {
            generationDot.padding(6)
        } else if deleting {
            ProgressView().controlSize(.mini).padding(5)
        } else {
            let hovered = hoveredTrashNovelId == novel.id
            let cardHighlighted = hoveredNovelId == novel.id || selected
            Button { pendingDeleteNovel = novel } label: {
                Image(systemName: "trash")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Color(rgb: hovered ? palette.danger : palette.muted))
                    .frame(width: 24, height: 24)
                    .background {
                        if hovered {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color(rgb: palette.danger, opacity: 0.14))
                        }
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(hovered ? 1 : (cardHighlighted ? 0.85 : 0.42))
            .disabled(disabled)
            .help("将《\(title)》移至废纸篓")
            .accessibilityLabel("移至废纸篓 \(title)")
            .onHover { isHovering in
                hoveredTrashNovelId = isHovering ? novel.id : (hoveredTrashNovelId == novel.id ? nil : hoveredTrashNovelId)
            }
        }
    }

    private var chapterHeading: some View {
        HStack {
            ObsidianSectionLabel(title: "章节列表", systemImage: "list.bullet", palette: palette)
            Spacer()
            ObsidianPillButton(title: "新章节", systemImage: "plus", compact: true,
                               isDisabled: store.view == nil || creatingChapter, palette: palette) {
                chapterTitle = ""
                addingChapter = true
            }
            .popover(isPresented: $addingChapter) {
                VStack(alignment: .leading, spacing: 12) {
                    TextField("章节标题（可留空）", text: $chapterTitle)
                        .textFieldStyle(.plain).padding(8).obsidianFieldChrome(palette)
                        .onSubmit(createChapter)
                    ObsidianPillButton(title: "创建章节", style: .primary, palette: palette, action: createChapter)
                }
                .padding(14).frame(width: 235).background(Color(rgb: palette.surfaceStrong))
            }
        }
    }

    private func createChapter() {
        guard addingChapter, !creatingChapter else { return }
        let title = chapterTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        addingChapter = false
        creatingChapter = true
        Task {
            defer { creatingChapter = false }
            await store.createChapter(title: title)
        }
    }

    private var chapterFilter: some View {
        @Bindable var store = store
        return Picker("章节来源", selection: $store.chapterFilter) {
            ForEach(ChapterFilter.allCases, id: \.self) { filter in
                Text(filter.title).tag(filter)
            }
        }
        .pickerStyle(.segmented).labelsHidden()
    }

    private func chapterRow(_ chapter: SessionSummary, project: String) -> some View {
        let selected = store.chapterKey == ChapterKey(projectId: project, source: chapter.source, sessionId: chapter.id)
        let kind = ChapterKind(session: chapter)
        return Button {
            Task { await store.navigate(project: project, sessionId: chapter.id, source: chapter.source) }
        } label: {
            ObsidianGlassCard(palette: palette, cornerRadius: 10, highlightEdge: selected ? .leading : nil,
                              edgeTint: palette.accent, padding: 9) {
                VStack(alignment: .leading, spacing: 5) {
                    HStack {
                        Text(chapter.title.isEmpty ? "未命名章节" : chapter.title).font(.callout).lineLimit(2)
                        Spacer(minLength: 0)
                        if chapter.isGenerating || (selected && store.isStreaming) { generationDot }
                    }
                    HStack {
                        ObsidianTag(text: kind.title, tint: kind == .fork ? palette.accent : palette.muted,
                                    palette: palette)
                        hint("\(chapter.turns) 回合")
                    }
                }
            }
        }
        .buttonStyle(.plain)
    }

    private var generationDot: some View {
        ObsidianBreathingDot(tint: palette.success).accessibilityLabel("正在生成")
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 8) {
            ObsidianHairline(palette: palette)
            HStack {
                Circle().fill(Color(rgb: store.sseStatusText.contains("已连接") ? palette.success : palette.muted))
                    .frame(width: 7, height: 7)
                hint(store.sseStatusText.isEmpty ? "等待事件连接" : store.sseStatusText)
            }
            quotaButton
            HStack {
                ObsidianPillButton(title: "回家分叉合并台", systemImage: "arrow.triangle.branch",
                                   compact: true, isDisabled: store.connectionState != .connected, palette: palette) {
                    Task { await store.openMergeDesk() }
                }
                ObsidianTag(text: "\(store.pendingForksCount) 待审", tint: palette.accent, palette: palette)
            }
        }
        .padding(.horizontal, 14).padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: palette.surfaceStrong, opacity: 0.92))
    }

    private var quotaButton: some View {
        Button {
            refreshingQuota = true
            Task {
                defer { refreshingQuota = false }
                await store.refreshQuota(force: true)
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text("官方额度").fontWeight(.semibold)
                    if store.quota?.stale == true { Text("缓存") }
                    Spacer()
                    Image(systemName: "arrow.clockwise")
                }
                if let quota = store.quota, !quota.groups.isEmpty {
                    ForEach(Array(quota.groups.enumerated()), id: \.offset) { _, group in
                        let name = group.name.isEmpty ? group.id : group.name
                        let buckets = group.buckets.map { bucket in
                            "\(bucket.label.isEmpty ? bucket.window : bucket.label) \(bucket.remainingPct)%"
                        }
                        Text("\(name) · \(buckets.isEmpty ? "暂无额度" : buckets.joined(separator: " / "))")
                    }
                } else {
                    Text("暂无额度数据")
                }
            }
            .font(.caption).monospacedDigit().foregroundStyle(Color(rgb: palette.secondary))
            .padding(.horizontal, 14).padding(.vertical, 6)
            .obsidianFieldChrome(palette)
        }
        .buttonStyle(.plain).help("刷新官方剩余额度").disabled(refreshingQuota || store.connectionState != .connected)
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(Color(rgb: palette.muted))
    }
}

private extension SessionSummary {
    var navigationIdentity: [String] { [source, id] }
}

private extension ChapterKind {
    var title: String {
        switch self {
        case .app: "手机"
        case .fork: "离线分叉"
        case .desktop: "桌面只读"
        }
    }
}

private extension ChapterFilter {
    var title: String {
        switch self {
        case .all: "全部"
        case .app: "手机"
        case .fork: "分叉"
        case .desktop: "桌面"
        }
    }
}
