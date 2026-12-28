import AppKit
import Foundation
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

actor AuditMockGateway {
    struct Reply {
        let status: Int
        let data: Data
        let mime: String
    }

    static let shared = AuditMockGateway()
    private var calls: [String: [[String: JSONValue]]] = [:]
    private var modeByHost: [String: String] = [:]
    private var deletedByHost: [String: Set<String>] = [:]
    private var delayedRouteByHost: [String: String] = [:]
    private var arrived: Set<String> = []
    private var waiters: [String: CheckedContinuation<Void, Never>] = [:]
    private var pending: [String: CheckedContinuation<Void, Never>] = [:]

    func setMode(_ host: String, _ mode: String) { modeByHost[host] = mode }
    func bodies(_ host: String, _ route: String) -> [[String: JSONValue]] { calls[host + ":" + route] ?? [] }
    func delayNext(_ route: String, host: String) {
        arrived.remove(host)
        delayedRouteByHost[host] = route
    }
    func markDeleted(_ project: String, host: String) { deletedByHost[host, default: []].insert(project) }
    func waitForArrival(_ host: String) async {
        if !arrived.contains(host) { await withCheckedContinuation { waiters[host] = $0 } }
    }
    func release(_ host: String) { pending.removeValue(forKey: host)?.resume() }

    func respond(host: String, route: String, query: [String: String], body: [String: JSONValue]) async -> Reply {
        calls[host + ":" + route, default: []].append(body)
        let mode = modeByHost[host] ?? ""
        func json(_ value: [String: JSONValue], _ status: Int = 200) -> Reply {
            Reply(status: status, data: try! JSONEncoder().encode(value), mime: "application/json")
        }
        let deleted = deletedByHost[host] ?? []
        if delayedRouteByHost[host] == route {
            delayedRouteByHost.removeValue(forKey: host)
            arrived.insert(host)
            waiters.removeValue(forKey: host)?.resume()
            await withCheckedContinuation { pending[host] = $0 }
        }

        let catalog: [(id: String, name: String, title: String)] = [
            ("book_a", "书A", "书A"),
            ("book_b", "书B", "书B"),
            ("book_c", "书C", "书C"),
        ].filter { !deleted.contains($0.id) }

        switch route {
        case "bootstrap":
            let novels: [JSONValue] = catalog.map {
                .object(["id": .string($0.id), "name": .string($0.name), "title": .string($0.title)])
            }
            return json(["ok": .bool(true), "novels": .array(novels)])
        case "theater":
            if mode == "stream_401" || mode == "refresh_401" { return json([:], 401) }
            if mode == "refresh_failed" { return json([:], 503) }
            let proj = query["project"]?.isEmpty == false ? query["project"]! : (catalog.first?.id ?? "book_a")
            let generating = mode == "archive_conflict_generating" || mode == "cancel_active"
            let lastReq = bodies(host, "chat/stream").last?["requestId"]?.stringValue ?? ""
            var messages: [JSONValue] = []
            if ["no_rollback", "rollback"].contains(mode), !lastReq.isEmpty {
                messages.append(.object([
                    "id": .string("u_persisted"),
                    "role": .string("user"),
                    "text": .string("推门进去"),
                    "requestId": .string(lastReq),
                ]))
            }
            if mode == "edit_failure" || mode == "edit_committed" {
                let submitted = bodies(host, "chat/stream").last?["message"]?.stringValue
                let text = mode == "edit_committed" ? (submitted ?? "旧输入") : "旧输入"
                messages = [
                    .object(["id": .string("u1"), "role": .string("user"), "text": .string(text), "requestId": .string("old")]),
                    .object(["id": .string("a1"), "role": .string("assistant"), "text": .string("旧回复")])
                ]
            }
            return json([
                "ok": .bool(true),
                "project": .object(["id": .string(proj), "name": .string(proj), "title": .string(proj)]),
                "activeSource": .string("app"),
                "activeSessionId": .string("s_\(proj)"),
                "canSend": .bool(true),
                "isGenerating": .bool(generating),
                "activeTaskId": .string(generating ? "tsk_active_99" : ""),
                "messages": .array(messages),
            ])
        case "sync/bundle":
            return json(["ok": .bool(true), "archive": .object(["files": .object([:])])])
        case "chat/stream", "chat/resume":
            if mode == "stream_401" { return json([:], 401) }
            if route == "chat/resume", mode == "edit_committed" { return json([:], 404) }
            if mode == "rollback" {
                let err = #"id: 1\#nevent: error\#ndata: {"taskId":"tsk_1","sessionId":"s_book_a","rolledBack":true}\#n\#n"#
                return Reply(status: 200, data: Data(err.utf8), mime: "text/event-stream")
            }
            if ["no_rollback", "edit_failure", "refresh_401"].contains(mode) {
                let err = #"id: 1\#nevent: error\#ndata: {"taskId":"tsk_1","sessionId":"s_book_a","error":"persistence_failed","rolledBack":false}\#n\#n"#
                return Reply(status: 200, data: Data(err.utf8), mime: "text/event-stream")
            }
            if route == "chat/resume" {
                let done = #"id: 2\#nevent: done\#ndata: {"taskId":"tsk_active_99","sessionId":"s_book_a","text":"完成"}\#n\#n"#
                return Reply(status: 200, data: Data(done.utf8), mime: "text/event-stream")
            }
            let frame = #"id: 1\#nevent: status\#ndata: {"taskId":"tsk_stream_77","sessionId":"s_book_a","label":"思考中"}\#n\#n"#
            return Reply(status: 200, data: Data(frame.utf8), mime: "text/event-stream")
        case "chat/cancel":
            if mode == "cancel_mismatch" {
                return json(["ok": .bool(false), "code": .string("TASK_MISMATCH")], 409)
            }
            return json(["ok": .bool(true), "cancelled": .bool(true)])
        case "desktop/archive/propose":
            let raw = #"{"opId":"op-a1","baseRev":"rev-1"}"#
            return json([
                "ok": .bool(true), "bookId": .string("bk_a"), "projectId": .string("book_a"),
                "sessionId": .string("s_book_a"), "opId": .string("op-a1"), "rawEnvelope": .string(raw),
                "coveredTurns": .array([.object(["id": .string("u1"), "role": .string("user"), "text": .string("你好")])]),
            ])
        case "desktop/archive/commit":
            return json(["ok": .bool(false), "errorCode": .string("EXTERNAL_CONFLICT")], 409)
        case "relays/test":
            let profiles: [JSONValue] = [.object(["id": .string("station"), "models": .array([.string("unpublished")])])]
            return json([
                "ok": .bool(true), "latencyMs": .int(120),
                "models": .array([.string("m1"), .string("m2")]),
                "relays": .array(profiles),
            ])
        case "relays/upsert":
            if mode == "relay_upsert_401" { return json(["ok": .bool(false)], 401) }
            if mode == "relay_upsert_500" { return json(["ok": .bool(false)], 500) }
            return json(["ok": .bool(true), "relays": .array([])])
        case "desktop/forks":
            let forks: [JSONValue] = deleted.contains("book_a") ? [] : [
                .object(["bookId": .string("bk_a"), "forkId": .string("fk_1"), "legacyProjectId": .string("book_a")])
            ]
            return json(["ok": .bool(true), "forks": .array(forks), "totalPendingCount": .int(forks.count)])
        case "desktop/forks/resolve":
            if mode == "merge_conflict" { return json(["errorCode": .string("EXTERNAL_CONFLICT")], 409) }
            return json([:], 503)
        case "desktop/forks/detail":
            return json([
                "ok": .bool(true),
                "fork": .object(["bookId": .string("bk_a"), "forkId": .string("fk_1"), "legacyProjectId": .string("book_a")]),
                "currentMac": .object(["rev": .string("r1"), "files": .object(["record.md": .string("x")])]),
            ])
        case "desktop/novels/delete":
            let proj = body["project"]?.stringValue ?? ""
            if mode == "lost_delete" { return json([:], 503) }
            if mode == "wrong_project" { return json(["ok": .bool(true), "projectId": .string("book_b")]) }
            deletedByHost[host, default: []].insert(proj)
            return json(["ok": .bool(true), "projectId": .string(proj), "name": .string(proj), "trashedName": .string(proj), "removedSessions": .int(1)])
        default:
            return json(["ok": .bool(false)], 404)
        }
    }
}

