import Foundation

public enum ChapterKind: String, Sendable, CaseIterable {
    case app, fork, desktop

    public init(session: SessionSummary) {
        if session.source == "desktop" {
            self = .desktop
        } else {
            self = session.id.hasPrefix("app_f_") ? .fork : .app
        }
    }
}

public enum ChapterFilter: String, Sendable, CaseIterable {
    case all, app, fork, desktop
}

public struct ChapterKey: Hashable, Sendable {
    public let projectId: String
    public let source: String
    public let sessionId: String

    public init(projectId: String, source: String, sessionId: String) {
        self.projectId = projectId
        self.source = source
        self.sessionId = sessionId
    }
}

public struct ChapterDraft: Sendable, Equatable {
    public var text: String
    public var editId: String
    public var original: String

    public init(text: String = "", editId: String = "", original: String = "") {
        self.text = text
        self.editId = editId
        self.original = original
    }
}

public enum StreamOrigin: String, Sendable { case local, remote }
public enum StreamTerminal: String, Sendable { case done, cancelled, error }

public enum TurnInputOutcome: Sendable, Equatable {
    case noInput, rolledBack, retained, editNotSaved, unconfirmed
}

public struct StreamState: Sendable, Equatable {
    public let origin: StreamOrigin
    public fileprivate(set) var taskId: String
    public let requestId: String
    public let sessionId: String
    public fileprivate(set) var seq = -1
    public fileprivate(set) var text = ""
    public fileprivate(set) var label = ""
    public fileprivate(set) var terminal: StreamTerminal?
    public fileprivate(set) var rolledBack: Bool?

    public init(origin: StreamOrigin, taskId: String = "", requestId: String = "", sessionId: String) {
        self.origin = origin
        self.taskId = taskId
        self.requestId = requestId
        self.sessionId = sessionId
    }

    /// Only a fresh response for this chapter can attest to the input. The pre-terminal
    /// view may still show a staged user message that the gateway has already removed.
    public func inputOutcome(draft: ChapterDraft?, refreshedMessages: [ChatMessage]?) -> TurnInputOutcome {
        guard origin == .local, let draft, terminal != .done, terminal != .cancelled else { return .noInput }
        if rolledBack == true { return .rolledBack }
        if !draft.editId.isEmpty {
            // edit_last keeps the original user's requestId. It publishes the new text
            // only when the reply commits, even if a failed write reports rolledBack=false.
            let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let user = refreshedMessages?.first(where: { $0.role == "user" && $0.id == draft.editId }) {
                if user.text == text { return .retained }
                if terminal == .error { return .editNotSaved }
            }
            return .unconfirmed
        }
        if !requestId.isEmpty, refreshedMessages?.contains(where: {
            $0.role == "user" && $0.requestId == requestId
        }) == true { return .retained }
        return .unconfirmed
    }
}

public struct TheaterStateMachine: Sendable {
    private var drafts: [ChapterKey: ChapterDraft] = [:]

    public init() {}

    public func draft(for key: ChapterKey) -> ChapterDraft {
        drafts[key] ?? ChapterDraft()
    }

    public mutating func setDraft(_ draft: ChapterDraft, for key: ChapterKey) {
        drafts[key] = draft.text.isEmpty && draft.editId.isEmpty ? nil : draft
    }

    @discardableResult
    public mutating func restoreSubmittedDraft(_ submitted: ChapterDraft, for key: ChapterKey) -> Bool {
        let afterSend = ChapterDraft(text: submitted.editId.isEmpty ? "" : submitted.original)
        guard draft(for: key) == afterSend else { return false }
        setDraft(submitted, for: key)
        return true
    }

    public mutating func removeDrafts(forProject projectId: String) {
        guard !projectId.isEmpty else { return }
        drafts = drafts.filter { $0.key.projectId != projectId }
    }

    public static func visibleChapters(sessions: [SessionSummary], filter: ChapterFilter) -> [SessionSummary] {
        sessions.filter { !$0.archived && (filter == .all || ChapterKind(session: $0).rawValue == filter.rawValue) }
    }

    public static func modelGroups(models: [ModelOption], relays: [RelayProfile]) -> [ModelGroup] {
        var groups = [ModelGroup]()
        if !models.isEmpty {
            let options = models.map { ModelOption(id: $0.id, label: $0.label.isEmpty ? $0.id : $0.label) }
            groups.append(ModelGroup(id: "official", label: "官方 agy", models: options))
        }
        for relay in relays where relay.enabled {
            var seen = Set<String>()
            let options = ([relay.defaultModel] + relay.models).compactMap { id -> ModelOption? in
                guard !id.isEmpty, seen.insert(id).inserted else { return nil }
                return ModelOption(id: "relay:" + relay.id + ":" + id, label: id)
            }
            if !options.isEmpty {
                groups.append(ModelGroup(id: "relay:" + relay.id, label: relay.name.isEmpty ? relay.id : relay.name, models: options))
            }
        }
        return groups
    }

    @discardableResult
    public static func applyFrame(_ frame: SseFrame, to stream: inout StreamState) -> Bool {
        guard stream.terminal == nil,
              let body = try? JSONDecoder().decode([String: JSONValue].self, from: Data(frame.data.utf8)),
              let sequence = frameSequence(value: body["seq"], fallback: frame.id),
              sequence > stream.seq else { return false }
        let taskId = body["taskId"]?.stringValue ?? ""
        let sessionId = body["sessionId"]?.stringValue ?? ""
        guard taskId.isEmpty || stream.taskId.isEmpty || taskId == stream.taskId,
              sessionId.isEmpty || sessionId == stream.sessionId else { return false }
        stream.seq = sequence
        if !taskId.isEmpty { stream.taskId = taskId }
        let text = body["text"]?.stringValue
        switch frame.event {
        case "snapshot":
            stream.text = text ?? ""
            stream.label = body["statusLabel"]?.stringValue ?? ""
        case "delta": stream.text += text ?? ""
        case "status": stream.label = body["label"]?.stringValue ?? ""
        default:
            if let terminal = StreamTerminal(rawValue: frame.event) {
                stream.terminal = terminal
                stream.text = text ?? body["partialText"]?.stringValue ?? stream.text
                // A gateway error can include raw subprocess stderr, including provider credentials.
                switch terminal {
                case .error:
                    stream.label = "续写失败"
                    stream.rolledBack = body["rolledBack"]?.boolValue
                case .cancelled: stream.label = "生成已停止"
                case .done: stream.label = "续写完成"
                }
            }
        }
        return true
    }

    private static func frameSequence(value: JSONValue?, fallback: String) -> Int? {
        let seq: Int?
        switch value {
        case .int(let number): seq = number
        case .double(let number): seq = Int(exactly: number)
        case .string(let number): seq = Int(number.trimmingCharacters(in: .whitespacesAndNewlines))
        case nil, .null: seq = Int(fallback)
        default: return nil
        }
        guard let seq, (0...9_007_199_254_740_991).contains(seq) else { return nil }
        return seq
    }
}
