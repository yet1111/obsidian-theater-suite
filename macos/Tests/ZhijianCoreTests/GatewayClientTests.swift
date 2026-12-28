import Foundation
import Testing
@testable import ZhijianCore
@testable import ZhijianTheaterApp

private final class GatewayFixture: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url!.path
        let authenticated = request.value(forHTTPHeaderField: "x-app-key") == String(repeating: "a", count: 24)
        let status: Int
        let json: String
        var mime = "application/json"
        if path == "/__app_api/quota" {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        if !authenticated {
            status = 401
            json = #"{"ok":false,"error":"sensitive relay response should never reach the UI"}"#
        } else if path == "/__app_api/desktop/forks/resolve", request.httpMethod == "POST" {
            status = 409
            json = #"{"ok":false,"errorCode":"EXTERNAL_CONFLICT","error":"基线已变更"}"#
        } else if path == "/__app_api/chat/resume" {
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let expected = ["taskId": "t", "requestId": "r", "sessionId": "s", "afterSeq": "2"]
            let valid = expected.allSatisfy { query.contains(URLQueryItem(name: $0.key, value: $0.value)) }
            status = valid ? 200 : 400
            mime = "text/event-stream; charset=utf-8"
            json = "event: delta\r\nid: 3\r\ndata: 夜雨🌧\r\n\r\nevent: done\nid: 4\ndata: {}\n\ndata: partial"
        } else if path == "/__app_api/desktop/archive/commit" {
            let payload = (try? JSONDecoder().decode(JSONValue.self, from: requestBody()))?.objectValue
            let turns = payload?["coveredTurns"]?.arrayValue ?? []
            let envelope = payload?["rawEnvelope"]?.stringValue ?? ""
            let id = turns.first?.objectValue?["id"]?.stringValue
            let valid = id == "m" && payload?["project"]?.stringValue == "p"
                && payload?["sessionId"]?.stringValue == "s" && envelope == #"{"opId":"op_same"}"#
            status = valid ? 200 : 400
            json = #"{"ok":true,"receipt":{"opId":"op_same","newVersion":4}}"#
        } else if path == "/__app_api/sync/bundle" {
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let valid = ["sessionIds": "", "loreIds": "", "skipAssets": "1", "project": "书&目"].allSatisfy {
                query.contains(URLQueryItem(name: $0.key, value: $0.value))
            }
            status = valid ? 200 : 400
            json = #"{"archive":{"files":{"record.md":"记录"}}}"#
        } else if path == "/__app_api/image" {
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.percentEncodedQuery
            status = 200
            json = query ?? ""
            mime = "image/png"
        } else if path == "/__app_api/models", request.httpMethod == "GET" {
            let query = request.url?.query
            status = query == nil || query == "refresh=1" ? 200 : 400
            json = query == nil ? #"{"ok":true,"models":[]}"# : #"{"ok":true,"models":[{"id":"fresh"}]}"#
        } else if path == "/__app_api/relays/test", request.httpMethod == "POST" {
            let body = try? JSONDecoder().decode([String: String].self, from: requestBody())
            status = body == ["id": "station"] ? 200 : 400
            json = #"{"ok":true,"latencyMs":230,"models":["r1"],"relays":[{"id":"station"}]}"#
        } else if path == "/__app_api/desktop/novels/delete", request.httpMethod == "POST" {
            let body = try? JSONDecoder().decode([String: String].self, from: requestBody())
            if body?["project"] == "busy_book" {
                status = 409
                json = #"{"ok":false,"errorCode":"PROJECT_BUSY","error":"busy"}"#
            } else {
                let valid = body == ["project": "proj_del", "expectedName": "旧小说"]
                status = valid ? 200 : 400
                json = #"{"ok":true,"projectId":"proj_del","name":"旧小说","trashedName":"旧小说","removedSessions":2}"#
            }
        } else if path == "/__app_api/bootstrap" {
            status = 200
            json = #"{"ok":true,"novels":[],"httpsPort":9901,"models":[{"id":"official"}],"relays":[{"id":"station"}]}"#
        } else if path == "/__app_api/ping" {
            status = 200
            json = #"{"ok":true,"gatewayId":"test-mac","lanIp":"192.0.2.5","httpPort":9900,"httpsPort":8789}"#
        } else {
            status = 404
            json = #"{"ok":false}"#
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                       headerFields: ["Content-Type": mime])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for byte in json.utf8 { client?.urlProtocol(self, didLoad: Data([byte])) }
        client?.urlProtocolDidFinishLoading(self)
    }

    private func requestBody() -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var result = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { return result }
            result.append(contentsOf: buffer.prefix(count))
        }
    }

    override func stopLoading() {}
}

