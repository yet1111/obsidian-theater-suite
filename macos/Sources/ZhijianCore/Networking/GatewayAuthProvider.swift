import Foundation

public struct GatewayClientError: Error, LocalizedError, Sendable, Equatable {
    public let status: Int?
    public let errorCode: String?
    public let message: String
    public var errorDescription: String? { message }

    public init(status: Int? = nil, errorCode: String? = nil, message: String) {
        self.status = status
        self.errorCode = errorCode
        self.message = message
    }
}

public actor GatewayAuthProvider {
    private let keyFile: URL
    public nonisolated var keyFileURL: URL { keyFile }
    private var overrideKey: String?

    public init(keyFile: URL? = nil) {
        self.keyFile = keyFile ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/AntigravityPhone/access-key")
    }

    public func setOverride(_ value: String?) throws {
        overrideKey = try value.map(Self.validated)
    }

    public func clearAccessKeyOverride() {
        overrideKey = nil
    }

    public func key() throws -> String {
        if let overrideKey { return overrideKey }
        guard let handle = try? FileHandle(forReadingFrom: keyFile) else { throw Self.unavailable }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: 1025), data.count <= 1024,
              let value = String(data: data, encoding: .utf8) else { throw Self.unavailable }
        return try Self.validated(value)
    }

    private static var unavailable: GatewayClientError {
        GatewayClientError(status: 401, errorCode: "AUTH_UNAVAILABLE", message: "无法读取本机网关凭据")
    }

    private static func validated(_ raw: String) throws -> String {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (24...128).contains(value.utf8.count), value.utf8.allSatisfy({ byte in
            (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte)
                || byte == 95 || byte == 45
        }) else {
            throw GatewayClientError(status: 401, errorCode: "INVALID_KEY", message: "网关凭据格式无效")
        }
        return value
    }
}
