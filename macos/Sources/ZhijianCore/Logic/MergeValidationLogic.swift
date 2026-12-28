import Foundation

public enum MergeValidationError: LocalizedError, Equatable, Sendable {
    case missingRecord, unexpectedFile, invalidJSONObject

    public var errorDescription: String? {
        switch self {
        case .missingRecord: "合并内容缺少 record.md"
        case .unexpectedFile: "合并内容包含不受支持的文件"
        case .invalidJSONObject: "存档 JSON 文件必须是合法的 JSON 对象"
        }
    }
}

public func validateMergedFiles(_ files: [String: String]) throws -> [String: String] {
    guard files["record.md"] != nil else { throw MergeValidationError.missingRecord }
    for (name, text) in files {
        switch name {
        case "record.md": continue
        case "state.json", "cast_memory.json":
            guard !containsTrailingComma(text),
                  let value = try? JSONSerialization.jsonObject(with: Data(text.utf8)),
                  value is [String: Any] else { throw MergeValidationError.invalidJSONObject }
        default: throw MergeValidationError.unexpectedFile
        }
    }
    return files
}

// Foundation accepts trailing commas. The gateway uses JSON.parse and rejects them.
private func containsTrailingComma(_ json: String) -> Bool {
    var quoted = false
    var escaped = false
    var followsComma = false
    for byte in json.utf8 {
        if quoted {
            if escaped { escaped = false }
            else if byte == 92 { escaped = true }
            else if byte == 34 { quoted = false }
        } else {
            switch byte {
            case 9, 10, 13, 32: continue
            case 93, 125:
                if followsComma { return true }
                followsComma = false
            default:
                quoted = byte == 34
                followsComma = byte == 44
            }
        }
    }
    return false
}
