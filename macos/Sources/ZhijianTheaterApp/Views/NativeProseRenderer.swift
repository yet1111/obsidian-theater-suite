import AppKit
import ZhijianCore

extension NSColor {
    convenience init(rgb: RGBColor, alpha: CGFloat = 1) {
        self.init(srgbRed: rgb.r, green: rgb.g, blue: rgb.b, alpha: alpha)
    }
}

@MainActor final class NativeProseDocument {
    let text: String
    let palette: AtmospherePalette
    let attributed: NSAttributedString
    let key: String
    lazy var naturalWidth = ceil(attributed.size().width)
    let streaming: Bool
    let prefix: NSAttributedString?

    init(_ text: String, _ palette: AtmospherePalette, _ attributed: NSAttributedString, _ key: String,
         streaming: Bool, prefix: NSAttributedString?) {
        self.text = text
        self.palette = palette
        self.attributed = attributed
        self.key = key
        self.streaming = streaming
        self.prefix = prefix
    }
}

@MainActor enum NativeProseCache {
    enum Style: String { case heroine, stream, player, quote, summary, system }
    private final class Height {
        let document: NativeProseDocument
        let width: CGFloat
        let value: CGFloat
        init(_ document: NativeProseDocument, _ width: CGFloat, _ value: CGFloat) {
            self.document = document
            self.width = width
            self.value = value
        }
    }

