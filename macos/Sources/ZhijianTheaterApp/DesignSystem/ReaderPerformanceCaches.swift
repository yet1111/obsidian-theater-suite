import AppKit
import ImageIO
import SwiftUI
import ZhijianCore

enum ImageSizeTier: String, Sendable {
    case avatar, thumbnail, backdrop, original

    var maxPixelSize: Int? {
        switch self {
        case .avatar: 128
        case .thumbnail: 360
        case .backdrop: 2048
        case .original: nil
        }
    }
}

private func decodeDownsampledImage(data: Data, maxPixelSize: Int?) -> CGImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let limit: Int
    if let maxPixelSize {
        limit = maxPixelSize
    } else {
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let width = (props?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let height = (props?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        limit = max(width, height) > 0 ? max(width, height) : 4096
    }
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: true,
        kCGImageSourceThumbnailMaxPixelSize: limit
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
}


/// 同一个书架的 SwiftUI 和 AppKit 共享解码结果，断连仅清理该书架的请求。
@MainActor final class GatewayImageCache {
    let images: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.countLimit = 120
        cache.totalCostLimit = 96 * 1024 * 1024
        return cache
    }()
    private var inflight: [String: Task<NSImage?, Never>] = [:]
    private let decodeImage: @Sendable (Data, Int?) -> CGImage?

    init(decodeImage: @escaping @Sendable (Data, Int?) -> CGImage? = decodeDownsampledImage) {
        self.decodeImage = decodeImage
    }

    func clear() {
        for task in inflight.values { task.cancel() }
        inflight.removeAll()
        images.removeAllObjects()
    }

    func loadImage(key: String, urlPath: String, tier: ImageSizeTier,
                   loader: @escaping @MainActor (String) async -> Data?) async -> NSImage? {
        let cache = images
        if let image = cache.object(forKey: key as NSString) { return image }
        guard !urlPath.isEmpty else { return nil }
        if let existing = inflight[key] { return await existing.value }
        let maxPixelSize = tier.maxPixelSize
        let decode = decodeImage
        let task = Task<NSImage?, Never> {
            guard !Task.isCancelled, let data = await loader(urlPath), !Task.isCancelled else { return nil }
            let decoded = await Task.detached(priority: .userInitiated) {
                decode(data, maxPixelSize)
            }.value
            guard !Task.isCancelled else { return nil }
            let image = decoded.map { NSImage(cgImage: $0, size: NSSize(width: $0.width, height: $0.height)) }
                ?? (tier == .avatar ? nil : NSImage(data: data))
            if let image {
                let cost = image.representations.map { Double($0.pixelsWide) * Double($0.pixelsHigh) * 4 }.max() ?? 0
                if cost > 0, cost <= Double(cache.totalCostLimit) {
                    cache.setObject(image, forKey: key as NSString, cost: Int(cost))
                }
            }
            return image
        }
        inflight[key] = task
        let image = await task.value
        if inflight[key] == task { inflight[key] = nil }
        return task.isCancelled ? nil : image
    }
}

/// 经 `store.loadImageData(urlPath:)` 拉取网关认证图片；按 `focus` 偏焦裁剪（头像 / 底图居上防切脸）。
struct GatewayAsyncImage: View {
    let cache: GatewayImageCache
    let connectionGeneration: Int
    let loadData: @MainActor (String) async -> Data?
    var tier: ImageSizeTier
    let urlPath: String
    let palette: AtmospherePalette
    var focus: UnitPoint = .top
    var contentMode: ContentMode = .fill
    var placeholderSymbol = "photo"
    var showsPlaceholder = true
    @State private var loaded: (key: String, image: NSImage)?
    @State private var failedKey: String?

