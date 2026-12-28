import Foundation

public struct PingResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let app: String
    public let name: String
    public let rev: String
    public let gatewayId: String
    public let lanIp: String
    public let httpPort: Int
    public let httpsPort: Int
    public let ts: Int

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        app = fields["app"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        rev = fields["rev"]?.stringValue ?? ""
        gatewayId = fields["gatewayId"]?.stringValue ?? ""
        lanIp = fields["lanIp"]?.stringValue ?? ""
        httpPort = fields["httpPort"]?.intValue ?? 0
        httpsPort = fields["httpsPort"]?.intValue ?? 0
        ts = fields["ts"]?.intValue ?? 0
    }
}

public struct BootstrapResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let rev: String
    public let gatewayId: String
    public let lanIp: String
    public let httpPort: Int
    public let httpsPort: Int
    public let models: [ModelOption]
    public let relays: [RelayProfile]
    public let novels: [NovelSummary]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        rev = fields["rev"]?.stringValue ?? ""
        gatewayId = fields["gatewayId"]?.stringValue ?? ""
        lanIp = fields["lanIp"]?.stringValue ?? ""
        httpPort = fields["httpPort"]?.intValue ?? 0
        httpsPort = fields["httpsPort"]?.intValue ?? 0
        models = fields.records("models")
        relays = fields.records("relays")
        novels = fields.records("novels")
    }
}

public struct ModelOption: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        label = fields["label"]?.stringValue ?? ""
    }
}

public struct ModelGroup: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let models: [ModelOption]

    public init(id: String, label: String, models: [ModelOption]) {
        self.id = id
        self.label = label
        self.models = models
    }

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        label = fields["label"]?.stringValue ?? ""
        models = fields.records("models")
    }
}

public struct RelayProfile: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let enabled: Bool
    public private(set) var defaultModel: String
    public private(set) var models: [String]
    public private(set) var protocolType: String
    public let baseUrl: String
    public private(set) var reasoningEffort: String
    public private(set) var systemPromptMode: String
    public private(set) var lastLatencyMs: Int?
    public let hasApiKey: Bool
    public let apiKeyMasked: String

    private enum CodingKeys: String, CodingKey {
        case id
        case name
        case enabled
        case defaultModel
        case models
        case protocolType = "protocol"
        case baseUrl, reasoningEffort, systemPromptMode, lastLatencyMs, hasApiKey, apiKeyMasked
    }

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        enabled = fields["enabled"]?.boolValue ?? true
        defaultModel = fields["defaultModel"]?.stringValue ?? ""
        models = fields.strings("models")
        protocolType = fields["protocol"]?.stringValue ?? ""
        baseUrl = fields["baseUrl"]?.stringValue ?? ""
        reasoningEffort = fields["reasoningEffort"]?.stringValue ?? ""
        systemPromptMode = fields["systemPromptMode"]?.stringValue ?? "system"
        lastLatencyMs = fields["lastLatencyMs"]?.intValue
        hasApiKey = fields["hasApiKey"]?.boolValue ?? false
        apiKeyMasked = fields["apiKeyMasked"]?.stringValue ?? ""
    }

    public mutating func applyTestResult(_ result: RelayTestResponse) {
        var seen = Set<String>()
        let fresh = result.models.filter { !$0.isEmpty && seen.insert($0).inserted }
        if !fresh.isEmpty {
            models = fresh
            if !fresh.contains(defaultModel) { defaultModel = fresh[0] }
        }
        if let latency = result.latencyMs { lastLatencyMs = latency }
    }
}

public struct RelayUpsertResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let relay: RelayProfile?
    public let relays: [RelayProfile]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        relay = fields.record("relay")
        relays = fields.records("relays")
    }
}

public struct ModelsResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let models: [ModelOption]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        models = fields.records("models")
    }
}

public struct RelaysResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let relays: [RelayProfile]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        relays = fields.records("relays")
    }
}

public struct RelayTestResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let latencyMs: Int?
    public let models: [String]
    public let relays: [RelayProfile]

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        latencyMs = fields["latencyMs"]?.intValue
        models = fields.strings("models")
        relays = fields.records("relays")
    }
}

