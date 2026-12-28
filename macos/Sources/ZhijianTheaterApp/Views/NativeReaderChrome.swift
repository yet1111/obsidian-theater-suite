import AppKit
import QuartzCore
import ZhijianCore

@MainActor class ReaderChromeView: NSView {
    override var isFlipped: Bool { true }
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }
    required init?(coder: NSCoder) { nil }
}

@MainActor final class NativeAvatarView: ReaderChromeView {
    private let wash = CAGradientLayer(), photo = CALayer(), initial = CATextLayer(), rim = CALayer()
    private var source = CGSize.zero
    private var key: String?
    private var task: Task<Void, Never>?
    private var circular = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        layer?.masksToBounds = true
        layer?.cornerCurve = .continuous
        layer?.borderWidth = 0.5
        rim.borderWidth = 0.75
        rim.cornerCurve = .continuous
        wash.startPoint = .zero
        wash.endPoint = CGPoint(x: 1, y: 1)
        initial.alignmentMode = .center
        for child in [wash, initial, photo, rim] { layer?.addSublayer(child) }
    }

    required init?(coder: NSCoder) { nil }

    func configure(name: String, url: String, generation: Int, palette: AtmospherePalette, circular: Bool,
                   cache: GatewayImageCache, loader: @escaping @MainActor (String) async -> Data?) {
        self.circular = circular
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        initial.string = String(name.prefix(1))
        initial.foregroundColor = NSColor(rgb: palette.ink).cgColor
        wash.colors = [NSColor(rgb: palette.playerEdge, alpha: 0.42).cgColor,
                       NSColor(rgb: palette.surfaceElevated).cgColor]
        rim.borderColor = NSColor(rgb: palette.glint, alpha: 0.22).cgColor
        layer?.borderColor = NSColor(rgb: palette.bgBottom, alpha: 0.42).cgColor
        let next = "\(generation)|\(ImageSizeTier.avatar.rawValue)|\(url)"
        let needsReload = key != next
        if needsReload {
            cancel()
            key = next
            photo.contents = nil
            source = .zero
        }
        CATransaction.commit()
        needsLayout = true
        guard needsReload, !url.isEmpty else { return }
        if let cached = cache.images.object(forKey: next as NSString) { display(cached); return }
        task = Task { [weak self] in
            let image = await cache.loadImage(key: next, urlPath: url, tier: .avatar, loader: loader)
            guard !Task.isCancelled, self?.key == next, let image else { return }
            self?.display(image)
        }
    }

    private func display(_ image: NSImage) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        source = image.size
        photo.contents = image.cgImage(forProposedRect: nil, context: nil, hints: nil)
        CATransaction.commit()
        needsLayout = true
    }

    func cancel() { task?.cancel(); task = nil; key = nil }

    override func layout() {
        super.layout()
        let size = bounds.width, radius = size * (circular ? 0.5 : 0.3)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.cornerRadius = radius
        wash.frame = bounds
        photo.frame = bounds
        rim.frame = bounds.insetBy(dx: 0.6, dy: 0.6)
        rim.cornerRadius = max(0, radius - 0.6)
        initial.contentsScale = window?.backingScaleFactor ?? 2
        let font = NativeProseCache.serifFont(size: max(1, size * 0.42), weight: .semibold)
        initial.font = font
        initial.fontSize = font.pointSize
        let h = ceil(font.ascender - font.descender + font.leading)
        initial.frame = CGRect(x: 0, y: (bounds.height - h) / 2, width: size, height: h)
        if source.width > 0, source.height > 0, size > 0, bounds.height > 0 {
            let scale = max(size / source.width, bounds.height / source.height)
            let w = size / (source.width * scale), h = bounds.height / (source.height * scale)
            photo.contentsRect = CGRect(x: (1 - w) * 0.5, y: (1 - h) * 0.2, width: w, height: h)
        }
        CATransaction.commit()
    }
}

@MainActor final class NativeBubbleView: ReaderChromeView {
    private let fill = CAShapeLayer(), shine = CAGradientLayer(), border = CAGradientLayer()
    private let shineMask = CAShapeLayer(), borderMask = CAShapeLayer()
    private var player = false
    private var configuredPalette: AtmospherePalette?
    private var configuredPlayer: Bool?

