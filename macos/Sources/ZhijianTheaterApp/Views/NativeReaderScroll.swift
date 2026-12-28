import AppKit
import QuartzCore

/// Keeps user intent independent of changes in document height. Near-bottom is only a UI threshold.
@MainActor final class NativeReaderScroll: NSObject {
    private weak var scroll: NSScrollView?
    private var monitor: Any?
    private var idleTask: Task<Void, Never>?, publishTask: Task<Void, Never>?
    private var displayLink: CADisplayLink?
    private var jumpStart: CGFloat = 0, jumpBegan: CFTimeInterval = 0
    private var live = false, wheel = false, near = true, lastPublished = true
    private var wheelDeadline = ContinuousClock.now
    private var lastY: CGFloat = 0, lastHeight: CGFloat = 0
    private var moving = false
    var updating = false
    private(set) var followBottom = true
    var userScrolling: Bool { live || wheel }
    var onNear: ((Bool) -> Void)?
    var onResize: (() -> Void)?

    func attach(_ scroll: NSScrollView) {
        self.scroll = scroll
        let clip = scroll.contentView, center = NotificationCenter.default
        lastY = clip.bounds.minY
        lastHeight = clip.bounds.height
        clip.postsBoundsChangedNotifications = true
        clip.postsFrameChangedNotifications = true
        center.addObserver(self, selector: #selector(boundsChanged), name: NSView.boundsDidChangeNotification, object: clip)
        center.addObserver(self, selector: #selector(frameChanged), name: NSView.frameDidChangeNotification, object: clip)
        center.addObserver(self, selector: #selector(start), name: NSScrollView.willStartLiveScrollNotification, object: scroll)
        center.addObserver(self, selector: #selector(end), name: NSScrollView.didEndLiveScrollNotification, object: scroll)
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            self?.observeWheel(event)
            return event
        }
    }

    func detach() {
        NotificationCenter.default.removeObserver(self)
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        idleTask?.cancel()
        cancelJump()
        publishTask?.cancel()
        scroll = nil
        onResize = nil
        onNear = nil
    }

    private var bottom: CGFloat {
        guard let clip = scroll?.contentView else { return 0 }
        var proposed = clip.bounds
        proposed.origin.y = clip.documentRect.maxY + (scroll?.contentInsets.bottom ?? 0)
        return clip.constrainBoundsRect(proposed).origin.y
    }

    @objc private func frameChanged() { onResize?() }

    @objc private func boundsChanged() {
        guard let scroll else { return }
        let bounds = scroll.contentView.bounds
        let y = bounds.minY, h = bounds.height, distance = bottom - y
        let heightChanged = abs(h - lastHeight) > 0.25
        lastHeight = h
        if !updating && !moving && displayLink == nil && !heightChanged {
            if y < lastY - 0.25 { followBottom = false }
            if y > lastY && distance <= 1 { followBottom = true }
        }
        lastY = y
        let value = distance < 120
        guard value != near else { return }
        near = value
        publishTask?.cancel()
        publishTask = Task { [weak self] in
            guard !Task.isCancelled, let self, near != lastPublished else { return }
            lastPublished = near
            onNear?(near)
        }
    }

    @objc private func start() {
        live = true
        cancelJump()
    }
    @objc private func end() { live = false }

    private func observeWheel(_ event: NSEvent) {
        guard let scroll, let window = scroll.window, event.window === window else { return }
        let local = scroll.convert(event.locationInWindow, from: nil)
        guard scroll.bounds.contains(local), let content = window.contentView,
              let hit = content.hitTest(content.superview?.convert(event.locationInWindow, from: nil) ?? event.locationInWindow),
              hit === scroll || hit.isDescendant(of: scroll) else { return }
        cancelJump()
        if event.scrollingDeltaY > 0 { followBottom = false }
        // Include the short gap between finger lift and the first momentum event.
        wheel = true
        wheelDeadline = ContinuousClock.now.advanced(by: .milliseconds(220))
        guard idleTask == nil else { return }
        idleTask = Task { [weak self] in
            while let self, ContinuousClock.now < wheelDeadline {
                do { try await ContinuousClock().sleep(until: wheelDeadline) } catch { return }
            }
            guard let self, !Task.isCancelled else { return }
            idleTask = nil
            wheel = false
            if followBottom && !live { pin() }
        }
    }

    private func cancelJump() {
        displayLink?.invalidate()
        displayLink = nil
    }

    private func move(to y: CGFloat) {
        guard let scroll else { return }
        moving = true
        let clip = scroll.contentView
        clip.scroll(to: NSPoint(x: clip.bounds.minX, y: y))
        scroll.reflectScrolledClipView(clip)
        boundsChanged()
        moving = false
    }

    func pin() {
        guard followBottom, !userScrolling, displayLink == nil else { return }
        move(to: bottom)
    }

    func jump(animated: Bool) {
        cancelJump()
        followBottom = true
        guard let scroll else { return }
        if !animated {
            idleTask?.cancel()
            idleTask = nil
            wheel = false
            live = false
            move(to: bottom)
            return
        }
        jumpStart = scroll.contentView.bounds.minY
        jumpBegan = CACurrentMediaTime()
        if scroll.window == nil {
            move(to: bottom)
            return
        }
        let link = scroll.displayLink(target: self, selector: #selector(stepJump))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    @objc private func stepJump() {
        let progress = min(1, (CACurrentMediaTime() - jumpBegan) / 0.24)
        move(to: jumpStart + (bottom - jumpStart) * (1 - pow(1 - progress, 3)))
        if progress >= 1 { cancelJump() }
    }
}
