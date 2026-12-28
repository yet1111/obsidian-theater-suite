import SwiftUI
import AppKit
import ZhijianCore

@MainActor private final class TranscriptTable: NSTableView {
    override func validateProposedFirstResponder(_ responder: NSResponder, for event: NSEvent?) -> Bool {
        if responder is ProseTextView || responder is NSButton { return true }
        return super.validateProposedFirstResponder(responder, for: event)
    }
}

@MainActor struct NativeTranscriptView: NSViewRepresentable {
    let store: TheaterStore
    let messages: [ChatMessage]
    let recap: RecapSnapshot?
    let stream: StreamState?
    let chapterKey: ChapterKey?
    let style: NativeReaderStyle
    let roles: NativeReaderRoles
    let metrics: [String: TurnCacheMetrics]
    let canCompose: Bool
    let canStop: Bool
    let bottomInset: CGFloat
    let scrollToBottomTrigger: Int
    let onNearBottom: (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> NSScrollView { context.coordinator.makeScrollView() }
    func updateNSView(_ scroll: NSScrollView, context: Context) { context.coordinator.update(self, scroll: scroll) }
    static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) { coordinator.detach() }

    @MainActor final class Coordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
        private struct RowHeightKey: Hashable { let index: Int; let width: CGFloat }
        private var heights: [RowHeightKey: CGFloat] = [:]
        private let table = TranscriptTable(), column = NSTableColumn(identifier: .init("transcript"))
        private let scrolling = NativeReaderScroll()
        private var input: NativeTranscriptView?
        private var awaitingWidth: NativeTranscriptView?
        private var rows: [NativeTranscriptRow] = []
        private var width: CGFloat = 0
        private var lastUser: String?, lastAssistant: String?
        private var resizeSettleTask: Task<Void, Never>?
        private let roleCells = NSHashTable<NativeRoleCell>.weakObjects()

        func makeScrollView() -> NSScrollView {
            let scroll = NSScrollView()
            scroll.scrollerStyle = .overlay
            scroll.hasVerticalScroller = true
            scroll.hasHorizontalScroller = false
            scroll.automaticallyAdjustsContentInsets = false
            scroll.drawsBackground = false
            table.style = .fullWidth
            table.headerView = nil
            table.backgroundColor = .clear
            table.usesAutomaticRowHeights = false
            table.intercellSpacing = .zero
            table.selectionHighlightStyle = .none
            table.focusRingType = .none
            table.allowsEmptySelection = true
            table.allowsColumnResizing = false
            table.columnAutoresizingStyle = .noColumnAutoresizing
            column.minWidth = 0
            column.maxWidth = CGFloat.greatestFiniteMagnitude
            table.addTableColumn(column)
            table.delegate = self
            table.dataSource = self
            scroll.documentView = table
            scrolling.attach(scroll)
            scrolling.onResize = { [weak self, weak scroll] in
                guard let self, let scroll, !scrolling.updating else { return }
                if let awaitingWidth {
                    update(awaitingWidth, scroll: scroll)
                    return
                }
                scrolling.updating = true
                resize(to: scroll.contentView.bounds.width, live: scroll.inLiveResize, scroll: scroll)
                scrolling.pin()
                scrolling.updating = false
            }
            return scroll
        }

        func detach() {
            resizeSettleTask?.cancel()
            resizeSettleTask = nil
            scrolling.detach()
            for cell in roleCells.allObjects { cell.cancelImage() }
            table.delegate = nil
            table.dataSource = nil
            input = nil
            awaitingWidth = nil
        }

        func update(_ next: NativeTranscriptView, scroll: NSScrollView) {
            guard scroll.contentView.bounds.width > 0 else { awaitingWidth = next; return }
            awaitingWidth = nil
            scrolling.updating = true
            defer { scrolling.updating = false }
            let old = input
            input = next
            scrolling.onNear = next.onNearBottom
            let insetChanged = scroll.contentInsets.bottom != next.bottomInset || scroll.contentInsets.top != 24
            if insetChanged {
                scroll.contentInsets = NSEdgeInsets(top: 24, left: 0, bottom: next.bottomInset, right: 0)
            }
            let reset = old == nil || next.chapterKey != old?.chapterKey
            let styleChanged = next.style != old?.style
            let resized = setWidth(scroll.contentView.bounds.width)
            let historyChanged = reset || old?.messages != next.messages || old?.recap != next.recap
            let previousUser = lastUser, previousAssistant = lastAssistant
            if historyChanged {
                lastUser = lastID(in: next.messages, role: "user")
                lastAssistant = lastID(in: next.messages, role: "assistant")
            }

            if reset {
                rows = history(next)
                if let state = next.stream { rows.append(.streaming(state)) }
                heights.removeAll(keepingCapacity: true)
                table.reloadData()
            } else if let old {
                if resized || styleChanged { heights.removeAll(keepingCapacity: true) }
                synchronize(next, previous: old, historyChanged: historyChanged, styleChanged: styleChanged,
                            previousUser: previousUser, previousAssistant: previousAssistant)
                if resized || styleChanged { refreshGeometry() }
            }

            let localStart = next.stream?.origin == .local && (old?.stream == nil || next.stream?.requestId != old?.stream?.requestId)
            let requested = old != nil && next.scrollToBottomTrigger != old?.scrollToBottomTrigger
            if reset { scrolling.jump(animated: false) }
            else if requested || localStart { scrolling.jump(animated: true) }
            else if insetChanged || resized || styleChanged || historyChanged || old?.stream != next.stream { scrolling.pin() }
        }

