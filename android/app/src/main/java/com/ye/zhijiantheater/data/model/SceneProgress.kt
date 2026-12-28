package com.ye.zhijiantheater.data.model

import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

sealed interface SceneProgress {
    data object Starting : SceneProgress
    data object Preparing : SceneProgress
    data object Drawing : SceneProgress
    data class Receiving(val bytes: Long) : SceneProgress
    data class Downloading(val bytes: Long) : SceneProgress
    data object Saving : SceneProgress
}

/** One generation owns this channel. It follows that coroutine across backends, never the next request. */
internal class SceneProgressFeed :
    AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<SceneProgressFeed>

    private val mutable = MutableStateFlow<SceneProgress>(SceneProgress.Starting)
    val updates = mutable.asStateFlow()

    internal fun report(progress: SceneProgress) {
        mutable.value = progress
    }
}
