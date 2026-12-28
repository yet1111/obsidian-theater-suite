import Foundation

// Authenticated requests must never carry the gateway credential to a redirect target.
private final class GatewayRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public actor GatewayClient {
    private let baseURL: URL?
    private let authProvider: GatewayAuthProvider
    private let session: URLSession
    private var imageEpoch = 0
    private let imageCache = NSCache<NSString, NSData>()

    public init(baseURL: URL? = nil, authProvider: GatewayAuthProvider = .init(),
                configuration: URLSessionConfiguration? = nil) {
        self.baseURL = baseURL ?? URL(string: "http://127.0.0.1:8788")
        self.authProvider = authProvider
        let config = configuration?.copy() as? URLSessionConfiguration ?? URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 180
        session = URLSession(configuration: config, delegate: GatewayRedirectPolicy(), delegateQueue: nil)
        imageCache.countLimit = 64
        imageCache.totalCostLimit = 48 * 1024 * 1024
    }

    deinit { session.invalidateAndCancel() }

    public nonisolated var accessKeyFileURL: URL { authProvider.keyFileURL }

    public func readAccessKeyForUserAction() async throws -> String {
        try await authProvider.key()
    }

    public func setAccessKey(_ value: String?) async throws {
        try await authProvider.setOverride(value)
        resetImageCache()
    }

    public func clearAccessKeyOverride() async {
        await authProvider.clearAccessKeyOverride()
        resetImageCache()
    }

    private func resetImageCache() {
        imageEpoch += 1
        imageCache.removeAllObjects()
    }

    private func url(route: String, query: [URLQueryItem], encodedQuery: String? = nil) throws -> URL {
        guard let baseURL, var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
              parts.host != nil, parts.user == nil, parts.password == nil else {
            throw GatewayClientError(message: "网关地址无效")
        }
        parts.path = "/__app_api/" + route
        parts.queryItems = query.isEmpty ? nil : query
        // URLSearchParams interprets a literal plus as a space. Preserve wire-image queries verbatim.
        parts.percentEncodedQuery = encodedQuery ?? parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        parts.fragment = nil
        guard let url = parts.url else { throw GatewayClientError(message: "网关请求地址无效") }
        return url
    }

    func request(_ route: String, query: [String: String] = [:],
                 body: [String: JSONValue]? = nil, accept: String = "application/json") async throws -> URLRequest {
        let queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        var request = URLRequest(url: try url(route: route, query: queryItems))
        request.setValue(try await authProvider.key(), forHTTPHeaderField: "x-app-key")
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        return request
    }

    // Upstream providers can echo credentials in error messages. Only present local descriptions.
    private func failure(status: Int, data: Data, request: URLRequest) -> GatewayClientError {
        struct Failure: Decodable {
            let errorCode: String?
            let code: String?
        }
        let info = try? JSONDecoder().decode(Failure.self, from: data)
        let candidate = info?.errorCode ?? info?.code
        let code = candidate.flatMap { value -> String? in
            guard value != request.value(forHTTPHeaderField: "x-app-key"),
                  value.range(of: #"^[A-Z][A-Z0-9_]{0,63}$"#, options: .regularExpression) != nil else { return nil }
            return value
        }
        let message: String
        switch (status, code) {
        case (401, _): message = "网关认证失败"
        case (403, "LOOPBACK_ONLY"): message = "仅允许在本机 Mac 上删除书目"
        case (403, "PROJECT_OUTSIDE_MANAGED_ROOT"): message = "该书位于受管书架目录之外，请在访达中手动移除"
        case (404, "PROJECT_NOT_FOUND"): message = "书目已不存在，请刷新书架"
        case (409, "EXTERNAL_CONFLICT"): message = "档案基线已变更"
        case (409, "PROJECT_BUSY"): message = "该书正在生成中，请先停止生成后再删除"
        case (409, "PROJECT_MISMATCH"): message = "书目信息已变化，请刷新书架后重试"
        case (409, "TASK_MISMATCH"): message = "当前生成任务已结束或已切换"
        case (_, "NO_UNARCHIVED_TURNS"): message = "当前章节暂无待归档的新剧情回合"
        default: message = "网关请求失败（HTTP \(status)）"
        }
        return GatewayClientError(status: status, errorCode: code, message: message)
    }

    private func transportError(_ error: Error) -> any Error {
        if let error = error as? GatewayClientError { return error }
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return CancellationError() }
        return GatewayClientError(errorCode: "TRANSPORT_ERROR", message: "网关连接中断")
    }

    private func checked(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data: Data, response: URLResponse
        do { (data, response) = try await session.data(for: request) }
        catch { throw transportError(error) }
        guard let http = response as? HTTPURLResponse else { throw GatewayClientError(message: "网关响应无效") }
        guard (200..<300).contains(http.statusCode) else {
            throw failure(status: http.statusCode, data: data, request: request)
        }
        return (data, http)
    }