    init(store: TheaterStore, urlPath: String, palette: AtmospherePalette, tier: ImageSizeTier = .thumbnail,
         focus: UnitPoint = .top, contentMode: ContentMode = .fill, placeholderSymbol: String = "photo",
         showsPlaceholder: Bool = true) {
        cache = store.imageCache
        connectionGeneration = store.connectionGeneration
        loadData = store.loadImageData(urlPath:)
        self.urlPath = urlPath
        self.palette = palette
        self.tier = tier
        self.focus = focus
        self.contentMode = contentMode
        self.placeholderSymbol = placeholderSymbol
        self.showsPlaceholder = showsPlaceholder
    }

    var body: some View {
        let key = "\(connectionGeneration)|\(tier.rawValue)|\(urlPath)"
        let image = loaded?.key == key ? loaded?.image : cache.images.object(forKey: key as NSString)
        ZStack {
            if let image {
                FocusedImage(image: image, focus: focus, contentMode: contentMode, tier: tier)
            } else if showsPlaceholder {
                ZStack {
                    LinearGradient(colors: [Color(rgb: palette.surfaceElevated), Color(rgb: palette.surfaceStrong)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                    Image(systemName: failedKey == key ? "exclamationmark.triangle" : placeholderSymbol)
                        .font(.system(size: 13, weight: .light))
                        .foregroundStyle(Color(rgb: palette.muted, opacity: 0.7))
                }
            }
        }
        .task(id: key) { await load(key: key) }
    }

    private func load(key: String) async {
        if loaded?.key == key { return }
        if loaded != nil { loaded = nil }
        guard !urlPath.isEmpty else { return }
        let image = await cache.loadImage(key: key, urlPath: urlPath, tier: tier, loader: loadData)
        guard !Task.isCancelled else { return }
        if let image { loaded = (key, image) } else { failedKey = key }
    }
}
/// 以任意 UnitPoint 为焦点的填充 / 适配绘制（标准 Alignment 无法表达 y = 0.24 这类焦点）。
private struct FocusedImage: View {
    let image: NSImage
    let focus: UnitPoint
    let contentMode: ContentMode

    let tier: ImageSizeTier

    var body: some View {
        GeometryReader { proxy in
            let box = proxy.size
            let source = CGSize(width: max(image.size.width, 1), height: max(image.size.height, 1))
            let ratioX = box.width / source.width, ratioY = box.height / source.height
            let scale = contentMode == .fill ? max(ratioX, ratioY) : min(ratioX, ratioY)
            let drawn = CGSize(width: source.width * scale, height: source.height * scale)
            Image(nsImage: image).resizable().interpolation(tier == .avatar || tier == .thumbnail ? .medium : .high).antialiased(true)
                .frame(width: drawn.width, height: drawn.height)
                .offset(x: (box.width - drawn.width) * focus.x, y: (box.height - drawn.height) * focus.y)
        }
        .clipped()
    }
}

struct ProseBlockView: View, Equatable {
    let text: String
    let palette: AtmospherePalette
    var fontSize: ReaderFontSize = .md

    var body: some View {
        let type = ReaderTypography(fontSize)
        let paragraphs = splitProseParagraphs(text).map { Self.compose($0, palette: palette, type: type) }
        VStack(alignment: .leading, spacing: type.paragraphSpacing) {
            ForEach(paragraphs.indices, id: \.self) { index in
                Text(paragraphs[index])
                    .font(type.proseFont)
                    .lineSpacing(type.lineSpacing)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .textSelection(.enabled)
    }

    private static func compose(_ paragraph: String, palette: AtmospherePalette, type: ReaderTypography) -> AttributedString {
        var result = AttributedString()
        for token in tokenizeProseParagraph(paragraph) {
            var run = AttributedString(token.text)
            switch token.kind {
            case .plain:
                run.swiftUI.foregroundColor = Color(rgb: palette.narration)
            case .dialogue:
                run.swiftUI.foregroundColor = Color(rgb: palette.dialogue)
                run.swiftUI.font = type.dialogueFont
            case .thought:
                run.swiftUI.foregroundColor = Color(rgb: palette.thought)
                run.swiftUI.font = type.thoughtFont
                run.swiftUI.kern = 0.25
            }
            result.append(run)
        }
        return result
    }
}