    private static let documents: NSCache<NSString, NativeProseDocument> = {
        let cache = NSCache<NSString, NativeProseDocument>()
        cache.countLimit = 400
        return cache
    }()
    private static let heights: NSCache<NSString, Height> = {
        let cache = NSCache<NSString, Height>()
        cache.countLimit = 800
        return cache
    }()
    private static let measuring = makeTextSystem()
    private static var serifFonts: [String: NSFont] = [:]
    private static var streamHeight: Height?
    private static var streamParagraphs = NativeStreamParagraphs()
    private static var measuredPrefix: NSAttributedString?
    static func makeTextSystem() -> (NSTextStorage, NSLayoutManager, NSTextContainer) {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: NSSize(width: 40, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        return (storage, layout, container)
    }

    static func serifFont(size: CGFloat, weight: NSFont.Weight) -> NSFont {
        let key = "\(size.bitPattern)|\(weight.rawValue.bitPattern)"
        if let cached = serifFonts[key] { return cached }
        let font = NSFont.systemFont(ofSize: size, weight: weight)
        let resolved = font.fontDescriptor.withDesign(.serif).flatMap { NSFont(descriptor: $0, size: size) } ?? font
        serifFonts[key] = resolved
        return resolved
    }

    static func renderPlayerText(_ text: String, palette: AtmospherePalette, fontSize: ReaderFontSize,
                                 editorial: Bool) -> NativeProseDocument {
        render(text, palette: palette, fontSize: fontSize, style: editorial ? .quote : .player)
    }

    static func render(_ text: String, palette: AtmospherePalette, fontSize: ReaderFontSize,
                       style: Style = .heroine) -> NativeProseDocument {
        let key = "\(style.rawValue)|\(fontSize.rawValue)|\(palette.dialogue.r.bitPattern)|\(text.hashValue)"
        // Only retain the current streaming revision in the document pool.
        let slot = (style == .stream ? "stream" : key) as NSString
        if let box = documents.object(forKey: slot), box.key == key, box.text == text, box.palette == palette {
            return box
        }
        let type = ReaderTypography(fontSize)
        let para = NSMutableParagraphStyle()
        para.lineSpacing = type.lineSpacing
        para.paragraphSpacing = type.paragraphSpacing
        para.lineBreakMode = .byWordWrapping
        var base: [NSAttributedString.Key: Any] = [
            .font: serifFont(size: type.size, weight: .regular),
            .foregroundColor: NSColor(rgb: palette.narration), .paragraphStyle: para
        ]
        let document: NSAttributedString
        switch style {
        case .heroine, .stream:
            document = prose(text, palette: palette, type: type, base: base, streaming: style == .stream)
        case .player, .quote:
            para.lineSpacing -= style == .player ? 3 : 2
            base[.foregroundColor] = NSColor(rgb: style == .player ? palette.ink : palette.secondary)
            document = NSAttributedString(string: text, attributes: base)
        case .summary, .system:
            para.lineSpacing = 2
            para.paragraphSpacing = 2
            para.alignment = style == .summary ? .center : .left
            base[.font] = NSFont.systemFont(ofSize: style == .summary ? 12.5 : 12)
            base[.foregroundColor] = NSColor(rgb: style == .summary ? palette.secondary : palette.muted)
            document = NSAttributedString(string: text, attributes: base)
        }
        let box = NativeProseDocument(text, palette, document, key, streaming: style == .stream,
                                      prefix: style == .stream && !text.isEmpty ? streamParagraphs.rendered : nil)
        documents.setObject(box, forKey: slot)
        return box
    }

    private static func prose(_ text: String, palette: AtmospherePalette, type: ReaderTypography,
                              base: [NSAttributedString.Key: Any], streaming: Bool) -> NSAttributedString {
        var speech = base, thought = base
        speech[.font] = serifFont(size: type.size, weight: .medium)
        speech[.foregroundColor] = NSColor(rgb: palette.dialogue)
        thought[.font] = serifFont(size: type.size - 0.5, weight: .light)
        thought[.foregroundColor] = NSColor(rgb: palette.thought)
        thought[.kern] = 0.25
        if streaming && text.isEmpty { return NSAttributedString(string: "幕后正在酝酿下一段…", attributes: thought) }
        func append(_ paragraph: String, to result: NSMutableAttributedString) {
            if result.length > 0 { result.append(NSAttributedString(string: "\n", attributes: base)) }
            for token in tokenizeProseParagraph(paragraph) {
                let attributes = token.kind == .plain ? base : (token.kind == .dialogue ? speech : thought)
                // Soft line breaks within a paragraph carry line spacing only.
                let string = token.text.replacingOccurrences(of: "\n", with: "\u{2028}")
                result.append(NSAttributedString(string: string, attributes: attributes))
            }
        }
        let parts = splitProseParagraphs(text)
        let result = NSMutableAttributedString(string: "")
        if streaming {
            if let prefix = streamParagraphs.prefix(for: parts.dropLast(), palette: palette, size: type.size, append: append) {
                result.append(prefix)
            }
            if let last = parts.last { append(last, to: result) }
            var caret = base
            caret[.foregroundColor] = NSColor(rgb: palette.accent, alpha: 0.85)
            result.append(NSAttributedString(string: " ▍", attributes: caret))
        } else {
            for paragraph in parts { append(paragraph, to: result) }
        }
        return NSAttributedString(attributedString: result)
    }

    static func height(of document: NativeProseDocument, width: CGFloat) -> CGFloat {
        let key = "\(document.key)|\(Int(width.rounded()))" as NSString
        let cached = document.streaming ? streamHeight : heights.object(forKey: key)
        if let hit = cached, hit.width == width, hit.document.key == document.key,
           hit.document.text == document.text, hit.document.palette == document.palette { return hit.value }
        document.install(in: measuring.0, previousPrefix: measuredPrefix)
        measuredPrefix = document.prefix
        let value = usedHeight(width: width)
        let entry = Height(document, width, value)
        if document.streaming { streamHeight = entry } else { heights.setObject(entry, forKey: key) }
        return value
    }

    static func measureHeight(attributed: NSAttributedString, width: CGFloat) -> CGFloat {
        measuredPrefix = nil
        measuring.0.setAttributedString(attributed)
        return usedHeight(width: width)
    }

    private static func usedHeight(width: CGFloat) -> CGFloat {
        let (_, layout, container) = measuring
        let size = NSSize(width: max(40, width), height: CGFloat.greatestFiniteMagnitude)
        if container.containerSize != size { container.containerSize = size }
        layout.ensureLayout(for: container)
        return max(layout.usedRect(for: container).maxY, layout.extraLineFragmentUsedRect.maxY).rounded(.up)
    }
}

@MainActor final class ProseTextView: NSTextView {
    private let backing: NSTextStorage
    private var current: NSAttributedString?
    private var prefix: NSAttributedString?

    init() {
        let (storage, layout, container) = NativeProseCache.makeTextSystem()
        layout.allowsNonContiguousLayout = true
        backing = storage
        super.init(frame: .zero, textContainer: container)
        isEditable = false
        isSelectable = true
        drawsBackground = false
        isRichText = true
        importsGraphics = false
        usesFindPanel = false
        allowsUndo = false
        isHorizontallyResizable = false
        isVerticallyResizable = false
        textContainerInset = .zero
        container.widthTracksTextView = true
        container.heightTracksTextView = false
    }

    required init?(coder: NSCoder) { nil }

    func setAttributedText(_ attributed: NSAttributedString) {
        guard current !== attributed else { return }
        prefix = nil
        if current?.isEqual(to: attributed) != true { backing.setAttributedString(attributed) }
        current = attributed
    }

    func setDocument(_ document: NativeProseDocument) {
        guard current !== document.attributed else { return }
        if document.prefix != nil && prefix === document.prefix {
            document.install(in: backing, previousPrefix: prefix)
            current = document.attributed
        } else { setAttributedText(document.attributed) }
        prefix = document.prefix
    }
    override func scrollWheel(with event: NSEvent) { enclosingScrollView?.scrollWheel(with: event) }
}
