import Foundation
import ZhijianCore

public enum MergeViewMode: String, CaseIterable, Sendable { case diff, edit }

struct ResolveIntent: Equatable {
    let action: ForkResolveAction
    let bookId: String
    let forkId: String
    let rev: String
    let files: [String: String]?
}

extension TheaterStore {
    public func openMergeDesk() async {
        mergeDeskOpen = true
        let epoch = mergeDetailEpoch
        await refreshForks()
        guard epoch == mergeDetailEpoch, mergeDeskOpen, selectedForkDetail == nil else { return }
        if let row = forks.first {
            await selectFork(row)
        } else if mergeStatusText.isEmpty {
            mergeStatusText = "当前没有分叉"
        }
    }

    public func closeMergeDesk() {
        guard !mergeBusy else { return }
        resetMergeDesk()
    }

    func resetMergeDesk() {
        mergeDeskOpen = false
        mergeBusy = false
        forkListEpoch += 1
        removedDuringForkList = nil
        invalidateForkDetail()
    }

    func purgeForksForDeletedProject(_ projectId: String) {
        guard !projectId.isEmpty else { return }
        // A separate book's conflict may be waiting for this same list response.
        // Suppress the removed rows without invalidating that conflict's baseline.
        removedDuringForkList?.insert(projectId)
        forks.removeAll { $0.legacyProjectId == projectId }
        pendingForksCount = forks.filter { $0.resolution == nil }.count
        if selectedForkDetail?.fork.legacyProjectId == projectId || loadingForkProjectId == projectId {
            // Confirmation revokes only this book's owner, including a late resolve
            // or conflict reload. Its old defer may not unlock any later operation.
            mergeBusy = false
            invalidateForkDetail()
        }
    }

    private func invalidateForkDetail() {
        mergeDetailEpoch += 1
        loadingForkProjectId = nil
        selectedForkDetail = nil
        mergeEdits = [:]
        pendingResolveOpId = nil
        pendingResolveIntent = nil
        mergeSelectedFile = "record.md"
        mergeViewMode = .diff
        mergeStatusText = ""
    }

    public func refreshForks() async {
        guard !mergeBusy else { return }
        _ = await reloadForkList()
    }

    private func reloadForkList() async -> Bool {
        forkListEpoch += 1
        let epoch = forkListEpoch, filter = includeResolvedForks
        removedDuringForkList = []
        defer { if epoch == forkListEpoch { removedDuringForkList = nil } }
        do {
            let list = try await client.fetchForks(includeResolved: filter)
            guard epoch == forkListEpoch, includeResolvedForks == filter else { return false }
            let removed = removedDuringForkList ?? []
            forks = list.forks.filter { !removed.contains($0.legacyProjectId) }
            pendingForksCount = removed.isEmpty ? list.totalPendingCount : forks.filter { $0.resolution == nil }.count
            if let detail = selectedForkDetail, !mergeBusy {
                guard let row = forks.first(where: {
                    $0.bookId == detail.fork.bookId && $0.forkId == detail.fork.forkId
                }) else {
                    invalidateForkDetail()
                    return true
                }
                if row.resolution != nil, detail.fork.resolution == nil {
                    await selectFork(row)
                }
            }
            return true
        } catch {
            guard epoch == forkListEpoch else { return false }
            mergeStatusText = message(for: error)
            if (error as? GatewayClientError)?.status == 401 { report(error) }
            return false
        }
    }

    public func setIncludeResolved(_ include: Bool) async {
        guard !mergeBusy else { return }
        includeResolvedForks = include
        await refreshForks()
    }

    public func selectFork(_ row: ForkSummary) async {
        guard !mergeBusy else { return }
        invalidateForkDetail()
        loadingForkProjectId = row.legacyProjectId
        await readFork(bookId: row.bookId, forkId: row.forkId, epoch: mergeDetailEpoch, preserving: false)
    }

    private func readFork(bookId: String, forkId: String, epoch: Int, preserving: Bool) async {
        mergeStatusText = "正在读取分叉…"
        defer { if epoch == mergeDetailEpoch { loadingForkProjectId = nil } }
        do {
            let result = try await client.fetchForkDetail(bookId: bookId, forkId: forkId)
            guard epoch == mergeDetailEpoch else { return }
            selectedForkDetail = result
            mergeStatusText = preserving ? "对比基线已刷新，手动编辑已保留，请核对后再次提交" :
                (result.fork.resolution == nil ? "已载入当前 Mac 版本 " + result.currentMac.rev : "此分支已归档")
        } catch {
            guard epoch == mergeDetailEpoch else { return }
            mergeStatusText = message(for: error)
            if (error as? GatewayClientError)?.status == 401 { report(error) }
        }
    }

    public var mergeAvailableFiles: [String] {
        guard let detail = selectedForkDetail else { return [] }
        return ["record.md", "state.json", "cast_memory.json"].filter { name in
            detail.currentMac.files[name] != nil || detail.fork.forkFiles[name] != nil
        }
    }

    public var canResolveFork: Bool {
        guard let detail = selectedForkDetail else { return false }
        return detail.fork.resolution == nil && !mergeBusy
    }

    public var mergeDiff: LineDiffResult? {
        guard let detail = selectedForkDetail else { return nil }
        return computeLineDiff(macText: detail.currentMac.files[mergeSelectedFile] ?? "",
                               phoneText: detail.fork.forkFiles[mergeSelectedFile] ?? "")
    }

