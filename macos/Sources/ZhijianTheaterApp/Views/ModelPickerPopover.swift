import SwiftUI
import ZhijianCore

// MARK: - 模型名解析

/// 将模型展示名拆成「清理后的主名 + 思考档」，并解析来源（官方 / 中转站）。
struct ModelDisplay: Equatable {
    let name: String
    let tier: String?
    let source: String
    let isOfficial: Bool

    static func split(_ raw: String) -> (name: String, tier: String?) { splitModelDisplayName(raw) }

    /// 解析当前会话模型 ID（官方 ID 或 `relay:<站点>:<模型>`）。
    @MainActor static func current(in store: TheaterStore) -> ModelDisplay? {
        let id = store.activeModel
        guard !id.isEmpty else { return nil }
        if id.hasPrefix("relay:") {
            let parts = id.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
            let relayId = parts.count > 1 ? String(parts[1]) : ""
            let model = parts.count > 2 ? String(parts[2]) : id
            let relay = store.relays.first { $0.id == relayId }
            let parsed = split(model)
            let source = relay.map { $0.name.isEmpty ? $0.id : $0.name } ?? relayId
            let effortBadge = parsed.tier ?? relay.flatMap { effortShortLabel($0.reasoningEffort) }
            return ModelDisplay(name: parsed.name, tier: effortBadge, source: source.isEmpty ? "中转" : source,
                                isOfficial: false)
        }
        let label = store.officialModels.first { $0.id == id }.map { $0.label.isEmpty ? $0.id : $0.label } ?? id
        let parsed = split(label)
        return ModelDisplay(name: parsed.name, tier: parsed.tier, source: "官方", isOfficial: true)
    }

    static func effortShortLabel(_ raw: String) -> String? {
        reasoningEffortShortLabel(raw, offLabel: "关思考")
    }
}

/// 输入舱模型胶囊触发器：来源色标 + 完整主名 + 思考档微徽章 + 上下箭头，点击弹出黑曜模型面板。
struct ModelPickerTrigger: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @State private var showModelPicker = false
    @State private var hovering = false

    var body: some View {
        let display = ModelDisplay.current(in: store)
        Button { showModelPicker.toggle() } label: {
            HStack(spacing: 7) {
                if let display {
                    let tint = display.isOfficial ? palette.accent : palette.success
                    Text(display.source).font(.system(size: 10, weight: .semibold)).lineLimit(1)
                        .foregroundStyle(Color(rgb: tint)).padding(.horizontal, 7).frame(height: 18)
                        .background(Capsule().fill(Color(rgb: tint, opacity: 0.15)))
                    Text(display.name).font(.system(size: 12, weight: .medium)).lineLimit(1).truncationMode(.middle)
                        .foregroundStyle(Color(rgb: palette.ink))
                    if let tier = display.tier { ObsidianTag(text: tier, tint: palette.thought, palette: palette) }
                } else {
                    Text("选择模型").font(.system(size: 12, weight: .medium)).foregroundStyle(Color(rgb: palette.muted))
                }
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(Color(rgb: palette.muted))
            }
            .padding(.leading, 4).padding(.trailing, 9).frame(height: 26)
            .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: hovering ? 0.95 : 0.72)))
            .overlay(Capsule().strokeBorder(Color(rgb: palette.borderBase, opacity: hovering ? 0.16 : 0.09), lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 280, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .onHover { hovering = $0 }
        .help(store.activeModel.isEmpty ? "选择模型" : store.activeModel)
        .popover(isPresented: $showModelPicker, arrowEdge: .top) {
            ModelPickerPopover(store: store, palette: palette, isPresented: $showModelPicker)
                .preferredColorScheme(.dark)
        }
    }
}

// MARK: - 模型与渠道面板

