public enum AtmosphereId: String, CaseIterable, Sendable, Codable, Identifiable {
    case amberHearth = "amber_hearth"
    case indigoRain = "indigo_rain"
    case jadeInk = "jade_ink"
    case frostMoon = "frost_moon"
    case crimsonTea = "crimson_tea"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .amberHearth: "琥珀壁炉"
        case .indigoRain: "靛青雨夜"
        case .jadeInk: "苍玉松烟"
        case .frostMoon: "霜月银灰"
        case .crimsonTea: "绛茶微醺"
        }
    }

    public var palette: AtmospherePalette {
        switch self {
        case .amberHearth:
            AtmospherePalette(
                bgTop: RGBColor(0x1B1612),
                bgBottom: RGBColor(0x0F0C0A),
                surface: RGBColor(0x1C1814),
                surfaceStrong: RGBColor(0x181411),
                surfaceElevated: RGBColor(0x28211B),
                ink: RGBColor(0xF6EFE6),
                secondary: RGBColor(0xD2C8BC),
                muted: RGBColor(0xA59A8E),
                narration: RGBColor(0xD8CEC1),
                thought: RGBColor(0xB4A799),
                accent: RGBColor(0xE6A15C),
                dialogue: RGBColor(0xFFD08C),
                ambientGlow: RGBColor(0xD48C48),
                playerEdge: RGBColor(0xFFC982),
                glint: RGBColor(0xFFF8F0),
                borderBase: RGBColor(0xFFF6EC),
                inkOnAccent: RGBColor(0x1E140A),
                danger: RGBColor(0xE5736A),
                success: RGBColor(0x8FC79A)
            )
        case .indigoRain:
            AtmospherePalette(
                bgTop: RGBColor(0x191D2C),
                bgBottom: RGBColor(0x0B0E16),
                surface: RGBColor(0x1B202D),
                surfaceStrong: RGBColor(0x141824),
                surfaceElevated: RGBColor(0x232A3B),
                ink: RGBColor(0xF1F0F6),
                secondary: RGBColor(0xC6C9D8),
                muted: RGBColor(0x9CA1B5),
                narration: RGBColor(0xB6BED3),
                thought: RGBColor(0x8C96B4),
                accent: RGBColor(0x98A8D2),
                dialogue: RGBColor(0xF6EDD6),
                ambientGlow: RGBColor(0x7386B6),
                playerEdge: RGBColor(0xB7C4E1),
                glint: RGBColor(0xEEF1FF),
                borderBase: RGBColor(0xE8EBF7),
                inkOnAccent: RGBColor(0x161B29),
                danger: RGBColor(0xE5736A),
                success: RGBColor(0x8FC79A)
            )
        case .jadeInk:
            AtmospherePalette(
                bgTop: RGBColor(0x162420),
                bgBottom: RGBColor(0x09110F),
                surface: RGBColor(0x1A2925),
                surfaceStrong: RGBColor(0x12201B),
                surfaceElevated: RGBColor(0x213530),
                ink: RGBColor(0xE8F0EA),
                secondary: RGBColor(0xC2D2C9),
                muted: RGBColor(0x98B4A5),
                narration: RGBColor(0xB4C5C1),
                thought: RGBColor(0x8AA39C),
                accent: RGBColor(0x82C2A8),
                dialogue: RGBColor(0xC6EDDA),
                ambientGlow: RGBColor(0x6BA08A),
                playerEdge: RGBColor(0xAAD6C0),
                glint: RGBColor(0xEFFAF2),
                borderBase: RGBColor(0xE4F1E9),
                inkOnAccent: RGBColor(0x10221B),
                danger: RGBColor(0xE5736A),
                success: RGBColor(0x8FC79A)
            )
        case .frostMoon:
            AtmospherePalette(
                bgTop: RGBColor(0x202226),
                bgBottom: RGBColor(0x101114),
                surface: RGBColor(0x232529),
                surfaceStrong: RGBColor(0x1B1D20),
                surfaceElevated: RGBColor(0x2C2F35),
                ink: RGBColor(0xF0F1F3),
                secondary: RGBColor(0xCBCED3),
                muted: RGBColor(0xA3A6AD),
                narration: RGBColor(0xC2C6CC),
                thought: RGBColor(0x999DA5),
                accent: RGBColor(0xC4BBA2),
                dialogue: RGBColor(0xEBD7AE),
                ambientGlow: RGBColor(0xA09E98),
                playerEdge: RGBColor(0xD8CDB4),
                glint: RGBColor(0xF6F5F0),
                borderBase: RGBColor(0xEEEDE9),
                inkOnAccent: RGBColor(0x22211F),
                danger: RGBColor(0xE5736A),
                success: RGBColor(0x8FC79A)
            )
        case .crimsonTea:
            AtmospherePalette(
                bgTop: RGBColor(0x291C20),
                bgBottom: RGBColor(0x130D10),
                surface: RGBColor(0x2A1E21),
                surfaceStrong: RGBColor(0x21171A),
                surfaceElevated: RGBColor(0x36272B),
                ink: RGBColor(0xF6ECE9),
                secondary: RGBColor(0xD8C6C2),
                muted: RGBColor(0xB49C9A),
                narration: RGBColor(0xCCBEB8),
                thought: RGBColor(0xA8948E),
                accent: RGBColor(0xD09E8C),
                dialogue: RGBColor(0xF7C3A0),
                ambientGlow: RGBColor(0xAF796D),
                playerEdge: RGBColor(0xE2B59E),
                glint: RGBColor(0xFDEFE9),
                borderBase: RGBColor(0xF4E5DF),
                inkOnAccent: RGBColor(0x2B1917),
                danger: RGBColor(0xE5736A),
                success: RGBColor(0x8FC79A)
            )
        }
    }
}

public struct RGBColor: Equatable, Sendable {
    public let r: Double
    public let g: Double
    public let b: Double

    public init(r: Double, g: Double, b: Double) {
        self.r = r
        self.g = g
        self.b = b
    }

    fileprivate init(_ hex: UInt32) {
        r = Double((hex >> 16) & 255) / 255
        g = Double((hex >> 8) & 255) / 255
        b = Double(hex & 255) / 255
    }
}

public struct AtmospherePalette: Equatable, Sendable {
    public let bgTop: RGBColor
    public let bgBottom: RGBColor
    public let surface: RGBColor
    public let surfaceStrong: RGBColor
    public let surfaceElevated: RGBColor
    public let ink: RGBColor
    public let secondary: RGBColor
    public let muted: RGBColor
    public let narration: RGBColor
    public let thought: RGBColor
    public let accent: RGBColor
    public let dialogue: RGBColor
    public let ambientGlow: RGBColor
    public let playerEdge: RGBColor
    public let glint: RGBColor
    public let borderBase: RGBColor
    public let inkOnAccent: RGBColor
    public let danger: RGBColor
    public let success: RGBColor
}

public enum BackdropDimLevel: String, CaseIterable, Codable, Sendable {
    case off, low, mid, high

    public var opacity: Double {
        switch self {
        case .off: 0
        case .low: 0.14
        case .mid: 0.24
        case .high: 0.36
        }
    }
}

public enum ReaderFontSize: String, CaseIterable, Codable, Sendable {
    case sm, md, lg
}

public enum ReaderLayoutMode: String, CaseIterable, Codable, Sendable, Identifiable {
    case crystalBubble = "crystal_bubble"
    case editorialBook = "editorial_book"

    public var id: String { rawValue }
    public var label: String {
        switch self {
        case .crystalBubble: "水晶气泡"
        case .editorialBook: "无框书页"
        }
    }
}