    override init(frame: NSRect) {
        super.init(frame: frame)
        shine.mask = shineMask
        border.mask = borderMask
        borderMask.fillColor = nil
        borderMask.lineWidth = 0.75
        fill.lineWidth = 0.5
        for gradient in [shine, border] { gradient.startPoint = CGPoint(x: 0.5, y: 0) }
        shine.endPoint = CGPoint(x: 0.5, y: 0.4)
        border.endPoint = CGPoint(x: 0.5, y: 1)
        for child in [fill, shine, border] { layer?.addSublayer(child) }
    }

    required init?(coder: NSCoder) { nil }

    func configure(_ palette: AtmospherePalette, player: Bool) {
        guard configuredPalette != palette || configuredPlayer != player else { return }
        configuredPalette = palette
        configuredPlayer = player
        self.player = player
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        fill.fillColor = NSColor(rgb: palette.surface, alpha: player ? 0.56 : 0.46).cgColor
        fill.strokeColor = NSColor(rgb: palette.bgBottom, alpha: 0.36).cgColor
        shine.colors = [NSColor(rgb: palette.glint, alpha: 0.05).cgColor, NSColor(rgb: palette.glint, alpha: 0).cgColor]
        border.colors = [NSColor(rgb: player ? palette.playerEdge : palette.glint, alpha: player ? 0.28 : 0.16).cgColor,
                         NSColor(rgb: palette.borderBase, alpha: 0.03).cgColor]
        borderMask.strokeColor = NSColor(rgb: palette.ink).cgColor
        CATransaction.commit()
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let rect = bounds.insetBy(dx: 0.4, dy: 0.4)
        guard rect.width > 0, rect.height > 0 else { return }
        let corners = [CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY),
                       CGPoint(x: rect.maxX, y: rect.maxY), CGPoint(x: rect.minX, y: rect.maxY)]
        let path = CGMutablePath()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        for index in corners.indices {
            let radius: CGFloat = index == (player ? 1 : 0) ? 6 : (player ? 18 : 20)
            path.addArc(tangent1End: corners[index], tangent2End: corners[(index + 1) % 4],
                        radius: min(radius, rect.width / 2, rect.height / 2))
        }
        path.closeSubpath()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for child in [fill, shine, border, shineMask, borderMask] { child.frame = bounds }
        for shape in [fill, shineMask, borderMask] { shape.path = path }
        CATransaction.commit()
    }
}

@MainActor final class NativeTagView: ReaderChromeView {
    let label = NSTextField(labelWithString: "")
    var preferredWidth: CGFloat { ceil(label.intrinsicContentSize.width) + 14 }

    override init(frame: NSRect) {
        super.init(frame: frame)
        label.font = .systemFont(ofSize: 10, weight: .semibold)
        label.lineBreakMode = .byTruncatingTail
        label.alignment = .center
        layer?.cornerRadius = 8.5
        layer?.borderWidth = 0.5
        addSubview(label)
    }

    required init?(coder: NSCoder) { nil }

    func set(_ text: String, tint: RGBColor, help: String? = nil) {
        label.stringValue = text
        label.textColor = NSColor(rgb: tint)
        layer?.backgroundColor = NSColor(rgb: tint, alpha: 0.12).cgColor
        layer?.borderColor = NSColor(rgb: tint, alpha: 0.22).cgColor
        toolTip = help
        isHidden = text.isEmpty
    }

    override func layout() {
        super.layout()
        label.frame = CGRect(x: 4, y: (bounds.height - 14) / 2, width: max(0, bounds.width - 8), height: 14)
    }
}

@MainActor final class NativeActionPillButton: NSButton {
    private struct Config: Equatable {
        let title: String
        let symbol: String?
        let palette: AtmospherePalette
        let danger: Bool
    }
    var invoke: (() -> Void)?
    private var fill: NSColor?
    private var opacity: CGFloat = 0.7
    private var lastConfig: Config?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        isBordered = false
        setButtonType(.momentaryPushIn)
        focusRingType = .none
        layer?.borderWidth = 0.5
        layer?.cornerRadius = 12
        target = self
        action = #selector(pressed)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeInKeyWindow, .mouseEnteredAndExited],
                                       owner: self, userInfo: nil))
    }

    required init?(coder: NSCoder) { nil }
    @objc private func pressed() { invoke?() }

    func set(_ title: String, symbol: String? = nil, palette: AtmospherePalette, danger: Bool = false) {
        let next = Config(title: title, symbol: symbol, palette: palette, danger: danger)
        guard lastConfig != next else { return }
        lastConfig = next
        image = symbol.flatMap { NSImage(systemSymbolName: $0, accessibilityDescription: nil) }
        symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 10, weight: .semibold)
        imagePosition = symbol == nil ? .noImage : .imageLeading
        contentTintColor = NSColor(rgb: danger ? palette.danger : palette.secondary)
        attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
            .foregroundColor: NSColor(rgb: danger ? palette.danger : palette.secondary)
        ])
        fill = NSColor(rgb: danger ? palette.danger : palette.surfaceElevated)
        opacity = danger ? 0.14 : 0.7
        layer?.backgroundColor = fill?.withAlphaComponent(opacity).cgColor
        layer?.borderColor = NSColor(rgb: danger ? palette.danger : palette.borderBase, alpha: 0.25).cgColor
    }

    override func mouseEntered(with event: NSEvent) {
        if isEnabled { layer?.backgroundColor = fill?.withAlphaComponent(min(1, opacity + 0.15)).cgColor }
    }
    override func mouseExited(with event: NSEvent) { layer?.backgroundColor = fill?.withAlphaComponent(opacity).cgColor }
}

