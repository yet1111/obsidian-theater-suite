import Foundation
import Observation
import ZhijianCore

public enum ConnectionState: String, Sendable { case connecting, connected, authError, offline }

@MainActor @Observable public final class TheaterStore {
    let client: GatewayClient
    private let defaults: UserDefaults
    public internal(set) var connectionState: ConnectionState = .offline
    public internal(set) var gatewayId = ""
    public internal(set) var lanIp = ""
    public internal(set) var httpPort = 8788
    public internal(set) var httpsPort = 8789
    public internal(set) var sseStatusText = ""
    public internal(set) var quota: QuotaResponse?
    public var errorBanner = ""
    public internal(set) var statusHint = ""

    public var atmosphere: AtmosphereId { didSet { defaults.set(atmosphere.rawValue, forKey: "atmosphere") } }
    public var backdropDim: BackdropDimLevel { didSet { defaults.set(backdropDim.rawValue, forKey: "backdropDim") } }
    public var fontSize: ReaderFontSize { didSet { defaults.set(fontSize.rawValue, forKey: "fontSize") } }
    public var readerLayoutMode: ReaderLayoutMode {
        didSet { defaults.set(readerLayoutMode.rawValue, forKey: "readerLayoutMode") }
    }
    public var showLeftSidebar: Bool { didSet { defaults.set(showLeftSidebar, forKey: "layout.v2.showLeftSidebar") } }
    public var showRightInspector: Bool { didSet { defaults.set(showRightInspector, forKey: "layout.v2.showRightInspector") } }
    public var wideFocusMode: Bool { didSet { defaults.set(wideFocusMode, forKey: "wideFocusMode") } }

    public internal(set) var novels: [NovelSummary] = []
    var pendingDeletion: NovelDeletion?
    public var deletingNovelId: String? { pendingDeletion?.projectId }
    public internal(set) var modelGroups: [ModelGroup] = []
    public internal(set) var officialModels: [ModelOption] = []
    public internal(set) var relays: [RelayProfile] = []
    public internal(set) var isRefreshingModels = false
    public internal(set) var testingRelayId: String?
    public internal(set) var modelRefreshStatus = ""
    @ObservationIgnored var modelCatalogRevision = 0
    public internal(set) var view: TheaterView?
    public var chapterFilter: ChapterFilter = .all
    public internal(set) var activeModel = ""
    public internal(set) var turnCacheMetrics: [String: TurnCacheMetrics] = [:]
    public internal(set) var sessionCacheSummary: SessionCacheSummary?
    public var isStreaming: Bool { streamState != nil }
    public internal(set) var streamState: StreamState?
    public internal(set) var draftResetRevision = 0
    var machine = TheaterStateMachine()

    public internal(set) var relationOverview: [RelationField] = []
    public internal(set) var relationFacts: [String] = []
    public internal(set) var castActors: [CastActor] = []
    public internal(set) var loreEntryTitle = ""
    public internal(set) var loreEntryContent = ""
    public internal(set) var galleryItems: [GalleryImage] = []
    public var selectedLightboxItem: GalleryImage?
    public internal(set) var isGeneratingScene = false
    public var sceneStyle = "cinematic"
    public var sceneFraming = "duo"
    public var sceneAspect = "landscape"

    public internal(set) var directorDrawerOpen = false
    public internal(set) var directorLoading = false
    public internal(set) var suggestions: [SuggestItem] = []
    public internal(set) var rehearseResult: RehearseResponse?
    public internal(set) var archiveSheetOpen = false
    public internal(set) var archiveLoading = false
    public internal(set) var archiveProposal: ArchiveProposal?
    public internal(set) var archiveError = ""
    public internal(set) var isCommittingArchive = false

    public internal(set) var mergeDeskOpen = false
    public internal(set) var pendingForksCount = 0
    public internal(set) var includeResolvedForks = false
    public internal(set) var forks: [ForkSummary] = []
    public internal(set) var selectedForkDetail: ForkDetailResponse?
    public var mergeSelectedFile = "record.md"
    public var mergeViewMode: MergeViewMode = .diff
    public internal(set) var mergeEdits: [String: String] = [:]
    public internal(set) var mergeBusy = false
    public internal(set) var mergeStatusText = ""
    public internal(set) var pendingResolveOpId: String?
    @ObservationIgnored var pendingResolveIntent: ResolveIntent?

    @ObservationIgnored private(set) var viewEpoch = 0
    @ObservationIgnored private(set) var shelfEpoch = 0
    @ObservationIgnored var inspectorEpoch = 0
    @ObservationIgnored var mergeDetailEpoch = 0
    @ObservationIgnored var loadingForkProjectId: String?
    @ObservationIgnored var forkListEpoch = 0
    @ObservationIgnored var removedDuringForkList: Set<String>?
    public internal(set) var connectionGeneration = 0
    @ObservationIgnored var streamEpoch = 0
    @ObservationIgnored var directorEpoch = 0
    @ObservationIgnored var archiveEpoch = 0
    @ObservationIgnored var loreEpoch = 0
    @ObservationIgnored private var viewRequest = 0
    @ObservationIgnored private var quotaRequest = 0
    @ObservationIgnored private var selection: ChapterKey?
    @ObservationIgnored var lastAnnounced: AnnouncedTurn?
    @ObservationIgnored var streamTask: Task<Void, Never>?
    @ObservationIgnored var submittedInput: SubmittedTurnInput?
    @ObservationIgnored var eventsTask: Task<Void, Never>?
    @ObservationIgnored var inspectorTask: Task<Void, Never>?
    @ObservationIgnored var imageRequests: [String: Task<Data, Error>] = [:]
    let imageCache = GatewayImageCache()