struct GatewayClientTests {
    private func fixture() async throws -> GatewayClient {
        let auth = GatewayAuthProvider()
        try await auth.setOverride(String(repeating: "a", count: 24))
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        return GatewayClient(authProvider: auth, configuration: config)
    }

    @Test func authenticatesRequestsAndRetainsConflictCode() async throws {
        let client = try await fixture()
        #expect(try await client.ping().gatewayId == "test-mac")
        do {
            _ = try await client.resolveFork(action: .ignore, bookId: "book", forkId: "fork",
                                             expectedMacRev: "baseline", opId: "operation", mergedFiles: nil)
            Issue.record("Expected a conflict")
        } catch let error as GatewayClientError {
            #expect(error.status == 409)
            #expect(error.errorCode == "EXTERNAL_CONFLICT")
        }
    }

    @Test func transportFailureHasStructuredError() async throws {
        let client = try await fixture()
        do {
            _ = try await client.fetchQuota()
            Issue.record("Expected transport failure")
        } catch let error as GatewayClientError {
            #expect(error.status == nil)
            #expect(error.errorCode == "TRANSPORT_ERROR")
        }
    }

    @Test func unauthorizedResponseExcludesProviderDetails() async throws {
        let client = try await fixture()
        try await client.setAccessKey(String(repeating: "x", count: 24))
        do {
            _ = try await client.ping()
            Issue.record("Expected an authentication failure")
        } catch let error as GatewayClientError {
            #expect(error.status == 401)
            #expect(error.message == "网关认证失败")
        }
    }

    @Test(arguments: ["https://example.invalid/__app_api/image", "//example.invalid/__app_api/image",
                      "/__app_api/sync/bundle", "/__app_api/image/../ping"])
    func rejectsImageOutsideGatewayRoute(_ path: String) async throws {
        let client = try await fixture()
        do {
            _ = try await client.fetchImageData(path: path)
            Issue.record("Invalid image route")
        } catch let error as GatewayClientError {
            #expect(error.status == nil)
        }
    }

