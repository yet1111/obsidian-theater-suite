import Foundation
import Observation
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

private actor StoreGateway {
    struct Reply {
        let status: Int
        let data: Data
        let mime: String
    }

    static let shared = StoreGateway()
    private var calls: [String: [[String: JSONValue]]] = [:]
    private var pending: [String: CheckedContinuation<Void, Never>] = [:]
    private var arrived: Set<String> = []
    private var delayedRoutes: [String: String] = [:]
    private var quotaFailures: Set<String> = []
    private var waiters: [String: CheckedContinuation<Void, Never>] = [:]

    func waitForSlowRead(_ host: String) async {
        if !arrived.contains(host) { await withCheckedContinuation { waiters[host] = $0 } }
    }

    func delayNext(_ route: String, host: String) { delayedRoutes[host] = route }
    func rejectNextQuota(_ host: String) { quotaFailures.insert(host) }

    func release(_ host: String) { pending.removeValue(forKey: host)?.resume() }
    func bodies(_ host: String, _ route: String) -> [[String: JSONValue]] { calls[host + route] ?? [] }

    func respond(host: String, route: String, query: [String: String], body: [String: JSONValue]) async -> Reply {
        calls[host + route, default: []].append(body)
        let count = bodies(host, route).count
        let session = query["sessionId"] ?? "one"
        func json(_ value: [String: JSONValue], _ status: Int = 200) -> Reply {
            Reply(status: status, data: try! JSONEncoder().encode(value), mime: "application/json")
        }
        func delayRead() async {
            arrived.insert(host)
            waiters.removeValue(forKey: host)?.resume()
            await withCheckedContinuation { pending[host] = $0 }
        }
        if delayedRoutes[host] == route {
            delayedRoutes.removeValue(forKey: host)
            await delayRead()
        }
        switch route {
        case "bootstrap":
            return json(["ok": .bool(true), "models": .array([.object(["id": .string("older")])])])
        case "models":
            guard query == ["refresh": "1"] else { return json([:], 400) }
            return json(["ok": .bool(true), "models": .array([.object(["id": .string("fresh")])])])
        case "quota":
            guard query == ["force": "1"] else { return json([:], 400) }
            if quotaFailures.remove(host) != nil { return json([:], 401) }
            return json(["ok": .bool(true), "remainingCredits": .int(42), "stale": .bool(true)])
        case "relays":
            return json(["ok": .bool(true), "relays": .array([.object([
                "id": .string("station"), "models": .array([.string("first")]),
                "baseUrl": .string("https://relay.invalid"), "lastLatencyMs": .int(315),
                "reasoningEffort": .string("high"), "hasApiKey": .bool(true), "apiKeyMasked": .string("***")
            ])])])
        case "relays/test":
            if body["id"] == .string("slow") { await delayRead() }
            if body["id"] == .string("unavailable") { return json(["error": .string("private upstream detail")], 503) }
            let relays: [JSONValue] = count == 1 ? [] : [.object([
                "id": .string("station"), "name": .string("更新站名"), "defaultModel": .string("delisted"),
                "models": .array([.string("delisted"), .string("first")])
            ])]
            return json(["ok": .bool(true), "latencyMs": .int(230), "relays": .array(relays),
                         "models": .array([.string("first"), .string("next"), .string("next")])])
        case "relays/upsert":
            let models = body["models"]?.arrayValue ?? [.string("first"), .string("next")]
            let defModel = body["defaultModel"]?.stringValue ?? "first"
            let effort = body["reasoningEffort"]?.stringValue ?? "high"
            let proto = body["protocol"]?.stringValue ?? "openai"
            let updated: JSONValue = .object([
                "id": .string("station"), "name": .string("更新站名"), "protocol": .string(proto),
                "defaultModel": .string(defModel), "models": .array(models), "reasoningEffort": .string(effort),
                "lastLatencyMs": .int(230), "enabled": .bool(true)
            ])
            return json(["ok": .bool(true), "relay": updated, "relays": .array([updated])])
        case "image":
            await delayRead()
            return Reply(status: 200, data: Data("avatar".utf8), mime: "image/png")
        case "desktop/forks":
            let row: JSONValue = .object(["bookId": .string("book"), "forkId": .string("fork")])
            let remains = bodies(host, "desktop/forks/resolve").last?["action"] != .string("adopt_phone")
            return json(["forks": .array(remains ? [row] : []), "totalPendingCount": .int(remains ? 1 : 0)])

        case "theater":
            if session == "burst", count > 1 {
                let message: JSONValue = .object(["id": .string("reply"), "role": .string("assistant"),
                    "usage": .object(["input_tokens": .int(5), "cache_read_tokens": .int(95)])])
                return json(["project": .object(["id": .string("book")]), "activeSource": .string("app"),
                             "activeSessionId": .string(session), "canSend": .bool(true), "messages": .array([message])])
            }
            if session == "slow" { await delayRead() }
            return json(["project": .object(["id": .string("book")]), "activeSource": .string("app"),
                         "activeSessionId": .string(session), "activeModel": .string("model"), "canSend": .bool(true),
                         "messages": .array(count > 1 ? [.object(["id": .string("persisted")])] : [])])
        case "sync/bundle": return json(["archive": .object(["files": .object([:])])])
        case "desktop/forks/detail":
            return json(["fork": .object(["bookId": .string("book"), "forkId": .string("fork")]),
                         "currentMac": .object(["rev": .string("rev-\(count)"),
                                                "files": .object(["record.md": .string("baseline")])])])
        case "desktop/forks/resolve":
            if body["action"] != .string("manual_merge") { return json(["errorCode": .string("FORK_ALREADY_RESOLVED")], 409) }
            return json(["errorCode": .string(count == 2 ? "EXTERNAL_CONFLICT" : "FAILURE")], count == 2 ? 409 : 503)
        case "desktop/archive/propose":
            let raw = #"{"opId":"op-\#(count)","baseRev":"rev-\#(count)"}"#
            return json(["bookId": .string("book"), "projectId": .string("book"), "sessionId": .string("one"),
                         "opId": .string("op-\(count)"), "rawEnvelope": .string(raw),
                         "coveredTurns": .array([.object(["id": .string("u"), "role": .string("user"), "text": .string("话")])])])
        case "desktop/archive/commit":
            return json(["errorCode": .string(count == 1 ? "FAILURE" : "EXTERNAL_CONFLICT")], count == 1 ? 503 : 409)
        case "chat/stream", "chat/resume":
            if body["sessionId"] == .string("burst") {
                let frames = (1...48).map { "id: \($0)\nevent: delta\ndata: {\"text\":\"字\($0)👩🏽‍🚀\"}\n\n" }
                let done = "id: 49\nevent: done\ndata: {}\n\n"
                return Reply(status: 200, data: Data((frames.joined() + done).utf8), mime: "text/event-stream")
            }
            if route == "chat/stream", body["message"] == .string("触发错误回滚") || body["message"] == .string("错误且用户重打") {
                let errFrame = "id: 1\nevent: error\ndata: {\"taskId\":\"task\",\"sessionId\":\"one\",\"error\":\"empty\"}\n\n"
                return Reply(status: 200, data: Data(errFrame.utf8), mime: "text/event-stream")
            }
            let frames = route == "chat/stream"
                ? "id: 1\nevent: delta\ndata: {\"taskId\":\"task\",\"sessionId\":\"one\",\"text\":\"首句\"}\n\n"
                : "id: 2\nevent: done\ndata: {\"taskId\":\"task\",\"sessionId\":\"one\",\"text\":\"终句\"}\n\n"
            return Reply(status: 200, data: Data(frames.utf8), mime: "text/event-stream")
        default: return json(["ok": .bool(false)], 404)
        }
    }
}

