import Foundation

public struct LineDiffStats: Equatable, Sendable {
    public fileprivate(set) var added = 0
    public fileprivate(set) var removed = 0
    public fileprivate(set) var unchanged = 0
}

public enum LineDiffType: String, Equatable, Sendable {
    case eq, del, add
}

public struct LineDiffHunk: Equatable, Sendable {
    public let type: LineDiffType
    public let line: String
    public let macLineNo: Int?
    public let phoneLineNo: Int?
}

public struct LineDiffResult: Equatable, Sendable {
    public fileprivate(set) var stats = LineDiffStats()
    public fileprivate(set) var hunks = [LineDiffHunk]()

    fileprivate mutating func append(_ type: LineDiffType, line: String, mac: Int? = nil, phone: Int? = nil) {
        switch type {
        case .eq: stats.unchanged += 1
        case .del: stats.removed += 1
        case .add: stats.added += 1
        }
        hunks.append(LineDiffHunk(type: type, line: line, macLineNo: mac.map { $0 + 1 }, phoneLineNo: phone.map { $0 + 1 }))
    }
}

private func diffLines(_ text: String) -> [String] {
    guard !text.isEmpty else { return [] }
    return text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        .components(separatedBy: "\n")
}

public func computeLineDiff(macText: String, phoneText: String) -> LineDiffResult {
    let mac = diffLines(macText)
    let phone = diffLines(phoneText)
    var result = LineDiffResult()
    var prefix = 0
    while prefix < min(mac.count, phone.count) && mac[prefix].utf8.elementsEqual(phone[prefix].utf8) {
        result.append(.eq, line: mac[prefix], mac: prefix, phone: prefix)
        prefix += 1
    }
    var macEnd = mac.count
    var phoneEnd = phone.count
    while macEnd > prefix && phoneEnd > prefix && mac[macEnd - 1].utf8.elementsEqual(phone[phoneEnd - 1].utf8) {
        macEnd -= 1
        phoneEnd -= 1
    }
    diffMiddle(mac[prefix..<macEnd], phone[prefix..<phoneEnd], into: &result)
    for index in macEnd..<mac.count {
        result.append(.eq, line: mac[index], mac: index, phone: phoneEnd + (index - macEnd))
    }
    return result
}

private func diffMiddle(_ mac: ArraySlice<String>, _ phone: ArraySlice<String>, into result: inout LineDiffResult) {
    let n = mac.count
    let m = phone.count
    guard n > 0, m > 0, n <= 1_600_000 / m else {
        for i in mac.indices { result.append(.del, line: mac[i], mac: i) }
        for j in phone.indices { result.append(.add, line: phone[j], phone: j) }
        return
    }
    let offset = mac.startIndex
    let cols = m + 1
    var lengths = [UInt32](repeating: 0, count: (n + 1) * cols)
    for i in (0..<n).reversed() {
        for j in (0..<m).reversed() {
            let cell = i * cols + j
            if mac[offset + i].utf8.elementsEqual(phone[offset + j].utf8) {
                lengths[cell] = lengths[cell + cols + 1] + 1
            } else {
                lengths[cell] = max(lengths[cell + cols], lengths[cell + 1])
            }
        }
    }
    var i = 0
    var j = 0
    while i < n && j < m {
        if mac[offset + i].utf8.elementsEqual(phone[offset + j].utf8) {
            result.append(.eq, line: mac[offset + i], mac: offset + i, phone: offset + j)
            i += 1
            j += 1
        } else if lengths[(i + 1) * cols + j] >= lengths[i * cols + j + 1] {
            result.append(.del, line: mac[offset + i], mac: offset + i)
            i += 1
        } else {
            result.append(.add, line: phone[offset + j], phone: offset + j)
            j += 1
        }
    }
    for index in (offset + i)..<mac.endIndex { result.append(.del, line: mac[index], mac: index) }
    for index in (offset + j)..<phone.endIndex { result.append(.add, line: phone[index], phone: index) }
}