struct ModelPickerPopover: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    @Binding var isPresented: Bool
    @State private var query = ""
    @State private var channel = "all"

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            searchField
            channelTabs
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if !store.canCompose {
                        Text("生成中或只读章节暂不可切换模型").font(.system(size: 11.5))
                            .foregroundStyle(Color(rgb: palette.muted))
                    }
                    if channel == "all" || channel == "official" { quotaCard }
                    if channel == "all" || channel == "official" { officialSection }
                    ForEach(enabledRelays) { relay in
                        if channel == "all" || channel == relay.id { relaySection(relay) }
                    }
                }
                .padding(.bottom, 6)
            }
        }
        .padding(16)
        .frame(width: 468, height: 540)
        .background(Color(rgb: palette.surfaceStrong, opacity: 0.97))
        .animation(ObsidianMotion.soft, value: channel)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Text("模型与渠道").font(.system(size: 16, weight: .semibold, design: .serif))
                    .foregroundStyle(Color(rgb: palette.ink))
                Spacer()
                if store.isRefreshingModels { ProgressView().controlSize(.small) }
                ObsidianPillButton(title: store.isRefreshingModels ? "拉取中…" : "拉取最新模型",
                                   systemImage: "arrow.down.circle", style: .primary, compact: true,
                                   isDisabled: store.isRefreshingModels || store.testingRelayId != nil, palette: palette) {
                    Task { await store.refreshModelsAndQuota() }
                }
            }
            if !store.modelRefreshStatus.isEmpty {
                Text(store.modelRefreshStatus).font(.system(size: 11)).lineLimit(1).truncationMode(.middle)
                    .foregroundStyle(Color(rgb: palette.secondary))
                    .padding(.horizontal, 10).frame(height: 22)
                    .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.7)))
                    .help(store.modelRefreshStatus)
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").font(.system(size: 11.5)).foregroundStyle(Color(rgb: palette.muted))
            TextField("按模型名或 ID 搜索", text: $query)
                .textFieldStyle(.plain).font(.system(size: 12.5)).foregroundStyle(Color(rgb: palette.ink))
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Color(rgb: palette.muted))
                }
                .buttonStyle(.plain).help("清空搜索")
            }
        }
        .padding(.horizontal, 10).frame(height: 30)
        .obsidianFieldChrome(palette, cornerRadius: 9)
    }

    private var channelTabs: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 3) {
                channelTab("all", "全部", options(for: "official").count + enabledRelays.map { options(for: "relay:" + $0.id).count }.reduce(0, +))
                channelTab("official", "官方 agy", options(for: "official").count)
                ForEach(enabledRelays) { relay in
                    channelTab(relay.id, relay.name.isEmpty ? relay.id : relay.name, options(for: "relay:" + relay.id).count)
                }
            }
            .padding(3)
        }
        .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.6)))
        .overlay(Capsule().strokeBorder(Color(rgb: palette.borderBase, opacity: 0.08), lineWidth: 1))
    }

    private func channelTab(_ id: String, _ title: String, _ count: Int) -> some View {
        let selected = channel == id
        return Button { channel = id } label: {
            HStack(spacing: 5) {
                Text(title).font(.system(size: 11.5, weight: .semibold)).lineLimit(1)
                Text("\(count)").font(.system(size: 9.5, weight: .bold, design: .rounded)).monospacedDigit()
                    .padding(.horizontal, 5).frame(minWidth: 16, minHeight: 15)
                    .background(Capsule().fill(Color(rgb: selected ? palette.inkOnAccent : palette.muted, opacity: 0.18)))
            }
            .foregroundStyle(Color(rgb: selected ? palette.inkOnAccent : palette.secondary))
            .padding(.horizontal, 10).frame(height: 24)
            .background(Capsule().fill(Color(rgb: palette.accent, opacity: selected ? 0.92 : 0)))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    // MARK: 额度

    @ViewBuilder private var quotaCard: some View {
        if let quota = store.quota, !quota.groups.isEmpty {
            ObsidianGlassCard(palette: palette, cornerRadius: 12, padding: 12) {
                VStack(alignment: .leading, spacing: 9) {
                    HStack {
                        ObsidianSectionLabel(title: "官方额度", systemImage: "gauge.with.dots.needle.33percent", palette: palette)
                        Spacer()
                        if quota.stale { ObsidianTag(text: "缓存", palette: palette) }
                    }
                    ForEach(quota.groups) { group in
                        HStack(alignment: .center, spacing: 10) {
                            Text(group.name.isEmpty ? group.id : group.name).font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(Color(rgb: palette.secondary)).lineLimit(1).frame(width: 92, alignment: .leading)
                            ForEach(group.buckets.prefix(2)) { bucket in quotaBar(bucket) }
                        }
                    }
                }
            }
        }
    }

    private func quotaBar(_ bucket: QuotaBucket) -> some View {
        let fraction = min(1, max(0, Double(bucket.remainingPct) / 100))
        let tint = bucket.remainingPct < 20 ? palette.danger : palette.accent
        return VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(bucket.label.isEmpty ? bucket.window : bucket.label).font(.system(size: 9.5))
                    .foregroundStyle(Color(rgb: palette.muted)).lineLimit(1)
                Spacer(minLength: 2)
                Text("\(bucket.remainingPct)%").font(.system(size: 9.5, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(Color(rgb: tint))
            }
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color(rgb: palette.surfaceElevated))
                    Capsule().fill(LinearGradient(colors: [Color(rgb: tint, opacity: 0.7), Color(rgb: tint)],
                                                  startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(3, proxy.size.width * fraction))
                }
            }
            .frame(height: 4)
        }
        .frame(maxWidth: .infinity)
        .help(bucket.resetTime.isEmpty ? "" : "重置于 \(bucket.resetTime)")
    }

    // MARK: 分组

    @ViewBuilder private var officialSection: some View {
        let families = groupModelsIntoFamilies(options(for: "official"), query: query)
        if !families.isEmpty || query.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    ObsidianSectionLabel(title: "官方 agy", systemImage: "sparkles", palette: palette)
                    ObsidianTag(text: "\(families.count) 个家族", tint: palette.accent, palette: palette)
                }
                .padding(.bottom, 2)
                if families.isEmpty { emptyHint("暂无官方模型，点击右上角「拉取最新模型」") }
                ForEach(families) { family in row(family) }
            }
        }
    }

    @ViewBuilder private func relaySection(_ relay: RelayProfile) -> some View {
        let families = groupModelsIntoFamilies(options(for: "relay:" + relay.id), query: query)
        if !families.isEmpty || query.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                relayHeader(relay)
                relayEffortBar(relay)
                relaySystemModeBar(relay)
                if families.isEmpty { emptyHint("尚未拉取模型，点击「同步在线模型」") }
                ForEach(families) { family in row(family) }
            }
            .padding(.top, 4)
        }
    }

    private func relayHeader(_ relay: RelayProfile) -> some View {
        HStack(spacing: 6) {
            Text(relay.name.isEmpty ? relay.id : relay.name).font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Color(rgb: palette.success)).lineLimit(1)
            Menu {
                ForEach([("openai", "OpenAI 兼容"), ("gemini", "Gemini 原生"), ("anthropic", "Anthropic")], id: \.0) { code, label in
                    Button { Task { await store.updateRelayProtocol(profileId: relay.id, protocolType: code) } } label: {
                        if relay.protocolType.lowercased() == code { Label(label, systemImage: "checkmark") } else { Text(label) }
                    }
                }
            } label: {
                HStack(spacing: 3) {
                    Text(protocolLabel(relay.protocolType)).font(.system(size: 10, weight: .medium))
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .bold))
                }
                .foregroundStyle(Color(rgb: palette.secondary))
                .padding(.horizontal, 7).frame(height: 19)
                .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.72)))
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .disabled(store.testingRelayId != nil || store.isRefreshingModels)
            .help(relay.protocolType.lowercased() == "gemini"
                  ? "若实测缓存命中为 0%，可切 OpenAI 兼容对比" : "切换中转站协议")
            if let latency = relay.lastLatencyMs {
                ObsidianTag(text: "\(latency) ms", tint: latency > 3000 ? palette.danger : palette.success, palette: palette)
            }
            Spacer(minLength: 4)
            if store.testingRelayId == relay.id {
                ProgressView().controlSize(.mini)
            } else {
                ObsidianPillButton(title: "同步在线模型", systemImage: "arrow.triangle.2.circlepath", compact: true,
                                   isDisabled: store.testingRelayId != nil || store.isRefreshingModels, palette: palette) {
                    Task { await store.testAndFetchRelayModels(profileId: relay.id) }
                }
            }
        }
        .padding(.bottom, 1)
        .help(relay.baseUrl)
    }

    private func relayEffortBar(_ relay: RelayProfile) -> some View {
        let current = relay.reasoningEffort.isEmpty ? "auto" : relay.reasoningEffort.lowercased()
        let busy = store.testingRelayId != nil || store.isRefreshingModels
        let options = [("auto", "自动"), ("off", "关"), ("low", "Low"), ("medium", "Med"), ("high", "High"), ("xhigh", "XHigh")]
        return HStack(spacing: 6) {
            Text("思考强度").font(.system(size: 10.5, weight: .medium)).foregroundStyle(Color(rgb: palette.muted))
            HStack(spacing: 2) {
                ForEach(options, id: \.0) { code, label in
                    let active = current == code
                    Button { Task { await store.updateRelayEffort(profileId: relay.id, effort: code) } } label: {
                        Text(label).font(.system(size: 10.5, weight: active ? .semibold : .medium)).lineLimit(1)
                            .foregroundStyle(Color(rgb: active ? palette.inkOnAccent : palette.secondary))
                            .padding(.horizontal, 7).frame(height: 20)
                            .background(Capsule().fill(Color(rgb: palette.accent, opacity: active ? 0.92 : 0)))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy || active)
                }
            }
            .padding(2)
            .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.6)))
            .overlay(Capsule().strokeBorder(Color(rgb: palette.borderBase, opacity: 0.08), lineWidth: 1))
            Spacer(minLength: 0)
        }
        .padding(.bottom, 2)
    }

    private func relaySystemModeBar(_ relay: RelayProfile) -> some View {
        let current = relay.systemPromptMode == "user_turn" ? "user_turn" : "system"
        let busy = store.testingRelayId != nil || store.isRefreshingModels
        let options = [("system", "标准 system"), ("user_turn", "首轮兼容")]
        return HStack(spacing: 6) {
            Text("设定注入").font(.system(size: 10.5, weight: .medium)).foregroundStyle(Color(rgb: palette.muted))
            HStack(spacing: 2) {
                ForEach(options, id: \.0) { code, label in
                    let active = current == code
                    Button { Task { await store.updateRelaySystemPromptMode(profileId: relay.id, mode: code) } } label: {
                        Text(label).font(.system(size: 10.5, weight: active ? .semibold : .medium)).lineLimit(1)
                            .foregroundStyle(Color(rgb: active ? palette.inkOnAccent : palette.secondary))
                            .padding(.horizontal, 7).frame(height: 20)
                            .background(Capsule().fill(Color(rgb: palette.accent, opacity: active ? 0.92 : 0)))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy || active)
                }
            }
            .padding(2)
            .background(Capsule().fill(Color(rgb: palette.surfaceElevated, opacity: 0.6)))
            .overlay(Capsule().strokeBorder(Color(rgb: palette.borderBase, opacity: 0.08), lineWidth: 1))
            Spacer(minLength: 0)
        }
        .padding(.bottom, 2)
        .help("部分反代中转暂不开放 system 覆盖；开「首轮兼容」可保完整人设与高缓存，上游放开后随时切回标准模式")
    }

    /// 多档位家族合并为一行横向档位胶囊；无档位模型保持紧凑单行。
    @ViewBuilder private func row(_ family: ModelFamilyRow) -> some View {
        if let first = family.choices.first, family.choices.count > 1 || !first.shortLabel.isEmpty {
            ModelFamilyTierRow(family: family, activeId: store.activeModel, palette: palette,
                               isDisabled: !store.canCompose, choose: choose)
        } else if let only = family.choices.first {
            ModelPickerRow(title: family.familyName, modelId: only.id, palette: palette,
                           selected: only.id == store.activeModel, isDisabled: !store.canCompose) { choose(only.id) }
        }
    }

    private func choose(_ modelId: String) {
        isPresented = false
        Task { await store.changeModel(modelId) }
    }

    private func emptyHint(_ text: String) -> some View {
        Text(text).font(.system(size: 11.5)).foregroundStyle(Color(rgb: palette.muted)).padding(.vertical, 4)
    }

    // MARK: 数据

    private var enabledRelays: [RelayProfile] { store.relays.filter(\.enabled) }

    private func options(for groupId: String) -> [ModelOption] {
        store.modelGroups.first { $0.id == groupId }?.models ?? []
    }

    private func protocolLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "openai": "OpenAI 兼容"
        case "gemini": "Gemini 原生"
        case "anthropic": "Anthropic"
        case "": "未知协议"
        default: raw
        }
    }
}