        private func lastID(in messages: [ChatMessage], role: String) -> String? {
            messages.last { $0.role == role && !$0.isOoc && $0.kind != "save" }?.id
        }

        private func history(_ next: NativeTranscriptView) -> [NativeTranscriptRow] {
            if next.messages.isEmpty, let recap = next.recap, !recap.text.isEmpty { return [.recap(recap)] }
            return next.messages.map(NativeTranscriptRow.message)
        }

        private func synchronize(_ next: NativeTranscriptView, previous: NativeTranscriptView, historyChanged: Bool,
                                 styleChanged: Bool, previousUser: String?, previousAssistant: String?) {
            var changed = IndexSet()
            let oldCount = rows.count
            let oldHistoryCount = oldCount - (previous.stream == nil ? 0 : 1)
            var newHistoryCount = oldHistoryCount
            if historyChanged {
                let latest = history(next)
                newHistoryCount = latest.count
                for i in 0..<min(oldHistoryCount, newHistoryCount) where rows[i] != latest[i] {
                    changed.insert(i)
                    invalidate(i)
                }
                rows = latest
                if let state = next.stream { rows.append(.streaming(state)) }
            } else if next.stream != previous.stream {
                if previous.stream != nil { rows.removeLast() }
                if let state = next.stream { rows.append(.streaming(state)) }
            }

            // Preserve the tail cell across ordinary streaming frames. Replace it only when its index moves.
            let movedTail = newHistoryCount != oldHistoryCount
            let keep = min(oldHistoryCount, newHistoryCount)
            let removed = movedTail ? keep..<oldCount : newHistoryCount..<(next.stream == nil ? oldCount : newHistoryCount)
            let inserted = movedTail ? keep..<rows.count : newHistoryCount..<(previous.stream == nil ? rows.count : newHistoryCount)
            if !removed.isEmpty || !inserted.isEmpty {
                for i in removed { invalidate(i) }
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0
                    table.beginUpdates()
                    if !removed.isEmpty { table.removeRows(at: IndexSet(integersIn: removed), withAnimation: []) }
                    if !inserted.isEmpty { table.insertRows(at: IndexSet(integersIn: inserted), withAnimation: []) }
                    table.endUpdates()
                }
            }