public struct NovelSummary: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let title: String
    public let heroineName: String
    public let playerName: String
    public let stage: JSONValue?
    public let stageLabel: String
    public let storyDate: String
    public let version: Int?
    public let stopPoint: String
    public let suggestedChapterTitle: String
    public let heroineAvatarUrl: String
    public let coverBgUrl: String
    public let appSessionCount: Int
    public let desktopSessionCount: Int
    public let isGenerating: Bool
    public let lastUpdatedMs: Int

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        heroineName = fields["heroineName"]?.stringValue ?? ""
        playerName = fields["playerName"]?.stringValue ?? ""
        stage = fields.value("stage")
        stageLabel = fields["stageLabel"]?.stringValue ?? ""
        storyDate = fields["storyDate"]?.stringValue ?? ""
        version = fields["version"]?.intValue
        stopPoint = fields["stopPoint"]?.stringValue ?? ""
        suggestedChapterTitle = fields["suggestedChapterTitle"]?.stringValue ?? ""
        heroineAvatarUrl = fields["heroineAvatarUrl"]?.stringValue ?? ""
        coverBgUrl = fields["coverBgUrl"]?.stringValue ?? ""
        appSessionCount = fields["appSessionCount"]?.intValue ?? 0
        desktopSessionCount = fields["desktopSessionCount"]?.intValue ?? 0
        isGenerating = fields["isGenerating"]?.boolValue ?? false
        lastUpdatedMs = fields["lastUpdatedMs"]?.intValue ?? 0
    }
}

public struct TheaterView: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let project: ProjectInfo
    public let heroineName: String
    public let playerName: String
    public let heroineAvatarUrl: String
    public let heroineAvatarFile: String
    public let playerAvatarUrl: String
    public let playerAvatarFile: String
    public let bgEnabled: Bool
    public let bgImageFile: String
    public let bgImageUrl: String
    public let prefs: TheaterPrefs
    public let moment: TheaterMoment?
    public let lore: LoreView?
    public let recap: RecapSnapshot?
    public let scenes: [SceneItem]
    public let gallery: [GalleryItem]
    public let activeSessionId: String
    public let activeSource: String
    public let activeModel: String
    public let canSend: Bool
    public let isGenerating: Bool
    public let activeTaskId: String
    public let totalMessages: Int
    public let hasMore: Bool
    public let sessions: [SessionSummary]
    public let messages: [ChatMessage]
    public let health: JSONValue?
    public let highlights: [JSONValue]
    public let imageRelay: JSONValue?

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        project = fields.record("project") ?? ProjectInfo(fields: [:])
        heroineName = fields["heroineName"]?.stringValue ?? ""
        playerName = fields["playerName"]?.stringValue ?? ""
        heroineAvatarUrl = fields["heroineAvatarUrl"]?.stringValue ?? ""
        heroineAvatarFile = fields["heroineAvatarFile"]?.stringValue ?? ""
        playerAvatarUrl = fields["playerAvatarUrl"]?.stringValue ?? ""
        playerAvatarFile = fields["playerAvatarFile"]?.stringValue ?? ""
        bgEnabled = fields["bgEnabled"]?.boolValue ?? false
        bgImageFile = fields["bgImageFile"]?.stringValue ?? ""
        bgImageUrl = fields["bgImageUrl"]?.stringValue ?? ""
        prefs = fields.record("prefs") ?? TheaterPrefs(fields: [:])
        moment = fields.record("moment")
        lore = fields.record("lore")
        recap = fields.record("recap")
        scenes = fields.records("scenes")
        gallery = fields.records("gallery")
        activeSessionId = fields["activeSessionId"]?.stringValue ?? ""
        activeSource = fields["activeSource"]?.stringValue ?? ""
        activeModel = fields["activeModel"]?.stringValue ?? ""
        canSend = fields["canSend"]?.boolValue ?? false
        isGenerating = fields["isGenerating"]?.boolValue ?? false
        activeTaskId = fields["activeTaskId"]?.stringValue ?? ""
        totalMessages = fields["totalMessages"]?.intValue ?? 0
        hasMore = fields["hasMore"]?.boolValue ?? false
        sessions = fields.records("sessions")
        messages = fields.records("messages")
        health = fields.value("health")
        highlights = fields["highlights"]?.arrayValue ?? []
        imageRelay = fields.value("imageRelay")
    }
}