private final class StoreProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 2048)
            while true {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n <= 0 { break }
                data.append(contentsOf: buffer.prefix(n))
            }
        }
        let body = (try? JSONDecoder().decode([String: JSONValue].self, from: data)) ?? [:]
        Task {
            let reply = await StoreGateway.shared.respond(host: url.host!, route: String(url.path.dropFirst("/__app_api/".count)),
                                                          query: query, body: body)
            let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": reply.mime])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: reply.data)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}

@MainActor private final class StreamRecorder {
    var published: [StreamState] = []

    func observe(_ store: TheaterStore) {
        withObservationTracking { _ = store.streamState } onChange: { [weak self, weak store] in
            MainActor.assumeIsolated {
                guard let self, let store else { return }
                if let state = store.streamState {
                    self.published.append(state)
                    if state.terminal != nil { return }
                }
                self.observe(store)
            }
        }
    }
}

@Suite @MainActor struct TheaterStoreGatewayTests {
    private func fixture() async throws -> (TheaterStore, String) {
        let host = UUID().uuidString.lowercased() + ".invalid"
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StoreProtocol.self]
        let auth = GatewayAuthProvider()
        try await auth.setOverride(String(repeating: "_", count: 24))
        let client = GatewayClient(baseURL: URL(string: "http://" + host), authProvider: auth, configuration: configuration)
        return (TheaterStore(client: client), host)
    }

    @Test func modelRefreshAndRelayProbePreserveReaderAndDraft() async throws {
        let (store, _) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        let view = store.view, epoch = store.viewEpoch
        store.currentDraftText = "未发送"
        await store.refreshModelsAndQuota()
        #expect(store.officialModels.map(\.id) == ["fresh"] && store.quota?.remainingCredits == 42)
        #expect(store.modelRefreshStatus.contains("缓存"))
        let relay = try #require(store.relays.first)
        #expect(relay.baseUrl == "https://relay.invalid" && relay.reasoningEffort == "high")
        #expect(relay.hasApiKey && relay.apiKeyMasked == "***" && relay.lastLatencyMs == 315)
        await store.testAndFetchRelayModels(profileId: "station")
        #expect(store.relays.first?.models == ["first", "next"])
        #expect(store.modelGroups.last?.models.map(\.id) == ["relay:station:first", "relay:station:next"])
        #expect(store.modelRefreshStatus == "测速通过 · 230ms · 2 个在线模型")
        await store.testAndFetchRelayModels(profileId: "station")
        #expect(store.relays.first?.defaultModel == "first")
        #expect(store.relays.first?.models == ["first", "next"])
        #expect(store.relays.first?.name == "更新站名")
        await store.updateRelayEffort(profileId: "station", effort: "xhigh")
        #expect(store.relays.first?.reasoningEffort == "xhigh")
        #expect(store.modelRefreshStatus.contains("XHigh"))
        await store.updateRelayProtocol(profileId: "station", protocolType: "gemini")
        #expect(store.relays.first?.protocolType == "gemini")
        await store.testAndFetchRelayModels(profileId: "unavailable")
        #expect(store.modelRefreshStatus.contains("503") && !store.modelRefreshStatus.contains("private"))
        #expect(store.view == view && store.viewEpoch == epoch && store.currentDraftText == "未发送")
        #expect(!store.isRefreshingModels && store.testingRelayId == nil)
    }

    @Test func failedQuotaPreservesReaderAndSuccessfulModelResults() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        store.currentDraftText = "保留草稿"
        await StoreGateway.shared.rejectNextQuota(host)
        await store.refreshModelsAndQuota()
        #expect(store.modelRefreshStatus.contains("额度刷新失败"))
        #expect(store.officialModels.map(\.id) == ["fresh"] && store.relays.map(\.id) == ["station"])
        #expect(store.chapterKey?.sessionId == "one" && store.currentDraftText == "保留草稿")
    }

    @Test func lateBootstrapPreservesExplicitModelRefresh() async throws {
        let (store, host) = try await fixture()
        await StoreGateway.shared.delayNext("bootstrap", host: host)
        let shelf = Task { await store.refreshShelf() }
        await StoreGateway.shared.waitForSlowRead(host)
        await store.refreshModelsAndQuota()
        await StoreGateway.shared.release(host)
        await shelf.value
        #expect(store.officialModels.map(\.id) == ["fresh"] && store.relays.map(\.id) == ["station"])
    }

    @Test func disconnectDiscardsPendingModelRefresh() async throws {
        let (store, host) = try await fixture()
        await StoreGateway.shared.delayNext("models", host: host)
        let refresh = Task { await store.refreshModelsAndQuota() }
        await StoreGateway.shared.waitForSlowRead(host)
        #expect(store.isRefreshingModels)
        store.disconnect()
        await StoreGateway.shared.release(host)
        await refresh.value
        #expect(!store.isRefreshingModels && store.modelRefreshStatus.isEmpty && store.quota == nil)
        #expect(store.modelGroups.isEmpty && store.officialModels.isEmpty && store.relays.isEmpty)
    }

    @Test func disconnectDiscardsPendingRelayResult() async throws {
        let (store, host) = try await fixture()
        let probe = Task { await store.testAndFetchRelayModels(profileId: "slow") }
        await StoreGateway.shared.waitForSlowRead(host)
        #expect(store.testingRelayId == "slow")
        store.disconnect()
        await StoreGateway.shared.release(host)
        await probe.value
        #expect(store.testingRelayId == nil && store.modelRefreshStatus.isEmpty && store.relays.isEmpty)
    }

    @Test func lateNavigationCannotReplaceNewChapterOrDraft() async throws {
        let (store, host) = try await fixture()
        let slow = Task { await store.navigate(project: "book", sessionId: "slow", source: "app") }
        await StoreGateway.shared.waitForSlowRead(host)
        await store.navigate(project: "book", sessionId: "fast", source: "app")
        store.currentDraftText = "新章节"
        await StoreGateway.shared.release(host)
        await slow.value
        #expect(store.view?.activeSessionId == "fast")
        #expect(store.currentDraftText == "新章节")
        #expect(store.errorBanner.isEmpty)
    }

    @Test func retryMergeReusesIdUntilConflictChangesBaseline() async throws {
        let (store, host) = try await fixture()
        let fork = try JSONDecoder().decode(ForkSummary.self, from: Data(#"{"bookId":"book","forkId":"fork"}"#.utf8))
        await store.selectFork(fork)
        store.mergeEditorText = "保留手动编辑"
        await store.resolveFork(.manualMerge)
        let original = try #require(store.pendingResolveOpId)
        await store.resolveFork(.manualMerge)
        #expect(store.selectedForkDetail?.currentMac.rev == "rev-2")
        #expect(store.mergeEditorText == "保留手动编辑")
        await store.resolveFork(.manualMerge)
        let requests = await StoreGateway.shared.bodies(host, "desktop/forks/resolve")
        #expect(requests.count == 3)
        #expect(requests[0]["opId"] == .string(original))
        #expect(requests[1] == requests[0])
        #expect(requests[2]["opId"] != .string(original))
        #expect(requests[2]["expectedMacRev"] == .string("rev-2"))
        #expect(requests[2]["mergedFiles"] == .object(["record.md": .string("保留手动编辑")]))
    }

    @Test func nonExternal409RefreshesForkListAndRemainingDetail() async throws {
        let (store, host) = try await fixture()
        let fork = try JSONDecoder().decode(ForkSummary.self, from: Data(#"{"bookId":"book","forkId":"fork"}"#.utf8))
        await store.selectFork(fork)
        store.mergeEditorText = "保留编辑"
        await store.resolveFork(.ignore)
        #expect(await StoreGateway.shared.bodies(host, "desktop/forks").count == 1)
        #expect(store.selectedForkDetail?.currentMac.rev == "rev-2")
        #expect(store.mergeEditorText == "保留编辑")
        #expect(!store.mergeBusy)
    }

    @Test func eventRefreshDuringConflictStillReloadsDetail() async throws {
        let (store, host) = try await fixture()
        await store.openMergeDesk()
        store.mergeEditorText = "保留编辑"
        await StoreGateway.shared.delayNext("desktop/forks", host: host)
        let resolving = Task { await store.resolveFork(.ignore) }
        await StoreGateway.shared.waitForSlowRead(host)
        await store.refreshForks()
        await StoreGateway.shared.release(host)
        await resolving.value
        #expect(store.selectedForkDetail?.currentMac.rev == "rev-2")
        #expect(store.mergeEditorText == "保留编辑")
        #expect(!store.mergeBusy)
    }

    @Test func resolvedForkMissingFromRefreshClearsSelectionAndUnlocksDesk() async throws {
        let (store, host) = try await fixture()
        await store.openMergeDesk()
        await store.resolveFork(.adoptPhone)
        #expect(await StoreGateway.shared.bodies(host, "desktop/forks").count == 2)
        #expect(await StoreGateway.shared.bodies(host, "desktop/forks/detail").count == 1)
        #expect(store.selectedForkDetail == nil)
        #expect(store.forks.isEmpty && !store.mergeBusy)
    }

    @Test func staleComposerCallbacksNeedBothChapterKeyAndEpoch() async throws {
        let (store, _) = try await fixture()
        await store.navigate(project: "book", sessionId: "one")
        let key = try #require(store.chapterKey)
        let epoch = store.viewEpoch
        store.updateDraft("首章", expectedKey: key, expectedEpoch: epoch)
        await store.navigate(project: "book", sessionId: "two")
        store.currentDraftText = "第二章"
        store.updateDraft("旧输入法回调", expectedKey: key, expectedEpoch: store.viewEpoch)
        #expect(store.currentDraftText == "第二章")
        await store.navigate(project: "book", sessionId: "one")
        store.updateDraft("上次打开时的回调", expectedKey: key, expectedEpoch: epoch)
        #expect(store.currentDraftText == "首章")
    }

    @Test func clientAvatarFilenameEncodesLiteralPlus() async throws {
        let (store, _) = try await fixture()
        let view = try JSONDecoder().decode(TheaterView.self, from: Data(
            #"{"project":{"id":"book"},"heroineAvatarFile":"bg+night.png"}"#.utf8))
        store.updateInspector(for: view)
        let avatar = try #require(store.galleryItems.first)
        #expect(avatar.fullUrl == "/__app_api/image?project=book&file=bg%2Bnight.png")
    }

    @Test func imageReadSurvivesChapterChange() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one")
        let image = Task { await store.loadImageData(urlPath: "/__app_api/image?file=avatar") }
        await StoreGateway.shared.waitForSlowRead(host)
        await store.navigate(project: "book", sessionId: "two")
        await StoreGateway.shared.release(host)
        #expect(await image.value == Data("avatar".utf8))
    }

    @Test func readOnlyGeneratingChapterCannotCancel() async throws {
        let (store, host) = try await fixture()
        let view = try JSONDecoder().decode(TheaterView.self, from: Data(
            #"{"project":{"id":"book"},"activeSessionId":"one","activeSource":"desktop","canSend":false,"isGenerating":true}"#.utf8))
        store.installView(view)
        #expect(view.isGenerating)
        await store.stopGenerating()
        #expect(await StoreGateway.shared.bodies(host, "chat/cancel").isEmpty)
    }

    @Test func archiveShortcutPreviewsAndRetriesExactEnvelope() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        store.currentDraftText = "(( 存档 ))"
        await store.send()
        #expect(store.archiveSheetOpen && store.archiveProposal?.opId == "op-1")
        store.currentDraftText = "未发送草稿"
        await store.commitArchive()
        #expect(store.archiveProposal?.opId == "op-1")
        await store.commitArchive()
        let commits = await StoreGateway.shared.bodies(host, "desktop/archive/commit")
        #expect(commits.count == 2 && commits[0] == commits[1])
        #expect(commits[0]["rawEnvelope"]?.stringValue?.contains("op-1") == true)
        #expect(store.archiveProposal?.opId == "op-2")
        #expect(store.currentDraftText == "未发送草稿")
        #expect(!store.isCommittingArchive)
    }

    @Test func burstPublishesAllTextAtDoneAndInstallsCacheMetrics() async throws {
        let (store, _) = try await fixture()
        await store.navigate(project: "book", sessionId: "burst", source: "app")
        store.currentDraftText = "续写"
        let recorder = StreamRecorder()
        recorder.observe(store)
        await store.send()
        let done = try #require(recorder.published.last)
        #expect(done.terminal == .done && done.seq == 49)
        #expect(done.text == (1...48).map { "字\($0)👩🏽‍🚀" }.joined())
        #expect(recorder.published.count < 48)
        #expect(store.turnCacheMetrics["reply"]?.shortBadge == "缓存 95%")
        #expect(store.sessionCacheSummary?.latestTurn == store.turnCacheMetrics["reply"])
        store.disconnect()
        #expect(store.turnCacheMetrics.isEmpty && store.sessionCacheSummary == nil)
    }

    @Test func interruptedChatResumesAndRereadsDurableMessages() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        store.currentDraftText = "续写"
        await store.send()
        #expect(await StoreGateway.shared.bodies(host, "chat/stream").count == 1)
        #expect(await StoreGateway.shared.bodies(host, "chat/resume").count == 1)
        #expect(store.currentDraftText.isEmpty)
        #expect(store.streamState == nil)
        #expect(store.view?.messages.first?.id == "persisted")
    }

    @Test func sendClearsDraftImmediatelyWhileStreaming() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        store.currentDraftText = "好，来了"
        let beforeRev = store.draftResetRevision
        await StoreGateway.shared.delayNext("chat/stream", host: host)
        let sending = Task { await store.send() }
        await StoreGateway.shared.waitForSlowRead(host)
        #expect(store.currentDraftText.isEmpty)
        #expect(store.draftResetRevision > beforeRev)
        await StoreGateway.shared.release(host)
        await sending.value
        #expect(store.currentDraftText.isEmpty)
        #expect(store.errorBanner.isEmpty)
    }

    @Test func errorRollbackShowsBannerAndRestoresOnlyWhenEmpty() async throws {
        let (store, host) = try await fixture()
        await store.navigate(project: "book", sessionId: "one", source: "app")
        store.currentDraftText = "触发错误回滚"
        await store.send()
        #expect(store.errorBanner.contains("回滚"))
        #expect(store.currentDraftText == "触发错误回滚")

        store.currentDraftText = "错误且用户重打"
        await StoreGateway.shared.delayNext("chat/stream", host: host)
        let sending = Task { await store.send() }
        await StoreGateway.shared.waitForSlowRead(host)
        #expect(store.currentDraftText.isEmpty)
        store.currentDraftText = "我新打的话"
        await StoreGateway.shared.release(host)
        await sending.value
        #expect(store.errorBanner.contains("回滚"))
        #expect(store.currentDraftText == "我新打的话")
    }
}
