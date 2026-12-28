import AppKit
import QuartzCore
import ZhijianCore

@MainActor final class MessageHeader: ReaderChromeView {
    let name = NSTextField(labelWithString: ""), actionButton = NativeActionPillButton()
    let version = NativeTagView(), date = NativeTagView(), model = NativeTagView(), cache = NativeTagView()
    let dot = NativeBreathingDot()
    private let rule = CAGradientLayer()
    private var tracking: NSTrackingArea?
    private var canHover = false, hovering = false, rightAligned = false
    private var tags: [NativeTagView] { [cache, version, date, model] }

    override init(frame: NSRect) {
        super.init(frame: frame)
        layer?.addSublayer(rule)
        rule.startPoint = CGPoint(x: 0, y: 0.5)
        rule.endPoint = CGPoint(x: 1, y: 0.5)
        name.lineBreakMode = .byTruncatingTail
        for item in tags { addSubview(item) }
        for item in [name, dot, actionButton] { addSubview(item) }
    }
    required init?(coder: NSCoder) { nil }

    func configure(name title: String, style: NativeReaderStyle, player: Bool) {
        let palette = style.palette
        rightAligned = player && !style.editorial
        name.stringValue = title
        name.font = player ? .systemFont(ofSize: 12, weight: .semibold)
            : NativeProseCache.serifFont(size: style.editorial ? 13.5 : 13, weight: .semibold)
        name.textColor = NSColor(rgb: player ? palette.playerEdge : palette.dialogue)
        for tag in tags { tag.isHidden = true; tag.alphaValue = 1 }
        dot.stop()
        dot.isHidden = true
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        rule.isHidden = player || !style.editorial
        rule.colors = [NSColor(rgb: palette.accent, alpha: 0.4).cgColor, NSColor(rgb: palette.accent, alpha: 0).cgColor]
        CATransaction.commit()
        needsLayout = true
    }

    func message(_ message: ChatMessage, metrics: TurnCacheMetrics?, player: Bool, palette: AtmospherePalette,
                 enabled: Bool, action: @escaping () -> Void) {
        date.set(message.time, tint: palette.muted)
        version.set(message.isOoc ? "OOC" : "", tint: palette.thought)
        if !player {
            let tail = message.model.hasPrefix("relay:")
                ? message.model.split(separator: ":", maxSplits: 2).last.map(String.init) ?? message.model : message.model
            model.set(splitModelDisplayName(tail).name, tint: palette.muted, help: message.model)
            model.isHidden = message.model.isEmpty
            if let metrics, let rate = metrics.hitRatePct {
                cache.set(metrics.shortBadge, tint: rate >= 70 ? palette.success : (rate >= 30 ? palette.accent : palette.danger),
                          help: metrics.detailTooltip)
            }
        }
        actionButton.set(player ? "改写" : "换一版", symbol: player ? "pencil" : "shuffle", palette: palette)
        actionButton.invoke = action
        actionButton.isEnabled = enabled
        let hoverChanged = canHover != enabled
        canHover = enabled
        if hoverChanged { syncTracking() }
        let hovered = enabled && (window.map { bounds.contains(convert($0.mouseLocationOutsideOfEventStream, from: nil)) } ?? false)
        reveal(hovered, animated: false)
    }

    func stream(_ stream: StreamState, palette: AtmospherePalette, canStop: Bool, stop: @escaping () -> Void) {
        dot.isHidden = false
        dot.configure(palette.accent)
        date.set(stream.origin == .local ? "正在续写…" : "正在实时同步手机端续写…", tint: palette.accent)
        model.set(stream.label, tint: palette.muted, help: stream.label)
        actionButton.set("停止", symbol: "stop.fill", palette: palette, danger: true)
        actionButton.invoke = stop
        actionButton.isEnabled = canStop
        actionButton.isHidden = false
        actionButton.alphaValue = canStop ? 1 : 0.45
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let w = bounds.width, h = bounds.height
        let nameW = min(ceil(name.intrinsicContentSize.width), max(0, w * 0.34))
        name.frame = CGRect(x: rightAligned ? w - nameW : 0, y: (h - 18) / 2, width: nameW, height: 18)
        let start: CGFloat = rightAligned ? 0 : nameW + 7
        var end = rightAligned ? w - nameW - 7 : w
        let buttonWidth = min(60, max(0, end - start))
        actionButton.frame = CGRect(x: end - buttonWidth, y: 0, width: buttonWidth, height: 24)
        if !dot.isHidden { end -= buttonWidth + 7 }
        let visible = tags.filter { !$0.isHidden }
        let budget = max(0, end - start - CGFloat(visible.count) * 5 - (dot.isHidden ? 0 : 12))
        let total = visible.reduce(CGFloat.zero) { $0 + $1.preferredWidth }
        let scale = min(1, budget / max(1, total))
        for tag in visible.reversed() {
            if tag === cache && canHover { end = min(end, actionButton.frame.minX - 5) }
            let width = min(max(0, end - start), floor(tag.preferredWidth * scale))
            tag.frame = CGRect(x: end - width, y: (h - 17) / 2, width: width, height: 17)
            end -= width + 5
        }
        dot.frame = CGRect(x: end - 7, y: (h - 7) / 2, width: 7, height: 7)
        if !dot.isHidden { end -= 12 }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        rule.frame = CGRect(x: start, y: h / 2, width: max(0, end - start - 3), height: 1)
        CATransaction.commit()
    }

