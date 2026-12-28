import SwiftUI
import ZhijianCore

struct RightInspectorPane: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @State private var tab = Tab.status

    private enum Tab: String, CaseIterable {
        case status = "状态", lore = "世界书", gallery = "相册"
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("检查器", selection: $tab) {
                ForEach(Tab.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented).labelsHidden().padding(14)
            ObsidianHairline(palette: palette)
            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        switch tab {
                        case .status: status
                        case .lore: lore(reader)
                        case .gallery: gallery
                        }
                    }
                    .padding(14)
                }
                .id(tab)
            }
        }
        .foregroundStyle(Color(rgb: palette.ink))
    }

    @ViewBuilder private var status: some View {
        section("关系与进度总览", symbol: "chart.bar") {
            if store.relationOverview.isEmpty { hint("暂无关系与进度记录") }
            ForEach(store.relationOverview) { field in
                ObsidianKeyValueRow(title: field.label, value: field.value, titleWidth: 74, palette: palette)
            }
        }
        section("约定与已解锁事实", symbol: "bookmark") {
            if store.relationFacts.isEmpty { hint("暂无约定或已解锁事实") }
            ForEach(Array(store.relationFacts.enumerated()), id: \.offset) { index, fact in
                if index > 0 { ObsidianHairline(palette: palette) }
                Text(fact).font(.callout).foregroundStyle(Color(rgb: palette.secondary)).textSelection(.enabled)
            }
        }
        section("配角记忆", symbol: "person.2") {
            if store.castActors.isEmpty { hint("暂无配角记忆") }
            ForEach(store.castActors) { actor in
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(actor.fields.keys.sorted(), id: \.self) { key in
                            if let value = actor.fields[key] {
                                ObsidianKeyValueRow(title: key, value: value.displayString,
                                                    titleWidth: 80, palette: palette)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 6)
                } label: {
                    Text(actor.name).font(.callout.weight(.medium))
                }
            }
        }
    }

    @ViewBuilder private func lore(_ reader: ScrollViewProxy) -> some View {
        let lore = store.view?.lore
        ObsidianTag(text: "\(lore?.hitCount ?? 0) 命中 / \(lore?.totalCount ?? 0) 条",
                    tint: palette.accent, palette: palette)
            .id("lore-top")
        if !store.loreEntryTitle.isEmpty {
            ObsidianGlassCard(palette: palette, strong: true, highlightEdge: .leading, edgeTint: palette.accent) {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .top) {
                        Text(store.loreEntryTitle).font(.headline)
                        Spacer()
                        ObsidianIconButton(systemImage: "xmark", help: "关闭条文", palette: palette,
                                           action: store.closeLoreEntry)
                    }
                    ObsidianHairline(palette: palette)
                    ProseBlockView(text: store.loreEntryContent, palette: palette, fontSize: .sm).equatable()
                }
            }
        }
        if lore?.cards.isEmpty != false { hint("当前章节暂无世界书条目") }
        ForEach(lore?.cards ?? [], id: \.entryKey) { card in
            Button {
                withAnimation(ObsidianMotion.soft) { reader.scrollTo("lore-top", anchor: .top) }
                Task { await store.openLoreEntry(card) }
            } label: {
                ObsidianGlassCard(palette: palette, cornerRadius: 13, padding: 12) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(card.title.isEmpty ? card.file : card.title).font(.headline)
                        HStack {
                            ObsidianTag(text: card.lastHitTurn.map { "第 \($0) 回合命中" } ?? "未命中",
                                        tint: card.lastHitTurn == nil ? palette.muted : palette.success, palette: palette)
                            hint("冷却 \(card.cooldownLeft) 回合")
                        }
                        if !card.keywords.isEmpty {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 70))], alignment: .leading) {
                                ForEach(Array(card.keywords.enumerated()), id: \.offset) { _, word in
                                    ObsidianTag(text: word, palette: palette).help(word)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private var gallery: some View {
        sceneWorkshop
        if store.galleryItems.isEmpty {
            hint("暂无剧照")
        } else {
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                ForEach(store.galleryItems) { item in thumbnail(item) }
            }
        }
    }

    private var sceneWorkshop: some View {
        @Bindable var store = store
        return section("剧照工坊", symbol: "camera.aperture") {
            scenePicker("画风", $store.sceneStyle, [("cinematic", "电影"), ("illustration", "插画"), ("film", "胶片")])
            scenePicker("构图", $store.sceneFraming, [("duo", "双人"), ("heroine", "女主"), ("scenery", "风景")])
            scenePicker("画幅", $store.sceneAspect, [("landscape", "横幅"), ("portrait", "竖幅"), ("square", "方形")])
            HStack {
                if store.isGeneratingScene { ProgressView().controlSize(.small) }
                Spacer()
                ObsidianPillButton(title: store.isGeneratingScene ? "正在生成…" : "生成剧照",
                                   systemImage: "camera", style: .primary,
                                   isDisabled: store.view == nil || store.isGeneratingScene, palette: palette) {
                    Task { await store.generateScene() }
                }
            }
        }
    }

    private func scenePicker(_ label: String, _ selection: Binding<String>,
                             _ options: [(key: String, label: String)]) -> some View {
        HStack(spacing: 10) {
            hint(label)
            Picker(label, selection: selection) {
                ForEach(options, id: \.key) { Text($0.label).tag($0.key) }
            }
            .pickerStyle(.segmented).labelsHidden()
            .disabled(store.isGeneratingScene)
        }
    }

    private func thumbnail(_ item: GalleryImage) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            ZStack(alignment: .bottomTrailing) {
                Button {
                    store.selectedLightboxItem = item
                } label: {
                    GatewayAsyncImage(store: store, urlPath: item.thumbUrl, palette: palette, tier: .thumbnail,
                                      focus: UnitPoint(x: 0.5, y: 0.25))
                        .frame(height: 98).clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain).accessibilityLabel("查看高清图，\(item.label)")
                ObsidianIconButton(systemImage: "photo.on.rectangle", help: "设为底图", palette: palette) {
                    Task { await store.setBackground(item, enabled: true) }
                }
                .background(Color(rgb: palette.surfaceStrong), in: RoundedRectangle(cornerRadius: 7))
                .accessibilityLabel("设为底图，\(item.label)").padding(4)
            }
            hint(item.label).lineLimit(1).help(item.label)
        }
    }

    private func section<Content: View>(_ title: String, symbol: String,
                                       @ViewBuilder content: @escaping () -> Content) -> some View {
        ObsidianGlassCard(palette: palette, cornerRadius: 14, padding: 12) {
            VStack(alignment: .leading, spacing: 10) {
                ObsidianSectionLabel(title: title, systemImage: symbol, palette: palette)
                content()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func hint(_ text: String) -> some View {
        Text(text).font(.caption).foregroundStyle(Color(rgb: palette.muted))
    }
}

private extension LoreCard {
    var entryKey: String { id.isEmpty ? file : id }
}
