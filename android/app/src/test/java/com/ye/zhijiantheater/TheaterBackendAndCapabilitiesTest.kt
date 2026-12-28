package com.ye.zhijiantheater
import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.*
import com.ye.zhijiantheater.data.local.CachedPayloadEntity
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.network.GatewayAuthException
import com.ye.zhijiantheater.data.network.GatewayHttpException
import com.ye.zhijiantheater.data.persona.BookPersonaBindingMode
import com.ye.zhijiantheater.data.persona.EffectivePersonaSource
import com.ye.zhijiantheater.data.persona.EffectivePlayerIdentity
import com.ye.zhijiantheater.data.persona.MacPlayerPersonaOverlay
import com.ye.zhijiantheater.data.relay.DirectRelayTestResult
import com.ye.zhijiantheater.data.vault.VaultDeleteImagesResult
import com.ye.zhijiantheater.data.vault.VaultImageTarget
import com.ye.zhijiantheater.data.vault.VaultMediaUpdateResult
import com.ye.zhijiantheater.data.vault.WorkspaceVaultPort
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.data.workspace.TheaterModeCapabilities
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.data.workspace.WorkspaceHolder
import com.ye.zhijiantheater.ui.ConnectionState
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.single
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class TheaterBackendAndCapabilitiesTest {
    private val mac = Workspace.Mac("desktop")
    private val local = Workspace.Local("phone")
    private val holder = WorkspaceHolder(mac)
    private var pinned = mac.gatewayId
    private val noVault = rejectingBackendPort<WorkspaceVaultPort>()
    private val memory = MemoryDao()
    private val cache = TheaterCacheStore(memory.cacheDao, memory.localDao, Json, Dispatchers.Unconfined)
    private val relay = RelayProfile(id = "relay", baseUrl = "https://relay.invalid", protocol = "openai")

    private fun owner() = if (holder.current.value is Workspace.Local) holder.ownerKey() else pinned

    private fun macBackend(gateway: MacGatewayPort, vault: WorkspaceVaultPort?, persona: MacPersonaHooks = MacPersonaHooks(null)) =
        MacTheaterBackend(gateway, cache, vault, { owner() }, { pinned }, persona)

    private fun router(gateway: MacGatewayPort = rejectingBackendPort(), vault: WorkspaceVaultPort? = noVault) =
        WorkspaceBackendRouter(holder, macBackend(gateway, vault), LocalVaultTheaterBackend(vault, holder))

    private suspend fun TheaterBackend.bootstrap(refresh: Boolean = false, url: String? = null) =
        loadBootstrap(refresh, url) { cache.pruneStaleCache(owner()) }

    private inline fun <reified T : Throwable> expectFailure(block: () -> Unit): T {
        val error = runCatching(block).exceptionOrNull()
        if (error !is T) throw AssertionError("Expected ${T::class.simpleName}", error)
        return error
    }

    private fun assertCapabilities(
        mode: TheaterModeCapabilities,
        sync: Boolean, quotaAndCcs: Boolean, director: Boolean, readOnly: Boolean,
        writeVault: Boolean, localAlbum: Boolean, localSetup: Boolean,
    ) {
        assertEquals("$mode sync", sync, mode.supportsMacSync)
        assertEquals("$mode quota and CCS", quotaAndCcs, mode.supportsMacQuotaAndCcs)
        assertEquals("$mode director", director, mode.supportsDirectorAssist)
        assertEquals("$mode read-only", readOnly, mode.isOfflineReadOnly)
        assertEquals("$mode vault writes", writeVault, mode.canWriteLocalVault)
        assertEquals("$mode gallery", localAlbum, mode.prefersLocalGalleryAlbum)
        assertEquals("$mode relay setup", localSetup, mode.showsLocalRelaySetupOnly)
    }

    @Test fun macCapabilitiesDistinguishOnlineReadOnlyAndStandalone() {
        val online = TheaterModeCapabilities(
            allowMacGateway = true, isLocalWorkspace = false, isOfflineCache = false, isStandaloneMode = false,
        )
        val offline = online.copy(isOfflineCache = true)
        assertCapabilities(
            online, sync = true, quotaAndCcs = true, director = true, readOnly = false,
            writeVault = false, localAlbum = false, localSetup = false,
        )
        assertCapabilities(
            offline, sync = true, quotaAndCcs = true, director = true, readOnly = true,
            writeVault = false, localAlbum = false, localSetup = false,
        )
        assertCapabilities(
            offline.copy(isStandaloneMode = true), sync = true, quotaAndCcs = true, director = true, readOnly = false,
            writeVault = true, localAlbum = false, localSetup = false,
        )
        assertCapabilities(
            online.copy(allowMacGateway = false), sync = false, quotaAndCcs = false, director = true, readOnly = false,
            writeVault = false, localAlbum = false, localSetup = false,
        )
    }

    @Test fun localCapabilitiesAreIdenticalInBothEditionsWithOrWithoutStandalone() {
        for (allowMac in listOf(true, false)) {
            for (standalone in listOf(true, false)) {
                val mode = TheaterModeCapabilities(
                    allowMac, isLocalWorkspace = true, isOfflineCache = false, isStandaloneMode = standalone,
                )
                assertCapabilities(
                    mode, sync = false, quotaAndCcs = false, director = false, readOnly = false,
                    writeVault = true, localAlbum = true, localSetup = true,
                )
            }
        }
    }

    @Test fun connectionDerivesCapabilitiesFromTheCurrentSliceAndEdition() {
        val offline = ConnectionState(workspace = mac, isOfflineCache = true)
        val phone = offline.copy(workspace = local, isOfflineCache = false, standaloneMode = true)
        assertEquals(TheaterModeCapabilities(AppEdition.allowMacGateway, false, true, false), offline.capabilities)
        assertEquals(TheaterModeCapabilities(AppEdition.allowMacGateway, true, false, true), phone.capabilities)
    }

    @Test fun missingVaultFailsOnlyWhenAnOperationUsesIt() = runTest {
        val shelf = BootstrapResponse(ok = true, gatewayId = mac.gatewayId)
        val gateway = object : BackendTestGateway() {
            override suspend fun bootstrap(refreshModels: Boolean) = shelf
        }
        val backend = router(gateway, null)
        assertNull(backend.readCachedBootstrap())
        assertEquals(RepoResult(shelf), backend.bootstrap())
        holder.set(local)
        val error = expectFailure<IllegalArgumentException> { backend.bootstrap() }
        assertEquals("无法打开本机金库", error.message)
        holder.set(mac)
        assertEquals(shelf, backend.readCachedBootstrap())
    }

    @Test fun localBootstrapCanBeEmptyAndDoesNotRunTheMacWriteHook() = runTest {
        val vault = object : WorkspaceVaultPort by noVault {
            var reads = 0
            override suspend fun readOfflineBootstrap(workspace: Workspace): BootstrapResponse? {
                assertEquals(local, workspace)
                reads++
                return null
            }
        }
        holder.set(local)
        val result = router(vault = vault).loadBootstrap(true, "https://unused.invalid") { fail("Unexpected Mac cache prune") }
        assertEquals(RepoResult(BootstrapResponse(ok = true), RepoSource.Vault), result)
        assertEquals(1, vault.reads)
    }

    @Test fun savedRelayRequiresTheExactUrlAndProtocolBeforeReusingCredentials() = runTest {
        val vault = object : WorkspaceVaultPort by noVault {
            var reads = 0
            override suspend fun listLocalRelays() = listOf(relay).also { reads++ }
        }
        val backend = LocalVaultTheaterBackend(vault, WorkspaceHolder(local))
        for (candidate in listOf(
            relay.copy(baseUrl = "https://other.invalid"),
            relay.copy(baseUrl = relay.baseUrl + "/v1"),
            relay.copy(protocol = "anthropic"),
            relay.copy(id = "missing"),
        )) {
            val error = expectFailure<IllegalArgumentException> {
                backend.testRelay(candidate.id, candidate.protocol, candidate.baseUrl, " ")
            }
            assertEquals("测试新的接口设置时请重新输入密钥", error.message)
        }
        assertEquals(4, vault.reads)
    }

    @Test fun savedRelayReportsPartialAndCompleteModelFiltering() = runTest {
        val partial = DirectRelayTestResult(true, 42, listOf("one", "two"), filteredOutCount = 3)
        val vault = object : WorkspaceVaultPort by noVault {
            var probes = 0
            override suspend fun listLocalRelays() = listOf(relay)
            override suspend fun testLocalRelay(id: String): DirectRelayTestResult {
                assertEquals(relay.id, id)
                return if (++probes == 1) partial else partial.copy(models = emptyList())
            }
        }
        val backend = LocalVaultTheaterBackend(vault, WorkspaceHolder(local))
        val some = backend.testRelay(relay.id, relay.protocol, relay.baseUrl, null)
        assertTrue(some.ok)
        assertEquals(partial.models, some.models)
        assertEquals(2, some.totalModels)
        assertEquals("测速 42ms · 已拉取 2 个可用模型（已过滤 3 个不可用模型）", some.note)
        val none = backend.testRelay(relay.id, relay.protocol, relay.baseUrl, " ")
        assertEquals(0, none.totalModels)
        assertEquals("测速 42ms · 已过滤 3 个非对话/不可用模型，请在下方手填模型 ID", none.note)
        assertEquals(2, vault.probes)
    }

    @Test fun adhocRelaySkipsSavedCredentialsAndSuppressesNotesForErrorsOrNoFiltering() = runTest {
        val input = UUID.randomUUID().toString()
        val url = "https://new.invalid"
        val vault = object : WorkspaceVaultPort by noVault {
            override suspend fun testAdhocRelay(protocol: String, baseUrl: String, apiKey: String): DirectRelayTestResult {
                assertEquals(url, baseUrl)
                return when {
                    protocol == "anthropic" && apiKey == input -> DirectRelayTestResult(true, 10, listOf("ok"))
                    protocol == "openai" && apiKey.isEmpty() ->
                        DirectRelayTestResult(false, errorMessage = "offline", filteredOutCount = 4)
                    else -> throw AssertionError("Unexpected relay settings")
                }
            }
        }
        val backend = LocalVaultTheaterBackend(vault, WorkspaceHolder(local))
        val success = backend.testRelay(relay.id, "anthropic", url, input)
        assertEquals("", success.note)
        assertEquals(listOf("ok"), success.models)
        val failure = backend.testRelay(null, "openai", url, null)
        assertFalse(failure.ok)
        assertEquals("", failure.note)
        assertEquals("offline", failure.error)
    }

    @Test fun localRenamePrioritizesASceneAndFallsBackToTheFile() = runTest {
        val vault = object : WorkspaceVaultPort by noVault {
            val targets = mutableListOf<String>()
            override suspend fun renameLocalGalleryImage(
                projectId: String, fileOrSceneRef: String, newLabel: String,
            ): GenericOkResponse {
                assertEquals("book" to "new", projectId to newLabel)
                targets += fileOrSceneRef
                return if (fileOrSceneRef.isEmpty()) GenericOkResponse(false, "missing") else GenericOkResponse(true)
            }
        }
        holder.set(local)
        val backend = router(vault = vault)
        assertTrue(backend.renameImage("book", "pic", "s1", "new").ok)
        assertTrue(backend.renameImage("book", "pic", " ", "new").ok)
        assertEquals("missing", backend.renameImage("book", null, null, "new").error)
        assertEquals(listOf("scene:s1", "pic", ""), vault.targets)
    }

    @Test fun localDeletesForwardExactlyOneTypedTargetAndPreserveErrors() = runTest {
        val vault = object : WorkspaceVaultPort by noVault {
            val deleted = mutableListOf<VaultImageTarget>()
            override suspend fun deleteLocalGalleryImages(projectId: String, targets: List<VaultImageTarget>): VaultDeleteImagesResult {
                assertEquals("book", projectId)
                deleted += targets.single()
                return if (deleted.size == 1) VaultDeleteImagesResult(true) else VaultDeleteImagesResult(false, error = "missing")
            }
        }
        holder.set(local)
        val backend = router(vault = vault)
        assertEquals(GenericOkResponse(true), backend.deleteScene("book", "s1"))
        assertEquals(GenericOkResponse(false, "missing"), backend.deleteGallery("book", "pic"))
        assertEquals(listOf(VaultImageTarget(sceneId = "s1"), VaultImageTarget(fileParam = "pic")), vault.deleted)
    }

    @Test fun oneRepositoryRoutesReadsAndWritesOnEveryMacLocalMacSwitch() = runTest {
        val ports = WorkspaceSwitchPorts(mac, local, relay)
        val backend = router(ports.gateway, ports.vault)
        val lastShelf = ports.online.copy(rev = "cached")
        val discovered = "https://desktop.invalid"
        cache.write("bootstrap", BootstrapResponse.serializer(), lastShelf, mac.gatewayId)
        val stale = TheaterCacheLogic.scopedKey(mac.gatewayId, "expired")
        memory.cacheDao.put(CachedPayloadEntity(stale, "{}", 0))

        suspend fun saveRelay() = backend.upsertRelay(
            "relay", "name", relay.protocol, relay.baseUrl, null, "m", listOf("m"), "low", 0.6, 100, true, "user_turn",
        )
        suspend fun checkMac(expectedShelf: BootstrapResponse, mdnsUrl: String?) {
            assertEquals(expectedShelf, backend.readCachedBootstrap())
            assertEquals(RepoResult(ports.online), backend.bootstrap(true, mdnsUrl))
            assertEquals(ports.ledger, backend.loadUsageLedger("book", "chapter"))
            assertEquals(RelayUpsertResponse(true, ports.remoteRelay), saveRelay())
            assertEquals(GenericOkResponse(true), backend.updateTheaterPref("book", ports.change))
            assertTrue(ports.localCalls.isEmpty())
        }

        checkMac(lastShelf, discovered)
        assertFalse(memory.payloads.containsKey(stale))
        val calls = listOf("migrate", "resolve $discovered", "bootstrap", "ledger", "relay", "pref")
        assertEquals(listOf("mdns $discovered") + calls, ports.macCalls)
        val previousReads = memory.reads
        val previousCache = memory.payloads.toMap()
        ports.macCalls.clear()

        holder.set(local)
        assertEquals(ports.offline, backend.readCachedBootstrap())
        assertEquals(RepoResult(ports.offline, RepoSource.Vault), backend.bootstrap(url = "https://unused.invalid"))
        assertEquals(ports.ledger.copy(note = "local"), backend.loadUsageLedger("book", "chapter"))
        assertEquals(RelayUpsertResponse(true, ports.localRelay, listOf(ports.localRelay)), saveRelay())
        assertEquals(GenericOkResponse(false, "local error"), backend.updateTheaterPref("book", ports.change))
        assertEquals(discovered, ports.gateway.lastMdnsUrl)
        assertEquals(previousReads, memory.reads)
        assertEquals(previousCache, memory.payloads)
        assertTrue(ports.macCalls.isEmpty())
        assertEquals(listOf("bootstrap", "bootstrap", "ledger", "relay", "list", "pref"), ports.localCalls)
        ports.localCalls.clear()

        holder.set(mac)
        checkMac(ports.online, null)
        assertEquals(calls, ports.macCalls)
    }

    @Test fun localChapterAndLoreNeverFallBackToTheGateway() = runTest {
        val entry = LoreEntryDetailResponse(ok = true, projectId = "book", id = "entry")
        val vault = object : WorkspaceVaultPort by noVault {
            override suspend fun readStandaloneTheater(projectId: String, sessionId: String?, source: String?, limit: Int) =
                chapter(10).takeIf { projectId == "book" && sessionId == "chapter" && source == "app" && limit == 120 }
            override suspend fun readOfflineLoreEntry(projectId: String, entryId: String) =
                entry.takeIf { it.projectId == projectId && it.id == entryId }
        }
        holder.set(local)
        val backend = router(vault = vault)
        assertEquals(RepoResult(chapter(10), RepoSource.Vault), backend.loadTheater("book", "chapter", "app", 120))
        assertEquals(RepoResult(entry, RepoSource.Vault), backend.loadLoreEntryDetail("book", "entry"))
        val noChapter = expectFailure<IllegalArgumentException> { backend.loadTheater("book", "missing", null, 80) }
        val noEntry = expectFailure<IllegalArgumentException> { backend.loadLoreEntryDetail("book", "missing") }
        assertEquals("本机找不到这一章", noChapter.message)
        assertEquals("本机没有这条设定", noEntry.message)
    }

    @Test fun localRelayPatchesChangeOnlyTheRequestedFieldAndReturnTheCurrentList() = runTest {
        val updated = relay.copy(reasoningEffort = "low")
        val changed = relay.copy(protocol = "anthropic")
        val vault = RelayPatchVault(relay)
        holder.set(local)
        val backend = router(vault = vault)
        assertEquals(RelayUpsertResponse(true, updated, listOf(updated)), backend.patchRelayEffort(relay.id, "low"))
        assertEquals(RelayUpsertResponse(true, changed, listOf(changed)), backend.patchRelayProtocol(relay.id, "anthropic"))
        assertEquals(RelayUpsertResponse(false, null, listOf(changed)), backend.patchRelaySystemPromptMode("missing", "user_turn"))
        assertEquals(listOf(
            listOf(relay.id, "low", null, null), listOf(relay.id, null, "anthropic", null), listOf("missing", null, null, "user_turn"),
        ), vault.patches)
        assertEquals(RelayListResponse(true), backend.deleteRelay(relay.id))
    }

    @Test fun macRelayOperationsReturnGatewayResponsesUnchanged() = runTest {
        val gateway = RelayTestGateway(relay)
        val backend = router(gateway)
        assertSame(gateway.saved, backend.patchRelayEffort(relay.id, "low"))
        assertSame(gateway.saved, backend.patchRelayProtocol(relay.id, "anthropic"))
        assertSame(gateway.saved, backend.patchRelaySystemPromptMode(relay.id, "user_turn"))
        assertSame(gateway.probed, backend.testRelay(relay.id, relay.protocol, relay.baseUrl, null))
        assertSame(gateway.removed, backend.deleteRelay(relay.id))
    }

    @Test fun avatarAndHighlightChangesUseWirePatchesOnlyOnMac() = runTest {
        val item = HighlightItem(id = "saved", text = "text")
        val data = Json.encodeToJsonElement(HighlightItem.serializer(), item)
        val success = GenericOkResponse(true)
        val gateway = object : BackendTestGateway() {
            val patches = mutableListOf<Map<String, JsonElement>>()
            override suspend fun updatePrefs(projectId: String, patch: Map<String, JsonElement>) = success.also {
                assertEquals("book", projectId)
                patches += patch
            }
        }
        val vault = object : WorkspaceVaultPort by noVault {
            override suspend fun setLocalRoleAvatar(
                projectId: String, fileOrSceneRef: String, isHeroine: Boolean,
            ): VaultMediaUpdateResult {
                assertEquals(Triple("book", "pic", false), Triple(projectId, fileOrSceneRef, isHeroine))
                return VaultMediaUpdateResult(false, error = "missing")
            }
            override suspend fun updateLocalHighlight(projectId: String, item: HighlightItem, add: Boolean) = success.also {
                assertEquals(Triple("book", "saved", false), Triple(projectId, item.id, add))
            }
        }
        val backend = router(gateway, vault)
        assertEquals(success, backend.updateRoleAvatar("book", "pic", true))
        assertEquals(success, backend.updateRoleAvatar("book", "pic", false))
        assertEquals(success, backend.updateHighlight("book", item, true))
        assertEquals(success, backend.updateHighlight("book", item, false))
        holder.set(local)
        assertEquals(GenericOkResponse(false, "missing"), backend.updateRoleAvatar("book", "pic", false))
        assertEquals(success, backend.updateHighlight("book", item, false))
        assertEquals(listOf(
            mapOf("heroineAvatar" to JsonPrimitive("pic")), mapOf("playerAvatar" to JsonPrimitive("pic")),
            mapOf("addHighlight" to data), mapOf("removeHighlightId" to JsonPrimitive("saved")),
        ), gateway.patches)
    }

    @Test fun sceneCreationForwardsDefaultsAndOnlyLocalImageSetupUsesProtocol() = runTest {
        val ports = SceneTestPorts()
        val backend = router(ports.gateway, ports.vault)
        assertSame(ports.remoteSave, backend.saveImageRelay(ports.url, ports.input, "image", "custom"))
        assertSame(ports.remote, backend.generateScene("book", "chapter", "", "", SceneShot(cast = ports.picked)))
        holder.set(local)
        assertSame(ports.localSave, backend.saveImageRelay(ports.url, ports.input, "image", "custom"))
        val shot = SceneShot("paint", "single", "portrait", "note", ports.picked)
        assertSame(ports.generated, backend.generateScene("book", "chapter", "msg", "scene", shot))
    }

    @Test fun macImageOperationsKeepSceneIdsAndFilenamesSeparate() = runTest {
        val success = GenericOkResponse(true)
        val gateway = object : BackendTestGateway() {
            override suspend fun renameScene(projectId: String, sceneId: String, caption: String): SceneGenerateResponse {
                assertEquals(Triple("book", "scene", "label"), Triple(projectId, sceneId, caption))
                return SceneGenerateResponse(false, error = "failed")
            }
            override suspend fun renameGalleryLabel(projectId: String, filename: String, label: String) = success.also {
                assertEquals(Triple("book", "pic", "label"), Triple(projectId, filename, label))
            }
            override suspend fun deleteScene(projectId: String, sceneId: String) =
                success.also { assertEquals("book" to "scene", projectId to sceneId) }
            override suspend fun deleteGallery(projectId: String, filename: String) =
                success.also { assertEquals("book" to "pic", projectId to filename) }
        }
        val backend = router(gateway)
        assertEquals(GenericOkResponse(false, "failed"), backend.renameImage("book", "pic", "scene", "label"))
        assertSame(success, backend.renameImage("book", "pic", " ", "label"))
        assertSame(success, backend.deleteScene("book", "scene"))
        assertSame(success, backend.deleteGallery("book", "pic"))
    }

    @Test fun macPersonaIsAppliedAfterCachingAndIncludedWhenCollectingChat() = runTest {
        val original = chapter(10)
        val identity = EffectivePlayerIdentity(
            EffectivePersonaSource.GLOBAL_DEFAULT, "default", BookPersonaBindingMode.FOLLOW_DEFAULT,
            playerName = "overlay", pronouns = "", personaText = "", avatarSha256 = "",
            avatarUrl = "", avatarFileParam = "", contentFingerprint = "",
        )
        val hooks = MacPersonaHooks(
            applyToTheater = { owner, project, response ->
                assertEquals(mac.gatewayId to "book", owner to project)
                assertEquals(original, cache.readTheater("book", "chapter", "app", owner))
                MacPlayerPersonaOverlay.applyIdentity(response, identity)
            },
            streamWithPersona = { owner, project, open ->
                flow {
                    assertEquals(mac.gatewayId to "book", owner() to project)
                    emitAll(open(MacPlayerPersonaOverlay.buildWirePayload(identity)))
                }
            },
        )
        val gateway = object : BackendTestGateway() {
            override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int) = original
            override fun streamChat(
                projectId: String, sessionId: String?, message: String, model: String?, requestId: String?,
                directorNotes: List<String>, mode: String, targetMsgId: String?, targetUserMsgId: String?, playerPersona: JsonObject?,
            ) = flowOf(ChatStreamEvent.Delta(message)).also {
                assertEquals("book" to "chapter", projectId to sessionId)
                assertEquals(JsonObject(mapOf("displayName" to JsonPrimitive("overlay"))), playerPersona)
                assertEquals(listOf(null, null, emptyList<String>(), "normal", null, null),
                    listOf(model, requestId, directorNotes, mode, targetMsgId, targetUserMsgId))
            }
        }
        val backend = macBackend(gateway, noVault, hooks)
        assertEquals(RepoResult(original.copy(playerName = "overlay")), backend.loadTheater("book", null, null, 80))
        assertEquals(original, cache.readTheater("book", "chapter", "app", mac.gatewayId))
        val chat = backend.streamChat("book", "chapter", "line", null, null, emptyList(), "normal", null, null)
        assertEquals(ChatStreamEvent.Delta("line"), chat.single())
    }

    @Test fun macBootstrapPrefersCachedPayloadThenThePairedVault() = runTest {
        val shelf = BootstrapResponse(ok = true, gatewayId = mac.gatewayId, rev = "cached")
        val stored = shelf.copy(rev = "stored")
        cache.write("bootstrap", BootstrapResponse.serializer(), shelf, mac.gatewayId)
        val vault = object : WorkspaceVaultPort by noVault {
            val reads = mutableListOf<Workspace>()
            override suspend fun readOfflineBootstrap(workspace: Workspace) = stored.also { reads += workspace }
        }
        val backend = router(OfflineGateway(), vault)
        assertEquals(RepoResult(shelf, RepoSource.ResponseCache, "offline"), backend.bootstrap())
        assertTrue(vault.reads.isEmpty())
        memory.payloads.clear()
        assertEquals(stored, backend.readCachedBootstrap())
        assertEquals(RepoResult(stored, RepoSource.Vault, "offline"), backend.bootstrap())
        assertEquals(listOf(mac, mac), vault.reads)
    }

    @Test fun macLorePrefersTheVaultButRejectsAnEntryFromAnotherBook() = runTest {
        val saved = LoreEntryDetailResponse(ok = true, projectId = "book", id = "entry", title = "cached")
        val stored = saved.copy(title = "stored")
        val key = TheaterCacheLogic.stateKey("lore", "book", "entry")
        cache.write(key, LoreEntryDetailResponse.serializer(), saved, mac.gatewayId)
        val vault = object : WorkspaceVaultPort by noVault {
            var entry = stored
            override suspend fun readOfflineLoreEntry(projectId: String, entryId: String) = entry.also {
                assertEquals("book" to "entry", projectId to entryId)
            }
        }
        val backend = router(OfflineGateway(), vault)
        assertEquals(RepoResult(stored, RepoSource.Vault, "offline"), backend.loadLoreEntryDetail("book", "entry"))
        vault.entry = stored.copy(projectId = "other")
        assertEquals(RepoResult(saved, RepoSource.ResponseCache, "offline"), backend.loadLoreEntryDetail("book", "entry"))
    }

    private fun chapter(timestamp: Long, player: String = "native") = TheaterResponse(
        ok = true, project = ProjectMeta(id = "book"), activeSessionId = "chapter", activeSource = "app",
        playerName = player, messages = listOf(TheaterMessage(id = "line", tsMs = timestamp)),
    )

    @Test fun macOfflineChapterPicksFreshestContentAndUsesVaultIdentity() = runTest {
        val cached = chapter(20)
        val newer = chapter(30, "phone")
        cache.writeTheater(cached, mac.gatewayId)
        val vault = object : WorkspaceVaultPort by noVault {
            var stored = chapter(10, "phone")
            override suspend fun readOfflineTheater(projectId: String, sessionId: String?, source: String?, limit: Int) = stored.also {
                assertEquals(listOf("book", "chapter", "app", 100), listOf(projectId, sessionId, source, limit))
            }
        }
        val backend = router(OfflineGateway(), vault)
        val first = backend.loadTheater("book", "chapter", "app", 100)
        assertEquals(RepoResult(cached.copy(playerName = "phone"), RepoSource.ResponseCache, "offline"), first)
        vault.stored = newer
        assertEquals(RepoResult(newer, RepoSource.Vault, "offline"), backend.loadTheater("book", "chapter", "app", 100))
    }

    @Test fun macAuthHttpAndCancellationFailuresNeverReadOfflineData() = runTest {
        val auth = GatewayAuthException("denied")
        val cancelled = CancellationException("cancelled")
        val gateway = object : BackendTestGateway() {
            var reply: () -> TheaterResponse = { throw auth }
            override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int) = reply()
        }
        val backend = router(gateway)
        suspend fun read() = backend.loadTheater("book", null, null, 80)
        assertSame(auth, expectFailure<GatewayAuthException> { read() })
        gateway.reply = { TheaterResponse(ok = false, error = "invalid") }
        assertEquals("invalid", expectFailure<GatewayHttpException> { read() }.message)
        gateway.reply = { throw cancelled }
        assertSame(cancelled, expectFailure<CancellationException> { read() })
        assertEquals(0, memory.reads)
    }

    @Test fun switchingBeforeAnOnlineReplyPreventsCachingUnderEitherOwner() = runTest {
        val gateway = object : BackendTestGateway() {
            override suspend fun bootstrap(refreshModels: Boolean) =
                BootstrapResponse(ok = true, gatewayId = mac.gatewayId).also { holder.set(local) }
            override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int) =
                chapter(1).also { pinned = "other" }
        }
        val backend = router(gateway)
        expectFailure<GatewaySwitchedException> { backend.bootstrap() }
        holder.set(mac)
        expectFailure<GatewaySwitchedException> { backend.loadTheater("book", null, null, 80) }
        assertTrue(memory.payloads.isEmpty())
    }

    @Test fun switchingBeforeFallbackBlocksBothCacheAndVaultReads() = runTest {
        val gateway = object : BackendTestGateway() {
            override suspend fun usageLedger(projectId: String, sessionId: String): UsageLedgerResponse {
                pinned = "other"
                throw IOException("offline")
            }
            override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse {
                holder.set(local)
                throw IOException("offline")
            }
        }
        val backend = router(gateway)
        expectFailure<GatewaySwitchedException> { backend.loadUsageLedger("book", "chapter") }
        pinned = mac.gatewayId
        expectFailure<GatewaySwitchedException> { backend.loadTheater("book", null, null, 80) }
        assertEquals(0, memory.reads)
    }

    @Test fun switchingDuringFallbackRejectsSnapshotsReadFromThePreviousOwner() = runTest {
        val vault = object : WorkspaceVaultPort by noVault {
            override suspend fun readOfflineBootstrap(workspace: Workspace): BootstrapResponse {
                assertEquals(mac, workspace)
                pinned = "other"
                return BootstrapResponse(ok = true, gatewayId = mac.gatewayId)
            }
            override suspend fun readOfflineTheater(projectId: String, sessionId: String?, source: String?, limit: Int) =
                chapter(1).also { holder.set(local) }
        }
        val backend = router(OfflineGateway(), vault)
        expectFailure<GatewaySwitchedException> { backend.bootstrap() }
        pinned = mac.gatewayId
        expectFailure<GatewaySwitchedException> { backend.loadTheater("book", null, null, 80) }

        holder.set(mac)
        val switching = MemoryDao { holder.set(local) }
        val cold = TheaterCacheStore(switching.cacheDao, switching.localDao, Json, Dispatchers.Unconfined)
        val reading = MacTheaterBackend(OfflineGateway(), cold, noVault, { owner() }, { pinned }, MacPersonaHooks(null))
        expectFailure<GatewaySwitchedException> { reading.readCachedBootstrap() }
    }
}
