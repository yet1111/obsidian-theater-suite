import Foundation

public enum ProseTokenKind: String, Sendable, Equatable {
    case plain, dialogue, thought
}

public struct ProseToken: Sendable, Equatable {
    public let kind: ProseTokenKind
    public let text: String
}

private let segmentPattern = try? NSRegularExpression(
    pattern: #"(\*\*(?:“[^”\n]+”|"[^"\n]+"|「[^」\n]+」|『[^』\n]+』|[^*\n]+)\*\*|\*[^*\n]+\*|“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|（[^）\n]*）)"#
)

private func stripQuotePrefix(_ text: String) -> String {
    let scalars = text.unicodeScalars
    var cursor = scalars.startIndex
    while cursor < scalars.endIndex, scalars[cursor].properties.isWhitespace {
        scalars.formIndex(after: &cursor)
    }
    guard cursor < scalars.endIndex, scalars[cursor] == ">" else { return text }
    scalars.formIndex(after: &cursor)
    if cursor < scalars.endIndex, scalars[cursor].properties.isWhitespace {
        scalars.formIndex(after: &cursor)
    }
    return String(scalars[cursor...])
}

public func splitProseParagraphs(_ text: String) -> [String] {
    let scalars = text.unicodeScalars
    var cursor = scalars.startIndex, lineStart = cursor
    var lines: [String] = [], paragraphs: [String] = []

    func finishParagraph() {
        let paragraph = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if !paragraph.isEmpty { paragraphs.append(paragraph) }
        lines.removeAll(keepingCapacity: true)
    }
    while cursor < scalars.endIndex {
        let scalar = scalars[cursor]
        if scalar == "\r" || scalar == "\n" {
            if lineStart == cursor {
                if !lines.isEmpty { finishParagraph() }
            } else {
                lines.append(stripQuotePrefix(String(scalars[lineStart..<cursor])))
            }
            scalars.formIndex(after: &cursor)
            if scalar == "\r", cursor < scalars.endIndex, scalars[cursor] == "\n" {
                scalars.formIndex(after: &cursor)
            }
            lineStart = cursor
        } else {
            scalars.formIndex(after: &cursor)
        }
    }
    if lineStart < cursor { lines.append(stripQuotePrefix(String(scalars[lineStart..<cursor]))) }
    finishParagraph()
    return paragraphs
}

public func tokenizeProseParagraph(_ paragraph: String) -> [ProseToken] {
    let text = stripQuotePrefix(paragraph)
    let raw = text as NSString
    var tokens = [ProseToken]()
    var offset = 0

    for match in segmentPattern?.matches(in: text, range: NSRange(location: 0, length: raw.length)) ?? [] {
        if match.range.location > offset {
            let range = NSRange(location: offset, length: match.range.location - offset)
            tokens.append(ProseToken(kind: .plain, text: raw.substring(with: range)))
        }
        let segment = raw.substring(with: match.range) as NSString
        let token: ProseToken
        if segment.hasPrefix("**") {
            token = ProseToken(kind: .dialogue, text: segment.substring(with: NSRange(location: 2, length: segment.length - 4)))
        } else if segment.hasPrefix("*") {
            token = ProseToken(kind: .thought, text: segment.substring(with: NSRange(location: 1, length: segment.length - 2)))
        } else {
            token = ProseToken(kind: segment.hasPrefix("（") ? .thought : .dialogue, text: segment as String)
        }
        tokens.append(token)
        offset = NSMaxRange(match.range)
    }
    if offset < raw.length {
        tokens.append(ProseToken(kind: .plain, text: raw.substring(from: offset)))
    }
    return tokens
}
