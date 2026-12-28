package com.ye.zhijiantheater.data

import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.network.ChatStreamEvent
import com.ye.zhijiantheater.data.persona.MacPlayerPersonaOverlay
import com.ye.zhijiantheater.data.vault.VaultRepository
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonObject

internal class MacPersonaHooks(
    val applyToTheater: suspend (String, String, TheaterResponse) -> TheaterResponse,
    val streamWithPersona: (suspend () -> String, String, (JsonObject?) -> Flow<ChatStreamEvent>) -> Flow<ChatStreamEvent>,
) {
    constructor(vault: VaultRepository?) : this(
        applyToTheater = { owner, project, response ->
            MacPlayerPersonaOverlay.applyToTheater(vault, owner, project, response)
        },
        streamWithPersona = { owner, project, open ->
            MacPlayerPersonaOverlay.streamWithPersona(vault, owner, project, open)
        },
    )
}
