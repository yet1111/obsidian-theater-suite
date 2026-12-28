import Foundation
import ZhijianCore

public struct RelationField: Identifiable, Sendable {
    public let label: String
    public let value: String
    public var id: String { label }
}

public struct CastActor: Identifiable, Sendable {
    public let id: String
    public let name: String
    public let fields: [String: JSONValue]
}

public struct GalleryImage: Identifiable, Sendable {
    public let file: String
    public let label: String
    public let fullUrl: String
    public let thumbUrl: String
    public var id: String { file }
}

extension TheaterStore {
    func clearInspector() {
        inspectorEpoch += 1
        inspectorTask?.cancel()
        closeLoreEntry()
        relationOverview = []
        relationFacts = []
        castActors = []
        galleryItems = []
        selectedLightboxItem = nil
        isGeneratingScene = false
        sceneStyle = "cinematic"
        sceneFraming = "duo"
        sceneAspect = "landscape"
    }

    func updateInspector(for next: TheaterView) {
        inspectorEpoch += 1
        let request = inspectorEpoch, epoch = viewEpoch
        inspectorTask?.cancel()
        galleryItems = Self.gallery(for: next)
        if let selectedLightboxItem {
            self.selectedLightboxItem = galleryItems.first { $0.file == selectedLightboxItem.file }
        }
        applyRelations(for: next, files: [:])
        if !next.prefs.sceneStyle.isEmpty { sceneStyle = next.prefs.sceneStyle }
        if !next.prefs.sceneFraming.isEmpty { sceneFraming = next.prefs.sceneFraming }
        if !next.prefs.sceneAspect.isEmpty { sceneAspect = next.prefs.sceneAspect }
        inspectorTask = Task { [weak self, client] in
            do {
                let files = try await client.fetchSyncBundleArchiveFiles(project: next.project.id)
                guard let self, self.isCurrent(epoch), request == self.inspectorEpoch else { return }
                self.applyRelations(for: next, files: files)
            } catch {
                guard let self, self.isCurrent(epoch), request == self.inspectorEpoch else { return }
                self.report(error)
            }
        }
    }

    private func applyRelations(for view: TheaterView, files: [String: String]) {
        func object(_ file: String) -> [String: JSONValue] {
            guard let raw = files[file] else { return [:] }
            return (try? JSONDecoder().decode([String: JSONValue].self, from: Data(raw.utf8))) ?? [:]
        }
        let state = object("state.json")
        let project = view.project
        let moment = view.moment
        let stage = [state["stage_label"]?.displayString, project.stageLabel, state["stage"]?.displayString,
                     project.stage?.displayString].compactMap { $0 }.first { !$0.isEmpty }
        let values: [(String, String?)] = [
            ("阶段", stage), ("故事日期", [moment?.storyDate, project.storyDate].compactMap { $0 }.first { !$0.isEmpty }),
            ("当前停点", moment?.stopPoint), ("关系", moment?.relationSummary),
            ("冷静期", state["cooldown_active"]?.boolValue.map { $0 ? "进行中" : "未开启" }),
            ("冷静原因", state["cooldown_reason"]?.stringValue),
            ("冷静期开始", state["cooldown_since_date"]?.stringValue),
            ("重置日期", state["cooldown_reset_date"]?.stringValue)
        ]
        relationOverview = values.compactMap { label, value in
            guard let value, !value.isEmpty else { return nil }
            return RelationField(label: label, value: value)
        }
        relationFacts = (moment?.arrangements ?? []).map(\.displayString) +
            (state["unlocked_facts"]?.arrayValue ?? moment?.unlockedFacts ?? []).map(\.displayString)
        let actors = object("cast_memory.json")["actors"]?.objectValue ?? [:]
        castActors = actors.keys.sorted().map { key in
            let fields = actors[key]?.objectValue ?? [:]
            return CastActor(id: key, name: fields["name"]?.stringValue ?? fields["display_name"]?.stringValue ?? key,
                             fields: fields)
        }
    }

