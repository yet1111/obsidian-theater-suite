package com.ye.zhijiantheater.ui

import kotlinx.coroutines.Job
import kotlinx.coroutines.joinAll

internal class TheaterPendingWrites {
    private val lock = Any()
    private val anchorJobs = mutableMapOf<String, Job>()
    private val activePrefWrites = mutableSetOf<Job>()
    fun track(job: Job) {
        synchronized(lock) { activePrefWrites += job }
        job.invokeOnCompletion { synchronized(lock) { activePrefWrites -= job } }
    }
    fun replaceAnchor(key: String, job: Job) {
        val old = synchronized(lock) { anchorJobs.put(key, job) }
        job.invokeOnCompletion { synchronized(lock) { anchorJobs.remove(key, job) } }
        old?.cancel()
    }
    fun clearAnchors() {
        val previous = synchronized(lock) { anchorJobs.values.toList().also { anchorJobs.clear() } }
        previous.forEach { it.cancel() }
    }
    fun snapshot() = synchronized(lock) { anchorJobs.values + activePrefWrites }
    suspend fun finish() = snapshot().joinAll()
}