    @Test func archiveEnvelopeAndFilteredBundle() async throws {
        let client = try await fixture()
        let turn = try JSONDecoder().decode(ArchiveCoveredTurn.self, from: Data(#"{"id":"m","role":"user","text":"好"}"#.utf8))
        let commit = try await client.commitArchive(project: "p", sessionId: "s", coveredTurns: [turn],
                                                    rawEnvelope: #"{"opId":"op_same"}"#)
        #expect(commit.receipt.opId == "op_same")
        #expect(try await client.fetchSyncBundleArchiveFiles(project: "书&目") == ["record.md": "记录"])
    }

    @Test func resumeStreamsFramesWithMultibyteDataAndDropsIncompleteTail() async throws {
        let client = try await fixture()
        let stream = await client.resumeChat(taskId: "t", requestId: "r", sessionId: "s", afterSeq: 2)
        var frames: [SseFrame] = []
        for try await frame in stream { frames.append(frame) }
        #expect(frames == [.init(event: "delta", id: "3", data: "夜雨🌧"), .init(event: "done", id: "4", data: "{}")])
    }

    @Test func imageFilenamePreservesEncodedPlus() async throws {
        let client = try await fixture()
        let bytes = try await client.fetchImageData(path: "/__app_api/image?project=book&file=bg%2Bnight.png")
        #expect(String(decoding: bytes, as: UTF8.self) == "project=book&file=bg%2Bnight.png")
    }

    @Test func serverImageQueryPreservesFormEncodedSpace() async throws {
        let client = try await fixture()
        let bytes = try await client.fetchImageData(path: "/__app_api/image?file=bg+night.png")
        #expect(String(decoding: bytes, as: UTF8.self) == "file=bg+night.png")
    }

    @Test @MainActor func autoReconnectReadsFileAfterRejectedManualKey() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        try Data(String(repeating: "a", count: 24).utf8).write(to: file)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [GatewayFixture.self]
        let store = TheaterStore(client: GatewayClient(authProvider: GatewayAuthProvider(keyFile: file), configuration: config))
        defer { store.disconnect() }
        await store.connect(manualKey: String(repeating: "x", count: 24))
        #expect(store.connectionState == .authError)
        await store.connect()
        #expect(store.connectionState == .connected)
        #expect(store.gatewayId == "test-mac")
        #expect(store.lanIp == "192.0.2.5" && store.httpPort == 9900 && store.httpsPort == 9901)
        #expect(store.officialModels.map(\.id) == ["official"] && store.relays.map(\.id) == ["station"])
        store.disconnect()
        #expect(store.lanIp.isEmpty && store.httpPort == 8788 && store.httpsPort == 8789)
    }

    @Test func keyRotationAndValidation() async throws {
        let keyFile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: keyFile) }
        let provider = GatewayAuthProvider(keyFile: keyFile)
        let first = String(repeating: "b", count: 24)
        let second = String(repeating: "-", count: 128)
        try Data((" " + first + "\n").utf8).write(to: keyFile)
        #expect(try await provider.key() == first)
        try await provider.setOverride(second)
        #expect(try await provider.key() == second)
        try await provider.setOverride(nil)
        try Data(second.utf8).write(to: keyFile)
        #expect(try await provider.key() == second)
        await #expect(throws: GatewayClientError.self) { try await provider.setOverride("bad key") }
    }

    @Test func modelRoutesUseRefreshQueryAndRelayIdBody() async throws {
        let client = try await fixture()
        #expect(try await client.fetchModels().isEmpty)
        #expect(try await client.fetchModels(force: true).map(\.id) == ["fresh"])
        let result = try await client.testRelay(profileId: "station")
        #expect(result.ok && result.latencyMs == 230 && result.models == ["r1"])
        let legacy = try #require(result.relays.first)
        #expect(legacy.id == "station" && legacy.baseUrl.isEmpty && legacy.reasoningEffort.isEmpty)
        #expect(legacy.lastLatencyMs == nil && !legacy.hasApiKey && legacy.apiKeyMasked.isEmpty)
    }

    @Test @MainActor func userActionReadsCurrentCredentialOnDemand() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let client = GatewayClient(authProvider: GatewayAuthProvider(keyFile: file))
        let store = TheaterStore(client: client)
        #expect(store.accessKeyFileURL == file)
        await #expect(throws: GatewayClientError.self) { try await store.readAccessKeyForUserAction() }
        for _ in 0..<2 {
            let sample = UUID().uuidString
            try Data((sample + "\n").utf8).write(to: file)
            let matchesFile = try await store.readAccessKeyForUserAction() == sample
            #expect(matchesFile)
        }
    }

    @Test func deleteNovelPostsExpectedBodyAndMapsBusyError() async throws {
        let client = try await fixture()
        let deleted = try await client.deleteNovel(project: "proj_del", expectedName: "旧小说")
        #expect(deleted.ok && deleted.projectId == "proj_del" && deleted.trashedName == "旧小说" && deleted.removedSessions == 2)
        do {
            _ = try await client.deleteNovel(project: "busy_book", expectedName: "生成中")
            Issue.record("Expected PROJECT_BUSY error")
        } catch let error as GatewayClientError {
            #expect(error.status == 409)
            #expect(error.errorCode == "PROJECT_BUSY")
            #expect(error.message.contains("正在生成中"))
        }
    }
}
