import Testing
@testable import ZhijianCore

@Suite struct LineDiffLogicTests {
    @Test func normalizationLcsAndOffsets() {
        let result = computeLineDiff(macText: "头\r\nA\rB\n尾\n", phoneText: "头\nB\nA\n尾\n")
        #expect(result.hunks.map(\.type) == [.eq, .del, .eq, .add, .eq, .eq])
        #expect(result.hunks.map(\.macLineNo) == [1, 2, 3, nil, 4, 5])
        #expect(result.hunks.map(\.phoneLineNo) == [1, nil, 2, 3, 4, 5])
        #expect(result.stats == .init(added: 1, removed: 1, unchanged: 4))
        #expect(computeLineDiff(macText: "", phoneText: "").hunks.isEmpty)
        #expect(computeLineDiff(macText: "", phoneText: "\n").stats.added == 2)
    }

    @Test func largeWindowUsesLinearFallback() {
        let middle = (1...1300).map(String.init).joined(separator: "\n")
        let diff = computeLineDiff(macText: "头\na\n\(middle)\nb\n尾", phoneText: "头\nx\n\(middle)\ny\n尾")
        #expect(diff.stats == .init(added: 1302, removed: 1302, unchanged: 2))
        #expect(diff.hunks[1303].phoneLineNo == 2)
    }
}
