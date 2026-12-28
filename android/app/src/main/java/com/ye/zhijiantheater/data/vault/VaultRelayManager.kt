package com.ye.zhijiantheater.data.vault

import com.ye.zhijiantheater.data.model.RelayProfile
import com.ye.zhijiantheater.data.relay.*
import com.ye.zhijiantheater.data.workspace.AppEdition
import java.io.IOException

internal fun localDecryptionFailure(): DirectRelayTestResult {
    val diagnostic = ByokDiagnostic("本机密钥库无法解密", "本机安全密钥可能已失效或重置，请删除该配置后重新添加。",
        ByokRecoveryAction.REPASTE_KEY, "重新配置接口")
    return DirectRelayTestResult(false, diagnostic = diagnostic, errorMessage = diagnostic.explanation)
}

internal class VaultRelayManager(
    private val credentials: VaultRelayCredentialStore,
    private val activeOwner: () -> String,
    private val currentGateway: () -> String,
    private val relayClient: () -> DirectRelayClient,
) : RelayCacheDiagnosticsPort {
    suspend fun listLocalRelays() = credentials.listMaskedProfiles(activeOwner())

    suspend fun upsertLocalRelay(id: String?, name: String, protocol: String, baseUrl: String, apiKey: String?,
        defaultModel: String, models: List<String>, reasoningEffort: String, temperature: Double?, maxTokens: Int?,
        enabled: Boolean, systemPromptMode: String) =
        credentials.upsertLocalProfile(activeOwner(), id, name, protocol, baseUrl, apiKey, defaultModel, models,
            reasoningEffort, temperature, maxTokens, enabled, systemPromptMode)

    suspend fun patchLocalRelay(id: String, reasoningEffort: String?, protocol: String?,
        systemPromptMode: String?) =
        credentials.patchLocalProfile(activeOwner(), id, reasoningEffort, protocol, systemPromptMode)

    suspend fun deleteLocalRelay(id: String) = credentials.deleteCredential(id, activeOwner())

    suspend fun testAdhocRelay(protocol: String, baseUrl: String, apiKey: String) =
        relayClient().testConnection(DirectRelayProtocol.fromWire(protocol),
            ByokProviderCatalog.validateBaseUrl(baseUrl, AppEdition.requireHttpsRelay).getOrThrow(), apiKey)

    suspend fun testLocalRelay(id: String): DirectRelayTestResult {
        val credential = try {
            credentials.resolveLocalCredential(activeOwner(), id)
        } catch (invalid: VaultCryptoException) {
            return localDecryptionFailure()
        } catch (invalid: IOException) {
            return localDecryptionFailure()
        }
        if (credential == null) {
            val diagnostic = ByokErrorTranslator.translateHttp(401, "", "")
            return DirectRelayTestResult(false, diagnostic = diagnostic, errorMessage = diagnostic.explanation)
        }
        val url = ByokProviderCatalog.validateBaseUrl(credential.profile.baseUrl, AppEdition.requireHttpsRelay)
        val protocol = DirectRelayProtocol.fromWireOrNull(credential.profile.protocol)
        if (url.isFailure || protocol == null) {
            val diagnostic = ByokDiagnostic("请检查接口设置", url.exceptionOrNull()?.message ?: "无法识别接口协议",
                ByokRecoveryAction.OPEN_ADVANCED, "检查接口设置")
            return DirectRelayTestResult(false, diagnostic = diagnostic, errorMessage = diagnostic.explanation)
        }
        return relayClient().testConnection(protocol, url.getOrThrow(), credential.apiKey)
    }

    override val cacheOwnerKey: String get() = currentGateway().trim()

    override suspend fun readRelayCacheSnapshot(target: RelayCacheIdentity): RelayChannelCacheSnapshot {
        require(target.channel.ownerKey == activeOwner()) { "工作区已变化" }
        return relayClient().capabilities.snapshot(target)
    }

    override suspend fun updateRelayCachePreference(
        target: RelayCacheIdentity,
        stickyRoutingPref: RelayCacheHintPref?,
        cacheControlPref: RelayCacheHintPref?,
    ): RelayChannelCacheSnapshot {
        val channel = target.channel
        require(channel.ownerKey == activeOwner()) { "工作区已变化" }
        val credential = credentials.resolveLocalCredential(channel.ownerKey, channel.profileId)
        requireSafeRelayTarget(target.modelId, channel.endpointUrl, credential?.apiKey.orEmpty())
        require(channel.ownerKey == activeOwner()) { "工作区已变化" }
        relayClient().capabilities.setPreferences(channel, stickyRoutingPref, cacheControlPref)
        return relayClient().capabilities.snapshot(target)
    }

    override suspend fun probeLocalRelayCache(profile: RelayProfile, modelOverride: String?, ownerKey: String): DirectRelayProbeOutcome {
        val owner = ownerKey
        if (owner.isBlank()) {
            return DirectRelayProbeOutcome(false, errorMessage = "尚未选择工作区，无法运行体检。")
        }
        if (owner != cacheOwnerKey) return DirectRelayProbeOutcome(false, errorMessage = "工作区已变化")
        val protocol = DirectRelayProtocol.fromWireOrNull(profile.protocol)
            ?: return DirectRelayProbeOutcome(false, errorMessage = "无法识别接入协议")
        val endpoint = DirectRelayCachePolicy.normalizeChannelEndpoint(protocol, profile.baseUrl)
            ?: return DirectRelayProbeOutcome(false, errorMessage = "接口地址为空或无效，请先重新导出密钥至本机。")
        val credential = try {
            credentials.resolveLocalCredential(owner, profile.id)
        } catch (invalid: VaultCryptoException) {
            return DirectRelayProbeOutcome(false, errorMessage = "本机安全密钥无法解密，请删除该配置后重新添加。")
        } catch (invalid: IOException) {
            return DirectRelayProbeOutcome(false, errorMessage = "本机安全密钥读取失败，请重新配置该接口。")
        }
        if (credential == null) {
            return DirectRelayProbeOutcome(
                false,
                errorMessage = "未找到本机直连密钥；请在本机工作区使用，或先导出密钥至本机金库。",
            )
        }
        if (endpoint != DirectRelayCachePolicy.normalizeChannelEndpoint(protocol, credential.profile.baseUrl)) {
            return DirectRelayProbeOutcome(
                false,
                errorMessage = "站点接口地址与本机已存密钥不一致，请先重新同步或导出密钥至本机。",
            )
        }
        val effectiveProfile = credential.profile.copy(
            protocol = protocol.wire,
            systemPromptMode = profile.systemPromptMode.ifBlank { credential.profile.systemPromptMode },
            defaultModel = profile.defaultModel.ifBlank { credential.profile.defaultModel },
            models = profile.models.ifEmpty { credential.profile.models },
        )
        val targetModel = modelOverride?.trim()?.takeIf(String::isNotBlank)
            ?: effectiveProfile.defaultModel.trim().takeIf(String::isNotBlank)
            ?: effectiveProfile.models.firstOrNull { it.isNotBlank() }?.trim().orEmpty()
        if (owner != cacheOwnerKey) return DirectRelayProbeOutcome(false, errorMessage = "工作区已变化")
        return try {
            requireSafeRelayTarget(targetModel, profile.baseUrl, credential.apiKey)
            DirectRelayCacheProbe(relayClient()).run(effectiveProfile, credential.apiKey, targetModel, ownerKey = owner)
        } catch (invalid: IOException) {
            DirectRelayProbeOutcome(false, errorMessage = "模型 ID 或接口地址含敏感凭据，请检查中转配置")
        }
    }
}
