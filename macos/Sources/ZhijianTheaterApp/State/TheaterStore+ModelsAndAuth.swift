import Foundation
import ZhijianCore

extension TheaterStore {
    public var accessKeyFileURL: URL { client.accessKeyFileURL }

    public func readAccessKeyForUserAction() async throws -> String {
        try await client.readAccessKeyForUserAction()
    }

    func rebuildModelGroups() {
        modelGroups = TheaterStateMachine.modelGroups(models: officialModels, relays: relays)
        modelCatalogRevision += 1
    }

    public func refreshModelsAndQuota() async {
        guard !isRefreshingModels, testingRelayId == nil else { return }
        let connection = connectionGeneration
        isRefreshingModels = true
        modelRefreshStatus = "正在拉取模型与额度…"
        async let models = client.fetchModels(force: true)
        async let profiles = client.fetchRelays()
        async let quotaUpdate = updateQuota(force: true, connection: connection)

        var notices: [String] = []
        var freshModels: [ModelOption]?
        var freshRelays: [RelayProfile]?
        do {
            let fresh = try await models
            freshModels = fresh
            notices.append("官方模型 \(fresh.count) 个")
        } catch { notices.append("官方模型拉取失败（\(message(for: error))）") }
        do {
            let fresh = try await profiles
            freshRelays = fresh
            notices.append("中转站 \(fresh.count) 个")
        } catch { notices.append("中转站拉取失败（\(message(for: error))）") }
        do {
            if try await quotaUpdate {
                notices.append(quota?.stale == true ? "额度为网关缓存" : "额度已刷新")
            }
        } catch { notices.append("额度刷新失败（\(message(for: error))）") }
        guard connection == connectionGeneration else { return }
        if let freshModels { officialModels = freshModels }
        if let freshRelays { relays = freshRelays }
        if freshModels != nil || freshRelays != nil { rebuildModelGroups() }
        modelRefreshStatus = notices.joined(separator: " · ")
        isRefreshingModels = false
    }

    public func testAndFetchRelayModels(profileId: String) async {
        guard !isRefreshingModels, testingRelayId == nil else { return }
        let connection = connectionGeneration
        testingRelayId = profileId
        defer { if connection == connectionGeneration { testingRelayId = nil } }
        modelRefreshStatus = "正在测速并同步在线模型…"
        var savingModels = false
        do {
            let previous = relays.first { $0.id == profileId }
            let previousSet = Set(([previous?.defaultModel ?? ""] + (previous?.models ?? [])).filter { !$0.isEmpty })
            let result = try await client.testRelay(profileId: profileId)
            guard connection == connectionGeneration else { return }
            var nextRelays = result.relays.isEmpty ? relays : result.relays
            var seen = Set<String>()
            let fresh = result.models.filter { !$0.isEmpty && seen.insert($0).inserted }
            if let first = fresh.first {
                let currentDefault = nextRelays.first { $0.id == profileId }?.defaultModel ?? previous?.defaultModel ?? ""
                let nextDefault = fresh.contains(currentDefault) ? currentDefault : first
                savingModels = true
                let saved = try await client.updateRelay(profileId: profileId, models: fresh, defaultModel: nextDefault)
                guard connection == connectionGeneration else { return }
                guard saved.ok else { throw GatewayClientError(message: "网关未确认模型列表已保存") }
                if saved.relays.contains(where: { $0.id == profileId }) {
                    nextRelays = saved.relays
                } else if let savedRelay = saved.relay, savedRelay.id == profileId {
                    if let index = nextRelays.firstIndex(where: { $0.id == profileId }) {
                        nextRelays[index] = savedRelay
                    } else { nextRelays.append(savedRelay) }
                } else {
                    throw GatewayClientError(message: "保存回执中缺少目标中转站")
                }
            } else if let index = nextRelays.firstIndex(where: { $0.id == profileId }) {
                nextRelays[index].applyTestResult(result)
            }
            guard connection == connectionGeneration else { return }
            relays = nextRelays
            rebuildModelGroups()
            let updated = relays.first { $0.id == profileId }
            let listed = updated.map { [$0.defaultModel] + $0.models } ?? fresh
            let liveSet = Set(listed.filter { !$0.isEmpty })
            let pruned = previousSet.subtracting(liveSet).count
            var details = ["测速通过"]
            if let latency = result.latencyMs { details.append("\(latency)ms") }
            details.append("\(liveSet.count) 个在线模型")
            if pruned > 0 { details.append("已清理 \(pruned) 个下架") }
            modelRefreshStatus = details.joined(separator: " · ")
        } catch {
            guard connection == connectionGeneration else { return }
            if (error as? GatewayClientError)?.status == 401 { report(error); return }
            let stage = savingModels ? "中转已连通，模型列表保存失败" : "中转测速失败"
            modelRefreshStatus = "\(stage)（\(message(for: error))）"
        }
    }

