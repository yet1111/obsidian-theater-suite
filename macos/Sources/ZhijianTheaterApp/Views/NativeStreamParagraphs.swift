import AppKit
import ZhijianCore

/// A delta can close a quote anywhere in the unfinished paragraph. A snapshot can replace the whole text.
@MainActor struct NativeStreamParagraphs {
    private var paragraphs: [String] = []
    private var palette: AtmospherePalette?
    private var size: CGFloat = 0
    private(set) var rendered: NSAttributedString?

    mutating func prefix(for parts: ArraySlice<String>, palette: AtmospherePalette, size: CGFloat,
                         append: (String, NSMutableAttributedString) -> Void) -> NSAttributedString? {
        guard !parts.isEmpty else {
            paragraphs = []
            rendered = nil
            return nil
        }
        let reuse = self.palette == palette && self.size == size && parts.starts(with: paragraphs)
        if reuse && parts.count == paragraphs.count { return rendered }
        let result = NSMutableAttributedString(string: "")
        if reuse, let rendered { result.append(rendered) }
        for paragraph in parts.dropFirst(reuse ? paragraphs.count : 0) { append(paragraph, result) }
        self.palette = palette
        self.size = size
        paragraphs = Array(parts)
        rendered = NSAttributedString(attributedString: result)
        return rendered
    }
}

extension NativeProseDocument {
    /// Identity proves that both the glyphs and attributes before the offset are unchanged.
    @MainActor func install(in storage: NSTextStorage, previousPrefix: NSAttributedString?) {
        if let prefix, prefix === previousPrefix {
            let start = prefix.length
            let oldTail = NSRange(location: start, length: storage.length - start)
            let newTail = NSRange(location: start, length: attributed.length - start)
            storage.replaceCharacters(in: oldTail, with: attributed.attributedSubstring(from: newTail))
        } else {
            storage.setAttributedString(attributed)
        }
    }
}