    public init(client: GatewayClient = GatewayClient(), defaults: UserDefaults = .standard) {
        self.client = client
        self.defaults = defaults
        atmosphere = AtmosphereId(rawValue: defaults.string(forKey: "atmosphere") ?? "") ?? .amberHearth
        backdropDim = BackdropDimLevel(rawValue: defaults.string(forKey: "backdropDim") ?? "") ?? .mid
        fontSize = ReaderFontSize(rawValue: defaults.string(forKey: "fontSize") ?? "") ?? .md
        readerLayoutMode = ReaderLayoutMode(rawValue: defaults.string(forKey: "readerLayoutMode") ?? "") ?? .crystalBubble
        showLeftSidebar = defaults.bool(forKey: "layout.v2.showLeftSidebar")
        showRightInspector = defaults.bool(forKey: "layout.v2.showRightInspector")
        wideFocusMode = defaults.bool(forKey: "wideFocusMode")
    }

    public var chapterKey: ChapterKey? {
        view.map { ChapterKey(projectId: $0.project.id, source: $0.activeSource, sessionId: $0.activeSessionId) }
    }

    public var visibleChapters: [SessionSummary] {
        TheaterStateMachine.visibleChapters(sessions: view?.sessions ?? [], filter: chapterFilter)
    }

    public func connect(manualKey: String? = nil) async {
        let rememberedChapter = selection
        resetConnection()
        selection = rememberedChapter
        let connection = connectionGeneration
        connectionState = .connecting
        do {
            if let manualKey {
                try await client.setAccessKey(manualKey)
            } else {
                await client.clearAccessKeyOverride()
            }
            guard connection == connectionGeneration else { return }
            let ping = try await client.ping()
            guard connection == connectionGeneration else { return }
            gatewayId = ping.gatewayId
            updateNetwork(ip: ping.lanIp, http: ping.httpPort, https: ping.httpsPort)
            await refreshShelf()
            guard connection == connectionGeneration, connectionState == .connected else { return }
            startEvents()
            async let forkLoad: Void = refreshForks()
            async let quotaLoad: Void = refreshQuota()
            _ = await (forkLoad, quotaLoad)
        } catch {
            guard connection == connectionGeneration else { return }
            connectionState = .offline
            report(error)
        }
    }

    public func disconnect() {
        resetConnection()
        machine = TheaterStateMachine()
    }

    private func resetConnection() {
        connectionGeneration += 1
        shelfEpoch += 1
        quotaRequest += 1
        clearChapter()
        eventsTask?.cancel()
        eventsTask = nil
        for request in imageRequests.values { request.cancel() }
        imageRequests.removeAll()
        imageCache.clear()
        resetMergeDesk()
        pendingForksCount = 0
        forks = []
        novels = []
        pendingDeletion?.refresh?.cancel()
        pendingDeletion = nil
        modelGroups = []
        officialModels = []
        relays = []
        isRefreshingModels = false
        testingRelayId = nil
        modelRefreshStatus = ""
        quota = nil
        gatewayId = ""
        resetNetwork()
        sseStatusText = ""
        errorBanner = ""
        statusHint = ""
        connectionState = .offline
    }

    public func refreshShelf(refreshModels: Bool = false, successHint: String? = nil) async {
        shelfEpoch += 1
        let request = shelfEpoch, chapter = viewEpoch, catalog = modelCatalogRevision
        do {
            let shelf = try await client.fetchBootstrap(refreshModels: refreshModels)
            guard request == shelfEpoch else { return }
            novels = shelf.novels
            if catalog == modelCatalogRevision {
                officialModels = shelf.models
                relays = shelf.relays
                rebuildModelGroups()
            }
            updateNetwork(ip: shelf.lanIp, http: shelf.httpPort, https: shelf.httpsPort)
            if !shelf.gatewayId.isEmpty { gatewayId = shelf.gatewayId }
            connectionState = .connected
            guard isCurrent(chapter) else { return }
            if let selection, novels.contains(where: { $0.id == selection.projectId }) {
                await refreshView()
                guard isCurrent(chapter) else { return }
            } else if let first = novels.first {
                await navigate(project: first.id)
                guard view?.project.id == first.id else { return }
            } else {
                clearChapter()
                statusHint = "书架暂无项目"
            }
            if request == shelfEpoch, let successHint, errorBanner.isEmpty { statusHint = successHint }
        } catch {
            guard request == shelfEpoch, isCurrent(chapter) else { return }
            if connectionState == .connecting {
                connectionState = .offline
                resetNetwork()
            }
            report(error)
        }
    }

