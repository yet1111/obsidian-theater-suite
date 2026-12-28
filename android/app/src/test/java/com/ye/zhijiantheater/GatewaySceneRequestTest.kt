package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.ConnectionConfig
import com.ye.zhijiantheater.data.model.SceneShot
import com.ye.zhijiantheater.data.model.SceneProgress
import com.ye.zhijiantheater.data.model.SceneProgressFeed
import com.ye.zhijiantheater.data.model.ProjectMeta
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.workspace.Workspace
import com.ye.zhijiantheater.ui.Async
import com.ye.zhijiantheater.ui.ConnectionState
import com.ye.zhijiantheater.ui.DirectorState
import com.ye.zhijiantheater.ui.ReaderState
import com.ye.zhijiantheater.ui.SceneGeneration
import com.ye.zhijiantheater.ui.SceneProgressLogic
import com.ye.zhijiantheater.ui.SceneSuccess
import com.ye.zhijiantheater.ui.SessionState
import com.ye.zhijiantheater.ui.SheetState
import com.ye.zhijiantheater.ui.TheaterUiState
import com.ye.zhijiantheater.data.network.GatewayAuthException
import com.ye.zhijiantheater.data.network.GatewayHttpException
import com.ye.zhijiantheater.data.network.UnconfirmedSceneException
import com.ye.zhijiantheater.data.network.GatewayClient
import com.ye.zhijiantheater.data.network.GatewayConnectionPreferences
import com.ye.zhijiantheater.data.network.GatewayTransport
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Test

class GatewaySceneRequestTest {
    private class Prefs : GatewayConnectionPreferences {
        override suspend fun current() = ConnectionConfig()
        override suspend fun saveConnection(
            primaryUrl: String, lanUrl: String, accessKey: String, gatewayId: String, legacySealRequired: Boolean,
        ) = Unit
        override suspend fun setGatewayId(gatewayId: String) = Unit
        override suspend fun updateLanUrl(lanUrl: String) = Unit
    }

