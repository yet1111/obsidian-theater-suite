package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.persona.EffectivePlayerIdentity
import com.ye.zhijiantheater.data.RepoResult
import com.ye.zhijiantheater.data.RepoSource
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.relay.SceneMetaCodec
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object VaultReadModelMapper {
    internal fun sceneFromAsset(asset: VaultAssetEntity): SceneItem {
        val meta = SceneMetaCodec.decode(asset.group)
        return SceneItem(
            id = asset.sceneId,
            msgId = asset.msgId,
            style = meta.style,
            framing = meta.framing,
            aspect = meta.aspect,
            caption = asset.caption,
            thumbUrl = asset.downloadPath,
            fullUrl = asset.downloadPath,
            createdAt = meta.createdAt,
            sessionId = meta.sessionId,
            customNote = meta.customNote,
            subjects = meta.cast?.subjects,
            castMode = meta.cast?.mode ?: SceneCastMode.AUTO,
        )
    }

    fun pickFresherOfflineTheater(
        cached: TheaterResponse?, vault: TheaterResponse?, requestedLimit: Int,
    ): RepoResult<TheaterResponse>? {
        if (vault == null) return cached?.let { RepoResult(stripMountReceipts(it), RepoSource.ResponseCache) }
        if (cached != null) {
            fun cachedResult(): RepoResult<TheaterResponse> {
                val same = cached.playerName == vault.playerName && cached.playerAvatarUrl == vault.playerAvatarUrl &&
                    cached.playerAvatarFile == vault.playerAvatarFile
                val active = if (same) cached else cached.copy(playerName = vault.playerName, playerAvatarUrl = vault.playerAvatarUrl,
                    playerAvatarFile = vault.playerAvatarFile)
                val protected = if (active.project.id.isNotBlank() && active.project.id == vault.project.id &&
                    active.activeSource.isNotBlank() && active.activeSource == vault.activeSource &&
                    active.activeSessionId.isNotBlank() && active.activeSessionId == vault.activeSessionId &&
                    RecapGuardLogic.isFreshStartVersion(vault.recapVersion)
                ) active.copy(recapVersion = vault.recapVersion) else active
                return RepoResult(stripMountReceipts(protected), RepoSource.ResponseCache)
            }
            val cacheTime = cached.messages.maxOfOrNull { it.tsMs } ?: 0L
            val vaultTime = vault.messages.maxOfOrNull { it.tsMs } ?: 0L
            if (cached.activeSessionId == vault.activeSessionId) {
                if (cacheTime > vaultTime || (cacheTime == vaultTime &&
                        cached.totalMessages > vault.totalMessages && requestedLimit <= cached.messages.size)) {
                    return cachedResult()
                }
            } else if (cacheTime > vaultTime) {
                return cachedResult()
            }
        }
        return RepoResult(vault, RepoSource.Vault)
    }

    private fun stripMountReceipts(theater: TheaterResponse): TheaterResponse {
        if (theater.messages.none { it.mountReceipt != null }) return theater
        return theater.copy(messages = theater.messages.map { it.copy(mountReceipt = null) })
    }

    fun parseImageQuery(urlOrPath: String): Pair<String, String>? {
        if (urlOrPath.any { it.isISOControl() } || ".." in urlOrPath || '\\' in urlOrPath) return null
        val address = if (urlOrPath.startsWith("/__app_api/image?")) "http://localhost$urlOrPath" else urlOrPath
        val url = address.toHttpUrlOrNull() ?: return null
        if (url.encodedPath != "/__app_api/image") return null
        fun parameter(name: String) = url.queryParameterValues(name).singleOrNull()?.takeIf {
            it.isNotBlank() && ".." !in it && it.none(Char::isISOControl)
        }
        return (parameter("project") ?: return null) to (parameter("file") ?: return null)
    }

    fun toOfflineBootstrap(
        novels: List<VaultNovelEntity>, sessionsByBook: Map<String, List<VaultSessionEntity>>,
        assetsByBook: Map<String, List<VaultAssetEntity>>, maskedRelays: List<RelayProfile>, gatewayId: String,
    ) = BootstrapResponse(ok = true, gatewayId = gatewayId, relays = maskedRelays,
        novels = novels.sortedByDescending { it.lastUpdatedMs }.map { n ->
            val assets = assetsByBook[n.bookId].orEmpty().associateBy { it.assetKey }
            val sessions = sessionsByBook[n.bookId].orEmpty()
            NovelSummary(id = n.projectId, name = n.name, title = n.title, heroineName = n.heroineName,
                playerName = n.playerName, stage = n.stage, stageLabel = n.stageLabel, storyDate = n.storyDate,
                version = n.version, stopPoint = n.stopPoint, suggestedChapterTitle = n.suggestedChapterTitle,
                heroineAvatarUrl = assets[n.heroineAvatarAssetKey]?.downloadPath.orEmpty(),
                coverBgUrl = assets[n.coverBgAssetKey]?.downloadPath.orEmpty(),
                appSessionCount = sessions.count { it.source == "app" }, desktopSessionCount = sessions.count { it.source == "desktop" },
                lastUpdatedMs = n.lastUpdatedMs)
        })

    private val VaultNovelEntity.projectId get() = legacyProjectId.ifBlank { bookId }

    private inline fun <reified T> Json.decode(raw: String?, fallback: T): T = try {
        raw?.let { decodeFromString<T>(it) } ?: fallback
    } catch (invalid: IllegalArgumentException) {
        fallback
    }

    internal fun activeSession(ordered: List<VaultSessionEntity>, requestedSessionId: String?, requestedSource: String?): VaultSessionEntity? {
        val candidates = ordered.filter { requestedSource.isNullOrBlank() || it.source == requestedSource }
        return if (requestedSessionId.isNullOrBlank()) candidates.firstOrNull { !it.archived } ?: candidates.firstOrNull()
            else candidates.find { it.sessionId == requestedSessionId }
    }

    suspend fun toOfflineTheater(
        novel: VaultNovelEntity, loreEntries: List<VaultLoreEntryEntity>, sessions: List<VaultSessionEntity>,
        requestedSessionId: String?, requestedSource: String?, messagesLoader: suspend (String) -> List<VaultMessageEntity>,
        assets: List<VaultAssetEntity>, json: Json, limit: Int, standaloneMode: Boolean = false,
        loreLastHitTurns: Map<String, Int> = emptyMap(),
        effectiveIdentity: EffectivePlayerIdentity? = null,
        mountReceiptLoader: suspend (List<String>) -> Map<String, MountReceipt> = { emptyMap() },
    ): TheaterResponse {
        val ordered = sessions.sortedByDescending { it.updatedAtMs }
        val active = activeSession(ordered, requestedSessionId, requestedSource)
        val all = active?.let { messagesLoader(it.sessionId) }.orEmpty()
        val messages = if (active?.source == "local") StandaloneSessionTreeLogic.resolveActiveChain(all, active.headMsgId)
            else all.filterNot { it.tombstone }.sortedBy { it.orderIndex }
        val page = messages.takeLast(limit.coerceAtLeast(0))
        val pageAssistantIds = if (active == null) emptyList() else page.asSequence()
            .filter { it.role == "assistant" && it.isStoryNode() }
            .map { it.msgId }.distinct().toList()
        val mountReceiptsByMsgId = if (pageAssistantIds.isEmpty()) emptyMap()
        else mountReceiptLoader(pageAssistantIds)
        val byKey = assets.associateBy { it.assetKey }
        val heroine = byKey[novel.heroineAvatarAssetKey]
        val player = byKey[novel.playerAvatarAssetKey]
        val bg = byKey[novel.coverBgAssetKey]
        val lore = if (standaloneMode) LocalLorebookEngine.buildLoreOverview(novel, loreEntries, active?.turns ?: 0, loreLastHitTurns, json)
            else offlineLore(novel, loreEntries, json)
        val recapText = active?.recapSnapshot?.ifBlank { novel.stopPoint } ?: novel.stopPoint
        val recapVersion = active?.recapVersion ?: novel.version
        // Local sessions historically persisted the default stop point in the snapshot field itself.
        val recapOrigin = when {
            active?.recapSnapshot.isNullOrBlank() -> RecapOrigin.STOP_POINT
            active?.source == "local" && recapText == novel.stopPoint -> RecapOrigin.STOP_POINT
            else -> RecapOrigin.SNAPSHOT
        }
        val recapAllowed = RecapGuardLogic.shouldInjectRecap(
            recapText, recapVersion = recapVersion, projectVersion = novel.version,
        )
        return TheaterResponse(ok = true, canSend = standaloneMode && active?.source == "local", isGenerating = false, activeTaskId = "",
            project = ProjectMeta(novel.projectId, novel.name, novel.title, novel.version, novel.storyDate,
                novel.stage, novel.stageLabel, novel.suggestedChapterTitle),
            heroineName = novel.heroineName, playerName = effectiveIdentity?.playerName ?: novel.playerName,
            heroineAvatarUrl = heroine?.downloadPath.orEmpty(),
            heroineAvatarFile = heroine?.fileParam.orEmpty(),
            playerAvatarUrl = effectiveIdentity?.avatarUrl ?: player?.downloadPath.orEmpty(),
            playerAvatarFile = effectiveIdentity?.avatarFileParam ?: player?.fileParam.orEmpty(), bgEnabled = novel.bgEnabled,
            bgImageFile = bg?.fileParam.orEmpty(), bgImageUrl = bg?.downloadPath.orEmpty(),
            prefs = json.decode(novel.prefsJson, TheaterPrefs()), moment = json.decode(novel.momentJson, null as StoryMoment?),
            highlights = json.decode(novel.highlightsJson, emptyList<HighlightItem>()),
            lore = lore,
            gallery = assets.filter { it.kind != "scene" && it.downloadPath.isNotBlank() && it.fileParam.isNotBlank() }
                .sortedBy {
                    when (it.kind) {
                        "gallery" -> 0
                        "background" -> 1
                        "avatar" -> 2
                        else -> 3
                    }
                }
                .distinctBy { it.fileParam }
                .map {
                    val label = it.label.ifBlank {
                        it.caption.ifBlank {
                            when (it.kind) {
                                "background" -> "书封底图"
                                "avatar" -> "角色立绘"
                                else -> it.fileParam
                            }
                        }
                    }
                    val group = it.group.ifBlank {
                        when (it.kind) {
                            "background" -> "书封"
                            "avatar" -> "立绘"
                            else -> "图库"
                        }
                    }
                    GalleryItem(it.fileParam, label, group, it.sizeBytes, it.downloadPath, it.downloadPath)
                },
            scenes = assets.filter { it.kind == "scene" }.map(::sceneFromAsset)
                .sortedWith(compareByDescending<SceneItem> { it.createdAt }.thenByDescending { it.id }),
            sessions = ordered.map { UnifiedSession(id = it.sessionId, source = it.source, title = it.title, model = it.model,
                archived = it.archived, turns = it.turns, lastModifiedMs = it.updatedAtMs, canSend = standaloneMode && it.source == "local") },
            activeSessionId = active?.sessionId.orEmpty(), activeSource = active?.source ?: requestedSource ?: "app",
            activeModel = active?.model.orEmpty(), totalMessages = messages.size, hasMore = page.size < messages.size,
            recap = if (messages.isEmpty()) {
                recapText.takeIf { recapAllowed }?.let {
                    StoryRecap(it, recapVersion, active?.recapStoryDate?.ifBlank { novel.storyDate } ?: novel.storyDate)
                }
            } else null,
            health = OfflineSessionHealthLogic.compute(novel, loreEntries, active, messages),
            messages = if (active?.source == "local") StandaloneSessionTreeLogic.projectMessagesWithVariants(
                all, page, json, mountReceiptsByMsgId,
            ) else page.map { it.toTheaterMessage(json, mountReceiptsByMsgId) },
            recapVersion = active?.recapVersion,
            recapOrigin = recapOrigin,
        )
    }

    private fun offlineLore(novel: VaultNovelEntity, entries: List<VaultLoreEntryEntity>, json: Json): LoreOverview {
        val cards = entries.map { entry ->
            val detail = toOfflineLoreDetail(novel, entry, json)
            LoreCardItem(id = entry.entryId, file = entry.file, title = entry.title, category = entry.category,
                priority = entry.priority, minStage = entry.minStage, maxStage = entry.maxStage,
                inStage = novel.stage == null || novel.stage in entry.minStage..entry.maxStage, sizeBytes = entry.sizeBytes,
                keywords = detail.keywords, regexCount = detail.regexCount, reminder = entry.reminder,
                enabled = entry.enabled, constant = entry.constant)
        }
        return LoreOverview(totalCount = cards.size, inStageCount = cards.count { it.inStage }, cards = cards)
    }

    fun toOfflineLoreDetail(novel: VaultNovelEntity, entry: VaultLoreEntryEntity, json: Json) =
        LoreEntryDetailResponse(ok = true, projectId = novel.projectId, id = entry.entryId, file = entry.file,
            title = entry.title, category = entry.category, priority = entry.priority, minStage = entry.minStage,
            maxStage = entry.maxStage, keywords = LoreMatchRuleLogic.displayTexts(entry.keywordsJson, json),
            regexCount = LoreMatchRuleLogic.decode(entry.regexPatternsJson, json).size, reminder = entry.reminder,
            content = entry.content, sizeBytes = entry.sizeBytes)

    fun computeBookDelta(
        manifestBook: SyncManifestBook, localNovel: VaultNovelEntity?, localLore: List<VaultLoreEntryEntity>,
        localSessions: List<VaultSessionEntity>, hasBlob: (String) -> Boolean,
    ): VaultBookSyncDelta {
        val book = manifestBook
        val lore = localLore.associateBy { it.entryId }
        val sessions = localSessions.associateBy { it.sessionId }
        val changedLore = book.loreEntries.filter { remote ->
            val row = lore[remote.entryId]
            row?.contentSha256 != remote.contentSha256 || row.metaSha256 != remote.metaSha256
        }.map { it.entryId }
        val removed = lore.keys - book.loreEntries.map { it.entryId }.toSet()
        val changedSessions = book.sessions.filter {
            val row = sessions[it.sessionId]
            row == null || row.contentSha256 != it.contentSha256 || row.title != it.title || row.source != it.source ||
                row.archived != it.archived || row.model != it.model || row.updatedAtMs != it.updatedAtMs ||
                row.turns != it.turns || row.headMsgId != it.headMsgId || row.messageCount != it.messageCount
        }.map { it.sessionId }
        val removedSessionIds = if (book.sessionsComplete) {
            localSessions.filterNot { it.source == "local" }.map { it.sessionId }.toSet() - book.sessions.map { it.sessionId }.toSet()
        } else emptySet()
        val n = localNovel
        val repair = book.needsArchiveRepair(n)
        val changed = n == null || repair || changedLore.isNotEmpty() || removed.isNotEmpty() || changedSessions.isNotEmpty() ||
            n.archiveRev != book.archiveRev || n.geminiSha256 != book.geminiSha256 || n.agentsSha256 != book.agentsSha256 ||
            (book.geminiSha256.isEmpty() && n.geminiMd != null) || (book.agentsSha256.isEmpty() && n.agentsMd != null) ||
            n.loreManifestHash != book.loreManifestHash || n.lastUpdatedMs != book.lastUpdatedMs ||
            n.legacyProjectId != book.legacyProjectId || n.archetype != book.archetype || n.name != book.name ||
            n.title != book.title || n.heroineName != book.heroineName || n.playerName != book.playerName ||
            n.stage != book.stage || n.stageLabel != book.stageLabel || n.storyDate != book.storyDate ||
            n.version != book.version || n.stopPoint != book.stopPoint || n.suggestedChapterTitle != book.suggestedChapterTitle ||
            n.bgEnabled != book.bgEnabled || n.heroineAvatarAssetKey != book.heroineAvatarAssetKey ||
            n.playerAvatarAssetKey != book.playerAvatarAssetKey || n.coverBgAssetKey != book.coverBgAssetKey
        return VaultBookSyncDelta(changed, n?.archiveRev?.takeUnless { repair }, n?.geminiSha256, n?.agentsSha256,
            n?.loreManifestHash?.takeUnless { it == book.loreManifestHash && changedLore.isNotEmpty() },
            changedLore, removed, changedSessions, removedSessionIds, book.assets.filterNot { hasBlob(it.sha256) })
    }
}

data class VaultBookSyncDelta(
    val needsBundle: Boolean, val sinceArchiveRev: String?, val sinceGeminiSha256: String?,
    val sinceAgentsSha256: String?, val sinceLoreManifestHash: String?, val changedLoreIds: List<String>,
    val removedLoreIds: Set<String>, val changedSessionIds: List<String>, val removedSessionIds: Set<String>,
    val missingAssets: List<SyncAssetItem>,
) {
    val isNoOp get() = !needsBundle && removedSessionIds.isEmpty() && missingAssets.isEmpty()
}