/// 无档位单模型行：紧凑主名 + 悬停微亮 + 选中 accent 柔光底与勾选。
private struct ModelPickerRow: View {
    let title: String
    let modelId: String
    let palette: AtmospherePalette
    let selected: Bool
    let isDisabled: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        Button(action: action) {
            HStack(spacing: 8) {
                Circle().fill(Color(rgb: palette.accent)).frame(width: 5, height: 5).opacity(selected ? 1 : 0)
                Text(title).font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                    .foregroundStyle(Color(rgb: selected ? palette.ink : palette.secondary))
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 6)
                Image(systemName: "checkmark").font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(Color(rgb: palette.accent)).opacity(selected ? 1 : 0)
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background(shape.fill(Color(rgb: selected ? palette.accent : palette.surfaceElevated,
                                         opacity: selected ? 0.1 : (hovering ? 0.75 : 0))))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled && !selected ? 0.5 : 1)
        .onHover { hovering = $0 }
        .help(modelId)
    }
}

/// 模型家族单行（38pt）：命中档位时左侧 5pt accent 圆点 + 行底极淡柔光；右侧连体横向档位胶囊，点即切换。
private struct ModelFamilyTierRow: View {
    let family: ModelFamilyRow
    let activeId: String
    let palette: AtmospherePalette
    let isDisabled: Bool
    let choose: (String) -> Void
    @State private var hovering = false

