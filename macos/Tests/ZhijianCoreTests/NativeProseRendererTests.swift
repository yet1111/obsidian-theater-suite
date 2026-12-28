import AppKit
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

@Suite @MainActor struct NativeProseRendererTests {
    private let palette = AtmosphereId.amberHearth.palette

    @Test func proseAttributesAndCacheIdentity() throws {
        let input = "夜色渐深。\n\n**“回来了。”**\n\n*她松了口气。*"
        let doc = NativeProseCache.render(input, palette: palette, fontSize: .md)
        let attributed = doc.attributed
        #expect(attributed.string == "夜色渐深。\n“回来了。”\n她松了口气。")
        for (word, tint) in [("夜", palette.narration), ("回", palette.dialogue), ("她", palette.thought)] {
            let index = (attributed.string as NSString).range(of: word).location
            let attributes = attributed.attributes(at: index, effectiveRange: nil)
            #expect(attributes[.foregroundColor] as? NSColor == NSColor(rgb: tint))
            let paragraph = try #require(attributes[.paragraphStyle] as? NSParagraphStyle)
            #expect(paragraph.lineSpacing == 9.5 && paragraph.paragraphSpacing == 15)
            #expect(paragraph.lineBreakMode == .byWordWrapping)
            let font = try #require(attributes[.font] as? NSFont)
            #expect(!font.fontDescriptor.symbolicTraits.contains(.italic))
        }
        #expect(NativeProseCache.render(input, palette: palette, fontSize: .md).attributed === attributed)
        let other = NativeProseCache.render(input, palette: AtmosphereId.jadeInk.palette, fontSize: .md)
        #expect(other.attributed !== attributed)
    }

    @Test func wrappingHeightMatchesVisibleTextKitAtFractionalWidths() throws {
        let text = String(repeating: "她停在灯下，说：“明天还来吗？” ", count: 18) + "\n\n（有些话始终没有说出口。）"
        let view = ProseTextView()
        #expect(view.isSelectable && !view.isEditable)
        var previous: CGFloat = 0
        for size in [ReaderFontSize.sm, .md, .lg] {
            let doc = NativeProseCache.render(text, palette: palette, fontSize: size)
            view.setAttributedText(doc.attributed)
            let narrow = NativeProseCache.height(of: doc, width: 203.125)
            let wide = NativeProseCache.height(of: doc, width: 405)
            #expect(narrow >= wide && wide > 0 && narrow >= previous)
            previous = narrow
            for width in [CGFloat(203.125), 203.375, 405] {
                let height = NativeProseCache.height(of: doc, width: width)
                #expect(NativeProseCache.measureHeight(attributed: doc.attributed, width: width) == height)
                view.frame = CGRect(x: 0, y: 0, width: width, height: height)
                let manager = try #require(view.layoutManager), container = try #require(view.textContainer)
                manager.ensureLayout(for: container)
                #expect(container.containerSize.width == width)
                #expect(ceil(manager.usedRect(for: container).maxY) == height)
            }
        }
    }

    @Test func playerKeepsLiteralTextAndSelectionAcrossUnchangedUpdates() {
        let input = "第一段 *保留原文*\n\n第二段"
        let view = ProseTextView()
        for editorial in [true, false] {
            let doc = NativeProseCache.renderPlayerText(input, palette: palette, fontSize: .sm, editorial: editorial)
            view.setAttributedText(doc.attributed)
            #expect(view.string == input)
            let range = NSRange(location: 1, length: (input as NSString).length - 2)
            view.setSelectedRange(range)
            view.setAttributedText(doc.attributed)
            #expect(view.selectedRange() == range)
        }
    }

    @Test func streamingReusesCompleteParagraphsAndReplacesCorrectedSnapshots() throws {
        let view = ProseTextView()
        var priorPrefix: NSAttributedString?
        for (i, text) in ["第一段。\n\n“未完", "第一段。\n\n“未完的对白”", "修正第一段。\n\n（心理）", "改成单段"].enumerated() {
            let doc = NativeProseCache.render(text, palette: palette, fontSize: .md, style: .stream)
            if i == 1 { #expect(doc.prefix === priorPrefix && doc.prefix != nil) }
            if i == 2 { #expect(doc.prefix !== priorPrefix) }
            priorPrefix = doc.prefix
            view.setDocument(doc)
            let storage = try #require(view.textStorage)
            let fresh = ProseTextView()
            fresh.setAttributedText(doc.attributed)
            let reference = try #require(fresh.textStorage)
            #expect(storage.string == doc.attributed.string)
            #expect(storage.isEqual(to: reference))
            let height = NativeProseCache.height(of: doc, width: 160)
            #expect(height == NativeProseCache.measureHeight(attributed: doc.attributed, width: 160))
        }
    }

    @Test func streamingUsesPlaceholderAndSingleTrailingCaret() {
        let doc = NativeProseCache.render("", palette: palette, fontSize: .lg, style: .stream)
        #expect(doc.attributed.string == "幕后正在酝酿下一段…")
        let filled = NativeProseCache.render("风起。\n\n“走吧。”", palette: palette, fontSize: .lg, style: .stream)
        #expect(filled.attributed.string == "风起。\n“走吧。” ▍")
        #expect(NativeProseCache.render(filled.text, palette: palette, fontSize: .lg).attributed.string == "风起。\n“走吧。”")
    }
}