    private func resetNetwork() {
        lanIp = ""
        httpPort = 8788
        httpsPort = 8789
    }

    private func updateNetwork(ip: String, http: Int, https: Int) {
        if !ip.isEmpty { lanIp = ip }
        if (1...65535).contains(http) { httpPort = http }
        if (1...65535).contains(https) { httpsPort = https }
    }

    public func refreshQuota(force: Bool = false) async {
        let connection = connectionGeneration
        do { _ = try await updateQuota(force: force, connection: connection) }
        catch { if connection == connectionGeneration { report(error) } }
    }

    func updateQuota(force: Bool, connection: Int) async throws -> Bool {
        guard connection == connectionGeneration else { return false }
        quotaRequest += 1
        let request = quotaRequest
        do {
            let result = try await client.fetchQuota(force: force)
            guard request == quotaRequest else { return false }
            quota = result
            return true
        } catch {
            guard request == quotaRequest else { return false }
            throw error
        }
    }

    func clearChapter() {
        viewEpoch += 1
        viewRequest += 1
        view = nil
        turnCacheMetrics = [:]
        sessionCacheSummary = nil
        selection = nil
        activeModel = ""
        errorBanner = ""
        disconnectTurn()
        clearDirector()
        resetArchive()
        clearInspector()
    }

    func removeDeletedNovel(_ projectId: String) {
        guard !projectId.isEmpty else { return }
        // Reject earlier bootstrap responses even if this book wasn't selected.
        shelfEpoch += 1
        if selection?.projectId == projectId || chapterKey?.projectId == projectId { clearChapter() }
        machine.removeDrafts(forProject: projectId)
        purgeForksForDeletedProject(projectId)
        novels.removeAll { $0.id == projectId }
    }

    public func navigate(project: String, sessionId: String = "", source: String = "") async {
        let key = ChapterKey(projectId: project, source: source, sessionId: sessionId)
        if key != selection {
            clearChapter()
            selection = key
            statusHint = "正在读取章节…"
        }
        await refreshView()
    }

    @discardableResult
    public func refreshView(skippingTask: String = "") async -> TheaterView? {
        guard let selected = selection else { return nil }
        viewRequest += 1
        let request = viewRequest, epoch = viewEpoch
        do {
            let next = try await client.fetchTheater(project: selected.projectId, sessionId: selected.sessionId,
                                                    source: selected.source, limit: 120)
            guard isCurrent(epoch), request == viewRequest else { return nil }
            let firstRead = view == nil
            let canonical = ChapterKey(projectId: next.project.id, source: next.activeSource, sessionId: next.activeSessionId)
            if let existing = chapterKey, existing != canonical { clearChapter() }
            installView(next)
            if firstRead { statusHint = next.canSend ? "Cmd+Enter 发送" : "旧桌面章节 · 只读" }
            updateInspector(for: next)
            let announced = lastAnnounced.flatMap { $0.project == canonical.projectId && $0.session == canonical.sessionId ? $0.task : nil }
            let task = announced ?? (next.isGenerating ? next.activeTaskId : "")
            if !task.isEmpty, task != skippingTask { followRemote(task) }
            return next
        } catch {
            if isCurrent(epoch), request == viewRequest { report(error) }
            return nil
        }
    }

    func installView(_ next: TheaterView) {
        let metrics = computeTurnCacheMetrics(messages: next.messages)
        turnCacheMetrics = metrics
        sessionCacheSummary = summarizeSessionCache(health: next.health, messages: next.messages, turnMetrics: metrics)
        view = next
        selection = chapterKey
        activeModel = next.activeModel
    }

    public func createChapter(title: String = "") async {
        guard let view else { return }
        let epoch = viewEpoch
        do {
            let result = try await client.createSession(project: view.project.id, title: title, model: activeModel)
            guard isCurrent(epoch), !result.session.id.isEmpty else { return }
            await navigate(project: view.project.id, sessionId: result.session.id, source: "app")
        } catch { if isCurrent(epoch) { report(error) } }
    }

    public func changeModel(_ model: String) async {
        guard canCompose, let view else { return }
        let epoch = viewEpoch
        do {
            try await client.updateSession(sessionId: view.activeSessionId, source: view.activeSource,
                                           title: nil, archived: nil, model: model)
            if isCurrent(epoch) { await refreshView() }
        } catch { if isCurrent(epoch) { report(error) } }
    }

    func isCurrent(_ epoch: Int) -> Bool { epoch == viewEpoch }

    func message(for error: Error) -> String {
        if let error = error as? GatewayClientError { return error.message }
        if let error = error as? MergeValidationError, let text = error.errorDescription { return text }
        if error is URLError { return "无法连接本机网关" }
        return "网关请求失败"
    }

    func report(_ error: Error) {
        if (error as? GatewayClientError)?.status == 401 {
            let restored = preserveInputBeforeAuthReset()
            resetConnection()
            connectionState = .authError
            errorBanner = message(for: error) + (restored ? "（输入已保留为草稿，重连后请核对章节）" : "")
            return
        }
        errorBanner = message(for: error)
    }
}