    private func syncTracking() {
        if canHover {
            guard tracking == nil else { return }
            let area = NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeInKeyWindow, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil)
            tracking = area
            addTrackingArea(area)
        } else if let tracking {
            removeTrackingArea(tracking)
            self.tracking = nil
            hovering = false
        }
    }
    override func mouseEntered(with event: NSEvent) { reveal(true, animated: true) }
    override func mouseExited(with event: NSEvent) { reveal(false, animated: true) }

    private func reveal(_ show: Bool, animated: Bool) {
        hovering = canHover && show
        actionButton.isHidden = !canHover
        actionButton.isEnabled = hovering
        NSAnimationContext.runAnimationGroup { context in
            context.duration = animated ? 0.16 : 0
            actionButton.animator().alphaValue = hovering ? 1 : 0
            for tag in [version, date, model] { tag.animator().alphaValue = hovering ? 0 : 1 }
        }
        if !animated {
            actionButton.layer?.removeAllAnimations()
            actionButton.alphaValue = hovering ? 1 : 0
            for tag in [version, date, model] {
                tag.layer?.removeAllAnimations()
                tag.alphaValue = hovering ? 0 : 1
            }
        }
    }
}

@MainActor class NativeReaderCell: NSTableCellView {
    let prose = ProseTextView()
    let panel = ReaderChromeView()
    let accent = ReaderChromeView()
    var geometry: NativeRowLayout?
    override var isFlipped: Bool { true }

    required override init(frame: NSRect) {
        super.init(frame: frame)
        for item in [panel, accent, prose] { addSubview(item) }
        panel.layer?.cornerCurve = .continuous
        accent.layer?.cornerRadius = 1
    }
    required init?(coder: NSCoder) { nil }

    static func measureHeight(row: NativeTranscriptRow, style: NativeReaderStyle, width: CGFloat) -> CGFloat {
        NativeRowLayout(row: row, document: row.document(style), style: style, width: width).height
    }

    func setBody(_ document: NativeProseDocument, geometry: NativeRowLayout) {
        prose.setDocument(document)
        guard self.geometry != geometry else { return }
        self.geometry = geometry
        needsLayout = true
    }

    override func layout() {
        super.layout()
        guard let geometry else { return }
        panel.frame = geometry.card
        accent.frame = geometry.accent
        prose.frame = geometry.prose
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        prose.setSelectedRange(NSRange(location: 0, length: 0))
    }
}

@MainActor class NativeRoleCell: NativeReaderCell {
    private let avatar = NativeAvatarView(), bubble = NativeBubbleView()
    let header = MessageHeader()
    let variants = NativeVariantBar()

    required init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(bubble, positioned: .below, relativeTo: prose)
        for item in [avatar, header, variants] { addSubview(item) }
    }
    required init?(coder: NSCoder) { nil }

    func configureRole(player: Bool, style: NativeReaderStyle, roles: NativeReaderRoles, store: TheaterStore) {
        let name = player ? roles.player : roles.heroine
        avatar.configure(name: name, url: player ? roles.playerAvatar : roles.heroineAvatar, generation: roles.generation,
                         palette: style.palette, circular: style.editorial, cache: store.imageCache,
                         loader: store.loadImageData(urlPath:))
        bubble.isHidden = style.editorial
        if !style.editorial { bubble.configure(style.palette, player: player) }
        panel.isHidden = !player || !style.editorial
        accent.isHidden = panel.isHidden
        if !panel.isHidden {
            panel.layer?.cornerRadius = 10
            panel.layer?.backgroundColor = NSColor(rgb: style.palette.surface, alpha: 0.26).cgColor
            accent.layer?.backgroundColor = NSColor(rgb: style.palette.playerEdge, alpha: 0.65).cgColor
        }
        variants.isHidden = true
        header.configure(name: name, style: style, player: player)
    }

    override func layout() {
        super.layout()
        guard let geometry else { return }
        bubble.frame = geometry.card
        avatar.frame = geometry.avatar
        header.frame = geometry.header
        variants.frame = geometry.variant
    }

    func cancelImage() { avatar.cancel() }
}

@MainActor final class NativeHeroineCell: NativeRoleCell {
    func configure(_ message: ChatMessage, style: NativeReaderStyle, roles: NativeReaderRoles, store: TheaterStore,
                   metrics: TurnCacheMetrics?, canSwipe: Bool, canSelect: Bool) {
        configureRole(player: false, style: style, roles: roles, store: store)
        header.message(message, metrics: metrics, player: false, palette: style.palette, enabled: canSwipe) {
            Task { await store.swipe(messageId: message.id) }
        }
        variants.configure(message, palette: style.palette, enabled: canSelect) { variant in
            Task { await store.selectVariant(messageId: message.id, variantId: variant) }
        }
    }
}