    public func updateRelayEffort(profileId: String, effort: String) async {
        guard ["auto", "off", "low", "medium", "high", "xhigh"].contains(effort),
              !isRefreshingModels, testingRelayId == nil else { return }
        let connection = connectionGeneration
        testingRelayId = profileId
        defer { if connection == connectionGeneration { testingRelayId = nil } }
        do {
            let saved = try await client.updateRelay(profileId: profileId, reasoningEffort: effort)
            guard connection == connectionGeneration else { return }
            if !saved.relays.isEmpty { relays = saved.relays }
            rebuildModelGroups()
            let name = relays.first { $0.id == profileId }?.name ?? profileId
            modelRefreshStatus = "已更新「\(name)」思考强度为 \(Self.effortDisplayLabel(effort))"
        } catch {
            guard connection == connectionGeneration else { return }
            modelRefreshStatus = "思考强度更新失败（\(message(for: error))）"
        }
    }

    public func updateRelayProtocol(profileId: String, protocolType: String) async {
        guard ["openai", "gemini", "anthropic"].contains(protocolType),
              !isRefreshingModels, testingRelayId == nil else { return }
        let connection = connectionGeneration
        testingRelayId = profileId
        defer { if connection == connectionGeneration { testingRelayId = nil } }
        do {
            let saved = try await client.updateRelay(profileId: profileId, protocolType: protocolType)
            guard connection == connectionGeneration else { return }
            if !saved.relays.isEmpty { relays = saved.relays }
            rebuildModelGroups()
            let name = relays.first { $0.id == profileId }?.name ?? profileId
            modelRefreshStatus = "已切换「\(name)」协议为 \(protocolType)"
        } catch {
            guard connection == connectionGeneration else { return }
            modelRefreshStatus = "协议切换失败（\(message(for: error))）"
        }
    }

    public func updateRelaySystemPromptMode(profileId: String, mode: String) async {
        guard ["system", "user_turn"].contains(mode),
              !isRefreshingModels, testingRelayId == nil else { return }
        let connection = connectionGeneration
        testingRelayId = profileId
        defer { if connection == connectionGeneration { testingRelayId = nil } }
        do {
            let saved = try await client.updateRelay(profileId: profileId, systemPromptMode: mode)
            guard connection == connectionGeneration else { return }
            if !saved.relays.isEmpty { relays = saved.relays }
            rebuildModelGroups()
            let name = relays.first { $0.id == profileId }?.name ?? profileId
            let label = mode == "user_turn" ? "首轮兼容" : "标准 system"
            modelRefreshStatus = "已切换「\(name)」设定注入为 \(label)"
        } catch {
            guard connection == connectionGeneration else { return }
            modelRefreshStatus = "设定注入模式切换失败（\(message(for: error))）"
        }
    }

    private static func effortDisplayLabel(_ raw: String) -> String {
        reasoningEffortShortLabel(raw) ?? raw
    }
}
