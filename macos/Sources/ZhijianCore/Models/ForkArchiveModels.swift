import Foundation

public enum ForkResolveAction: String, Sendable, Codable, CaseIterable {
    case adoptPhone = "adopt_phone"
    case manualMerge = "manual_merge"
    case ignore
}

public struct ForkListResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let forks: [ForkSummary]
    public let totalPendingCount: Int

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        forks = fields.records("forks")
        totalPendingCount = fields["totalPendingCount"]?.intValue ?? 0
    }
}

public struct ForkSummary: GatewayRecord, Codable, Equatable, Sendable {
    public let forkId: String
    public let bookId: String
    public let legacyProjectId: String
    public let archetype: String
    public let baseRev: String
    public let phoneHeadRev: String
    public let macHeadRevAtPush: String
    public let createdAtMs: Int
    public let bookTitle: String
    public let heroineName: String
    public let currentMacRev: String
    public let commitCount: Int
    public let commitsSummary: [ForkCommit]
    public let resolution: ForkResolution?

    init(fields: [String: JSONValue]) {
        forkId = fields["forkId"]?.stringValue ?? ""
        bookId = fields["bookId"]?.stringValue ?? ""
        legacyProjectId = fields["legacyProjectId"]?.stringValue ?? ""
        archetype = fields["archetype"]?.stringValue ?? ""
        baseRev = fields["baseRev"]?.stringValue ?? ""
        phoneHeadRev = fields["phoneHeadRev"]?.stringValue ?? ""
        macHeadRevAtPush = fields["macHeadRevAtPush"]?.stringValue ?? ""
        createdAtMs = fields["createdAtMs"]?.intValue ?? 0
        bookTitle = fields["bookTitle"]?.stringValue ?? ""
        heroineName = fields["heroineName"]?.stringValue ?? ""
        currentMacRev = fields["currentMacRev"]?.stringValue ?? ""
        commitCount = fields["commitCount"]?.intValue ?? 0
        commitsSummary = fields.records("commitsSummary")
        resolution = fields.record("resolution")
    }
}

public struct ForkDetailResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let bookTitle: String
    public let heroineName: String
    public let fork: ForkDetail
    public let currentMac: MacArchiveHead
    public let baseFiles: [String: String]?

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        bookTitle = fields["bookTitle"]?.stringValue ?? ""
        heroineName = fields["heroineName"]?.stringValue ?? ""
        fork = fields.record("fork") ?? ForkDetail(fields: [:])
        currentMac = fields.record("currentMac") ?? MacArchiveHead(fields: [:])
        baseFiles = fields.files("baseFiles")
    }
}

public struct ForkDetail: GatewayRecord, Codable, Equatable, Sendable {
    public let forkId: String
    public let bookId: String
    public let legacyProjectId: String
    public let archetype: String
    public let baseRev: String
    public let phoneHeadRev: String
    public let macHeadRevAtPush: String
    public let createdAtMs: Int
    public let commits: [ForkCommit]
    public let forkFiles: [String: String]
    public let resolution: ForkResolution?

    init(fields: [String: JSONValue]) {
        forkId = fields["forkId"]?.stringValue ?? ""
        bookId = fields["bookId"]?.stringValue ?? ""
        legacyProjectId = fields["legacyProjectId"]?.stringValue ?? ""
        archetype = fields["archetype"]?.stringValue ?? ""
        baseRev = fields["baseRev"]?.stringValue ?? ""
        phoneHeadRev = fields["phoneHeadRev"]?.stringValue ?? ""
        macHeadRevAtPush = fields["macHeadRevAtPush"]?.stringValue ?? ""
        createdAtMs = fields["createdAtMs"]?.intValue ?? 0
        commits = fields.records("commits")
        forkFiles = fields.files("forkFiles") ?? [:]
        resolution = fields.record("resolution")
    }
}

public struct ForkCommit: GatewayRecord, Codable, Equatable, Sendable {
    public let opId: String
    public let saveId: String
    public let baseRev: String
    public let expectedNewRev: String
    public let coversUpToMsgId: String
    public let coveredTurnRefs: [String]
    public let coveredTurns: [ArchiveCoveredTurn]
    public let rawEnvelope: String

    init(fields: [String: JSONValue]) {
        opId = fields["opId"]?.stringValue ?? ""
        saveId = fields["saveId"]?.stringValue ?? ""
        baseRev = fields["baseRev"]?.stringValue ?? ""
        expectedNewRev = fields["expectedNewRev"]?.stringValue ?? ""
        coversUpToMsgId = fields["coversUpToMsgId"]?.stringValue ?? ""
        coveredTurnRefs = fields.strings("coveredTurnRefs")
        coveredTurns = fields.records("coveredTurns")
        rawEnvelope = fields["rawEnvelope"]?.stringValue ?? ""
    }
}

public struct ForkResolution: GatewayRecord, Codable, Equatable, Sendable {
    public let status: String
    public let action: ForkResolveAction?
    public let opId: String
    public let resolvedAtMs: Int
    public let macRevAtResolve: String
    public let headRev: String
    public let version: Int?

