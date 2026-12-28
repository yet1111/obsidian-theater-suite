import Foundation

public struct LoreView: GatewayRecord, Codable, Equatable, Sendable {
    public let totalCount: Int
    public let inStageCount: Int
    public let hitCount: Int
    public let turnCount: Int
    public let cooldownTurns: Int
    public let cards: [LoreCard]

    init(fields: [String: JSONValue]) {
        totalCount = fields["totalCount"]?.intValue ?? 0
        inStageCount = fields["inStageCount"]?.intValue ?? 0
        hitCount = fields["hitCount"]?.intValue ?? 0
        turnCount = fields["turnCount"]?.intValue ?? 0
        cooldownTurns = fields["cooldownTurns"]?.intValue ?? 18
        cards = fields.records("cards")
    }
}

public struct LoreCard: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let file: String
    public let title: String
    public let category: String
    public let priority: Int
    public let minStage: Int
    public let maxStage: Int
    public let sizeBytes: Int
    public let keywords: [String]
    public let regexCount: Int
    public let reminder: String
    public let inStage: Bool
    public let lastHitTurn: Int?
    public let cooldownLeft: Int

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        file = fields["file"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        category = fields["category"]?.stringValue ?? "background"
        priority = fields["priority"]?.intValue ?? 0
        minStage = fields["minStage"]?.intValue ?? 0
        maxStage = fields["maxStage"]?.intValue ?? 7
        sizeBytes = fields["sizeBytes"]?.intValue ?? 0
        keywords = fields.strings("keywords")
        regexCount = fields["regexCount"]?.intValue ?? 0
        reminder = fields["reminder"]?.stringValue ?? ""
        inStage = fields["inStage"]?.boolValue ?? false
        lastHitTurn = fields["lastHitTurn"]?.intValue
        cooldownLeft = fields["cooldownLeft"]?.intValue ?? 0
    }
}

public struct LoreEntryResponse: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let ok: Bool
    public let projectId: String
    public let id: String
    public let file: String
    public let title: String
    public let category: String
    public let priority: Int
    public let minStage: Int
    public let maxStage: Int
    public let sizeBytes: Int
    public let keywords: [String]
    public let regexCount: Int
    public let reminder: String
    public let content: String

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        projectId = fields["projectId"]?.stringValue ?? ""
        id = fields["id"]?.stringValue ?? ""
        file = fields["file"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        category = fields["category"]?.stringValue ?? "background"
        priority = fields["priority"]?.intValue ?? 0
        minStage = fields["minStage"]?.intValue ?? 0
        maxStage = fields["maxStage"]?.intValue ?? 7
        sizeBytes = fields["sizeBytes"]?.intValue ?? 0
        keywords = fields.strings("keywords")
        regexCount = fields["regexCount"]?.intValue ?? 0
        reminder = fields["reminder"]?.stringValue ?? ""
        content = fields["content"]?.stringValue ?? ""
    }
}

public struct GalleryItem: GatewayRecord, Codable, Equatable, Sendable {
    public let filename: String
    public let label: String
    public let group: String
    public let sizeBytes: Int
    public let thumbUrl: String
    public let fullUrl: String

    init(fields: [String: JSONValue]) {
        filename = fields["filename"]?.stringValue ?? ""
        label = fields["label"]?.stringValue ?? ""
        group = fields["group"]?.stringValue ?? ""
        sizeBytes = fields["sizeBytes"]?.intValue ?? 0
        thumbUrl = fields["thumbUrl"]?.stringValue ?? ""
        fullUrl = fields["fullUrl"]?.stringValue ?? ""
    }
}

public struct SceneItem: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let caption: String
    public let thumbUrl: String
    public let fullUrl: String
    public let filename: String
    public let style: String
    public let framing: String
    public let aspect: String
    public let createdAtMs: Int

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        caption = fields["caption"]?.stringValue ?? ""
        thumbUrl = fields["thumbUrl"]?.stringValue ?? ""
        fullUrl = fields["fullUrl"]?.stringValue ?? ""
        filename = fields["filename"]?.stringValue ?? ""
        style = fields["style"]?.stringValue ?? ""
        framing = fields["framing"]?.stringValue ?? ""
        aspect = fields["aspect"]?.stringValue ?? ""
        createdAtMs = fields["createdAtMs"]?.intValue ?? 0
    }
}

public struct SessionSummary: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let source: String
    public let cliConvId: String
    public let title: String
    public let model: String
    public let archived: Bool
    public let turns: Int
    public let lastModifiedMs: Int
    public let isGenerating: Bool
    public let canSend: Bool

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        source = fields["source"]?.stringValue ?? ""
        cliConvId = fields["cliConvId"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        model = fields["model"]?.stringValue ?? ""
        archived = fields["archived"]?.boolValue ?? false
        turns = fields["turns"]?.intValue ?? 0
        lastModifiedMs = fields["lastModifiedMs"]?.intValue ?? 0
        isGenerating = fields["isGenerating"]?.boolValue ?? false
        canSend = fields["canSend"]?.boolValue ?? false
    }
}

