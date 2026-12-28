import Foundation
import ZhijianCore

struct NovelDeletion {
    let projectId: String
    let chapter: Int
    let successHint: String
    var refresh: Task<Void, Never>?
}

extension TheaterStore {
    /// The event can precede the HTTP response, or be the only confirmation received.
    @discardableResult
    func confirmNovelDeletion(_ projectId: String) -> Task<Void, Never> {
        let pending = deletingNovelId == projectId ? pendingDeletion : nil
        if let refresh = pending?.refresh { return refresh }
        let hint = pending?.chapter == viewEpoch ? pending?.successHint : nil
        removeDeletedNovel(projectId)
        let connection = connectionGeneration, chapter = viewEpoch
        let refresh = Task { [weak self] in
            guard let self, self.connectionGeneration == connection else { return }
            await self.refreshShelf(successHint: self.isCurrent(chapter) ? hint : nil)
            guard self.connectionGeneration == connection else { return }
            await self.refreshForks()
        }
        if pending != nil { pendingDeletion?.refresh = refresh }
        return refresh
    }

    @discardableResult
    public func deleteNovel(_ novel: NovelSummary) async -> Bool {
        guard deletingNovelId == nil, !novel.id.isEmpty else { return false }
        let displayTitle = novel.title.isEmpty ? novel.name : novel.title
        if novel.isGenerating || (view?.project.id == novel.id && (isStreaming || view?.isGenerating == true)) {
            errorBanner = "该书正在生成中，请先停止生成后再删除"
            return false
        }
        if mergeBusy, selectedForkDetail?.fork.legacyProjectId == novel.id {
            errorBanner = "该书正在处理分叉，请待处理结束后再删除"
            return false
        }
        let connection = connectionGeneration
        pendingDeletion = NovelDeletion(projectId: novel.id, chapter: viewEpoch,
                                        successHint: "已将《\(displayTitle)》移至废纸篓")
        errorBanner = ""
        defer {
            if connection == connectionGeneration, deletingNovelId == novel.id {
                pendingDeletion = nil
            }
        }
        do {
            let receipt = try await client.deleteNovel(project: novel.id, expectedName: novel.name)
            guard connection == connectionGeneration else { return false }
            guard receipt.ok, receipt.projectId == novel.id else {
                throw GatewayClientError(message: "删除回执与书目不符，请刷新书架核对")
            }
        } catch {
            guard connection == connectionGeneration else { return false }
            if pendingDeletion?.refresh == nil || (error as? GatewayClientError)?.status == 401 {
                report(error)
                return false
            }
        }
        await confirmNovelDeletion(novel.id).value
        return true
    }
}
