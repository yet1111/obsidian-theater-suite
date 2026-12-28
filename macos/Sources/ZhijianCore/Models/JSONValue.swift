import Foundation

public enum JSONValue: Sendable, Codable, Equatable {
    case string(String), int(Int), double(Double), bool(Bool)
    case array([JSONValue]), object([String: JSONValue]), null

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let i = try? c.decode(Int.self) { self = .int(i) }
        else if let d = try? c.decode(Double.self) { self = .double(d) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let list = try? c.decode([JSONValue].self) { self = .array(list) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .int(let i): try c.encode(i)
        case .double(let d): try c.encode(d)
        case .bool(let b): try c.encode(b)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        case .null: try c.encodeNil()
        }
    }

    public var displayString: String {
        if let stringValue { return stringValue }
        if case .null = self { return "" }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    public var stringValue: String? {
        switch self {
        case .string(let s): s
        case .int(let i): String(i)
        case .double(let d): String(d)
        case .bool(let b): String(b)
        default: nil
        }
    }

    public var boolValue: Bool? {
        switch self {
        case .bool(let b): return b
        case .int(let i): return i != 0
        case .double(let d): return d != 0
        case .string(let s):
            switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "true", "1", "yes": return true
            case "false", "0", "no": return false
            default: return nil
            }
        default: return nil
        }
    }

    public var intValue: Int? {
        switch self {
        case .int(let i): return i
        case .double(let d): return Int(exactly: d)
        case .string(let s):
            let value = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return Int(value) ?? Double(value).flatMap(Int.init(exactly:))
        default: return nil
        }
    }

    public var doubleValue: Double? {
        switch self {
        case .int(let i): Double(i)
        case .double(let d): d
        case .string(let s): Double(s.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isFinite ? $0 : nil }
        default: nil
        }
    }

    public var objectValue: [String: JSONValue]? { if case .object(let value) = self { value } else { nil } }
    public var arrayValue: [JSONValue]? { if case .array(let value) = self { value } else { nil } }
}

/// Decode the wire tree once, including mixed-type legacy arrays and optional nested objects.
protocol GatewayRecord: Decodable {
    init(fields: [String: JSONValue])
}

extension GatewayRecord {
    public init(from decoder: Decoder) throws {
        self.init(fields: try decoder.singleValueContainer().decode([String: JSONValue].self))
    }
}

extension Dictionary where Key == String, Value == JSONValue {
    func records<T: GatewayRecord>(_ key: String) -> [T] {
        self[key]?.arrayValue?.compactMap { $0.objectValue.map(T.init(fields:)) } ?? []
    }

    func record<T: GatewayRecord>(_ key: String) -> T? {
        self[key]?.objectValue.map(T.init(fields:))
    }

    func strings(_ key: String) -> [String] {
        self[key]?.arrayValue?.compactMap(\.stringValue) ?? []
    }

    func files(_ key: String) -> [String: String]? {
        self[key]?.objectValue?.compactMapValues { if case .string(let text) = $0 { text } else { nil } }
    }

    func value(_ key: String) -> JSONValue? {
        guard let v = self[key], v != .null else { return nil }
        return v
    }
}