    private static func gallery(for view: TheaterView) -> [GalleryImage] {
        var files: [String] = [], items: [String: GalleryImage] = [:]
        func add(_ file: String, _ label: String, _ full: String, _ thumb: String) {
            guard !file.isEmpty, !full.isEmpty else { return }
            if items[file] == nil { files.append(file) }
            items[file] = GalleryImage(file: file, label: label.isEmpty ? file : label, fullUrl: full,
                                       thumbUrl: thumb.isEmpty ? full : thumb)
        }
        for (file, name) in [(view.heroineAvatarFile, view.heroineName), (view.playerAvatarFile, view.playerName)] {
            var path = URLComponents()
            path.path = "/__app_api/image"
            path.queryItems = [
                URLQueryItem(name: "project", value: view.project.id),
                URLQueryItem(name: "file", value: file)
            ]
            path.percentEncodedQuery = path.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            if let full = path.string { add(file, name, full, full + "&thumb=1") }
        }
        for item in view.gallery {
            add(item.filename, item.label, item.fullUrl, item.thumbUrl)
        }
        for scene in view.scenes {
            let label = scene.title.isEmpty ? scene.caption : scene.title
            let file = scene.filename.isEmpty ? "scene:" + scene.id : scene.filename
            add(file, label, scene.fullUrl, scene.thumbUrl)
        }
        return files.compactMap { items[$0] }
    }

    public func openLoreEntry(_ card: LoreCard) async {
        guard let view else { return }
        loreEpoch += 1
        let request = loreEpoch, epoch = viewEpoch
        loreEntryTitle = card.title
        loreEntryContent = "正在读取…"
        do {
            let entry = try await client.fetchLoreEntry(project: view.project.id, entry: card.id.isEmpty ? card.file : card.id)
            guard isCurrent(epoch), request == loreEpoch else { return }
            loreEntryContent = entry.content
        } catch {
            guard isCurrent(epoch), request == loreEpoch else { return }
            loreEntryContent = message(for: error)
            report(error)
        }
    }

    public func closeLoreEntry() {
        loreEpoch += 1
        loreEntryContent = ""
        loreEntryTitle = ""
    }

    public func setBackground(_ item: GalleryImage?, enabled: Bool) async {
        guard let view else { return }
        let epoch = viewEpoch
        do {
            try await client.savePrefs(
                project: view.project.id,
                bgEnabled: enabled,
                bgImage: item?.file ?? view.bgImageFile
            )
            guard isCurrent(epoch) else { return }
            selectedLightboxItem = nil
            if enabled && backdropDim == .off { backdropDim = .mid }
            await refreshView()
        } catch {
            if isCurrent(epoch) { report(error) }
        }
    }

    public func generateScene() async {
        guard let view, !isGeneratingScene else { return }
        let epoch = viewEpoch
        isGeneratingScene = true
        defer { if isCurrent(epoch) { isGeneratingScene = false } }
        do {
            try await client.generateScene(
                project: view.project.id, sessionId: view.activeSessionId,
                style: sceneStyle, framing: sceneFraming, aspect: sceneAspect
            )
            if isCurrent(epoch) { await refreshView() }
        } catch {
            if isCurrent(epoch) { report(error) }
        }
    }

    public func loadImageData(urlPath: String) async -> Data? {
        guard !urlPath.isEmpty else { return nil }
        let generation = connectionGeneration
        let task: Task<Data, Error>
        let created = imageRequests[urlPath] == nil
        if let existing = imageRequests[urlPath] {
            task = existing
        } else {
            task = Task { try await client.fetchImageData(path: urlPath) }
            imageRequests[urlPath] = task
        }
        defer {
            if created, imageRequests[urlPath] == task {
                imageRequests[urlPath] = nil
            }
        }
        let data = try? await task.value
        return generation == connectionGeneration ? data : nil
    }

    func clearDirector() {
        directorEpoch += 1
        directorDrawerOpen = false
        directorLoading = false
        suggestions = []
        rehearseResult = nil
    }

    public func closeDirector() {
        clearDirector()
    }

    public func chooseSuggestion(_ item: SuggestItem) {
        currentDraftText = item.text
        draftResetRevision += 1
        closeDirector()
    }

    public func requestSuggestions() async {
        await direct(rehearsal: false)
    }

    public func rehearse() async {
        await direct(rehearsal: true)
    }

    private func direct(rehearsal: Bool) async {
        guard let view, canCompose else { return }
        directorEpoch += 1
        let request = directorEpoch, epoch = viewEpoch
        directorLoading = true
        directorDrawerOpen = true
        suggestions = []
        rehearseResult = nil
        defer { if isCurrent(epoch), directorEpoch == request { directorLoading = false } }
        do {
            if rehearsal {
                let result = try await client.rehearse(project: view.project.id, sessionId: view.activeSessionId,
                                                       model: activeModel, draftAction: currentDraftText)
                guard isCurrent(epoch), directorEpoch == request else { return }
                rehearseResult = result
            } else {
                let result = try await client.suggest(project: view.project.id, sessionId: view.activeSessionId,
                                                      model: activeModel, draftHint: currentDraftText)
                guard isCurrent(epoch), directorEpoch == request else { return }
                suggestions = result.items
            }
        } catch {
            if isCurrent(epoch), directorEpoch == request { report(error) }
        }
    }
}
