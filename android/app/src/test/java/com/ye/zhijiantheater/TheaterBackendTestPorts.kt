package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.SceneShot

import com.ye.zhijiantheater.data.MacGatewayPort
import com.ye.zhijiantheater.data.model.*
import com.ye.zhijiantheater.data.vault.WorkspaceVaultPort
import com.ye.zhijiantheater.data.workspace.Workspace
import java.io.IOException
import java.lang.reflect.Proxy
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

// Each fake overrides only the calls its scenario allows. Fail immediately on a wrong route.
internal inline fun <reified T> rejectingBackendPort(): T =
    Proxy.newProxyInstance(T::class.java.classLoader, arrayOf(T::class.java)) { _, method, _ ->
        throw AssertionError("Unexpected ${T::class.simpleName}.${method.name}")
    } as T

internal open class BackendTestGateway : MacGatewayPort by rejectingBackendPort<MacGatewayPort>() {
    override val json = Json
    override var lastMdnsUrl: String? = null
    override suspend fun migrateLegacyIdentity() = Unit
    override suspend fun resolveConnection(mdnsUrl: String?) = mdnsUrl.orEmpty()
}

internal class OfflineGateway : BackendTestGateway() {
    override suspend fun bootstrap(refreshModels: Boolean): BootstrapResponse = throw IOException("offline")
    override suspend fun getLoreEntry(projectId: String, entryId: String): LoreEntryDetailResponse = throw IOException("offline")
    override suspend fun theater(projectId: String, sessionId: String?, source: String?, limit: Int): TheaterResponse =
        throw IOException("offline")
}

internal class WorkspaceSwitchPorts(mac: Workspace.Mac, private val local: Workspace.Local, private val relay: RelayProfile) {
    val online = BootstrapResponse(ok = true, gatewayId = mac.gatewayId, rev = "online")
    val offline = BootstrapResponse(ok = true, gatewayId = local.ownerKey, rev = "local")
    val remoteRelay = relay.copy(name = "gateway")
    val localRelay = relay.copy(name = "vault")
    val change = TheaterPrefChange.Night(true)
    val ledger = UsageLedgerResponse(true, sessionId = "chapter", projectId = "book", note = "mac")
    val macCalls = mutableListOf<String>()
    val localCalls = mutableListOf<String>()

    private fun checkRelay(vararg values: Any?) {
        assertEquals(
            listOf("relay", "name", relay.protocol, relay.baseUrl, null, "m", listOf("m"), "low", 0.6, 100, true, "user_turn"),
            values.toList(),
        )
    }

    val gateway: MacGatewayPort = object : BackendTestGateway() {
        override var lastMdnsUrl: String? = null
            set(value) {
                macCalls += "mdns $value"
                field = value
            }
        override suspend fun migrateLegacyIdentity() {
            macCalls += "migrate"
        }
        override suspend fun resolveConnection(mdnsUrl: String?): String {
            macCalls += "resolve $mdnsUrl"
            return mdnsUrl.orEmpty()
        }
        override suspend fun bootstrap(refreshModels: Boolean): BootstrapResponse {
            assertTrue(refreshModels)
            macCalls += "bootstrap"
            return online
        }
        override suspend fun usageLedger(projectId: String, sessionId: String): UsageLedgerResponse {
            macCalls += "ledger"
            return ledger.copy(projectId = projectId, sessionId = sessionId)
        }
        override suspend fun upsertRelay(
            id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
            defaultModel: String, models: List<String>, reasoningEffort: String,
            temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
        ): RelayUpsertResponse {
            checkRelay(id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
                temperature, maxTokens, enabled, systemPromptMode)
            macCalls += "relay"
            return RelayUpsertResponse(true, remoteRelay)
        }
        override suspend fun updatePrefs(projectId: String, patch: Map<String, JsonElement>): GenericOkResponse {
            assertEquals("book", projectId)
            assertEquals(mapOf("nightDim" to JsonPrimitive(true)), patch)
            macCalls += "pref"
            return GenericOkResponse(true)
        }
    }

    val vault: WorkspaceVaultPort = object : WorkspaceVaultPort by rejectingBackendPort<WorkspaceVaultPort>() {
        override suspend fun readOfflineBootstrap(workspace: Workspace): BootstrapResponse {
            assertEquals(local, workspace)
            localCalls += "bootstrap"
            return offline
        }
        override suspend fun readLocalUsageLedger(projectId: String, activeSessionId: String, todayStartMs: Long): UsageLedgerResponse {
            localCalls += "ledger"
            return ledger.copy(projectId = projectId, sessionId = activeSessionId, note = "local")
        }
        override suspend fun upsertLocalRelay(
            id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
            defaultModel: String, models: List<String>, reasoningEffort: String,
            temperature: Double?, maxTokens: Int?, enabled: Boolean, systemPromptMode: String,
        ): RelayProfile {
            checkRelay(id, name, protocol, baseUrl, apiKey, defaultModel, models, reasoningEffort,
                temperature, maxTokens, enabled, systemPromptMode)
            localCalls += "relay"
            return localRelay
        }
        override suspend fun listLocalRelays() = listOf(localRelay).also { localCalls += "list" }
        override suspend fun updateLocalTheaterPref(projectId: String, change: TheaterPrefChange): GenericOkResponse {
            assertEquals("book", projectId)
            assertEquals(this@WorkspaceSwitchPorts.change, change)
            localCalls += "pref"
            return GenericOkResponse(false, "local error")
        }
    }
}