            if !changed.isEmpty {
                noteHeights(changed)
                table.reloadData(forRowIndexes: changed, columnIndexes: IndexSet(integer: 0))
            }
            let chromeChanged = styleChanged || previous.roles != next.roles || previous.canCompose != next.canCompose
            let metaChanged = previous.metrics != next.metrics || previousUser != lastUser || previousAssistant != lastAssistant
            if chromeChanged || metaChanged || previous.canStop != next.canStop {
                forEachPreparedCell { i, cell in
                    guard !changed.contains(i), !inserted.contains(i) else { return }
                    let row = rows[i]
                    if case .message(let m) = row, !chromeChanged,
                       previous.metrics[m.id] == next.metrics[m.id],
                       (previousUser == m.id) == (lastUser == m.id),
                       (previousAssistant == m.id) == (lastAssistant == m.id) { return }
                    configureChrome(cell, row: row, input: next)
                }
            }
            if let stream = next.stream, stream != previous.stream, previous.stream != nil, !movedTail {
                updateTail(stream, index: newHistoryCount, input: next)
            }
        }

        private func updateTail(_ stream: StreamState, index: Int, input: NativeTranscriptView) {
            let key = RowHeightKey(index: index, width: width)
            let oldHeight = heights.removeValue(forKey: key)
            let document = rows[index].document(input.style)
            let geometry = layout(index, style: input.style, document: document)
            if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? NativeStreamingCell {
                cell.updateStreamingText(stream, document: document, geometry: geometry, style: input.style,
                                         store: input.store, canStop: input.canStop)
            }
            if oldHeight != geometry.height { noteHeights(IndexSet(integer: index)) }
        }

        private func forEachPreparedCell(_ visit: (Int, NativeReaderCell) -> Void) {
            table.enumerateAvailableRowViews { rowView, index in
                guard rows.indices.contains(index), let cell = rowView.view(atColumn: 0) as? NativeReaderCell else { return }
                visit(index, cell)
            }
        }

        private func invalidate(_ i: Int) { heights.removeValue(forKey: RowHeightKey(index: i, width: width)) }

        private func setWidth(_ newWidth: CGFloat) -> Bool {
            guard newWidth > 0, width != newWidth else { return false }
            width = newWidth
            heights.removeAll(keepingCapacity: true)
            column.width = width
            table.setFrameSize(NSSize(width: width, height: table.frame.height))
            return true
        }

        private func resize(to width: CGFloat, live: Bool, scroll: NSScrollView) {
            guard setWidth(width) else { return }
            if live {
                let visible = table.rows(in: scroll.contentView.bounds)
                let visibleSet = visible.length > 0 ? IndexSet(integersIn: visible.location..<(visible.location + visible.length)) : IndexSet()
                refreshGeometry(indices: visibleSet)
                resizeSettleTask?.cancel()
                resizeSettleTask = Task { @MainActor [weak self, weak scroll] in
                    do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
                    guard let self, scroll != nil, !Task.isCancelled else { return }
                    self.resizeSettleTask = nil
                    self.scrolling.updating = true
                    self.refreshGeometry()
                    self.scrolling.pin()
                    self.scrolling.updating = false
                }
            } else {
                resizeSettleTask?.cancel()
                resizeSettleTask = nil
                refreshGeometry()
            }
        }

        private func refreshGeometry(indices: IndexSet? = nil) {
            guard let input else { return }
            noteHeights(indices ?? IndexSet(integersIn: rows.indices))
            forEachPreparedCell { i, cell in
                let document = rows[i].document(input.style)
                cell.setBody(document, geometry: layout(i, style: input.style, document: document))
            }
        }

        private func noteHeights(_ indices: IndexSet) {
            guard !indices.isEmpty else { return }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                table.noteHeightOfRows(withIndexesChanged: indices)
            }
        }

        private func layout(_ index: Int, style: NativeReaderStyle, document: NativeProseDocument) -> NativeRowLayout {
            let key = RowHeightKey(index: index, width: width)
            let row = rows[index]
            let value = NativeRowLayout(row: row, document: document, style: style, width: width)
            heights[key] = value.height
            return value
        }

        func numberOfRows(in tableView: NSTableView) -> Int { rows.count }
        func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }
        func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat {
            guard let input, rows.indices.contains(row) else { return 0 }
            let key = RowHeightKey(index: row, width: width)
            if let height = heights[key] { return height }
            let height = NativeReaderCell.measureHeight(row: rows[row], style: input.style, width: width)
            heights[key] = height
            return height
        }

        func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row i: Int) -> NSView? {
            guard let input, rows.indices.contains(i) else { return nil }
            let row = rows[i]
            let cell: NativeReaderCell = switch row.kind {
            case .heroine: reuse(NativeHeroineCell.self)
            case .player: reuse(NativePlayerCell.self)
            case .streaming: reuse(NativeStreamingCell.self)
            default: reuse(NativeMilestoneCell.self)
            }
            configureChrome(cell, row: row, input: input)
            let document = row.document(input.style)
            cell.setBody(document, geometry: layout(i, style: input.style, document: document))
            return cell
        }

        private func configureChrome(_ cell: NativeReaderCell, row: NativeTranscriptRow, input: NativeTranscriptView) {
            switch (cell, row) {
            case (let heroine as NativeHeroineCell, .message(let m)):
                heroine.configure(m, style: input.style, roles: input.roles, store: input.store, metrics: input.metrics[m.id],
                                  canSwipe: input.canCompose && lastAssistant == m.id, canSelect: input.canCompose)
            case (let player as NativePlayerCell, .message(let m)):
                player.configure(m, style: input.style, roles: input.roles, store: input.store,
                                 canEdit: input.canCompose && lastUser == m.id)
            case (let streaming as NativeStreamingCell, .streaming(let state)):
                streaming.configure(state, style: input.style, roles: input.roles, store: input.store, canStop: input.canStop)
            case (let milestone as NativeMilestoneCell, _):
                milestone.configure(row, palette: input.style.palette)
            default: break
            }
        }

        private func reuse<Cell: NativeReaderCell>(_ type: Cell.Type) -> Cell {
            let id = NSUserInterfaceItemIdentifier(String(describing: type))
            if let cached = table.makeView(withIdentifier: id, owner: self) as? Cell { return cached }
            let cell = type.init(frame: .zero)
            cell.identifier = id
            if let role = cell as? NativeRoleCell { roleCells.add(role) }
            return cell
        }
    }
}
