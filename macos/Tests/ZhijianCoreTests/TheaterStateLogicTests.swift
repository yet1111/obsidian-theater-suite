import Foundation
import Testing
@testable import ZhijianCore

@Suite struct TheaterStateLogicTests {
    @Test func isolatesDraftsAndRemovesEmptyOnes() {
        var machine = TheaterStateMachine()
        let first = ChapterKey(projectId: "AB", source: "app", sessionId: "1")
        let second = ChapterKey(projectId: "A", source: "Bapp", sessionId: "1")
        machine.setDraft(.init(text: "改", editId: "msg", original: "原"), for: first)
        #expect(machine.draft(for: first).original == "原")
        #expect(machine.draft(for: second) == ChapterDraft())
        machine.setDraft(.init(original: "旧"), for: first)
        #expect(machine.draft(for: first) == ChapterDraft())
    }

    @Test(arguments: [StreamTerminal.done, .cancelled, .error])
    func orderedFramesAndStickyTerminal(_ terminal: StreamTerminal) {
        var state = StreamState(origin: .local, sessionId: "s")
        func apply(_ event: String, _ id: String, _ data: String) -> Bool {
            TheaterStateMachine.applyFrame(.init(event: event, id: id, data: data), to: &state)
        }
        #expect(apply("snapshot", "1", #"{"taskId":"t","sessionId":"s","text":"前","statusLabel":"直播"}"#))
        #expect(state.text == "前" && state.label == "直播")
        #expect(!apply("delta", "3", #"{"taskId":"wrong","text":"错"}"#))
        #expect(!apply("done", "3", #"{"sessionId":"other"}"#))
        #expect(!apply("delta", "1", #"{"text":"重"}"#))
        #expect(!apply("delta", "2", #"{"seq":1.25,"text":"错"}"#))
        #expect(!apply("delta", "2", #"{"seq":true}"#))
        #expect(!apply("delta", "9007199254740992", "{}"))
        #expect(!apply("delta", "2", "malformed"))
        #expect(apply("delta", "", #"{"seq":"2","text":"后"}"#))
        #expect(apply("status", "3", #"{"label":"提交中"}"#))
        #expect(state.text == "前后" && state.label == "提交中")
        #expect(apply(terminal.rawValue, "4", #"{"partialText":"全文"}"#))
        #expect(!apply("done", "5", #"{"text":"覆盖"}"#))
        #expect(state.seq == 4 && state.text == "全文" && state.terminal == terminal)
    }

    @Test func upstreamErrorIsSafeToDisplay() {
        var state = StreamState(origin: .remote, sessionId: "s")
        let error = SseFrame(event: "error", id: "1", data: #"{"error":"Authorization: Bearer sample-sensitive-token"}"#)
        #expect(TheaterStateMachine.applyFrame(error, to: &state))
        #expect(state.label == "续写失败")
    }

    @Test func rollbackHasPriorityOverAStagedUserAndNeverFlips() throws {
        let user = try JSONDecoder().decode(ChatMessage.self, from: Data(
            #"{"role":"user","id":"u","requestId":"req","text":"输入"}"#.utf8))
        var state = StreamState(origin: .local, requestId: "req", sessionId: "s")
        let draft = ChapterDraft(text: "输入")
        #expect(state.inputOutcome(draft: draft, refreshedMessages: nil) == .unconfirmed)
        #expect(state.inputOutcome(draft: draft, refreshedMessages: [user]) == .retained)
        let error = SseFrame(event: "error", id: "3", data: #"{"rolledBack":true}"#)
        #expect(TheaterStateMachine.applyFrame(error, to: &state))
        #expect(state.inputOutcome(draft: draft, refreshedMessages: [user]) == .rolledBack)
        #expect(!TheaterStateMachine.applyFrame(.init(event: "error", id: "4", data: #"{"rolledBack":false}"#), to: &state))
        #expect(state.rolledBack == true)
        #expect(state.inputOutcome(draft: nil, refreshedMessages: nil) == .noInput)
    }

    @Test func failedEditIsCheckedByUserIdAndTextRatherThanTheOriginalRequest() throws {
        let user = try JSONDecoder().decode(ChatMessage.self, from: Data(
            #"{"role":"user","id":"u","text":"已提交","requestId":"original"}"#.utf8))
        var state = StreamState(origin: .local, requestId: "new", sessionId: "s")
        let draft = ChapterDraft(text: "未保存", editId: "u")
        #expect(state.inputOutcome(draft: draft, refreshedMessages: [user]) == .unconfirmed)
        let error = SseFrame(event: "error", id: "1", data: #"{"rolledBack":false}"#)
        #expect(TheaterStateMachine.applyFrame(error, to: &state))
        #expect(state.inputOutcome(draft: draft, refreshedMessages: [user]) == .editNotSaved)
        #expect(state.inputOutcome(draft: draft, refreshedMessages: nil) == .unconfirmed)
        let committed = ChapterDraft(text: " 已提交\n", editId: "u")
        #expect(state.inputOutcome(draft: committed, refreshedMessages: [user]) == .retained)
        #expect(state.inputOutcome(draft: ChapterDraft(text: "输入"), refreshedMessages: []) == .unconfirmed)
    }

    @Test func recoveryKeepsNewWritingAndProjectPurgeLeavesOtherChaptersAlone() {
        var machine = TheaterStateMachine()
        let first = ChapterKey(projectId: "A", source: "app", sessionId: "same")
        let second = ChapterKey(projectId: "B", source: "app", sessionId: "same")
        let edit = ChapterDraft(text: "改写", editId: "u", original: "未发送")
        machine.setDraft(ChapterDraft(text: "未发送"), for: first)
        let restored = machine.restoreSubmittedDraft(edit, for: first)
        #expect(restored)
        #expect(machine.draft(for: first) == edit)
        machine.setDraft(ChapterDraft(text: "后来打的"), for: second)
        let replaced = machine.restoreSubmittedDraft(edit, for: second)
        #expect(!replaced)
        machine.removeDrafts(forProject: "A")
        #expect(machine.draft(for: first) == ChapterDraft())
        #expect(machine.draft(for: second).text == "后来打的")
    }

    @Test func chapterFilteringAndModelGroups() throws {
        let decoder = JSONDecoder()
        let sessions = try decoder.decode([SessionSummary].self, from: Data(#"[{"id":"d","source":"desktop"},{"id":"app_f_1","source":"app"},{"id":"a","archived":true},{"id":"b"}]"#.utf8))
        #expect(TheaterStateMachine.visibleChapters(sessions: sessions, filter: .all).map(\.id) == ["d", "app_f_1", "b"])
        #expect(TheaterStateMachine.visibleChapters(sessions: sessions, filter: .fork).map(\.id) == ["app_f_1"])
        let relays = try decoder.decode([RelayProfile].self, from: Data(#"[{"id":"r","defaultModel":"m","models":["m","n",""]},{"id":"off","enabled":false,"models":["x"]}]"#.utf8))
        let groups = TheaterStateMachine.modelGroups(models: [.init(id: "agy", label: "")], relays: relays)
        #expect(groups.map(\.label) == ["官方 agy", "r"])
        #expect(groups[0].models[0].label == "agy")
        #expect(groups[1].models.map(\.id) == ["relay:r:m", "relay:r:n"])
    }
}