    func json<T: Decodable>(_ type: T.Type = T.self, _ route: String, query: [String: String] = [:],
                            body: [String: JSONValue]? = nil) async throws -> T {
        let request = try await request(route, query: query, body: body)
        let (data, http) = try await checked(request)
        let probe = try? JSONDecoder().decode(ResponseFlag.self, from: data)
        if probe?.ok?.boolValue == false {
            throw failure(status: http.statusCode, data: data, request: request)
        }
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw GatewayClientError(status: http.statusCode, message: "网关数据格式无效") }
    }

    private struct ResponseFlag: Decodable {
        let ok: JSONValue?
    }

    func command(_ route: String, body: [String: JSONValue]) async throws {
        _ = try await json(ResponseFlag.self, route, body: body)
    }

    public func ping() async throws -> PingResponse {
        try await json(PingResponse.self, "ping")
    }

    public func fetchBootstrap(refreshModels: Bool = false) async throws -> BootstrapResponse {
        try await json(BootstrapResponse.self, "bootstrap", query: ["refreshModels": refreshModels ? "1" : "0"])
    }

    public func fetchTheater(project: String, sessionId: String = "", source: String = "",
                             limit: Int = 120) async throws -> TheaterView {
        try await json(TheaterView.self, "theater", query: [
            "project": project, "sessionId": sessionId, "source": source, "limit": String(limit)
        ])
    }

    public func fetchQuota(force: Bool = false) async throws -> QuotaResponse {
        try await json(QuotaResponse.self, "quota", query: ["force": force ? "1" : "0"])
    }

    public func fetchLoreEntry(project: String, entry: String) async throws -> LoreEntryResponse {
        try await json(LoreEntryResponse.self, "lore/entry", query: ["project": project, "entry": entry])
    }

    public func fetchSyncBundleArchiveFiles(project: String) async throws -> [String: String] {
        try await json(SyncBundleResponse.self, "sync/bundle", query: [
            "project": project, "sessionIds": "", "loreIds": "", "skipAssets": "1"
        ]).archiveFiles
    }

    public func fetchImageData(path: String) async throws -> Data {
        guard let parts = URLComponents(string: path), parts.scheme == nil, parts.host == nil,
              parts.percentEncodedPath == "/__app_api/image", parts.fragment == nil else {
            throw GatewayClientError(message: "图片路径无效")
        }
        if let cached = imageCache.object(forKey: path as NSString) { return cached as Data }
        let epoch = imageEpoch
        var request = URLRequest(url: try url(route: "image", query: [], encodedQuery: parts.percentEncodedQuery))
        request.setValue(try await authProvider.key(), forHTTPHeaderField: "x-app-key")
        let (data, response) = try await checked(request)
        guard response.mimeType?.hasPrefix("image/") == true else {
            throw GatewayClientError(status: response.statusCode, message: "网关返回的图片格式无效")
        }
        guard epoch == imageEpoch else { throw CancellationError() }
        if data.count <= imageCache.totalCostLimit {
            imageCache.setObject(data as NSData, forKey: path as NSString, cost: data.count)
        }
        return data
    }

    public func streamChat(body: [String: JSONValue]) -> AsyncThrowingStream<SseFrame, Error> {
        stream("chat/stream", body: body)
    }

    public func resumeChat(taskId: String = "", requestId: String = "", sessionId: String = "",
                           afterSeq: Int) -> AsyncThrowingStream<SseFrame, Error> {
        stream("chat/resume", query: ["taskId": taskId, "requestId": requestId, "sessionId": sessionId,
                                      "afterSeq": String(max(0, afterSeq))])
    }

    public func subscribeEvents() -> AsyncThrowingStream<SseFrame, Error> { stream("events") }

    private func stream(_ route: String, query: [String: String] = [:],
                        body: [String: JSONValue]? = nil) -> AsyncThrowingStream<SseFrame, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingOldest(64)) { continuation in
            let reader = Task {
                do {
                    let request = try await request(route, query: query, body: body, accept: "text/event-stream")
                    let (bytes, response) = try await session.bytes(for: request)
                    defer { bytes.task.cancel() }
                    guard let http = response as? HTTPURLResponse else {
                        throw GatewayClientError(message: "网关响应无效")
                    }
                    guard (200..<300).contains(http.statusCode) else {
                        var errorBody = Data()
                        for try await byte in bytes {
                            errorBody.append(byte)
                            if errorBody.count >= 64 * 1024 { break }
                        }
                        throw failure(status: http.statusCode, data: errorBody, request: request)
                    }
                    guard http.mimeType?.lowercased() == "text/event-stream" else {
                        throw GatewayClientError(status: http.statusCode, message: "未收到网关事件流")
                    }
                    var parser = SseFrameParser()
                    for try await byte in bytes {
                        guard let frame = try parser.push(byte) else { continue }
                        try Task.checkCancellation()
                        switch continuation.yield(frame) {
                        case .enqueued: break
                        case .terminated: return
                        case .dropped: throw GatewayClientError(message: "事件缓冲区已满，请续接")
                        @unknown default: throw GatewayClientError(message: "事件缓冲区不可用")
                        }
                    }
                    // An unterminated frame is partial and must be replayed from its last accepted sequence.
                    continuation.finish()
                } catch { continuation.finish(throwing: transportError(error)) }
            }
            continuation.onTermination = { @Sendable _ in reader.cancel() }
        }
    }
}
