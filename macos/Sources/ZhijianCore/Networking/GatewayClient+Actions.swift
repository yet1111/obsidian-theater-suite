import Foundation

extension GatewayClient {
    public func fetchModels(force: Bool = false) async throws -> [ModelOption] {
        try await json(ModelsResponse.self, "models", query: force ? ["refresh": "1"] : [:]).models
    }

    public func fetchRelays() async throws -> [RelayProfile] {
        try await json(RelaysResponse.self, "relays").relays
    }

    public func testRelay(profileId: String) async throws -> RelayTestResponse {
        try await json(RelayTestResponse.self, "relays/test", body: ["id": .string(profileId)])
    }

    public func updateRelay(profileId: String, models: [String]? = nil, defaultModel: String? = nil,
                            reasoningEffort: String? = nil, protocolType: String? = nil,
                            systemPromptMode: String? = nil) async throws -> RelayUpsertResponse {
        var body: [String: JSONValue] = ["id": .string(profileId)]
        if let models { body["models"] = .array(models.map(JSONValue.string)) }
        if let defaultModel { body["defaultModel"] = .string(defaultModel) }
        if let reasoningEffort { body["reasoningEffort"] = .string(reasoningEffort) }
        if let protocolType { body["protocol"] = .string(protocolType) }
        if let systemPromptMode { body["systemPromptMode"] = .string(systemPromptMode) }
        return try await json(RelayUpsertResponse.self, "relays/upsert", body: body)
    }

    public func createSession(project: String, title: String, model: String) async throws -> SessionCreateResponse {
        try await json(SessionCreateResponse.self, "sessions/create", body: [
            "project": .string(project), "title": .string(title), "model": .string(model)
        ])
    }

    public func updateSession(sessionId: String, source: String, title: String? = nil, archived: Bool? = nil,
                              model: String? = nil) async throws {
        var body: [String: JSONValue] = ["sessionId": .string(sessionId), "source": .string(source)]
        body["title"] = title.map(JSONValue.string)
        body["archived"] = archived.map(JSONValue.bool)
        body["model"] = model.map(JSONValue.string)
        try await command("sessions/update", body: body)
    }

    public func selectSwipeVariant(sessionId: String, msgId: String, variantId: String) async throws {
        try await command("chat/swipe/select", body: [
            "sessionId": .string(sessionId), "msgId": .string(msgId), "variantId": .string(variantId)
        ])
    }

    public func cancelChat(sessionId: String, taskId: String = "", requestId: String = "") async throws {
        var body: [String: JSONValue] = ["sessionId": .string(sessionId)]
        if !taskId.isEmpty { body["taskId"] = .string(taskId) }
        if !requestId.isEmpty { body["requestId"] = .string(requestId) }
        try await command("chat/cancel", body: body)
    }

    public func suggest(project: String, sessionId: String, model: String, draftHint: String) async throws -> SuggestResponse {
        try await json(SuggestResponse.self, "suggest", body: [
            "project": .string(project), "sessionId": .string(sessionId), "model": .string(model),
            "mode": .string("options"), "draftHint": .string(draftHint)
        ])
    }

    public func rehearse(project: String, sessionId: String, model: String, draftAction: String) async throws -> RehearseResponse {
        try await json(RehearseResponse.self, "rehearse", body: [
            "project": .string(project), "sessionId": .string(sessionId), "model": .string(model),
            "draftAction": .string(draftAction)
        ])
    }

    public func savePrefs(project: String, bgEnabled: Bool, bgImage: String) async throws {
        try await command("prefs", body: [
            "project": .string(project), "bgEnabled": .bool(bgEnabled), "bgImage": .string(bgImage),
            "mobileBgImage": .string(bgImage)
        ])
    }

    public func generateScene(project: String, sessionId: String, style: String, framing: String, aspect: String) async throws {
        try await command("scene/generate", body: [
            "project": .string(project), "sessionId": .string(sessionId), "style": .string(style),
            "framing": .string(framing), "aspect": .string(aspect)
        ])
    }

    public func fetchForks(includeResolved: Bool = false) async throws -> ForkListResponse {
        try await json(ForkListResponse.self, "desktop/forks", query: ["includeResolved": includeResolved ? "1" : "0"])
    }

    public func fetchForkDetail(bookId: String, forkId: String) async throws -> ForkDetailResponse {
        try await json(ForkDetailResponse.self, "desktop/forks/detail", query: ["bookId": bookId, "forkId": forkId])
    }

    public func resolveFork(action: ForkResolveAction, bookId: String, forkId: String, expectedMacRev: String,
                            opId: String, mergedFiles: [String: String]? = nil) async throws -> ForkResolveResponse {
        var body: [String: JSONValue] = [
            "action": .string(action.rawValue), "bookId": .string(bookId), "forkId": .string(forkId),
            "expectedMacRev": .string(expectedMacRev), "opId": .string(opId)
        ]
        if action.rawValue == "manual_merge" {
            let files = try validateMergedFiles(mergedFiles ?? [:])
            body["mergedFiles"] = .object(files.mapValues(JSONValue.string))
        }
        return try await json(ForkResolveResponse.self, "desktop/forks/resolve", body: body)
    }

    public func proposeArchive(project: String, sessionId: String, model: String) async throws -> ArchiveProposal {
        try await json(ArchiveProposal.self, "desktop/archive/propose", body: [
            "project": .string(project), "sessionId": .string(sessionId), "model": .string(model)
        ])
    }

    public func commitArchive(project: String, sessionId: String, coveredTurns: [ArchiveCoveredTurn],
                              rawEnvelope: String) async throws -> ArchiveCommitResponse {
        // The gateway reads the idempotent opId from the exact envelope returned by propose.
        let turns: [JSONValue] = coveredTurns.map {
            .object(["id": .string($0.id), "role": .string($0.role), "text": .string($0.text)])
        }
        return try await json(ArchiveCommitResponse.self, "desktop/archive/commit", body: [
            "project": .string(project), "sessionId": .string(sessionId),
            "coveredTurns": .array(turns), "rawEnvelope": .string(rawEnvelope)
        ])
    }

    public func deleteNovel(project: String, expectedName: String = "") async throws -> DeleteNovelResponse {
        var body: [String: JSONValue] = ["project": .string(project)]
        if !expectedName.isEmpty { body["expectedName"] = .string(expectedName) }
        return try await json(DeleteNovelResponse.self, "desktop/novels/delete", body: body)
    }
}