    init(fields: [String: JSONValue]) {
        status = fields["status"]?.stringValue ?? ""
        action = fields["action"]?.stringValue.flatMap(ForkResolveAction.init(rawValue:))
        opId = fields["opId"]?.stringValue ?? ""
        resolvedAtMs = fields["resolvedAtMs"]?.intValue ?? 0
        macRevAtResolve = fields["macRevAtResolve"]?.stringValue ?? ""
        headRev = fields["headRev"]?.stringValue ?? ""
        version = fields["version"]?.intValue
    }
}

public struct MacArchiveHead: GatewayRecord, Codable, Equatable, Sendable {
    public let rev: String
    public let version: Int?
    public let files: [String: String]

    init(fields: [String: JSONValue]) {
        rev = fields["rev"]?.stringValue ?? ""
        version = fields["version"]?.intValue
        files = fields.files("files") ?? [:]
    }
}

public struct ForkResolveResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let action: ForkResolveAction?
    public let forkId: String
    public let headRev: String
    public let version: Int?
    public let replayed: Bool

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        action = fields["action"]?.stringValue.flatMap(ForkResolveAction.init(rawValue:))
        forkId = fields["forkId"]?.stringValue ?? ""
        headRev = fields["headRev"]?.stringValue ?? ""
        version = fields["version"]?.intValue
        replayed = fields["replayed"]?.boolValue ?? false
    }
}

public struct ArchiveProposal: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let bookId: String
    public let projectId: String
    public let sessionId: String
    public let archetype: String
    public let opId: String
    public let baseRev: String
    public let expectedNewRev: String
    public let newVersion: Int
    public let coveredTurns: [ArchiveCoveredTurn]
    public let rawEnvelope: String
    public let preview: ArchivePreview

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        bookId = fields["bookId"]?.stringValue ?? ""
        projectId = fields["projectId"]?.stringValue ?? ""
        sessionId = fields["sessionId"]?.stringValue ?? ""
        archetype = fields["archetype"]?.stringValue ?? ""
        opId = fields["opId"]?.stringValue ?? ""
        baseRev = fields["baseRev"]?.stringValue ?? ""
        expectedNewRev = fields["expectedNewRev"]?.stringValue ?? ""
        newVersion = fields["newVersion"]?.intValue ?? 0
        coveredTurns = fields.records("coveredTurns")
        rawEnvelope = fields["rawEnvelope"]?.stringValue ?? ""
        preview = fields.record("preview") ?? ArchivePreview(fields: [:])
    }
}

public struct ArchivePreview: GatewayRecord, Codable, Equatable, Sendable {
    public let storyDate: String
    public let stopPoint: String
    public let historyEntry: String
    public let relationsAppend: String
    public let hasArrangementsUpdate: Bool
    public let ops: [JSONValue]
    public let recordBytes: Int
    public let recordBudgetBytes: Int

    init(fields: [String: JSONValue]) {
        storyDate = fields["storyDate"]?.stringValue ?? ""
        stopPoint = fields["stopPoint"]?.stringValue ?? ""
        historyEntry = fields["historyEntry"]?.stringValue ?? ""
        relationsAppend = fields["relationsAppend"]?.stringValue ?? ""
        hasArrangementsUpdate = fields["hasArrangementsUpdate"]?.boolValue ?? false
        ops = fields["ops"]?.arrayValue ?? []
        recordBytes = fields["recordBytes"]?.intValue ?? 0
        recordBudgetBytes = fields["recordBudgetBytes"]?.intValue ?? 0
    }
}

public struct ArchiveCoveredTurn: GatewayRecord, Codable, Equatable, Sendable, Identifiable {
    public let id: String
    public let role: String
    public let text: String

    init(fields: [String: JSONValue]) {
        id = fields["id"]?.stringValue ?? ""
        role = fields["role"]?.stringValue ?? ""
        text = fields["text"]?.stringValue ?? ""
    }
}

public struct ArchiveCommitResponse: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let receipt: ArchiveReceipt

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        receipt = fields.record("receipt") ?? ArchiveReceipt(fields: [:])
    }
}

public struct ArchiveReceipt: GatewayRecord, Codable, Equatable, Sendable {
    public let ok: Bool
    public let replayed: Bool
    public let opId: String
    public let saveId: String
    public let proposalHash: String
    public let bookId: String
    public let parentRev: String
    public let newRev: String
    public let newVersion: Int
    public let coveredTurnRefs: [String]
    public let coversUpToMsgId: String
    public let archiveSessionId: String
    public let sourceDevice: String
    public let createdAtMs: Int

    init(fields: [String: JSONValue]) {
        ok = fields["ok"]?.boolValue ?? false
        replayed = fields["replayed"]?.boolValue ?? false
        opId = fields["opId"]?.stringValue ?? ""
        saveId = fields["saveId"]?.stringValue ?? ""
        proposalHash = fields["proposalHash"]?.stringValue ?? ""
        bookId = fields["bookId"]?.stringValue ?? ""
        parentRev = fields["parentRev"]?.stringValue ?? ""
        newRev = fields["newRev"]?.stringValue ?? ""
        newVersion = fields["newVersion"]?.intValue ?? 0
        coveredTurnRefs = fields.strings("coveredTurnRefs")
        coversUpToMsgId = fields["coversUpToMsgId"]?.stringValue ?? ""
        archiveSessionId = fields["archiveSessionId"]?.stringValue ?? ""
        sourceDevice = fields["sourceDevice"]?.stringValue ?? ""
        createdAtMs = fields["createdAtMs"]?.intValue ?? 0
    }
}
