import Foundation
import ZhijianCore

struct AnnouncedTurn {
    let project: String
    let session: String
    let task: String
}

struct SubmittedTurnInput {
    let key: ChapterKey
    let draft: ChapterDraft
    var recovered = false
}

extension TheaterStore {
    public var canCompose: Bool {
        view?.canSend == true && view?.isGenerating == false && !isStreaming
    }

    func updateDraft(_ text: String, expectedKey: ChapterKey?, expectedEpoch: Int) {
        guard let expectedKey, expectedKey == chapterKey, isCurrent(expectedEpoch) else { return }
        currentDraftText = text
    }

    public var currentDraftText: String {
        get { chapterKey.map { machine.draft(for: $0).text } ?? "" }
        set {
            guard let key = chapterKey else { return }
            var draft = machine.draft(for: key)
            draft.text = newValue
            machine.setDraft(draft, for: key)
        }
    }

    public var editingUserMsgId: String { chapterKey.map { machine.draft(for: $0).editId } ?? "" }

    public func beginEditing(messageId: String, text: String) {
        guard canCompose, let key = chapterKey, !messageId.isEmpty else { return }
        let draft = machine.draft(for: key)
        machine.setDraft(.init(text: text, editId: messageId, original: draft.editId.isEmpty ? draft.text : draft.original),
                         for: key)
        draftResetRevision += 1
    }

    public func cancelEditing() {
        guard let key = chapterKey, !editingUserMsgId.isEmpty else { return }
        machine.setDraft(.init(text: machine.draft(for: key).original), for: key)
        draftResetRevision += 1
    }

    public func editLastUserMessage() {
        guard let message = view?.messages.last(where: { $0.role == "user" && !$0.isOoc && $0.kind != "save" }) else {
            return
        }
        beginEditing(messageId: message.id, text: message.text)
    }

    public func send() async {
        guard let key = chapterKey, canCompose else { return }
        let draft = machine.draft(for: key)
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if draft.editId.isEmpty, text.range(of: #"^\(\(\s*存档\s*\)\)$"#, options: .regularExpression) != nil {
            machine.setDraft(ChapterDraft(), for: key)
            draftResetRevision += 1
            await proposeArchive()
            return
        }
        errorBanner = ""
        machine.setDraft(ChapterDraft(text: draft.editId.isEmpty ? "" : draft.original), for: key)
        draftResetRevision += 1
        await startLocal(mode: draft.editId.isEmpty ? "normal" : "edit_last", target: "", draft: draft, sendKey: key)
    }

    public func swipeLastReply() async {
        guard let message = view?.messages.last(where: { $0.role == "assistant" && !$0.isOoc && $0.kind != "save" }) else {
            return
        }
        await swipe(messageId: message.id)
    }

    public func swipe(messageId: String) async {
        guard canCompose, !messageId.isEmpty else { return }
        await startLocal(mode: "swipe", target: messageId, draft: nil, sendKey: nil)
    }

    private func startLocal(mode: String, target: String, draft: ChapterDraft?, sendKey: ChapterKey?) async {
        guard let view else { return }
        let requestId = UUID().uuidString
        let stream = StreamState(origin: .local, requestId: requestId, sessionId: view.activeSessionId)
        var body: [String: JSONValue] = [
            "project": .string(view.project.id), "sessionId": .string(view.activeSessionId),
            "model": .string(activeModel), "mode": .string(mode), "requestId": .string(requestId),
            "message": .string(draft?.text ?? "")
        ]
        if mode == "edit_last" { body["targetUserMsgId"] = .string(draft?.editId ?? "") }
        if !target.isEmpty { body["targetMsgId"] = .string(target) }
        let task = startReceiving(stream, body: body, draft: draft, sendKey: sendKey)
        await task.value
    }