    var body: some View {
        let active = family.choices.contains { $0.id == activeId }
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        HStack(spacing: 8) {
            Circle().fill(Color(rgb: palette.accent)).frame(width: 5, height: 5).opacity(active ? 1 : 0)
            Text(family.familyName).font(.system(size: 12.5, weight: active ? .semibold : .medium))
                .foregroundStyle(Color(rgb: active ? palette.ink : palette.secondary))
                .lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 8)
            HStack(spacing: 2) {
                ForEach(family.choices) { choice in chip(choice, selected: choice.id == activeId) }
            }
            .padding(2)
            .background(Capsule().fill(Color(rgb: palette.bgBottom, opacity: 0.35)))
            .overlay(Capsule().strokeBorder(Color(rgb: palette.borderBase, opacity: 0.08), lineWidth: 1))
        }
        .padding(.horizontal, 10).frame(height: 38)
        .background(shape.fill(Color(rgb: active ? palette.accent : palette.surfaceElevated,
                                     opacity: active ? 0.07 : (hovering ? 0.55 : 0))))
        .contentShape(shape)
        .opacity(isDisabled && !active ? 0.5 : 1)
        .onHover { hovering = $0 }
        .animation(ObsidianMotion.soft, value: hovering)
    }

    private func chip(_ choice: ModelTierChoice, selected: Bool) -> some View {
        let label = choice.shortLabel.isEmpty ? (choice.tierLabel.isEmpty ? "默认" : choice.tierLabel) : choice.shortLabel
        return Button { choose(choice.id) } label: {
            Text(label).font(.system(size: 10.5, weight: .semibold, design: .rounded))
                .foregroundStyle(Color(rgb: selected ? palette.inkOnAccent : palette.secondary, opacity: selected ? 1 : 0.85))
                .padding(.horizontal, 9).frame(minWidth: 34, minHeight: 22)
                .background(Capsule().fill(Color(rgb: palette.accent, opacity: selected ? 1 : 0)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .help(choice.fullLabel)
    }
}
