import AppKit
import SwiftUI
import ZhijianCore

typealias RGBColor = ZhijianCore.RGBColor

// MARK: - 色彩桥接

extension Color {
    /// 由氛围色板的 RGBColor 构建 sRGB 颜色；所有视图只经由此入口取色，杜绝写死非主题色。
    init(rgb: RGBColor, opacity: Double = 1) {
        self.init(.sRGB, red: rgb.r, green: rgb.g, blue: rgb.b, opacity: opacity)
    }
}

// MARK: - 排版阶梯

/// 小说阅读呼吸阶梯：15 / 16.5 / 18.5pt，行距 8.5 / 9.5 / 11pt，段距 13 / 15 / 17pt。
struct ReaderTypography {
    let size: CGFloat
    let lineSpacing: CGFloat
    let paragraphSpacing: CGFloat

    init(_ fontSize: ReaderFontSize) {
        switch fontSize {
        case .sm: (size, lineSpacing, paragraphSpacing) = (15, 8.5, 13)
        case .md: (size, lineSpacing, paragraphSpacing) = (16.5, 9.5, 15)
        case .lg: (size, lineSpacing, paragraphSpacing) = (18.5, 11, 17)
        }
    }

    /// 拉丁字形走 New York 衬线，中文自动回落 PingFang，清晰且不做假斜体。
    var proseFont: Font { .system(size: size, weight: .regular, design: .serif) }
    var dialogueFont: Font { .system(size: size, weight: .medium, design: .serif) }
    var thoughtFont: Font { .system(size: size - 0.5, weight: .light, design: .serif) }
    var metaFont: Font { .system(size: max(11, size - 4.5), weight: .medium) }
}

/// 统一的弹性动效节奏。
enum ObsidianMotion {
    static let pane = Animation.spring(response: 0.38, dampingFraction: 0.86)
    static let soft = Animation.easeInOut(duration: 0.28)
    static let atmosphere = Animation.easeInOut(duration: 0.45)
}

// MARK: - 背景舞台

/// 暗夜纵向底色 + 零模糊 2K 原图底图（居上偏焦防切脸）+ 顶部环境光晕 + 双向光学暗角。
struct ObsidianBackdropStage: View {
    let store: TheaterStore
    let palette: AtmospherePalette
    var imageUrl: String = ""
    var imageOpacity: Double = 0

    var body: some View {
        ZStack {
            LinearGradient(colors: [Color(rgb: palette.bgTop), Color(rgb: palette.bgBottom)],
                           startPoint: .top, endPoint: .bottom)
            if !imageUrl.isEmpty, imageOpacity > 0 {
                GatewayAsyncImage(store: store, urlPath: imageUrl, palette: palette, tier: .backdrop,
                                  focus: UnitPoint(x: 0.5, y: 0.24), showsPlaceholder: false)
                    .opacity(imageOpacity)
                    .transition(.opacity)
            }
            RadialGradient(colors: [Color(rgb: palette.ambientGlow, opacity: 0.24),
                                    Color(rgb: palette.ambientGlow, opacity: 0.06), .clear],
                           center: UnitPoint(x: 0.5, y: -0.08), startRadius: 0, endRadius: 720)
            vignette
        }
        .drawingGroup(opaque: true)
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }

    private var vignette: some View {
        ZStack {
            LinearGradient(stops: [
                Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.55), location: 0),
                Gradient.Stop(color: .clear, location: 0.22),
                Gradient.Stop(color: .clear, location: 0.58),
                Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.86), location: 1)
            ], startPoint: .top, endPoint: .bottom)
            LinearGradient(stops: [
                Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.62), location: 0),
                Gradient.Stop(color: .clear, location: 0.26),
                Gradient.Stop(color: .clear, location: 0.74),
                Gradient.Stop(color: Color(rgb: palette.bgBottom, opacity: 0.62), location: 1)
            ], startPoint: .leading, endPoint: .trailing)
        }
    }
}

// MARK: - 黑曜液态玻璃容器