public struct ProjectInfo: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let title: String
    public let version: Int?
    public let storyDate: String
    public let stage: JSONValue?
    public let stageLabel: String
    public let suggestedChapterTitle: String

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        title = fields["title"]?.stringValue ?? ""
        version = fields["version"]?.intValue
        storyDate = fields["storyDate"]?.stringValue ?? ""
        stage = fields.value("stage")
        stageLabel = fields["stageLabel"]?.stringValue ?? ""
        suggestedChapterTitle = fields["suggestedChapterTitle"]?.stringValue ?? ""
    }
}

public struct TheaterPrefs: GatewayRecord, Codable, Equatable, Sendable {
    public let bgEnabled: Bool
    public let bgOpacity: Double
    public let bgFit: String
    public let bgFocusX: Double
    public let bgImage: String
    public let mobileBgImage: String
    public let fontSize: String
    public let fontFamily: String
    public let dialogueAccent: Bool
    public let nightDim: Bool
    public let layoutMode: String
    public let bubbleStyle: String
    public let showOoc: Bool
    public let suggestFormat: String
    public let suggestModel: String
    public let sceneStyle: String
    public let sceneFraming: String
    public let sceneAspect: String

    init(fields: [String: JSONValue]) {
        bgEnabled = fields["bgEnabled"]?.boolValue ?? false
        bgOpacity = fields["bgOpacity"]?.doubleValue ?? 0.22
        bgFit = fields["bgFit"]?.stringValue ?? "auto"
        bgFocusX = fields["bgFocusX"]?.doubleValue ?? 50
        bgImage = fields["bgImage"]?.stringValue ?? ""
        mobileBgImage = fields["mobileBgImage"]?.stringValue ?? ""
        fontSize = fields["fontSize"]?.stringValue ?? "md"
        fontFamily = fields["fontFamily"]?.stringValue ?? "sans"
        dialogueAccent = fields["dialogueAccent"]?.boolValue ?? true
        nightDim = fields["nightDim"]?.boolValue ?? true
        layoutMode = fields["layoutMode"]?.stringValue ?? "bubble"
        bubbleStyle = fields["bubbleStyle"]?.stringValue ?? "crystal"
        showOoc = fields["showOoc"]?.boolValue ?? false
        suggestFormat = fields["suggestFormat"]?.stringValue ?? "first"
        suggestModel = fields["suggestModel"]?.stringValue ?? "fast"
        sceneStyle = fields["sceneStyle"]?.stringValue ?? "cinematic"
        sceneFraming = fields["sceneFraming"]?.stringValue ?? "duo"
        sceneAspect = fields["sceneAspect"]?.stringValue ?? "landscape"
    }
}

public struct TheaterMoment: GatewayRecord, Codable, Equatable, Sendable {
    public let stageShort: String
    public let lastTurnRaw: String
    public let storyDate: String
    public let stopPoint: String
    public let relationSummary: String
    public let arrangements: [JSONValue]
    public let unlockedFacts: [JSONValue]

    init(fields: [String: JSONValue]) {
        stageShort = fields["stageShort"]?.stringValue ?? ""
        lastTurnRaw = fields["lastTurnRaw"]?.stringValue ?? ""
        storyDate = fields["storyDate"]?.stringValue ?? ""
        stopPoint = fields["stopPoint"]?.stringValue ?? ""
        relationSummary = fields["relationSummary"]?.stringValue ?? ""
        arrangements = fields["arrangements"]?.arrayValue ?? []
        unlockedFacts = fields["unlockedFacts"]?.arrayValue ?? []
    }
}

public struct RecapSnapshot: GatewayRecord, Codable, Equatable, Sendable {
    public let text: String
    public let version: Int?
    public let storyDate: String

    init(fields: [String: JSONValue]) {
        text = fields["text"]?.stringValue ?? ""
        version = fields["version"]?.intValue
        storyDate = fields["storyDate"]?.stringValue ?? ""
    }
}

public struct DeleteNovelResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let projectId: String
    public let name: String
    public let trashedName: String
    public let removedSessions: Int

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        projectId = fields["projectId"]?.stringValue ?? ""
        name = fields["name"]?.stringValue ?? ""
        trashedName = fields["trashedName"]?.stringValue ?? ""
        removedSessions = fields["removedSessions"]?.intValue ?? 0
    }
}