    func followRemote(_ taskId: String) {
        guard let view, !taskId.isEmpty, streamState == nil else { return }
        let stream = StreamState(origin: .remote, taskId: taskId, sessionId: view.activeSessionId)
        _ = startReceiving(stream, body: nil, draft: nil, sendKey: nil)
    }

    private func startReceiving(_ initial: StreamState, body: [String: JSONValue]?,
                                draft: ChapterDraft?, sendKey: ChapterKey?) -> Task<Void, Never> {
        streamEpoch += 1
        let turn = streamEpoch, chapter = viewEpoch
        if let draft, let sendKey {
            submittedInput = SubmittedTurnInput(key: sendKey, draft: draft)
        } else {
            submittedInput = nil
        }
        streamState = initial
        let task = Task { [weak self] in
            guard let self else { return }
            await self.receive(body: body, chapter: chapter, turn: turn)
        }
        streamTask = task
        return task
    }

    func disconnectTurn() {
        // A failed edit may still be awaiting its confirming read. Keep it under
        // the outgoing key before revoking the task. Deletion purges that key next.
        if streamState?.terminal == .error, let input = submittedInput, !input.draft.editId.isEmpty {
            machine.restoreSubmittedDraft(input.draft, for: input.key)
        }
        streamEpoch += 1
        streamTask?.cancel()
        streamTask = nil
        streamState = nil
        submittedInput = nil
        lastAnnounced = nil
    }

    private func receive(body: [String: JSONValue]?, chapter: Int, turn: Int) async {
        let connection = connectionGeneration
        func active() -> Bool {
            connection == connectionGeneration && isCurrent(chapter) && turn == streamEpoch && !Task.isCancelled
        }
        guard var pendingState = streamState else { return }
        let clock = ContinuousClock()
        let interval = Duration.milliseconds(33)
        var nextPublish = clock.now
        var delayedFlush: Task<Void, Never>?

        func flush() {
            guard active() else { return }
            delayedFlush?.cancel()
            delayedFlush = nil
            guard streamState?.seq != pendingState.seq else { return }
            streamState = pendingState
            nextPublish = clock.now.advanced(by: interval)
        }
        func publishDelta() {
            if clock.now >= nextPublish {
                flush()
            } else if delayedFlush == nil {
                let deadline = nextPublish
                delayedFlush = Task { @MainActor in
                    do { try await clock.sleep(until: deadline) } catch { return }
                    guard active() else { return }
                    flush()
                }
            }
        }
        defer { delayedFlush?.cancel() }
        var failure: Error?
        for attempt in 0...3 {
            guard active(), pendingState.terminal == nil else { break }
            do {
                let frames: AsyncThrowingStream<SseFrame, Error>
                if attempt == 0, let body {
                    frames = await client.streamChat(body: body)
                } else {
                    frames = await client.resumeChat(
                        taskId: pendingState.taskId, requestId: pendingState.requestId,
                        sessionId: pendingState.sessionId, afterSeq: max(0, pendingState.seq)
                    )
                }
                for try await frame in frames {
                    guard active() else { flush(); return }
                    guard TheaterStateMachine.applyFrame(frame, to: &pendingState) else { continue }
                    if frame.event == "delta" { publishDelta() } else { flush() }
                    if frame.event == "session" {
                        Task { [weak self] in
                            guard let self, self.viewEpoch == chapter, self.streamEpoch == turn,
                                  self.streamState?.terminal == nil else { return }
                            await self.refreshView()
                        }
                    }
                    if pendingState.terminal != nil { break }
                }
                flush()
                if pendingState.terminal != nil { break }
                throw URLError(.networkConnectionLost)
            } catch {
                flush()
                guard active() else { return }
                if attempt == 3 || ((error as? GatewayClientError)?.status).map({ $0 < 500 }) == true {
                    failure = error
                    break
                }
                statusHint = "连接中断，正在重新接入…"
                do { try await Task.sleep(for: .milliseconds(400 << attempt)) }
                catch { return }
            }
        }
        flush()
        guard active() else { return }
        await settleFinishedStream(pendingState, failure: failure, chapter: chapter, turn: turn, connection: connection)
    }

