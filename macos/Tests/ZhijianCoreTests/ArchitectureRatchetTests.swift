import Foundation
import Testing

@Suite struct ArchitectureRatchetTests {
    private static let sources = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Sources")

    @Test func productionSourcesRespectNativeBoundaries() throws {
        let enumerator = try #require(FileManager.default.enumerator(at: Self.sources,
            includingPropertiesForKeys: nil))
        let files = enumerator.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(!files.isEmpty)
        for file in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            let lines = source.split(separator: "\n", omittingEmptySubsequences: false)
            let count = lines.count - (source.hasSuffix("\n") ? 1 : 0)
            #expect(count <= 550, "\(file.lastPathComponent) has \(count) lines")
            var forbidden = [#"\b(?:WebKit|WKWebView)\b"#, #"\.\s*italic\s*\(\s*\)"#,
                             #"\.\s*blur\s*\("#, #"\.\s*repeatForever\s*\("#,
                             #"(?is)\b(?:print|debugPrint|dump|NSLog|os_log|logger\s*\.\s*(?:log|info|error|debug))\s*\([^;]{0,500}?(?:access[-_]?key|api[-_]?key|x-app-key|authorization)"#]
            if file.pathComponents.contains("ZhijianCore") {
                forbidden.append(#"\bimport\s+(?:SwiftUI|AppKit)\b"#)
            }
            for pattern in forbidden {
                #expect(source.range(of: pattern, options: .regularExpression) == nil,
                        "\(file.lastPathComponent) matched \(pattern)")
            }
            let code = Self.maskCommentsAndStrings(source)
            let force = #"\btry\s*!|\bas\s*!|(?<=[\w\]\)])!(?!=)"#
            #expect(code.range(of: force, options: .regularExpression) == nil,
                    "\(file.lastPathComponent) contains a forced operation")
            try Self.checkBodies(code, file: file)
        }
    }

    // Preserve offsets and line breaks while excluding braces in literals and comments.
    private static func maskCommentsAndStrings(_ source: String) -> String {
        let pattern = #"(?s)/\*.*?\*/|//[^\n]*|\"\"\".*?\"\"\"|\"(?:\\.|[^\"\\])*\""#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return source }
        let mutable = NSMutableString(string: source)
        for match in regex.matches(in: source, range: NSRange(location: 0, length: mutable.length)).reversed() {
            let content = mutable.substring(with: match.range)
            mutable.replaceCharacters(in: match.range, with: String(content.map { $0 == "\n" ? "\n" : " " }))
        }
        return String(mutable)
    }

    private static func checkBodies(_ code: String, file: URL) throws {
        let regex = try NSRegularExpression(pattern: #"\b(?:func\s+\w+|var\s+body\s*:|init\s*\()"#)
        let source = code as NSString
        for match in regex.matches(in: code, range: NSRange(location: 0, length: source.length)) {
            let tail = source.substring(from: match.range.location)
            var depth = 0, count = 1, opened = false
            for char in tail {
                if char == "\n" { count += 1 }
                if char == "{" { depth += 1; opened = true }
                if char == "}" { depth -= 1; if depth <= 0 { break } }
            }
            if opened {
                #expect(count <= 150, "\(file.lastPathComponent) · \(source.substring(with: match.range)) spans \(count) lines")
            }
        }
    }
}