public struct ChatMessage: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let role: String
    public let text: String
    public let time: String
    public let tsMs: Int
    public let isOoc: Bool
    public let kind: String
    public let saveSummary: String
    public let model: String
    public let requestId: String
    public let usage: JSONValue?
    public let turnId: String
    public let activeVariantId: String
    public let variants: [MessageVariant]

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        role = fields["role"]?.stringValue ?? ""
        text = fields["text"]?.stringValue ?? ""
        time = fields["time"]?.stringValue ?? ""
        tsMs = fields["tsMs"]?.intValue ?? 0
        isOoc = fields["isOoc"]?.boolValue ?? false
        kind = fields["kind"]?.stringValue ?? ""
        saveSummary = fields["saveSummary"]?.stringValue ?? ""
        model = fields["model"]?.stringValue ?? ""
        requestId = fields["requestId"]?.stringValue ?? ""
        usage = fields.value("usage")
        turnId = fields["turnId"]?.stringValue ?? ""
        activeVariantId = fields["activeVariantId"]?.stringValue ?? ""
        variants = fields.records("variants")
    }
}

public struct MessageVariant: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let model: String
    public let engine: String
    public let tsMs: Int
    public let usage: JSONValue?
    public let userText: String

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        text = fields["text"]?.stringValue ?? ""
        model = fields["model"]?.stringValue ?? ""
        engine = fields["engine"]?.stringValue ?? ""
        tsMs = fields["tsMs"]?.intValue ?? 0
        usage = fields.value("usage")
        userText = fields["userText"]?.stringValue ?? ""
    }
}

public struct QuotaResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let fetchedAtMs: Int
    public let stale: Bool
    public let remainingCredits: Int?
    public let groups: [QuotaGroup]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        fetchedAtMs = fields["fetchedAtMs"]?.intValue ?? 0
        stale = fields["stale"]?.boolValue ?? false
        remainingCredits = fields["remainingCredits"]?.intValue
        groups = fields.records("groups")
    }
}

public struct QuotaGroup: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let rawName: String
    public let modelsSummary: String
    public let buckets: [QuotaBucket]

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        rawName = fields["rawName"]?.stringValue ?? ""
        modelsSummary = fields["modelsSummary"]?.stringValue ?? ""
        buckets = fields.records("buckets")
    }
}

public struct QuotaBucket: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let window: String
    public let label: String
    public let remainingPct: Int
    public let remainingFraction: Double
    public let resetTime: String
    public let resetTimeMs: Int

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        window = fields["window"]?.stringValue ?? ""
        label = fields["label"]?.stringValue ?? ""
        remainingPct = fields["remainingPct"]?.intValue ?? 0
        remainingFraction = fields["remainingFraction"]?.doubleValue ?? 0
        resetTime = fields["resetTime"]?.stringValue ?? ""
        resetTimeMs = fields["resetTimeMs"]?.intValue ?? 0
    }
}

public struct SuggestItem: GatewayRecord, Codable, Equatable, Sendable {
    public let tone: String
    public let label: String
    public let text: String
    public let reason: String

    init(fields: [String: JSONValue]) {
        tone = fields["tone"]?.stringValue ?? ""
        label = fields["label"]?.stringValue ?? ""
        text = fields["text"]?.stringValue ?? ""
        reason = fields["reason"]?.stringValue ?? ""
    }
}

public struct SuggestResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let items: [SuggestItem]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        items = (fields["items"]?.arrayValue ?? fields["suggestions"]?.arrayValue ?? []).compactMap { entry in
            if let object = entry.objectValue { return SuggestItem(fields: object) }
            if case .string(let text) = entry { return SuggestItem(fields: ["text": .string(text)]) }
            return nil
        }
    }
}

public struct RehearseResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let reaction: String
    public let moodShift: String
    public let riskLevel: String
    public let riskNote: String
    public let direction: String

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        reaction = fields["reaction"]?.stringValue ?? ""
        moodShift = fields["moodShift"]?.stringValue ?? ""
        riskLevel = fields["riskLevel"]?.stringValue ?? ""
        riskNote = fields["riskNote"]?.stringValue ?? ""
        direction = fields["direction"]?.stringValue ?? ""
    }
}

public struct SessionCreateResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let session: SessionSummary

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        session = fields.record("session") ?? SessionSummary(fields: [:])
    }
}

public struct SyncBundleResponse: Codable, Equatable, Sendable, GatewayRecord {
    public let ok: Bool
    public let archive: SyncArchive
    public var archiveFiles: [String: String] { archive.files }

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        archive = fields.record("archive") ?? SyncArchive(fields: [:])
    }
}

public struct SyncArchive: Codable, Equatable, Sendable, GatewayRecord {
    public let files: [String: String]

    init(fields: [String: JSONValue]) {
        files = fields.files("files") ?? [:]
    }
}
