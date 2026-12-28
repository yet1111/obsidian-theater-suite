import AppKit
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

@Suite @MainActor struct NativeTranscriptTests {
    private func message(_ id: Int) throws -> ChatMessage {
        try JSONDecoder().decode(ChatMessage.self, from: Data("""
            {"id":"m\(id)","role":"assistant","text":"第 \(id) 段。\\n\\n“请坐。”"}
            """.utf8))
    }

    private func snapshot(_ store: TheaterStore, _ messages: [ChatMessage], _ stream: StreamState?,
                          mode: ReaderLayoutMode = .crystalBubble, chapter: String = "one", trigger: Int = 0) -> NativeTranscriptView {
        NativeTranscriptView(store: store, messages: messages, recap: nil, stream: stream,
                             chapterKey: ChapterKey(projectId: "test", source: "app", sessionId: chapter),
                             style: NativeReaderStyle(palette: AtmosphereId.jadeInk.palette, size: .md, mode: mode),
                             roles: NativeReaderRoles(player: "你", playerAvatar: "", heroine: "她", heroineAvatar: "",
                                                      generation: 1),
                             metrics: [:], canCompose: true, canStop: true, bottomInset: 90,
                             scrollToBottomTrigger: trigger, onNearBottom: { _ in })
    }

    @Test func streamGrowsInPlaceAndCommitsWithExactRows() throws {
        let store = TheaterStore(), coordinator = NativeTranscriptView.Coordinator()
        let scroll = coordinator.makeScrollView()
        defer { coordinator.detach() }
        scroll.frame = CGRect(x: 0, y: 0, width: 600, height: 420)
        var messages = try (0..<12).map(message)
        coordinator.update(snapshot(store, messages, nil), scroll: scroll)
        let table = try #require(scroll.documentView as? NSTableView)
        let last = messages.count
        var stream = StreamState(origin: .remote, sessionId: "one")
        coordinator.update(snapshot(store, messages, stream), scroll: scroll)
        #expect(table.numberOfRows == last + 1)
        let cell = try #require(table.view(atColumn: 0, row: last, makeIfNecessary: true) as? NativeStreamingCell)
        let oldHeight = table.rect(ofRow: last).height
        let text = String(repeating: "风过庭院，“回来了。” ", count: 40)
        let data = try JSONSerialization.data(withJSONObject: ["seq": 1, "text": text])
        #expect(TheaterStateMachine.applyFrame(SseFrame(event: "delta", data: String(decoding: data, as: UTF8.self)), to: &stream))
        coordinator.update(snapshot(store, messages, stream), scroll: scroll)
        #expect(table.view(atColumn: 0, row: last, makeIfNecessary: false) === cell)
        #expect(cell.prose.string.hasSuffix(" ▍"))
        #expect(table.rect(ofRow: last).height > oldHeight)
        cell.layoutSubtreeIfNeeded()
        #expect(cell.prose.frame.maxY <= cell.bounds.height)
        #expect(scroll.contentView.bounds.maxY >= table.rect(ofRow: last).maxY + 89)

        scroll.contentView.scroll(to: NSPoint(x: 0, y: 130))
        let readingOrigin = scroll.contentView.bounds.minY
        #expect(TheaterStateMachine.applyFrame(SseFrame(event: "delta", data: #"{"seq":2,"text":"继续。"}"#), to: &stream))
        coordinator.update(snapshot(store, messages, stream), scroll: scroll)
        #expect(scroll.contentView.bounds.minY == readingOrigin)
        messages.append(try message(last))
        coordinator.update(snapshot(store, messages, nil), scroll: scroll)
        #expect(table.numberOfRows == messages.count)
        #expect(table.view(atColumn: 0, row: last, makeIfNecessary: true) is NativeHeroineCell)
        coordinator.update(snapshot(store, [], nil, chapter: "two"), scroll: scroll)
        #expect(table.numberOfRows == 0)
    }

    @Test func explicitJumpAndLocalSendResumeFollowing() async throws {
        let store = TheaterStore(), coordinator = NativeTranscriptView.Coordinator()
        let scroll = coordinator.makeScrollView()
        defer { coordinator.detach() }
        scroll.frame = NSRect(x: 0, y: 0, width: 600, height: 420)
        let messages = try (0..<12).map(message)
        coordinator.update(snapshot(store, messages, nil), scroll: scroll)
        let table = try #require(scroll.documentView as? NSTableView)
        for localSend in [false, true] {
            scroll.contentView.scroll(to: NSPoint(x: 0, y: 30))
            let stream = localSend ? StreamState(origin: .local, requestId: "send", sessionId: "one") : nil
            coordinator.update(snapshot(store, messages, stream, trigger: 1), scroll: scroll)
            let target = table.rect(ofRow: table.numberOfRows - 1).maxY + 89
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            while scroll.contentView.bounds.maxY < target, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(12))
            }
            #expect(scroll.contentView.bounds.maxY >= target)
        }
    }

    @Test func avatarConsumersShareOneDownsampledImage() async throws {
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 200, pixelsHigh: 400,
                                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                   colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        let key = UUID().uuidString
        var reads = 0
        let loader: @MainActor (String) async -> Data? = { _ in
            reads += 1
            await Task.yield()
            return png
        }
        let cache = GatewayImageCache()
        let first = Task { await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader) }
        let second = Task { await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader) }
        let image = try #require(await first.value)
        let shared = await second.value
        #expect(shared === image && reads == 1)
        #expect(image.size == NSSize(width: 64, height: 128))
        let cached = await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader)
        #expect(cached === image && reads == 1)
    }

    @Test func widthAndModeChangesInvalidateLayoutForOffscreenRows() throws {
        let store = TheaterStore(), coordinator = NativeTranscriptView.Coordinator()
        let scroll = coordinator.makeScrollView()
        defer { coordinator.detach() }
        scroll.frame = NSRect(x: 0, y: 0, width: 700, height: 300)
        let data = try JSONSerialization.data(withJSONObject: ["id": "long", "role": "user",
                                                               "text": String(repeating: "灯下的故事。", count: 80)])
        let first = try JSONDecoder().decode(ChatMessage.self, from: data)
        let messages = [first] + (try (0..<8).map(message))
        let input = snapshot(store, messages, nil)
        coordinator.update(input, scroll: scroll)
        let table = try #require(scroll.documentView as? NSTableView)
        let wide = table.rect(ofRow: 0).height
        scroll.frame.size.width = 420
        coordinator.update(input, scroll: scroll)
        let narrow = table.rect(ofRow: 0).height
        #expect(narrow > wide)
        let book = snapshot(store, messages, nil, mode: .editorialBook)
        coordinator.update(book, scroll: scroll)
        let row = NativeTranscriptRow.message(first)
        let expected = NativeRowLayout(row: row, document: row.document(book.style), style: book.style,
                                       width: scroll.contentView.bounds.width)
        #expect(table.rect(ofRow: 0).height == expected.height)
    }
}
