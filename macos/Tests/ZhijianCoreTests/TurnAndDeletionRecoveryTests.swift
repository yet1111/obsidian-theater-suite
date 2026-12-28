import AppKit
import Foundation
import Testing
import ZhijianCore
@testable import ZhijianTheaterApp

extension MacosAuditGuardsTests {
    @Test func authRejectionPreservesUnsentTextInOriginalChapter() async throws {
        let (store, host) = try await makeStore()
        await store.navigate(project: "book_a")
        let key = try #require(store.chapterKey)
        store.currentDraftText = "这句话尚未送达"
        await AuditMockGateway.shared.setMode(host, "stream_401")
        await store.send()
        #expect(store.connectionState == .authError)
        #expect(store.view == nil && !store.isStreaming)
        #expect(store.machine.draft(for: key).text == "这句话尚未送达")
        #expect(await AuditMockGateway.shared.bodies(host, "chat/stream").count == 1)
        #expect(await AuditMockGateway.shared.bodies(host, "chat/resume").isEmpty)
    }

    @Test func uncommittedEditRetainsNewTextAndOriginalComposerDraft() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "edit_failure")
        await store.navigate(project: "book_a")
        store.currentDraftText = "改写前的草稿"
        store.editLastUserMessage()
        store.currentDraftText = "新的改写内容"
        await store.send()
        #expect(store.view?.messages.first?.text == "旧输入")
        #expect(store.currentDraftText == "新的改写内容")
        #expect(store.editingUserMsgId == "u1")
        #expect(!store.errorBanner.contains("已保留在章节"))
        store.cancelEditing()
        #expect(store.currentDraftText == "改写前的草稿")
    }

    @Test func editCommittedBeforeConnectionLossDoesNotReopenEditor() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "edit_committed")
        await store.navigate(project: "book_a")
        store.currentDraftText = "下一条"
        store.editLastUserMessage()
        store.currentDraftText = "修改完成"
        await store.send()
        #expect(store.view?.messages.first?.text == "修改完成")
        #expect(store.currentDraftText == "下一条" && store.editingUserMsgId.isEmpty)
        #expect(store.errorBanner.contains("无需重复发送"))
        #expect(await AuditMockGateway.shared.bodies(host, "chat/stream").count == 1)
        #expect(await AuditMockGateway.shared.bodies(host, "chat/resume").count == 1)
    }

    @Test func authLossWhileRefreshingFailedEditPreservesBothDrafts() async throws {
        let (store, host) = try await makeStore()
        await AuditMockGateway.shared.setMode(host, "edit_failure")
        await store.navigate(project: "book_a")
        let key = try #require(store.chapterKey)
        store.currentDraftText = "准备发的下一条"
        store.editLastUserMessage()
        store.currentDraftText = "改写草稿"
        await AuditMockGateway.shared.setMode(host, "refresh_401")
        await store.send()
        let restored = store.machine.draft(for: key)
        #expect(store.connectionState == .authError && store.view == nil)
        #expect(restored == .init(text: "改写草稿", editId: "u1", original: "准备发的下一条"))
    }

    @Test func authLossAfterRollbackRecoveryStillNotesPreservedDraft() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        let key = try #require(store.chapterKey)
        store.currentDraftText = "回滚后遇鉴权失效"
        await gateway.setMode(host, "rollback")
        await gateway.delayNext("chat/stream", host: host)
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await gateway.setMode(host, "refresh_401")
        await gateway.release(host)
        await sending.value
        #expect(store.connectionState == .authError && store.view == nil)
        #expect(store.machine.draft(for: key).text == "回滚后遇鉴权失效")
        #expect(store.errorBanner.contains("保留为草稿"))
    }

    @Test func authLossAfterRollbackDoesNotClaimPreservedIfUserEditedDraft() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        let key = try #require(store.chapterKey)
        store.currentDraftText = "回滚原稿"
        await gateway.setMode(host, "rollback")
        await gateway.delayNext("chat/stream", host: host)
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await gateway.setMode(host, "refresh_401")
        await gateway.delayNext("theater", host: host)
        await gateway.release(host)
        await gateway.waitForArrival(host)
        #expect(store.currentDraftText == "回滚原稿")
        store.currentDraftText = "用户改写后的新内容"
        await gateway.release(host)
        await sending.value
        #expect(store.connectionState == .authError && store.view == nil)
        #expect(store.machine.draft(for: key).text == "用户改写后的新内容")
        #expect(!store.errorBanner.contains("保留为草稿"))
    }

    @Test func authFailureNeverOverwritesTypingWhilePostIsPending() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        let key = try #require(store.chapterKey)
        store.currentDraftText = "先发送"
        await gateway.setMode(host, "stream_401")
        await gateway.delayNext("chat/stream", host: host)
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        store.currentDraftText = "刚打的新内容"
        await gateway.release(host)
        await sending.value
        #expect(store.machine.draft(for: key).text == "刚打的新内容")
        #expect(!store.errorBanner.contains("保留为草稿"))
    }

    @Test func confirmedRollbackBeatsStagedViewWhenFinalRefreshFails() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        await gateway.setMode(host, "rollback")
        await gateway.delayNext("chat/stream", host: host)
        store.currentDraftText = "待撤回"
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await store.refreshView()
        #expect(store.view?.messages.first?.requestId.isEmpty == false)
        await gateway.setMode(host, "refresh_failed")
        await gateway.release(host)
        await sending.value
        #expect(store.currentDraftText == "待撤回")
        #expect(store.errorBanner.contains("回滚"))
        #expect(!store.errorBanner.contains("已保留在章节"))
    }

    @Test func switchingBooksDuringSettlementCannotPublishOldResult() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        await gateway.setMode(host, "rollback")
        await gateway.delayNext("theater", host: host)
        store.currentDraftText = "第一本的输入"
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await store.navigate(project: "book_b")
        store.currentDraftText = "第二本的输入"
        let hint = store.statusHint, revision = store.draftResetRevision
        await gateway.release(host)
        await sending.value
        #expect(store.view?.project.id == "book_b")
        #expect(store.currentDraftText == "第二本的输入")
        #expect(store.errorBanner.isEmpty && store.statusHint == hint)
        #expect(store.draftResetRevision == revision)
    }

    @Test func navigatingAwayWhileCheckingFailedEditKeepsItOnlyInItsOwnBook() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await gateway.setMode(host, "edit_failure")
        await store.navigate(project: "book_a")
        let old = try #require(store.chapterKey)
        store.currentDraftText = "下一条"
        store.editLastUserMessage()
        store.currentDraftText = "尚未提交的改写"
        await gateway.delayNext("theater", host: host)
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await store.navigate(project: "book_b")
        store.currentDraftText = "另一本的草稿"
        await gateway.release(host)
        await sending.value
        #expect(store.errorBanner.isEmpty && store.currentDraftText == "另一本的草稿")
        #expect(store.machine.draft(for: old) == .init(text: "尚未提交的改写", editId: "u1", original: "下一条"))
    }

    @Test func deletionDuringRollbackRefreshCannotResurrectRecoveredInput() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        let old = try #require(store.chapterKey)
        await gateway.setMode(host, "rollback")
        await gateway.delayNext("theater", host: host)
        store.currentDraftText = "随本书清理"
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await gateway.markDeleted("book_a", host: host)
        store.handleEvent(deleteEvent)
        await gateway.release(host)
        await sending.value
        #expect(store.machine.draft(for: old) == ChapterDraft())
        #expect(store.view?.project.id != "book_a")
        #expect(!store.errorBanner.contains("恢复原输入"))
    }

    @Test func earlyStopSendsOnlyTheNewRequestIdentity() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.navigate(project: "book_a")
        await gateway.setMode(host, "no_rollback")
        await gateway.delayNext("chat/stream", host: host)
        store.currentDraftText = "尚未收到任务帧"
        let sending = Task { await store.send() }
        await gateway.waitForArrival(host)
        await store.stopGenerating()
        let request = await gateway.bodies(host, "chat/stream").first?["requestId"]
        let cancellation = await gateway.bodies(host, "chat/cancel").first
        await gateway.release(host)
        await sending.value
        #expect(request != nil && cancellation?["requestId"] == request)
        #expect(cancellation?["sessionId"] == .string("s_book_a"))
        #expect(cancellation?["taskId"] == nil)
    }

    private var deleteEvent: SseFrame {
        SseFrame(event: "novels_updated", id: "", data: #"{"action":"deleted","projectId":"book_a"}"#)
    }

    @Test func deletionEventCleansOnlyThatBookEvenIfHTTPReplyIsLost() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        let book = try #require(store.novels.first)
        let old = try #require(store.chapterKey)
        store.currentDraftText = "待清理"
        await store.refreshForks()
        await gateway.setMode(host, "lost_delete")
        await gateway.delayNext("desktop/novels/delete", host: host)
        let deleting = Task { await store.deleteNovel(book) }
        await gateway.waitForArrival(host)
        await store.navigate(project: "book_c")
        store.currentDraftText = "不受影响"
        await gateway.markDeleted("book_a", host: host)
        store.handleEvent(deleteEvent)
        await gateway.release(host)
        let ok = await deleting.value
        #expect(ok && store.errorBanner.isEmpty)
        #expect(store.machine.draft(for: old) == ChapterDraft())
        #expect(store.view?.project.id == "book_c" && store.currentDraftText == "不受影响")
        #expect(store.forks.isEmpty && store.pendingForksCount == 0)
        #expect(!store.novels.contains { $0.id == book.id })
    }

    @Test func deletionInvalidatesInFlightForkDetail() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        await store.refreshForks()
        let row = try #require(store.forks.first)
        await gateway.delayNext("desktop/forks/detail", host: host)
        let loading = Task { await store.selectFork(row) }
        await gateway.waitForArrival(host)
        _ = await store.deleteNovel(try #require(store.novels.first))
        await gateway.release(host)
        await loading.value
        #expect(store.forks.isEmpty && store.selectedForkDetail == nil)
        #expect(!store.canResolveFork)
    }

    @Test func unrelatedDeletionDuringConflictRetainsEditsAndReloadsBaseline() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        await store.openMergeDesk()
        store.mergeEditorText = "手动内容"
        await gateway.setMode(host, "merge_conflict")
        await gateway.delayNext("desktop/forks", host: host)
        let resolving = Task { await store.resolveFork(.ignore) }
        await gateway.waitForArrival(host)
        await gateway.markDeleted("book_b", host: host)
        store.handleEvent(.init(event: "novels_updated", id: "", data: #"{"action":"deleted","projectId":"book_b"}"#))
        await gateway.release(host)
        await resolving.value
        #expect(store.mergeEditorText == "手动内容")
        #expect(store.selectedForkDetail?.fork.legacyProjectId == "book_a" && !store.mergeBusy)
        #expect(await gateway.bodies(host, "desktop/forks/detail").count == 2)
    }

    @Test func deletionEventAndReceiptShareOneRefreshAndRespectNavigation() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        let book = try #require(store.novels.first)
        await gateway.delayNext("desktop/novels/delete", host: host)
        let deleting = Task { await store.deleteNovel(book) }
        await gateway.waitForArrival(host)
        await store.navigate(project: "book_c")
        let hint = store.statusHint
        await gateway.markDeleted("book_a", host: host)
        store.handleEvent(deleteEvent)
        await gateway.release(host)
        #expect(await deleting.value)
        #expect(store.view?.project.id == "book_c" && store.statusHint == hint)
        #expect(await gateway.bodies(host, "bootstrap").count == 2)
        #expect(await gateway.bodies(host, "desktop/forks").count == 1)
    }

    @Test func confirmedDeleteDuringMergeCannotReviveFailedFork() async throws {
        let (store, host) = try await makeStore()
        let gateway = AuditMockGateway.shared
        await store.refreshShelf()
        await store.openMergeDesk()
        await gateway.delayNext("desktop/forks/resolve", host: host)
        let resolving = Task { await store.resolveFork(.ignore) }
        await gateway.waitForArrival(host)
        #expect(store.mergeBusy)
        await gateway.markDeleted("book_a", host: host)
        store.handleEvent(deleteEvent)
        await gateway.release(host)
        await resolving.value
        #expect(!store.mergeBusy && !store.canResolveFork)
        #expect(store.selectedForkDetail == nil && store.pendingResolveOpId == nil)
        #expect(store.mergeStatusText.isEmpty)
    }

    @Test func mismatchedDeleteReceiptNeverPurgesDraft() async throws {
        let (store, host) = try await makeStore()
        await store.refreshShelf()
        let book = try #require(store.novels.first)
        store.currentDraftText = "应保留"
        await AuditMockGateway.shared.setMode(host, "wrong_project")
        let deleted = await store.deleteNovel(book)
        #expect(!deleted && !store.errorBanner.isEmpty)
        #expect(store.currentDraftText == "应保留")
    }

    @Test func cacheClearWhileLoadingRejectsLateImage() async throws {
        let key = UUID().uuidString
        let image = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2,
                                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let data = try #require(image.representation(using: .png, properties: [:]))
        let (store, _) = try await makeStore()
        let (other, _) = try await makeStore()
        let result = await store.imageCache.loadImage(key: key, urlPath: "fixture", tier: .avatar) { _ in
            store.disconnect()
            return data
        }
        #expect(result == nil)
        #expect(store.imageCache.images.object(forKey: key as NSString) == nil)
        let unaffected = await other.imageCache.loadImage(key: key, urlPath: "fixture", tier: .avatar) { _ in
            store.disconnect()
            return data
        }
        #expect(unaffected != nil)
    }

    @Test func cacheClearDuringDecodeRejectsLateImageWithoutEvictingReplacementTask() async throws {
        final class DecodeGate: @unchecked Sendable {
            private let lock = NSLock()
            private var heldFirst = false
            private let releaseSem = DispatchSemaphore(value: 0)
            let entered: AsyncStream<Void>
            private let enteredCont: AsyncStream<Void>.Continuation

            init() {
                let pair = AsyncStream<Void>.makeStream()
                entered = pair.stream
                enteredCont = pair.continuation
            }

            func pauseFirstThenDecode(_ data: Data) -> CGImage? {
                let shouldPause = lock.withLock { () -> Bool in
                    if heldFirst { return false }
                    heldFirst = true
                    return true
                }
                if shouldPause {
                    enteredCont.yield()
                    releaseSem.wait()
                }
                guard let rep = NSBitmapImageRep(data: data) else { return nil }
                return rep.cgImage
            }

            func release() { releaseSem.signal() }
        }

        let key = UUID().uuidString
        let image = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 2, pixelsHigh: 2,
                                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let data = try #require(image.representation(using: .png, properties: [:]))
        let gate = DecodeGate()
        let cache = GatewayImageCache { bytes, _ in gate.pauseFirstThenDecode(bytes) }
        let secondEntered = AsyncStream<Void>.makeStream()
        let releaseSecond = AsyncStream<Void>.makeStream()
        var loaderCalls = 0
        let loader: @MainActor (String) async -> Data? = { _ in
            loaderCalls += 1
            if loaderCalls == 2 {
                secondEntered.continuation.yield()
                var iterator = releaseSecond.stream.makeAsyncIterator()
                _ = await iterator.next()
            }
            return data
        }

        let firstLoad = Task { await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader) }
        var decodeIter = gate.entered.makeAsyncIterator()
        _ = await decodeIter.next()
        #expect(loaderCalls == 1)

        cache.clear()
        let secondLoad = Task { await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader) }
        var secondIter = secondEntered.stream.makeAsyncIterator()
        _ = await secondIter.next()
        #expect(loaderCalls == 2)

        gate.release()
        let stale = await firstLoad.value
        #expect(stale == nil)
        #expect(cache.images.object(forKey: key as NSString) == nil)

        let thirdLoad = Task { await cache.loadImage(key: key, urlPath: "fixture", tier: .avatar, loader: loader) }
        await Task.yield()
        releaseSecond.continuation.yield()
        let fresh = try #require(await secondLoad.value)
        let shared = try #require(await thirdLoad.value)
        #expect(fresh === shared)
        #expect(loaderCalls == 2)
        #expect(cache.images.object(forKey: key as NSString) === fresh)
    }
}