@MainActor final class NativePlayerCell: NativeRoleCell {
    func configure(_ message: ChatMessage, style: NativeReaderStyle, roles: NativeReaderRoles, store: TheaterStore,
                   canEdit: Bool) {
        configureRole(player: true, style: style, roles: roles, store: store)
        header.message(message, metrics: nil, player: true, palette: style.palette, enabled: canEdit) {
            store.beginEditing(messageId: message.id, text: message.text)
        }
    }
}

@MainActor final class NativeStreamingCell: NativeRoleCell {
    private var status: (StreamOrigin, String, Bool)?

    func configure(_ state: StreamState, style: NativeReaderStyle, roles: NativeReaderRoles, store: TheaterStore,
                   canStop: Bool) {
        configureRole(player: false, style: style, roles: roles, store: store)
        status = nil
        updateStatus(state, style: style, store: store, canStop: canStop)
    }

    func updateStreamingText(_ state: StreamState, document: NativeProseDocument, geometry: NativeRowLayout,
                             style: NativeReaderStyle, store: TheaterStore, canStop: Bool) {
        updateStatus(state, style: style, store: store, canStop: canStop)
        setBody(document, geometry: geometry)
    }

    private func updateStatus(_ stream: StreamState, style: NativeReaderStyle, store: TheaterStore, canStop: Bool) {
        let next = (stream.origin, stream.label, canStop)
        if let status, status == next { return }
        status = next
        header.stream(stream, palette: style.palette, canStop: canStop) { Task { await store.stopGenerating() } }
    }
}

@MainActor final class NativeMilestoneCell: NativeReaderCell {
    private let title = NSTextField(labelWithString: ""), version = NativeTagView(), date = NativeTagView()
    private let leadingLine = ReaderChromeView(), trailingLine = ReaderChromeView()

    required init(frame: NSRect) {
        super.init(frame: frame)
        for item in [leadingLine, trailingLine, title, version, date] { addSubview(item) }
        title.font = .systemFont(ofSize: 11.5, weight: .semibold)
        title.lineBreakMode = .byTruncatingTail
    }
    required init?(coder: NSCoder) { nil }

    func configure(_ row: NativeTranscriptRow, palette: AtmospherePalette) {
        let save = row.kind == .save
        panel.isHidden = row.kind == .system
        title.isHidden = panel.isHidden
        accent.isHidden = row.kind != .recap
        title.stringValue = save ? "✦  结构化存档" : "上回停点"
        title.textColor = NSColor(rgb: save ? palette.accent : palette.muted)
        title.alignment = save ? .center : .left
        panel.layer?.cornerRadius = save ? 14 : 20
        panel.layer?.borderWidth = 0.75
        panel.layer?.borderColor = NSColor(rgb: palette.glint, alpha: 0.16).cgColor
        panel.layer?.backgroundColor = NSColor(rgb: save ? palette.surfaceStrong : palette.surface, alpha: 0.9).cgColor
        accent.layer?.backgroundColor = NSColor(rgb: palette.accent, alpha: 0.8).cgColor
        for line in [leadingLine, trailingLine] {
            line.isHidden = !save
            line.layer?.backgroundColor = NSColor(rgb: palette.accent, alpha: 0.35).cgColor
        }
        switch row {
        case .recap(let recap):
            version.set(recap.version.map { "v\($0)" } ?? "", tint: palette.accent)
            date.set(recap.storyDate, tint: palette.muted)
        case .message(let message):
            version.isHidden = true
            date.set(save ? message.time : "", tint: palette.muted)
        case .streaming: break
        }
    }

    override func layout() {
        super.layout()
        guard let g = geometry else { return }
        let head = g.header
        let titleW = min(title.intrinsicContentSize.width, head.width)
        let dateW = date.isHidden ? 0 : min(date.preferredWidth, head.width * 0.4)
        let vW = version.isHidden ? 0 : min(version.preferredWidth, head.width * 0.25)
        let save = !leadingLine.isHidden
        let start = save ? head.midX - (titleW + dateW + 6) / 2 : head.minX
        title.frame = CGRect(x: start, y: head.minY + 2, width: titleW, height: 16)
        date.frame = CGRect(x: save ? title.frame.maxX + 6 : head.maxX - dateW, y: head.minY + 1,
                            width: dateW, height: 17)
        version.frame = CGRect(x: date.frame.minX - 6 - vW, y: date.frame.minY, width: vW, height: 17)
        let lineW = max(0, g.card.minX - g.divider.minX - 12)
        leadingLine.frame = CGRect(x: g.divider.minX, y: g.divider.minY, width: lineW, height: 1)
        trailingLine.frame = CGRect(x: g.card.maxX + 12, y: g.divider.minY, width: lineW, height: 1)
    }
}