internal class SceneTestPorts {
    val url = "https://image.invalid"
    val input = java.util.UUID.randomUUID().toString()
    val remoteSave = ImageRelaySaveResponse(true)
    val localSave = ImageRelaySaveResponse(true)
    val remote = SceneGenerateResponse(true)
    val generated = SceneGenerateResponse(false, needsConfig = true)
    val picked = com.ye.zhijiantheater.data.model.SceneCast(
        com.ye.zhijiantheater.data.model.SceneCastMode.MANUAL,
        listOf(com.ye.zhijiantheater.data.model.SceneSubject("陈小冬", com.ye.zhijiantheater.data.model.SceneRole.SUPPORTING, "c.png")),
    )

    val gateway: MacGatewayPort = object : BackendTestGateway() {
        override suspend fun saveImageRelay(baseUrl: String, apiKey: String, model: String) = remoteSave.also {
            assertEquals(url to "image", baseUrl to model)
            assertTrue(apiKey == input)
        }
        override suspend fun generateScene(
            projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
            shot: SceneShot,
        ) = remote.also {
            assertEquals(picked, shot.cast)
            assertEquals(
                listOf("book", "chapter", "", "", "cinematic", "duo", "landscape", ""),
                listOf(projectId, sessionId, msgId, regenerateOfSceneId, shot.style, shot.framing, shot.aspect, shot.customNote),
            )
        }
    }

    val vault: WorkspaceVaultPort = object : WorkspaceVaultPort by rejectingBackendPort<WorkspaceVaultPort>() {
        override suspend fun saveLocalImageRelay(protocol: String, baseUrl: String, apiKey: String, model: String) = localSave.also {
            assertEquals(Triple("custom", url, "image"), Triple(protocol, baseUrl, model))
            assertTrue(apiKey == input)
        }
        override suspend fun generateLocalScene(
            projectId: String, sessionId: String, msgId: String, regenerateOfSceneId: String,
            shot: SceneShot,
        ) = generated.also {
            assertEquals(picked, shot.cast)
            assertEquals(
                listOf("book", "chapter", "msg", "scene", "paint", "single", "portrait", "note"),
                listOf(projectId, sessionId, msgId, regenerateOfSceneId, shot.style, shot.framing, shot.aspect, shot.customNote),
            )
        }
    }
}

internal class RelayPatchVault(private val relay: RelayProfile) : WorkspaceVaultPort by rejectingBackendPort<WorkspaceVaultPort>() {
    private val updated = relay.copy(reasoningEffort = "low")
    private val changed = relay.copy(protocol = "anthropic")
    private var rows = listOf(relay)
    val patches = mutableListOf<List<String?>>()
    override suspend fun patchLocalRelay(
        id: String, reasoningEffort: String?, protocol: String?, systemPromptMode: String?,
    ): RelayProfile? {
        patches += listOf(id, reasoningEffort, protocol, systemPromptMode)
        if (id != relay.id) return null
        rows = listOf(if (protocol == null) updated else changed)
        return rows.single()
    }
    override suspend fun listLocalRelays() = rows
    override suspend fun deleteLocalRelay(id: String) {
        rows = rows.filterNot { it.id == id }
    }
}

internal class RelayTestGateway(private val relay: RelayProfile) : BackendTestGateway() {
    val saved = RelayUpsertResponse(true, relay)
    val removed = RelayListResponse(false, error = "failure")
    val probed = RelayTestResponse(true, note = "server note")
    override suspend fun patchRelayEffort(id: String, reasoningEffort: String) =
        saved.also { assertEquals(relay.id to "low", id to reasoningEffort) }
    override suspend fun patchRelayProtocol(id: String, protocol: String) =
        saved.also { assertEquals(relay.id to "anthropic", id to protocol) }
    override suspend fun patchRelaySystemPromptMode(id: String, systemPromptMode: String) =
        saved.also { assertEquals(relay.id to "user_turn", id to systemPromptMode) }
    override suspend fun testRelay(id: String?, protocol: String, baseUrl: String, apiKey: String?) = probed.also {
        assertEquals(listOf(relay.id, relay.protocol, relay.baseUrl, null), listOf(id, protocol, baseUrl, apiKey))
    }
    override suspend fun deleteRelay(id: String) = removed.also { assertEquals(relay.id, id) }
}