    private class Reply(private val socket: Socket, val accept: String?) {
        var extra = ""
        fun awaitCancellation(progress: String) {
            val header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().apply {
                write((header + progress).toByteArray())
                flush()
            }
            assertEquals(-1, socket.getInputStream().read())
        }
        fun pauseAfter(progress: String, terminal: String, release: CountDownLatch) {
            val header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().apply {
                write((header + progress).toByteArray())
                flush()
                assertTrue(release.await(5, TimeUnit.SECONDS))
                write(terminal.toByteArray())
                flush()
            }
        }
        fun reply(body: String, code: Int = 200, type: String = "text/event-stream") {
            val bytes = body.toByteArray()
            val headers = "HTTP/1.1 $code Test\r\nContent-Type: $type; charset=utf-8\r\n" +
                "${extra}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().apply {
                write(headers.toByteArray())
                write(bytes)
                flush()
            }
        }
    }

    private fun handle(socket: Socket, respond: (Reply) -> Unit) {
        socket.soTimeout = 3000
        val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
        assertEquals("POST /__app_api/scene/generate HTTP/1.1", input.readLine())
        val headers = generateSequence { input.readLine()?.takeIf(String::isNotEmpty) }
            .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
        assertEquals("test-only", headers["x-agy-app-key"])
        val body = CharArray(headers.getValue("content-length").toInt())
        var read = 0
        while (read < body.size) {
            val next = input.read(body, read, body.size - read)
            require(next > 0)
            read += next
        }
        assertTrue(body.concatToString().contains("\"project\":\"book\""))
        respond(Reply(socket, headers["accept"]))
    }

    private fun fixture(respond: (Reply) -> Unit, verify: suspend (GatewayClient) -> Unit) = runBlocking {
        val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val count = AtomicInteger()
        val failures = CopyOnWriteArrayList<Throwable>()
        val worker = Thread {
            while (!server.isClosed) {
                val socket = try { server.accept() } catch (_: IOException) { break }
                count.incrementAndGet()
                socket.use { runCatching { handle(it, respond) }.exceptionOrNull()?.let(failures::add) }
            }
        }.apply { isDaemon = true; start() }
        try {
            val client = GatewayClient(GatewayTransport(Prefs()))
            client.updateRuntimeCredentials("http://127.0.0.1:${server.localPort}", "", "test-only")
            verify(client)
        } finally {
            server.close()
            worker.join(3500)
            failures.firstOrNull()?.let { throw it }
            assertEquals("A billable scene must never be replayed", 1, count.get())
        }
    }

    private val success = """{"ok":true,"scene":{"id":"sc_test","sessionId":"s1"}}"""
    private val report = """{"stage":"receiving","bytes":4085077}"""
    private fun frame(event: String, data: String) = "event: $event\ndata: $data\n\n"

    @Test fun aSinglePostReceivesProgressAndThenTheScene() = fixture({
        assertEquals("text/event-stream", it.accept)
        it.reply(frame("progress", report) + frame("result", success))
    }) { client ->
        val result = client.generateScene("book", "s1", shot = SceneShot(aspect = "portrait"))
        assertEquals("sc_test", result.scene?.id)
    }

    @Test fun earlierGatewayJsonDoesNotRequireASecondRequest() = fixture({
        it.reply(success, type = "application/json")
    }) { client ->
        assertEquals("sc_test", client.generateScene("book", "s1").scene?.id)
    }

    @Test fun cancellationClosesThePendingCallAndIsNotAnUnknownResult() {
        fixture({ it.awaitCancellation(frame("progress", report)) }) { client ->
            coroutineScope {
                val feed = SceneProgressFeed()
                val observed = CompletableDeferred<Throwable?>()
                val job = launch(feed) {
                    val cause = runCatching { client.generateScene("book", "s1") }.exceptionOrNull()
                    observed.complete(cause)
                }
                withTimeout(3000) { feed.updates.first { it is SceneProgress.Receiving } }
                job.cancel()
                // Observe the client boundary. Awaiting an already-cancelled Job alone would mask a wrong exception.
                val err = withTimeout(2000) { observed.await() }
                assertTrue(err is CancellationException)
                assertFalse(err is kotlinx.coroutines.TimeoutCancellationException)
            }
        }
    }

    @Test fun nonJsonBadGatewayIsAnHttpError() = fixture({
        it.reply("<html>unavailable</html>", 502, "text/html")
    }) { client ->
        val err = runCatching { client.generateScene("book", "s1") }.exceptionOrNull()
        assertTrue(err is GatewayHttpException)
        assertTrue(err?.message.orEmpty().contains("502"))
        assertFalse(err?.message.orEmpty().contains("<html>"))
    }

    @Test fun invalidTerminalNeverLooksLikeConfirmedFailureOrSuccess() {
        for (raw in listOf(
            "{", "{}", """{"ok":true}""", """{"ok":true,"scene":{"id":"  "}}""",
            """{"ok":false}""", """{"error":"missing ok"}""", """{"ok":false,"error":" "}""",
            """{"ok":true,"scene":{"id":44}}""", """{"ok":true,"scene":{"id":"id"},"status":502}""",
        )) {
            fixture({ it.reply(frame("progress", report) + frame("result", raw)) }) { client ->
                val err = runCatching { client.generateScene("book", "s1") }.exceptionOrNull()
                assertTrue("missing typed uncertainty for " + raw, err is UnconfirmedSceneException)
                assertTrue("missing uncertainty warning for " + raw, err?.message.orEmpty().contains("重复扣费"))
            }
        }
    }

    @Test fun structuredBusyBeforeStreamingSurvives() = fixture({
        it.reply("""{"ok":false,"error":"正在绘制"}""", 429, "application/json")
    }) { client ->
        assertEquals("正在绘制", client.generateScene("book", "s1").error)
    }

    @Test fun authErrorIsNotReplayed() = fixture({ it.reply("{}", 401, "application/json") }) { client ->
        val failure = runCatching { client.generateScene("book", "s1") }.exceptionOrNull()
        assertTrue(failure is GatewayAuthException)
    }

    @Test fun emptyStreamNeverCountsAsSuccessOrRetries() = fixture({
        it.reply(frame("progress", report))
    }) { client ->
        val failure = runCatching { client.generateScene("book", "s1") }.exceptionOrNull()
        assertTrue(failure is IOException)
        assertTrue(failure?.message.orEmpty().contains("剧照册"))
    }

    @Test fun temporaryServerErrorCannotReplayAnImagePost() = fixture({
        it.extra = "Retry-After: 0\r\n"
        it.reply("""{"ok":false,"error":"busy"}""", 503, "application/json")
    }) { client ->
        assertFalse(client.generateScene("book", "s1").ok)
    }

    @Test fun progressIsVisibleBeforeTerminalAndMatchesTheActualLabel() {
        val release = CountDownLatch(1)
        fixture({ it.pauseAfter(": keepalive\n\n" + frame("progress", report), frame("result", success), release) }) { client ->
            coroutineScope {
                val feed = SceneProgressFeed()
                val result = async(feed) { client.generateScene("book", "s1") }
                try {
                    val update = withTimeout(3500) { feed.updates.first { it is SceneProgress.Receiving } }
                    assertEquals("正在接收剧照 · 4.1 MB", SceneProgressLogic.label(update))
                    assertFalse(result.isCompleted)
                } finally {
                    release.countDown()
                }
                assertEquals("sc_test", result.await().scene?.id)
            }
        }
    }

    @Test fun optionalBadProgressCannotMaskTheTerminalError() = fixture({
        val before = frame("progress", """{"stage":"downloading","bytes":125000}""")
        val junk = frame("progress", "{") + frame("progress", """{"stage":"receiving","bytes":-1}""")
        it.reply(before + junk + frame("result", """{"ok":false,"status":400,"error":"下载停滞"}"""))
    }) { client ->
        val feed = SceneProgressFeed()
        val res = withContext(feed) { client.generateScene("book", "s1") }
        assertFalse(res.ok)
        assertEquals("下载停滞", res.error)
        assertEquals("正在下载图片 · 125 KB", SceneProgressLogic.label(feed.updates.value))
    }

    private val original = SheetState.SceneStudio("message", "still")
    private val workspace = Workspace.Mac("gateway")
    private val generation = SceneGeneration(workspace, "book", "s1", original, 7)
    private fun view(
        sheet: SheetState = original,
        book: String = "book",
        session: String = "s1",
        ws: Workspace = workspace,
    ) = TheaterUiState(
        director = generation.begin(DirectorState(sceneCustomNote = "新的草稿")),
        reader = ReaderState(sheet = sheet),
        connection = ConnectionState(workspace = ws),
        session = SessionState(theater = TheaterResponse(project = ProjectMeta(id = book), activeSessionId = session)),
    )

    @Test fun failureAfterClosingWarnsAndReopeningTheSameShotRecallsItOnlyOnce() {
        val closed = view(SheetState.None)
        val failure = generation.failure(closed, 7, UnconfirmedSceneException())
        assertTrue(failure.toast.orEmpty().contains("重复扣费"))
        assertFalse(failure.director.sceneState.isLoading)
        val different = SceneProgressLogic.opened(failure.director, closed, 7, original.copy(regenerateOfSceneId = "other"))
        assertNull(different.sceneError)
        val same = SceneProgressLogic.opened(different, closed, 7, original.copy())
        assertEquals(failure.toast, same.sceneError)
        assertNull(SceneProgressLogic.opened(same, closed, 7, original.copy()).sceneError)
        assertNull(SceneProgressLogic.opened(failure.director, closed, 8, original).sceneError)
        assertEquals("新的草稿", same.sceneCustomNote)
    }

    @Test fun reopenedStudioReceivesWarningButNeverClosesOrOpensTheOldImage() {
        val reopened = view(original.copy())
        val failure = generation.failure(reopened, 7, UnconfirmedSceneException())
        assertTrue(failure.toast.orEmpty().contains("重复扣费"))
        assertEquals(failure.toast, failure.director.sceneError)
        assertEquals("新的草稿", failure.director.sceneCustomNote)
        assertNull(SceneProgressLogic.opened(failure.director, reopened, 7, original).sceneError)
        assertEquals(SceneSuccess.ALBUM, generation.success(reopened, 7))
        assertEquals(SceneSuccess.LIGHTBOX, generation.success(view(), 7))
        assertEquals(SceneSuccess.ALBUM, generation.success(view(SheetState.None), 7))
        val otherTarget = view(original.copy(targetMsgId = "other"))
        val previous = generation.failure(otherTarget, 7, UnconfirmedSceneException())
        assertNull(previous.director.sceneError)
        assertTrue(previous.toast.orEmpty().contains("重复扣费"))
        assertEquals("接收超时", generation.failure(view(SheetState.None), 7, IOException("接收超时")).toast)
    }

    @Test fun aDefaultShotAndAnExplicitShotMatchOnlyUntilTheLatestStoryChanges() {
        val explicit = SheetState.SceneStudio("m1")
        val shot = SceneGeneration(workspace, "book", "s1", explicit, 7)
        val automatic = SheetState.SceneStudio()
        val book = TheaterResponse(
            project = ProjectMeta(id = "book"), activeSessionId = "s1",
            messages = listOf(TheaterMessage(id = "m1", text = "雨夜"), TheaterMessage(id = "note", text = "说明", isOoc = true)),
        )
        val closed = view(SheetState.None).copy(
            director = shot.begin(DirectorState()), session = SessionState(theater = book),
        )
        val failed = shot.failure(closed, 7, UnconfirmedSceneException())
        val updated = book.copy(messages = book.messages + TheaterMessage(id = "m2", text = "晴天"))
        val later = closed.copy(session = SessionState(theater = updated))
        val other = SceneProgressLogic.opened(failed.director, later, 7, automatic)
        assertNull(other.sceneError)
        assertEquals(failed.toast, SceneProgressLogic.opened(other, closed, 7, automatic).sceneError)
        val reopened = closed.copy(reader = ReaderState(sheet = automatic))
        assertEquals(failed.toast, shot.failure(reopened, 7, UnconfirmedSceneException()).director.sceneError)
        val fromLatest = SceneGeneration(workspace, "book", "s1", automatic, 7, book)
        val newer = later.copy(director = fromLatest.begin(DirectorState()), reader = ReaderState(sheet = automatic.copy()))
        val missed = fromLatest.failure(newer, 7, UnconfirmedSceneException())
        assertNull(missed.director.sceneError)
        assertTrue(missed.toast.orEmpty().contains("上一张"))
        assertTrue(SceneProgressLogic.opened(missed.director, newer, 7, explicit).sceneError.orEmpty().contains("重复扣费"))
    }

    @Test fun aLegacyRedrawDoesNotTakeOverANewStudio() {
        val redraw = SceneGeneration(workspace, "book", "s1", null, 7)
        val newer = view().copy(director = redraw.begin(DirectorState()))
        assertEquals(SceneSuccess.ALBUM, redraw.success(newer, 7))
        assertNull(redraw.failure(newer, 7, IOException("接收超时")).director.sceneError)
    }

    @Test fun staleOwnerOrNewContextCannotProduceWarningsOrSuccessNotices() {
        val next = SceneGeneration(workspace, "book", "s1", original, 7).begin(DirectorState())
        val superseded = view().copy(director = next)
        val failure = generation.failure(superseded, 7, UnconfirmedSceneException())
        assertSame(next, failure.director)
        val previous = generation.failure(view(SheetState.None), 7, UnconfirmedSceneException())
        for (state in listOf(
            view(book = "other"), view(session = "s2"), view(ws = Workspace.Mac("other")),
            view(ws = Workspace.Local("local")), view().copy(session = SessionState()),
        )) {
            val failed = generation.failure(state, 7, UnconfirmedSceneException())
            assertNull(failed.toast)
            assertNull(failed.director.sceneError)
            assertNull(SceneProgressLogic.opened(previous.director, state, 7, original).sceneError)
            assertEquals(SceneSuccess.SILENT, generation.success(state, 7))
        }
        assertNull(failure.toast)
        assertEquals(SceneSuccess.SILENT, generation.success(superseded, 7))
        assertEquals(SceneSuccess.SILENT, generation.success(view(), 8))
        assertNull(generation.failure(view(), 8, UnconfirmedSceneException()).toast)
    }

    @Test fun progressAndLateResultsBelongOnlyToTheOriginatingStudio() {
        val workspace = Workspace.Mac("gateway")
        val sheet = SheetState.SceneStudio("m1")
        val first = SceneGeneration(workspace, "book", "s1", sheet, 10)
        val next = SceneGeneration(workspace, "book", "s2", sheet.copy(), 11)
        val loading = first.begin(DirectorState())
        assertSame(loading, next.begin(loading))
        fun view(book: String = "book", session: String = "s1", ws: Workspace = workspace) = TheaterUiState(
            director = loading, reader = ReaderState(sheet = sheet), connection = ConnectionState(workspace = ws),
            session = SessionState(theater = TheaterResponse(project = ProjectMeta(id = book), activeSessionId = session)),
        )
        assertTrue(first.attached(view(), 10))
        assertSame(first.feed.updates, first.visibleProgress(view(), sheet))
        assertNull(first.visibleProgress(view(), sheet.copy()))
        assertFalse(first.attached(view(), 11))
        assertFalse(first.attached(view().copy(reader = ReaderState(sheet = sheet.copy())), 10))
        for (other in listOf(view("other"), view(session = "s2"), view(ws = Workspace.Local("local")))) {
            assertNull(first.visibleProgress(other, sheet))
            assertFalse(first.attached(other, 10))
        }
        val idle = first.finish(loading, Async.Idle)
        assertNull(idle.sceneGeneration)
        val newer = next.begin(idle.copy(sceneCustomNote = "晴天"))
        first.feed.report(SceneProgress.Receiving(9000))
        assertSame(newer, first.finish(newer, Async.Error("过期")))
        assertSame(newer, first.finish(newer, Async.Success(Unit)))
        assertEquals("晴天", newer.sceneCustomNote)
        assertEquals(SceneProgress.Starting, next.feed.updates.value)
    }
}