    @discardableResult
    private func recoverSubmittedInput() -> Bool {
        guard let input = submittedInput, input.key == chapterKey,
              machine.restoreSubmittedDraft(input.draft, for: input.key) else { return false }
        submittedInput?.recovered = true
        draftResetRevision += 1
        return true
    }

    func preserveInputBeforeAuthReset() -> Bool {
        guard let stream = streamState, stream.origin == .local,
              stream.terminal != .done, stream.terminal != .cancelled else { return false }
        if stream.rolledBack == false, submittedInput?.draft.editId.isEmpty == true { return false }
        if let input = submittedInput, input.recovered, input.key == chapterKey,
           machine.draft(for: input.key) == input.draft {
            return true
        }
        return recoverSubmittedInput()
    }

    private func settleFinishedStream(
        _ finished: StreamState, failure: Error?, chapter: Int, turn: Int, connection: Int
    ) async {
        func ownsTurn() -> Bool {
            connection == connectionGeneration && isCurrent(chapter) && turn == streamEpoch && !Task.isCancelled
        }
        guard ownsTurn() else { return }
        if lastAnnounced?.task == finished.taskId { lastAnnounced = nil }
        if let failure, (failure as? GatewayClientError)?.status == 401 {
            report(failure)
            return
        }
        // Protect an explicit rollback before yielding. A navigation or a 401 in
        // the refresh may revoke this owner, and deletion must still win afterward.
        let recovered = finished.rolledBack == true && recoverSubmittedInput()
        let refreshed = await refreshView(skippingTask: finished.taskId)
        guard ownsTurn() else { return }
        if failure != nil || finished.terminal == .error {
            let outcome = finished.inputOutcome(draft: submittedInput?.draft, refreshedMessages: refreshed?.messages)
            showTurnFailure(finished, outcome: outcome, failure: failure, recovered: recovered)
        } else {
            statusHint = finished.label
        }
        streamState = nil
        streamTask = nil
        submittedInput = nil
        if let announced = lastAnnounced, announced.project == chapterKey?.projectId,
           announced.session == chapterKey?.sessionId, announced.task != finished.taskId {
            followRemote(announced.task)
        } else if let view, view.isGenerating, view.activeTaskId != finished.taskId {
            followRemote(view.activeTaskId)
        }
    }

    private func showTurnFailure(_ stream: StreamState, outcome: TurnInputOutcome, failure: Error?, recovered: Bool) {
        let reason = failure.map { message(for: $0) } ?? "本次续写失败"
        statusHint = reason
        var restored = recovered
        switch outcome {
        case .noInput:
            errorBanner = reason
        case .rolledBack:
            errorBanner = reason + "，网关已回滚本轮输入"
        case .retained:
            errorBanner = reason + "，输入已在章节中，无需重复发送"
        case .editNotSaved:
            errorBanner = reason + "，本次改写未保存，章节保留了原文"
            restored = recoverSubmittedInput()
        case .unconfirmed:
            errorBanner = reason + "，未能确认保存或回滚结果，请先刷新章节核对"
            if stream.rolledBack != false || submittedInput?.draft.editId.isEmpty == false {
                restored = recoverSubmittedInput()
            }
        }
        if restored, let input = submittedInput, machine.draft(for: input.key) == input.draft {
            errorBanner += "，已为您恢复原输入"
        }
    }

    public func stopGenerating() async {
        guard let view, view.canSend, streamState != nil || view.isGenerating else { return }
        let epoch = viewEpoch, turn = streamEpoch, connection = connectionGeneration
        let taskId = streamState?.taskId ?? view.activeTaskId
        let requestId = streamState?.requestId ?? ""
        guard !taskId.isEmpty || !requestId.isEmpty else {
            await refreshView()
            return
        }
        do {
            try await client.cancelChat(sessionId: view.activeSessionId, taskId: taskId, requestId: requestId)
        } catch {
            guard isCurrent(epoch), turn == streamEpoch, connection == connectionGeneration else { return }
            if (error as? GatewayClientError)?.errorCode == "TASK_MISMATCH" {
                await refreshView()
                return
            }
            report(error)
        }
    }

