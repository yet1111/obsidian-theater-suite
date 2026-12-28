import Foundation
import Testing
@testable import ZhijianCore

@Suite struct SseFrameParserTests {
    @Test func chunkBoundaries() throws {
        let bytes = Data("event: snapshot\r\nid: 3\rdata: 夜雨🌧\ndata:  窗\r\n\r\n".utf8)
        for split in 0...bytes.count {
            var parser = SseFrameParser()
            let frames = try parser.push(bytes.prefix(split)) + parser.push(bytes.dropFirst(split))
            #expect(frames == [SseFrame(event: "snapshot", id: "3", data: "夜雨🌧\n 窗")])
        }
    }

    @Test func recordsAndDisconnect() throws {
        var parser = SseFrameParser()
        let records = try parser.push(Data(": heartbeat\r\rdata\n\nid: 8\ndata: A\r\rdata: unfinished\n".utf8))
        #expect(records == [.init(event: "message", id: "", data: ""),
                            .init(event: "message", id: "8", data: "A")])
    }

    @Test func limitsCountCommentsRawBytesAndReset() throws {
        var parser = SseFrameParser(maxBytes: 9, maxLines: 1)
        #expect(try parser.push(Data("data: 中".utf8)).isEmpty)
        #expect(throws: SseFrameParserError.eventTooLarge) { try parser.push(Data("\n".utf8)) }
        var lines = SseFrameParser(maxBytes: 100, maxLines: 1)
        #expect(try lines.push(Data("data:\r\n\r\ndata:\r\r".utf8)).count == 2)
        #expect(throws: SseFrameParserError.tooManyLines) { try lines.push(Data(":a\n:b\n".utf8)) }
    }
}