    public var mergeEditorText: String {
        get { mergeEdits[mergeSelectedFile] ?? selectedForkDetail?.currentMac.files[mergeSelectedFile] ?? "" }
        set {
            guard canResolveFork,
                  mergeAvailableFiles.contains(mergeSelectedFile),
                  let detail = selectedForkDetail else { return }
            mergeEdits[mergeSelectedFile] = newValue == detail.currentMac.files[mergeSelectedFile] ? nil : newValue
        }
    }

    public func resolveFork(_ action: ForkResolveAction) async {
        guard let detail = selectedForkDetail, detail.fork.resolution == nil, !mergeBusy else { return }
        let epoch = mergeDetailEpoch, chapter = viewEpoch
        mergeBusy = true
        defer {
            if epoch == mergeDetailEpoch { mergeBusy = false }
        }
        do {
            let files = action == .manualMerge
                ? try validateMergedFiles(detail.currentMac.files.merging(mergeEdits) { _, edit in edit }) : nil
            let intent = ResolveIntent(action: action, bookId: detail.fork.bookId, forkId: detail.fork.forkId,
                                       rev: detail.currentMac.rev, files: files)
            if pendingResolveIntent != intent {
                pendingResolveIntent = intent
                pendingResolveOpId = UUID().uuidString
            }
            guard let opId = pendingResolveOpId else { return }
            _ = try await client.resolveFork(
                action: action,
                bookId: intent.bookId, forkId: intent.forkId,
                expectedMacRev: intent.rev, opId: opId, mergedFiles: files
            )
            guard epoch == mergeDetailEpoch else { return }
            mergeBusy = false
            invalidateForkDetail()
            mergeStatusText = "分叉处理完成"
            await refreshForks()
            if isCurrent(chapter), view?.project.id == detail.fork.legacyProjectId {
                await refreshView()
            }
        } catch {
            guard epoch == mergeDetailEpoch else { return }
            if (error as? GatewayClientError)?.status == 409 {
                guard await reloadForkList(), epoch == mergeDetailEpoch else { return }
                guard forks.contains(where: { $0.bookId == detail.fork.bookId && $0.forkId == detail.fork.forkId }) else {
                    mergeBusy = false
                    invalidateForkDetail()
                    mergeStatusText = "此分叉已移出当前列表"
                    return
                }
                await readFork(bookId: detail.fork.bookId, forkId: detail.fork.forkId, epoch: epoch, preserving: true)
            } else {
                mergeStatusText = message(for: error)
                if (error as? GatewayClientError)?.status == 401 { report(error) }
            }
        }
    }

    func resetArchive() {
        archiveEpoch += 1
        archiveSheetOpen = false
        archiveLoading = false
        isCommittingArchive = false
        archiveProposal = nil
        archiveError = ""
    }

    public func closeArchiveSheet() {
        if !isCommittingArchive {
            resetArchive()
        }
    }

    public func proposeArchive() async {
        guard let view, canCompose, !isCommittingArchive else { return }
        resetArchive()
        archiveSheetOpen = true
        archiveLoading = true
        let request = archiveEpoch, epoch = viewEpoch
        defer {
            if request == archiveEpoch { archiveLoading = false }
        }
        do {
            let proposal = try await client.proposeArchive(project: view.project.id, sessionId: view.activeSessionId,
                                                          model: activeModel)
            guard request == archiveEpoch, isCurrent(epoch) else { return }
            archiveProposal = proposal
        } catch {
            guard request == archiveEpoch, isCurrent(epoch) else { return }
            archiveError = message(for: error)
            if (error as? GatewayClientError)?.status == 401 { report(error) }
        }
    }

    public var canCommitArchive: Bool {
        guard !isCommittingArchive, let proposal = archiveProposal, let view else { return false }
        return proposal.projectId == view.project.id && proposal.sessionId == view.activeSessionId
    }

    public func commitArchive() async {
        guard canCommitArchive, let proposal = archiveProposal else { return }
        let request = archiveEpoch, epoch = viewEpoch
        isCommittingArchive = true
        archiveError = ""
        defer {
            if request == archiveEpoch { isCommittingArchive = false }
        }
        do {
            // The gateway validates the opId and baseRev inside this exact envelope.
            let result = try await client.commitArchive(
                project: proposal.projectId, sessionId: proposal.sessionId,
                coveredTurns: proposal.coveredTurns, rawEnvelope: proposal.rawEnvelope
            )
            guard request == archiveEpoch, isCurrent(epoch) else { return }
            resetArchive()
            statusHint = "存档已写入 v\(result.receipt.newVersion)"
            await refreshView()
        } catch {
            guard request == archiveEpoch, isCurrent(epoch) else { return }
            archiveError = message(for: error)
            if isExternalConflict(error) {
                archiveProposal = nil
                await refreshView()
                guard request == archiveEpoch, isCurrent(epoch) else { return }
                isCommittingArchive = false
                if canCompose {
                    await proposeArchive()
                    if isCurrent(epoch), archiveProposal != nil {
                        archiveError = "档案已有外部改动，请核对新的预演后提交"
                    }
                } else {
                    archiveError = "档案基线已变更，且当前章节正在续写或只读，请待生成结束后重新预演"
                }
            } else if (error as? GatewayClientError)?.status == 401 { report(error) }
        }
    }

    private func isExternalConflict(_ error: Error) -> Bool {
        guard let error = error as? GatewayClientError else { return false }
        return error.status == 409 && error.errorCode == "EXTERNAL_CONFLICT"
    }
}