/// 半透明色面 + 1pt 顶部 glint 渐变描边 + 内顶光泽 + 双层细腻投影；可选左/右侧细光边。
struct ObsidianGlassCard<Content: View>: View {
    let palette: AtmospherePalette
    var cornerRadius: CGFloat = 18
    var strong = false
    var lightweightShadow = false
    var highlightEdge: HorizontalEdge?
    var edgeTint: RGBColor?
    var padding: CGFloat = 16
    @ViewBuilder var content: () -> Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        let card = content()
            .padding(self.padding)
            .background {
                ZStack {
                    shape.fill(Color(rgb: strong ? palette.surfaceStrong : palette.surface,
                                     opacity: strong ? 0.92 : 0.84))
                    shape.fill(LinearGradient(colors: [Color(rgb: palette.glint, opacity: 0.05), .clear],
                                              startPoint: .top, endPoint: .center))
                }
            }
            .overlay {
                shape.strokeBorder(LinearGradient(colors: [Color(rgb: palette.glint, opacity: 0.18),
                                                           Color(rgb: palette.borderBase, opacity: 0.06)],
                                                  startPoint: .top, endPoint: .bottom), lineWidth: 1)
            }
            .overlay(alignment: highlightEdge == .trailing ? .trailing : .leading) {
                if highlightEdge != nil { edgeLight }
            }
            .clipShape(shape)
        Group {
            if lightweightShadow { card }
            else { card.shadow(color: Color(rgb: palette.bgBottom, opacity: 0.55), radius: 18, x: 0, y: 10) }
        }
        .shadow(color: Color(rgb: palette.bgBottom, opacity: 0.35), radius: 2, x: 0, y: 1)
    }

    private var edgeLight: some View {
        let tint = edgeTint ?? palette.playerEdge
        return Capsule()
            .fill(LinearGradient(colors: [Color(rgb: tint, opacity: 0.95), Color(rgb: tint, opacity: 0.25)],
                                 startPoint: .top, endPoint: .bottom))
            .frame(width: 2)
            .padding(.vertical, 10)
            .shadow(color: Color(rgb: tint, opacity: 0.55), radius: 6)
            .padding(highlightEdge == .trailing ? .trailing : .leading, 1)
    }
}

// MARK: - 胶囊按钮

enum ObsidianPillStyle { case primary, subtle, danger }

/// 精致胶囊按钮：primary 氛围强调色实底、subtle 玻璃浅底、danger 警示红；支持 SF Symbol、禁用态、悬停微光。
struct ObsidianPillButton: View {
    let title: String
    var systemImage: String?
    var style: ObsidianPillStyle = .subtle
    var compact = false
    var isDisabled = false
    let palette: AtmospherePalette
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage).font(.system(size: compact ? 10.5 : 11.5, weight: .semibold))
                }
                if !title.isEmpty { Text(title).lineLimit(1) }
            }
            .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
            .foregroundStyle(tones.foreground)
            .padding(.horizontal, compact ? 10 : 14)
            .frame(height: compact ? 24 : 30)
            .background(Capsule().fill(tones.fill))
            .overlay(Capsule().strokeBorder(tones.stroke, lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.42 : 1)
        .onHover { hovering = $0 }
        .animation(ObsidianMotion.soft, value: hovering)
    }

    private var tones: (foreground: Color, fill: Color, stroke: Color) {
        let lift = hovering && !isDisabled
        switch style {
        case .primary: return (Color(rgb: palette.inkOnAccent), Color(rgb: palette.accent, opacity: lift ? 1 : 0.9),
                               Color(rgb: palette.glint, opacity: 0.28))
        case .subtle: return (Color(rgb: lift ? palette.ink : palette.secondary),
                              Color(rgb: palette.surfaceElevated, opacity: lift ? 0.95 : 0.7),
                              Color(rgb: palette.borderBase, opacity: lift ? 0.16 : 0.08))
        case .danger: return (Color(rgb: palette.danger), Color(rgb: palette.danger, opacity: lift ? 0.24 : 0.14),
                              Color(rgb: palette.danger, opacity: 0.4))
        }
    }
}

/// 顶栏 / 工具条使用的方形图标按钮，`isOn` 时以氛围强调色点亮。
struct ObsidianIconButton: View {
    let systemImage: String
    let help: String
    var isOn = false
    var isDisabled = false
    let palette: AtmospherePalette
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Color(rgb: isOn ? palette.accent : (hovering ? palette.ink : palette.muted)))
                .frame(width: 28, height: 26)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(Color(rgb: isOn ? palette.accent : palette.surfaceElevated,
                                opacity: isOn ? 0.16 : (hovering ? 0.8 : 0))))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.4 : 1)
        .help(help)
        .onHover { hovering = $0 }
        .animation(ObsidianMotion.soft, value: hovering)
    }
}

// MARK: - 标签与徽章