    public func selectVariant(messageId: String, variantId: String) async {
        guard let view, canCompose else { return }
        let epoch = viewEpoch
        do {
            try await client.selectSwipeVariant(sessionId: view.activeSessionId, msgId: messageId, variantId: variantId)
            if isCurrent(epoch) { await refreshView() }
        } catch {
            if isCurrent(epoch) { report(error) }
        }
    }

    func startEvents() {
        eventsTask?.cancel()
        let connection = connectionGeneration
        eventsTask = Task { [weak self, client] in
            var delay = 400
            while !Task.isCancelled, self?.connectionGeneration == connection {
                do {
                    let events = await client.subscribeEvents()
                    for try await frame in events {
                        guard !Task.isCancelled, let self, self.connectionGeneration == connection else { return }
                        if frame.event == "connected" { delay = 400 }
                        self.handleEvent(frame)
                    }
                } catch {
                    guard !Task.isCancelled, let self, self.connectionGeneration == connection else { return }
                    if (error as? GatewayClientError)?.status == 401 { self.report(error); return }
                }
                guard !Task.isCancelled, self?.connectionGeneration == connection else { return }
                self?.sseStatusText = "事件连接中断，正在重连…"
                do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
                delay = min(delay * 2, 10_000)
            }
        }
    }

    func handleEvent(_ frame: SseFrame) {
        let info = (try? JSONDecoder().decode([String: JSONValue].self, from: Data(frame.data.utf8))) ?? [:]
        let project = info["projectId"]?.stringValue ?? "", session = info["sessionId"]?.stringValue ?? ""
        switch frame.event {
        case "connected", "heartbeat":
            sseStatusText = "手机 ↔ Mac 已连接"
            if frame.event == "connected" {
                enqueueForkRefresh()
                enqueueViewRefresh()
            }
        case "fork_created", "fork_resolved": enqueueForkRefresh()
        case "chat_started":
            guard let task = info["taskId"]?.stringValue, !task.isEmpty else { return }
            lastAnnounced = AnnouncedTurn(project: project, session: session, task: task)
            if chapterKey?.projectId == project, chapterKey?.sessionId == session {
                followRemote(task)
                enqueueViewRefresh()
            }
        case "chat_done", "chat_cancelled", "chat_error":
            if lastAnnounced?.session == session, project.isEmpty || lastAnnounced?.project == project {
                lastAnnounced = nil
            }
            guard let key = chapterKey, project.isEmpty || project == key.projectId,
                  session == key.sessionId, streamState == nil else { return }
            enqueueViewRefresh()
        case "archive_synced", "session_updated":
            guard let key = chapterKey, project.isEmpty || project == key.projectId else { return }
            enqueueViewRefresh()
        case "novels_updated":
            if info["action"]?.stringValue == "deleted", !project.isEmpty {
                confirmNovelDeletion(project)
            } else { enqueueShelfRefresh() }
        default: break
        }
    }

    private func enqueueViewRefresh() {
        guard view != nil else { return }
        let epoch = viewEpoch
        Task { [weak self] in
            guard let self, self.viewEpoch == epoch else { return }
            await self.refreshView()
        }
    }

    private func enqueueForkRefresh() {
        let connection = connectionGeneration
        Task { [weak self] in
            guard let self, self.connectionGeneration == connection else { return }
            await self.refreshForks()
        }
    }

    private func enqueueShelfRefresh() {
        let connection = connectionGeneration
        Task { [weak self] in
            guard let self, self.connectionGeneration == connection else { return }
            await self.refreshShelf()
        }
    }
}