@MainActor final class NativeVariantBar: ReaderChromeView {
    private let previous = NativeActionPillButton(), next = NativeActionPillButton()
    private let count = NativeTagView()
    override init(frame: NSRect) {
        super.init(frame: frame)
        for item in [previous, count, next] { addSubview(item) }
        previous.toolTip = "上一版"
        next.toolTip = "下一版"
    }
    required init?(coder: NSCoder) { nil }

    func configure(_ message: ChatMessage, palette: AtmospherePalette, enabled: Bool,
                   select: @escaping (String) -> Void) {
        let variants = message.variants
        isHidden = variants.count <= 1
        guard !isHidden else { previous.invoke = nil; next.invoke = nil; return }
        let index = variants.firstIndex { $0.id == message.activeVariantId } ?? variants.count - 1
        count.set("\(index + 1) / \(variants.count)", tint: palette.secondary)
        for (button, offset, title) in [(previous, -1, "‹"), (next, 1, "›")] {
            button.set(title, palette: palette)
            button.isEnabled = enabled && variants.indices.contains(index + offset)
            button.alphaValue = button.isEnabled ? 1 : 0.4
            button.invoke = { if variants.indices.contains(index + offset) { select(variants[index + offset].id) } }
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        previous.frame = CGRect(x: 0, y: 0, width: 26, height: 24)
        count.frame = CGRect(x: 28, y: 3.5, width: count.preferredWidth, height: 17)
        next.frame = CGRect(x: count.frame.maxX + 2, y: 0, width: 26, height: 24)
    }
}

@MainActor final class NativeBreathingDot: ReaderChromeView {
    private var active = false

    override var isHidden: Bool {
        didSet {
            if isHidden { stopAnimation() } else { syncAnimation() }
        }
    }

    func configure(_ tint: RGBColor, size: CGFloat = 7, animated: Bool = true) {
        active = animated
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.cornerRadius = size / 2
        layer?.backgroundColor = NSColor(rgb: tint).cgColor
        CATransaction.commit()
        syncAnimation()
    }

    func stop() {
        active = false
        stopAnimation()
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        if newWindow == nil { stopAnimation() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else { stopAnimation(); return }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(syncAnimation), name: NSWindow.didChangeOcclusionStateNotification, object: window)
        center.addObserver(self, selector: #selector(syncAnimation), name: NSWindow.didBecomeKeyNotification, object: window)
        center.addObserver(self, selector: #selector(syncAnimation), name: NSWindow.didResignKeyNotification, object: window)
        center.addObserver(self, selector: #selector(syncAnimation), name: NSApplication.didBecomeActiveNotification, object: NSApp)
        center.addObserver(self, selector: #selector(syncAnimation), name: NSApplication.didResignActiveNotification, object: NSApp)
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(syncAnimation),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil
        )
        syncAnimation()
    }

    private var shouldAnimate: Bool {
        guard active, !isHidden, let window else { return false }
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return false }
        return NSApp.isActive && window.isVisible && window.occlusionState.contains(.visible)
    }

    @objc private func syncAnimation() {
        guard shouldAnimate else { stopAnimation(); return }
        guard layer?.animation(forKey: "breathing") == nil else { return }
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 1
        pulse.toValue = 0.3
        pulse.duration = 0.9
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        layer?.add(pulse, forKey: "breathing")
    }

    private func stopAnimation() {
        layer?.removeAnimation(forKey: "breathing")
        layer?.opacity = 1
    }
}