/// 小号字距区块标题（全大写式克制排版）。
struct ObsidianSectionLabel: View {
    let title: String
    var systemImage: String?
    let palette: AtmospherePalette

    var body: some View {
        HStack(spacing: 5) {
            if let systemImage {
                Image(systemName: systemImage).font(.system(size: 9.5, weight: .bold))
            }
            Text(title).font(.system(size: 10.5, weight: .semibold)).tracking(1.4)
        }
        .foregroundStyle(Color(rgb: palette.muted))
        .textCase(.uppercase)
    }
}

/// 极小胶囊标签：模型、OOC、版本号等元信息。
struct ObsidianTag: View {
    let text: String
    var tint: RGBColor?
    let palette: AtmospherePalette

    var body: some View {
        let color = tint ?? palette.muted
        Text(text)
            .font(.system(size: 10, weight: .semibold, design: .rounded))
            .foregroundStyle(Color(rgb: color))
            .lineLimit(1)
            .padding(.horizontal, 7)
            .frame(height: 17)
            .background(Capsule().fill(Color(rgb: color, opacity: 0.12)))
            .overlay(Capsule().strokeBorder(Color(rgb: color, opacity: 0.22), lineWidth: 0.5))
    }
}

/// 1px 发丝分隔线。
struct ObsidianHairline: View {
    let palette: AtmospherePalette
    var vertical = false

    var body: some View {
        Rectangle()
            .fill(Color(rgb: palette.borderBase, opacity: 0.07))
            .frame(width: vertical ? 1 : nil, height: vertical ? nil : 1)
    }
}

/// 空态卡：加载指示或图标 + 衬线标题 + 居中说明，供阅读区、书架、合并台等复用。
struct ObsidianEmptyStateCard: View {
    let symbol: String
    let title: String
    let message: String
    var loading = false
    let palette: AtmospherePalette

    var body: some View {
        ObsidianGlassCard(palette: palette, cornerRadius: 22, padding: 30) {
            VStack(spacing: 14) {
                if loading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: symbol).font(.system(size: 26, weight: .light))
                        .foregroundStyle(Color(rgb: palette.accent))
                }
                Text(title).font(.system(size: 18, weight: .semibold, design: .serif))
                    .foregroundStyle(Color(rgb: palette.ink))
                Text(message).font(.system(size: 13)).foregroundStyle(Color(rgb: palette.muted))
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: 360)
        }
    }
}

/// 「标题 · 内容」键值行：演前试走、状态面板、关系字段等通用。
struct ObsidianKeyValueRow: View {
    let title: String
    let value: String
    var tint: RGBColor?
    var titleWidth: CGFloat = 30
    let palette: AtmospherePalette

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(title).font(.system(size: 11, weight: .semibold)).tracking(1)
                .foregroundStyle(Color(rgb: palette.muted)).frame(width: titleWidth, alignment: .leading)
            Text(value).font(.system(size: 12.5)).foregroundStyle(Color(rgb: tint ?? palette.secondary))
                .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
    }
}

/// 呼吸指示点：仅用于“正在生成/续写”等短暂活跃态；底层走独立 CALayer 动画，
/// 避免 SwiftUI 无限动画每帧触发根 NSHostingView 全树重排，并自动响应减弱动态效果与前后台停帧。
struct ObsidianBreathingDot: View {
    let tint: RGBColor
    var size: CGFloat = 7
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var activeState

    var body: some View {
        NativeBreathingDotRepresentable(tint: tint, size: size, animated: !reduceMotion && activeState != .inactive)
            .frame(width: size, height: size)
    }
}

private struct NativeBreathingDotRepresentable: NSViewRepresentable {
    let tint: RGBColor
    let size: CGFloat
    let animated: Bool

    func makeNSView(context: Context) -> NativeBreathingDot {
        let dot = NativeBreathingDot()
        dot.configure(tint, size: size, animated: animated)
        return dot
    }

    func updateNSView(_ view: NativeBreathingDot, context: Context) {
        view.configure(tint, size: size, animated: animated)
    }
}

extension View {
    /// 输入框黑曜凹槽质感：深底半透明 + 发丝描边。
    func obsidianFieldChrome(_ palette: AtmospherePalette, cornerRadius: CGFloat = 10) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return background(shape.fill(Color(rgb: palette.bgBottom, opacity: 0.5)))
            .overlay(shape.strokeBorder(Color(rgb: palette.borderBase, opacity: 0.08), lineWidth: 1))
    }
}
