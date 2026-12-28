import Foundation

public struct SseFrame: Sendable, Equatable {
    public let event: String
    public let id: String
    public let data: String

    public init(event: String, id: String = "", data: String) {
        self.event = event
        self.id = id
        self.data = data
    }
}

public enum SseFrameParserError: Error, Equatable {
    case eventTooLarge, tooManyLines
}

/// Records are complete only after a blank line. Dropping a parser at EOF discards its partial record.
public struct SseFrameParser: Sendable {
    private let maxBytes: Int
    private let maxLines: Int
    private var byteCount = 0
    private var lineCount = 0
    private var skipLF = false
    private var line: [UInt8] = []
    private var data: [String] = []
    private var event = ""
    private var id = ""

    public init(maxBytes: Int = 4 * 1024 * 1024, maxLines: Int = 4096) {
        self.maxBytes = maxBytes
        self.maxLines = maxLines
    }

    public mutating func push(_ chunk: Data) throws -> [SseFrame] {
        var frames = [SseFrame]()
        for byte in chunk {
            if let frame = try push(byte) { frames.append(frame) }
        }
        return frames
    }

    public mutating func push(_ byte: UInt8) throws -> SseFrame? {
        if skipLF && byte == 10 {
            skipLF = false
            return nil
        }
        skipLF = byte == 13
        guard byteCount < maxBytes else { throw SseFrameParserError.eventTooLarge }
        byteCount += 1
        if byte != 10 && byte != 13 {
            line.append(byte)
            return nil
        }
        if line.isEmpty {
            let frame = data.isEmpty ? nil : SseFrame(event: event.isEmpty ? "message" : event,
                                                       id: id, data: data.joined(separator: "\n"))
            event = ""
            id = ""
            data.removeAll(keepingCapacity: false)
            byteCount = 0
            lineCount = 0
            return frame
        }
        guard lineCount < maxLines else { throw SseFrameParserError.tooManyLines }
        lineCount += 1
        parseLine()
        line.removeAll(keepingCapacity: false)
        return nil
    }

    private mutating func parseLine() {
        let colon = line.firstIndex(of: 58) ?? line.endIndex
        let field = line[..<colon]
        var start = colon < line.endIndex ? colon + 1 : colon
        if start < line.endIndex && line[start] == 32 { start += 1 }
        switch String(decoding: field, as: UTF8.self) {
        case "data": data.append(String(decoding: line[start...], as: UTF8.self))
        case "event": event = String(decoding: line[start...], as: UTF8.self)
        case "id": id = String(decoding: line[start...], as: UTF8.self)
        default: break
        }
    }
}
