package com.ye.zhijiantheater.ui

import com.ye.zhijiantheater.util.TheaterLog
import com.ye.zhijiantheater.data.ColophonBuilder
import com.ye.zhijiantheater.data.TheaterRepository
import com.ye.zhijiantheater.data.model.SessionSource
import com.ye.zhijiantheater.data.model.RecapGuardLogic
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.UnifiedSession
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

internal class SessionActionsCoordinator(
    private val host: TheaterCoordinatorHost,
    private val repo: SendGatewayPort,
    private val lastStoryTurn: (TheaterResponse) -> String,
) {
    private val sessionWriter = host.sessionWriter

    constructor(host: TheaterCoordinatorHost, repo: TheaterRepository, lastStoryTurn: (TheaterResponse) -> String) :
        this(host, RepositorySendGateway(repo), lastStoryTurn)

    fun create(title: String?, archiveOld: Boolean, recapOverride: String?) {
        val theater = sessionWriter.state.value.session.theater ?: return
        val nav = host.navigationId
        val recap = when {
            recapOverride == null -> lastStoryTurn(theater)
            RecapGuardLogic.context(theater) != null -> recapOverride
            // A read-only chapter forwards its actual last turn through the same override callback.
            else -> recapOverride.takeIf { it == ColophonBuilder.lastStoryTurn(theater).takeLast(2600) }.orEmpty()
        }
        val model = host.effectiveModel()
        val source = SessionSource.fromWire(theater.activeSource)
        val archive = archiveOld && theater.activeSessionId.isNotBlank() &&
            (!sessionWriter.state.value.connection.standaloneMode || source == SessionSource.LOCAL) &&
            (source == SessionSource.DESKTOP || theater.messages.isNotEmpty())
        sessionWriter.updateSession { it.copy(showNewSessionDialog = false) }
        host.emitEffect(TheaterEffect.CloseOverlaysForSeal)
        host.scope.launch {
            try {
                val archived = host.createNextSession(repo, theater, nav, title, model, recap, archive)
                val message = when {
                    !archive -> "已开启空白新局，等你先开口"
                    archived -> "已归档旧窗并开启空白新局，等你先开口"
                    else -> "已开启空白新局，旧章节可手动归档"
                }
                host.showToast(message)
            } catch (ce: CancellationException) {
                throw ce
            } catch (error: Exception) {
                host.showToast(error.message ?: "开新局失败")
            }
        }
    }

    fun rename(session: UnifiedSession, newTitle: String) {
        val title = newTitle.trim()
        if (title.isBlank()) return
        host.scope.launch {
            try {
                val response = repo.updateSession(session.id, session.source, title = title)
                check(response.ok) { response.error ?: "改名失败" }
                host.showToast("已改名为「$title」")
                host.refreshTheater(silent = true)
            } catch (ce: CancellationException) {
                throw ce
            } catch (error: Exception) {
                host.showToast(error.message ?: "改名失败")
            }
        }
    }

    fun toggleArchive(session: UnifiedSession) {
        host.scope.launch {
            try {
                val archived = !session.archived
                val response = repo.updateSession(session.id, session.source, archived = archived)
                check(response.ok) { response.error ?: "归档操作失败" }
                host.showToast(if (archived) "已归档章节" else "已恢复章节")
                host.refreshTheater(silent = true)
            } catch (ce: CancellationException) {
                throw ce
            } catch (error: Exception) {
                host.showToast(error.message ?: "归档操作失败")
            }
        }
    }
}

/** Persist the successor before archiving its predecessor. Navigation only owns the final UI handoff. */
internal suspend fun TheaterCoordinatorHost.createNextSession(
    repo: SendGatewayPort,
    original: TheaterResponse,
    nav: Long,
    title: String?,
    model: String,
    recap: String,
    archiveOld: Boolean,
    archiveVersion: Int? = null,
    beforeArchive: () -> Unit = {},
): Boolean {
    val projectId = original.project.id
    val oldSessionId = original.activeSessionId
    val session = try {
        val version = archiveVersion ?: original.project.version ?: original.recapVersion ?: original.recap?.version
        val guardedRecap = recap.takeIf { RecapGuardLogic.shouldInjectRecap(it, projectVersion = version) }
        val response = repo.createSession(projectId, title, model, guardedRecap, sourceHint = original.activeSource)
        val created = response.session
        check(response.ok && created != null) { response.error ?: "创建空白新局失败" }
        created
    } catch (ce: CancellationException) {
        throw ce
    } catch (failure: Exception) {
        if (isSessionVisible(projectId, oldSessionId)) {
            loadTheaterInternal(projectId, oldSessionId, original.activeSource, silent = true)
        }
        throw failure
    }
    val archived = if (archiveOld) {
        beforeArchive()
        try {
            repo.updateSession(oldSessionId, original.activeSource, archived = true).ok
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("SessionActionsCoordinator", "archive_failed", err)
            false
        }
    } else false
    if (navigationId == nav && isSessionVisible(projectId, oldSessionId)) {
        desiredSessionId = session.id
        val createdSource = session.source.ifBlank { SessionSource.APP.wire }
        desiredSource = createdSource
        sessionWriter.updateSession {
            it.copy(
                loadedMessageLimit = 80,
                returnRecap = null,
                editingLastUserMsgId = null,
                swipeBusyMsgId = null,
            )
        }
        loadTheaterInternal(projectId, session.id, createdSource, silent = false)
    }
    return archived
}