private final class AuditMockProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        var raw = request.httpBody ?? Data()
        if raw.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buf = [UInt8](repeating: 0, count: 2048)
            while true {
                let n = stream.read(&buf, maxLength: buf.count)
                if n <= 0 { break }
                raw.append(contentsOf: buf.prefix(n))
            }
        }
        let body = (try? JSONDecoder().decode([String: JSONValue].self, from: raw)) ?? [:]
        Task {
            let reply = await AuditMockGateway.shared.respond(
                host: url.host ?? "audit.invalid",
                route: String(url.path.dropFirst("/__app_api/".count)),
                query: query,
                body: body
            )
            let resp = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": reply.mime])!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: reply.data)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}

@Suite @MainActor struct MacosAuditGuardsTests {
    func makeStore() async throws -> (TheaterStore, String) {
        let host = "audit-\(UUID().uuidString.lowercased()).invalid"
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [AuditMockProtocol.self]
        let auth = GatewayAuthProvider()
        try await auth.setOverride(String(repeating: "k", count: 24))
        let client = GatewayClient(baseURL: URL(string: "http://\(host)"), authProvider: auth, configuration: cfg)
        let store = TheaterStore(client: client, defaults: UserDefaults(suiteName: host)!)
        return (store, host)
    }

    @Test func nonRolledBackErrorDoesNotRestoreDraftOrClaimRollback() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "no_rollback")
        await store.navigate(project: "book_a")
        store.currentDraftText = "推门进去"
        await store.send()

        #expect(store.currentDraftText.isEmpty, "must NOT restore draft when server reported rolledBack: false")
        #expect(!store.errorBanner.contains("已回滚"))
        #expect(!store.errorBanner.contains("恢复原输入"))
    }

    @Test func stopGeneratingForwardsTaskIdAndHandlesTaskMismatchGracefully() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "cancel_active")
        await AuditMockGateway.shared.delayNext("chat/resume", host: host)
        await store.navigate(project: "book_a")
        await AuditMockGateway.shared.waitForArrival(host)
        #expect(store.view?.activeTaskId == "tsk_active_99")

        await store.stopGenerating()
        let bodies = await AuditMockGateway.shared.bodies(host, "chat/cancel")
        #expect(bodies.count == 1)
        #expect(bodies.first?["taskId"] == .string("tsk_active_99"))

        await AuditMockGateway.shared.setMode(host, "cancel_mismatch")
        let refreshes = await AuditMockGateway.shared.bodies(host, "theater").count
        await store.stopGenerating()
        #expect(await AuditMockGateway.shared.bodies(host, "chat/cancel").count == 2)
        #expect(await AuditMockGateway.shared.bodies(host, "theater").count > refreshes)
        #expect(store.errorBanner.isEmpty, "409 TASK_MISMATCH should refresh view cleanly without errorBanner")
        await AuditMockGateway.shared.release(host)
        await store.streamTask?.value
    }

    @Test func commitArchiveConflictWhileGeneratingExplainsBusyInsteadOfSilentBlankSheet() async throws {
        let (store, host) = try await makeStore()
        await store.navigate(project: "book_a")
        await store.proposeArchive()
        #expect(store.archiveProposal != nil)

        await AuditMockGateway.shared.setMode(host, "archive_conflict_generating")
        await store.commitArchive()

        #expect(store.archiveSheetOpen)
        #expect(store.archiveProposal == nil)
        #expect(!store.archiveLoading)
        #expect(store.archiveError.contains("续写") || store.archiveError.contains("生成"), "got: \(store.archiveError)")
    }

    @Test func relayModelProbeSurfacesUpsertPersistenceFailureInsteadOfFalseSuccess() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "relay_upsert_500")
        await store.testAndFetchRelayModels(profileId: "station")
        #expect(!store.modelRefreshStatus.contains("测速通过"), "must not claim success when relays/upsert failed: \(store.modelRefreshStatus)")
        #expect(store.modelRefreshStatus.contains("保存失败"))
        #expect(store.relays.isEmpty && store.modelGroups.isEmpty)
        #expect(store.testingRelayId == nil)

        await AuditMockGateway.shared.setMode(host, "relay_upsert_401")
        await store.testAndFetchRelayModels(profileId: "station")
        #expect(store.connectionState == .authError, "401 during relays/upsert must transition to .authError")
    }

    @Test func deleteNovelPurgesProjectDraftsAndDoesNotHijackConcurrentUserNavigation() async throws {
        let (store, host) = try await makeStore()
        await store.refreshShelf()
        #expect(store.view?.project.id == "book_a")
        await store.openMergeDesk()
        #expect(store.selectedForkDetail?.fork.legacyProjectId == "book_a")
        store.currentDraftText = "待删草稿"
        let deletedKey = try #require(store.chapterKey)
        #expect(!store.machine.draft(for: deletedKey).text.isEmpty)

        // Delay bootstrap during deleteNovel so user navigates to book_c in the meantime
        await AuditMockGateway.shared.delayNext("bootstrap", host: host)
        let firstNovel = try #require(store.novels.first { $0.id == "book_a" })
        let deleting = Task { await store.deleteNovel(firstNovel) }
        await AuditMockGateway.shared.waitForArrival(host)

        await store.navigate(project: "book_c")
        #expect(store.view?.project.id == "book_c")

        await AuditMockGateway.shared.release(host)
        let ok = await deleting.value
        #expect(ok)
        #expect(store.machine.draft(for: deletedKey).text.isEmpty, "deleted book draft must be purged from state machine")
        #expect(store.selectedForkDetail == nil, "deleted book fork detail must be cleared")
        #expect(store.view?.project.id == "book_c", "refreshShelf must not overwrite concurrent user navigation with novels.first")
    }

    @Test func messageHeaderDisablingHoverCancelsInFlightAnimatorKeepingTagsVisible() async throws {
        let palette = AtmosphereId.amberHearth.palette
        let style = NativeReaderStyle(palette: palette, size: .md, mode: .crystalBubble)
        let header = MessageHeader(frame: NSRect(x: 0, y: 0, width: 420, height: 24))
        header.wantsLayer = true
        let msg = try JSONDecoder().decode(
            ChatMessage.self,
            from: Data(#"{"id":"a1","role":"assistant","text":"你好","time":"12:00","model":"gemini-4-neon-high"}"#.utf8)
        )
        header.configure(name: "苏明玥", style: style, player: false)
        header.message(msg, metrics: nil, player: false, palette: palette, enabled: true, action: {})
        header.mouseEntered(with: NSEvent())
        #expect(header.actionButton.isEnabled)
        header.message(msg, metrics: nil, player: false, palette: palette, enabled: false, action: {})
        #expect(header.actionButton.isHidden)
        #expect(header.date.alphaValue == 1)
        #expect(header.model.alphaValue == 1)
        #expect(header.date.layer?.animationKeys()?.isEmpty != false)
        try await Task.sleep(for: .milliseconds(220))
        #expect(header.actionButton.isHidden && !header.actionButton.isEnabled)
        #expect(header.date.alphaValue == 1 && header.model.alphaValue == 1)
    }
}
