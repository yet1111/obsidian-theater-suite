import Foundation
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

@Suite @MainActor struct TheaterStoreTests {
    @Test func readerLayoutDefaultsToCrystalBubbleAndRestoresSelection() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = TheaterStore(defaults: defaults)
        #expect(store.readerLayoutMode == .crystalBubble)
        store.readerLayoutMode = .editorialBook
        #expect(defaults.string(forKey: "readerLayoutMode") == "editorial_book")
        #expect(TheaterStore(defaults: defaults).readerLayoutMode == .editorialBook)
        defaults.set("unknown", forKey: "readerLayoutMode")
        #expect(TheaterStore(defaults: defaults).readerLayoutMode == .crystalBubble)
    }

    @Test func draftsSurviveNavigationIncludingEditCancellation() throws {
        let store = TheaterStore()
        func chapter(_ id: String) throws -> TheaterView {
            try JSONDecoder().decode(TheaterView.self, from: Data("""
                {"project":{"id":"book"},"activeSessionId":"\(id)","activeSource":"app","canSend":true}
                """.utf8))
        }
        store.installView(try chapter("one"))
        store.currentDraftText = "原草稿"
        store.beginEditing(messageId: "u1", text: "上一句")
        store.currentDraftText = "修改中"
        store.installView(try chapter("two"))
        #expect(store.currentDraftText.isEmpty)
        store.currentDraftText = "第二章"
        store.installView(try chapter("one"))
        #expect(store.currentDraftText == "修改中")
        #expect(store.editingUserMsgId == "u1")
        store.cancelEditing()
        #expect(store.currentDraftText == "原草稿")
    }

    @Test func layoutStartsImmersiveAndPersistsExplicitSelection() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "showLeftSidebar")
        defaults.set(true, forKey: "showRightInspector")
        let first = TheaterStore(defaults: defaults)
        #expect(!first.showLeftSidebar && !first.showRightInspector)
        first.showLeftSidebar = true
        first.showRightInspector = true
        first.atmosphere = .jadeInk
        first.backdropDim = .high
        let restored = TheaterStore(defaults: defaults)
        #expect(restored.showLeftSidebar && restored.showRightInspector)
        #expect(defaults.bool(forKey: "layout.v2.showLeftSidebar"))
        #expect(defaults.bool(forKey: "layout.v2.showRightInspector"))
        #expect(restored.atmosphere == .jadeInk)
        #expect(restored.backdropDim == .high)
    }
}
