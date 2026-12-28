import Foundation

/// Only enumerated event and error names, plus validated numeric counters, can enter the ring.
public actor TheaterLogger {
    public enum Event: String, Sendable {
        case connection, request, reconnect, stream, archive, merge, scene
    }

    public enum ErrorType: String, Sendable {
        case authentication, transport, gateway, decoding, conflict, cancelled
    }

    public struct Entry: Sendable, Equatable {
        public let timestamp: Date
        public let event: Event
        public let fields: [String: Int]
        public let errorType: ErrorType?
    }

    private static let fieldNames: Set<String> = ["status", "seq", "attempt", "count", "durationMs"]
    private var entries = [Entry]()
    private var oldest = 0
    private let capacity = 200

    public init() {}

    public func record(_ event: Event, fields: [String: Int] = [:], errorType: ErrorType? = nil) {
        let entry = Entry(timestamp: Date(), event: event,
                          fields: fields.filter { Self.fieldNames.contains($0.key) }, errorType: errorType)
        if entries.count < capacity {
            entries.append(entry)
        } else {
            entries[oldest] = entry
            oldest = (oldest + 1) % capacity
        }
    }

    public func snapshot() -> [Entry] {
        Array(entries[oldest...] + entries[..<oldest])
    }
}
