import Foundation
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

private final class DeleteNovelGateway: @unchecked Sendable {
    struct Reply {
        let status: Int
        let data: Data
    }

    static let shared = DeleteNovelGateway()
    private let lock = NSLock()
    private var deletedByHost: [String: Set<String>] = [:]
    private var callsByHost: [String: [[String: JSONValue]]] = [:]

    func reset(_ host: String) {
        lock.withLock {
            deletedByHost[host] = []
            callsByHost[host] = []
        }
    }

    func deleteCalls(_ host: String) -> [[String: JSONValue]] {
        lock.withLock { callsByHost[host] ?? [] }
    }

    func respond(host: String, route: String, query: [String: String], body: [String: JSONValue]) -> Reply {
        lock.withLock {
            func json(_ value: [String: JSONValue], _ status: Int = 200) -> Reply {
                Reply(status: status, data: try! JSONEncoder().encode(value))
            }
            let deleted = deletedByHost[host] ?? []
            let catalog: [(id: String, name: String, title: String)] = [
                ("book_a", "秋窗-苏明玥", "秋窗 · 苏明玥"),
                ("book_b", "静海-林雾", "静海 · 林雾")
            ].filter { !deleted.contains($0.id) }

            switch route {
            case "bootstrap":
                let novels: [JSONValue] = catalog.map {
                    .object(["id": .string($0.id), "name": .string($0.name), "title": .string($0.title)])
                }
                return json(["ok": .bool(true), "novels": .array(novels)])
            case "theater":
                let proj = query["project"] ?? catalog.first?.id ?? ""
                guard let hit = catalog.first(where: { $0.id == proj }) else {
                    return json(["ok": .bool(false), "errorCode": .string("PROJECT_NOT_FOUND")], 404)
                }
                return json([
                    "project": .object(["id": .string(hit.id), "name": .string(hit.name), "title": .string(hit.title)]),
                    "activeSource": .string("app"),
                    "activeSessionId": .string("s_\(hit.id)"),
                    "canSend": .bool(true),
                    "messages": .array([])
                ])
            case "desktop/forks":
                return json(["forks": .array([]), "totalPendingCount": .int(0)])
            case "desktop/novels/delete":
                callsByHost[host, default: []].append(body)
                let project = body["project"]?.stringValue ?? ""
                if project == "book_busy" {
                    return json(["ok": .bool(false), "errorCode": .string("PROJECT_BUSY")], 409)
                }
                deletedByHost[host, default: []].insert(project)
                return json([
                    "ok": .bool(true),
                    "projectId": .string(project),
                    "name": .string(body["expectedName"]?.stringValue ?? project),
                    "trashedName": .string(body["expectedName"]?.stringValue ?? project),
                    "removedSessions": .int(1)
                ])
            default:
                return json(["ok": .bool(false)], 404)
            }
        }
    }
}

private final class DeleteNovelProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let host = url.host ?? "default"
        let route = String(url.path.dropFirst("/__app_api/".count))
        let query = Dictionary(
            (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? [])
                .map { ($0.name, $0.value ?? "") },
            uniquingKeysWith: { _, last in last }
        )
        var raw = request.httpBody ?? Data()
        if raw.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            while true {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                raw.append(contentsOf: buffer.prefix(read))
            }
        }
        let body = (try? JSONDecoder().decode([String: JSONValue].self, from: raw)) ?? [:]
        let reply = DeleteNovelGateway.shared.respond(host: host, route: route, query: query, body: body)
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: reply.data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@Suite @MainActor struct NovelDeleteTests {
    private func fixture() async throws -> (TheaterStore, String) {
        let host = "del-\(UUID().uuidString.lowercased()).local"
        DeleteNovelGateway.shared.reset(host)
        let auth = GatewayAuthProvider()
        try await auth.setOverride(String(repeating: "d", count: 24))
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DeleteNovelProtocol.self]
        let client = GatewayClient(baseURL: URL(string: "http://\(host)"), authProvider: auth, configuration: config)
        let store = TheaterStore(client: client, defaults: UserDefaults(suiteName: host)!)
        return (store, host)
    }

    @Test func deletingSelectedNovelSwitchesToNextAndDeletingLastClearsView() async throws {
        let (store, host) = try await fixture()
        await store.refreshShelf()
        #expect(store.novels.map(\.id) == ["book_a", "book_b"])
        #expect(store.view?.project.id == "book_a")

        let first = try #require(store.novels.first)
        let ok1 = await store.deleteNovel(first)
        #expect(ok1)
        #expect(store.deletingNovelId == nil)
        #expect(store.novels.map(\.id) == ["book_b"])
        #expect(store.view?.project.id == "book_b")
        #expect(store.statusHint.contains("移至废纸篓"))

        let second = try #require(store.novels.first)
        let ok2 = await store.deleteNovel(second)
        #expect(ok2)
        #expect(store.novels.isEmpty)
        #expect(store.view == nil)
        #expect(DeleteNovelGateway.shared.deleteCalls(host).count == 2)
    }

    @Test func deletingGeneratingNovelIsBlockedBeforeNetworkCall() async throws {
        let (store, host) = try await fixture()
        let busyData = Data(#"{"id":"book_busy","name":"生成中","title":"生成中","isGenerating":true}"#.utf8)
        let busy = try JSONDecoder().decode(NovelSummary.self, from: busyData)
        let ok = await store.deleteNovel(busy)
        #expect(!ok)
        #expect(store.errorBanner.contains("正在生成中"))
        #expect(DeleteNovelGateway.shared.deleteCalls(host).isEmpty)
    }
}
