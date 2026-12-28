package com.ye.zhijiantheater.data.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class MountReceiptCoverage {
    @SerialName("complete") COMPLETE,
    @SerialName("partial") PARTIAL,
    @SerialName("unavailable") UNAVAILABLE,
}

@Serializable
enum class MountDelivery {
    @SerialName("injected") INJECTED,
    @SerialName("added") ADDED,
    @SerialName("reused") REUSED,
    @SerialName("unknown") UNKNOWN,
}

@Serializable
enum class MountReceiptCore {
    @SerialName("injected") INJECTED,
    @SerialName("cleared") CLEARED,
    @SerialName("none") NONE,
    @SerialName("unknown") UNKNOWN,
}

@Serializable
data class MountLoreItem(
    val id: String = "",
    val title: String = "",
    val delivery: MountDelivery = MountDelivery.UNKNOWN,
)

@Serializable
data class MountEpisodeItem(
    val cardId: String = "",
    val revision: Long = 0L,
    val title: String = "",
    val delivery: MountDelivery = MountDelivery.UNKNOWN,
)

@Serializable
data class MountDirectorNoteItem(
    val kind: String = "",
    val summary: String = "",
)

@Serializable
data class MountDirectorNotes(
    val count: Int = 0,
    val items: List<MountDirectorNoteItem> = emptyList(),
)

@Serializable
data class MountReceipt(
    val version: Int = 1,
    val channel: String = "offline",
    val coverage: MountReceiptCoverage = MountReceiptCoverage.UNAVAILABLE,
    val lore: List<MountLoreItem> = emptyList(),
    val episodes: List<MountEpisodeItem> = emptyList(),
    val core: MountReceiptCore = MountReceiptCore.NONE,
    val directorNotes: MountDirectorNotes? = null,
    val guards: List<String> = listOf(
        "assistant_only",
        "no_model_use_claim",
    ),
    val unobservedReasons: List<String> = emptyList(),
) {
    val hasMounts: Boolean get() = lore.isNotEmpty() || episodes.isNotEmpty() ||
        core != MountReceiptCore.NONE || directorNotes?.let { it.count > 0 || it.items.isNotEmpty() } == true ||
        unobservedReasons.isNotEmpty()
}
