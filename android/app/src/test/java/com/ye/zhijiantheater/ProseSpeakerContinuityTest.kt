package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.CastMember
import com.ye.zhijiantheater.data.model.GalleryItem
import com.ye.zhijiantheater.data.model.StoryRecap
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.components.StreamingSpeakerTracker
import com.ye.zhijiantheater.ui.components.readerCastCards
import com.ye.zhijiantheater.ui.components.recapSpeakerPlan
import com.ye.zhijiantheater.ui.screens.reader.TheaterAction
import com.ye.zhijiantheater.ui.screens.reader.speakerPortraitAction
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.data.model.ProjectMeta
import com.ye.zhijiantheater.data.model.RecapOrigin
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.UnifiedSession
import com.ye.zhijiantheater.ui.components.ProseCastRoster
import com.ye.zhijiantheater.ui.components.ProseSpeakerSnapshot
import com.ye.zhijiantheater.ui.components.buildProseCastRoster
import com.ye.zhijiantheater.ui.components.buildSessionSpeakerPlan
import com.ye.zhijiantheater.ui.components.layoutSpeakerParagraph
import com.ye.zhijiantheater.ui.components.parseTheaterParagraphs
import com.ye.zhijiantheater.ui.components.resolveMemberPortraitPath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProseSpeakerContinuityTest {
    private val gallery = listOf(
        GalleryItem(
            filename = "人设图/白思雨_01_南港职场_齐肩短发.png",
            label = "白思雨",
            thumbUrl = "/thumb/siyu",
            fullUrl = "/full/siyu",
        ),
        GalleryItem(
            filename = "人设图/苏明玥_12楼会议室_暖金夕照.png",
            label = "苏明玥",
            thumbUrl = "/thumb/su",
            fullUrl = "/full/su",
        ),
    )

    @Test fun emptyThumbnailNeverMatchesAnotherPersonsLargePortrait() {
        if (!AppEdition.allowMacGateway) return
        val member = roster().supporting.first { it.name == "白思雨" }
        val other = GalleryItem(filename = "宋飞燕_01.jpg", fullUrl = "/full/song")
        assertEquals("/full/siyu", resolveMemberPortraitPath(member, listOf(other) + gallery)?.fullUrl)
        assertNull(resolveMemberPortraitPath(member, listOf(other)))
    }

    @Test fun aGroupShotCannotBecomeASpeaker() {
        if (!AppEdition.allowMacGateway) return
        val roster = buildProseCastRoster(
            "王露", "陈小满", "候车", "", listOf(GalleryItem("双人_01_公园.jpg"), GalleryItem("合影_02_走廊.png")),
            emptyList(),
        ) { it }
        assertTrue(roster.supporting.isEmpty())
    }

    @Test fun streamedRecapAndFinalAgreeThroughTurnChangesAndBufferReplacement() {
        if (!AppEdition.allowMacGateway) return
        val cast = roster()
        val first = "白思雨把纸杯放到桌上。"
        val mixed = first + "\r\n\r\n“没外人。”\n\n苏明玥推门进来：“聊什么呢？”"
        val tracker = StreamingSpeakerTracker(cast, null)
        for (end in 0..mixed.length) {
            val plan = tracker.plan(mixed, end)
            if (end < 2) assertNull(plan.headerSpeaker)
            if (end >= first.length) assertEquals("白思雨", plan.headerSpeaker?.name)
        }
        val message = TheaterMessage(id = "a", role = "assistant", text = mixed)
        val th = TheaterResponse(messages = listOf(message))
        val settled = buildSessionSpeakerPlan(th, cast).byMessageId.getValue("a")
        assertEquals(settled, tracker.plan(mixed, mixed.length))
        assertEquals(settled, recapSpeakerPlan(TheaterResponse(recap = StoryRecap(text = mixed)), cast))
        assertEquals(listOf("苏明玥"), badgesFor(mixed, cast, settled.proseSeed))
        val changed = "苏明玥说：“等我一下。”\n\n白思雨点点头：“好。”"
        assertNull(tracker.plan(changed, changed.length).headerSpeaker)
        assertNull(tracker.plan(mixed, 0).headerSpeaker)
        assertNull(tracker.plan("((白思雨))", 8).headerSpeaker)
        assertEquals("白思雨", tracker.plan(first, first.length).headerSpeaker?.name)
    }

    @Test fun askingAboutSomeoneDoesNotHandThemTheNextLine() {
        if (!AppEdition.allowMacGateway) return
        val cast = roster()
        for (role in listOf("user", "assistant")) {
            val question = if (role == "user") "白思雨呢？" else "苏明玥问：“白思雨呢？”"
            val th = TheaterResponse(messages = listOf(TheaterMessage(id = "u", role = role, text = question)))
            assertNull(buildSessionSpeakerPlan(th, cast).streamingSeed?.pendingReply)
        }
        val direct = TheaterResponse(messages = listOf(TheaterMessage(id = "u", role = "user", text = "白思雨，你呢？")))
        assertEquals("白思雨", buildSessionSpeakerPlan(direct, cast).streamingSeed?.pendingReply?.name)
    }

    @Test fun readerUsesExactOwnerForPrefixedAndOverlappingNamesOnlyInAuthorEdition() {
        val items = listOf(
            GalleryItem("晚风_陈小冬_01.png", thumbUrl = "/thumb/guest", fullUrl = "/full/guest"),
            GalleryItem("林清河_01.png", thumbUrl = "/thumb/lin", fullUrl = "/full/lin"),
            GalleryItem("许安然_01.png", thumbUrl = "/thumb/xu", fullUrl = "/full/xu"),
            GalleryItem("晚风_林清_01.png", thumbUrl = "/thumb/lead", fullUrl = "/full/lead"),
            GalleryItem("许安_01.png", thumbUrl = "/thumb/player", fullUrl = "/full/player"),
        )
        val cast = buildProseCastRoster("林清", "许安", "晚风", "/thumb/lead", items, emptyList()) { it }
        if (!AppEdition.allowMacGateway) {
            assertTrue(cast.supporting.isEmpty())
            return
        }
        val names = listOf("陈小冬", "林清河", "许安然")
        assertEquals(names.toSet(), cast.supporting.map { it.name }.toSet())
        val th = TheaterResponse(gallery = items)
        for ((index, name) in names.withIndex()) {
            val member = requireNotNull(cast.names[name])
            val item = items[index]
            assertEquals(item.thumbUrl, member.avatarUrl)
            assertEquals(TheaterAction.OpenPortrait(item.fullUrl, name, item.filename), speakerPortraitAction(member, cast, th))
        }
    }

    @Test fun askingWhereSomebodyIsDoesNotMakeThemAnswer() {
        val cast = roster()
        fun pending(text: String, role: String = "user"): String? {
            val th = TheaterResponse(messages = listOf(TheaterMessage(id = "q", role = role, text = text)))
            return buildSessionSpeakerPlan(th, cast).streamingSeed?.pendingReply?.name
        }
        if (!AppEdition.allowMacGateway) {
            assertEquals("白思雨", pending("白思雨怎么还没来？"))
            return
        }
        for (question in listOf("白思雨怎么还没来？", "白姐怎么不在？", "白思雨怎么了？", "白思雨到了没？", "白思雨去哪了？")) {
            assertNull(question, pending(question))
            assertNull(question, pending("苏明玥问：“$question”", "assistant"))
            val q = TheaterMessage(id = "q", role = "user", text = question)
            val a = TheaterMessage(id = "a", role = "assistant", text = "“她堵车了。”")
            val plan = buildSessionSpeakerPlan(TheaterResponse(messages = listOf(q, a)), cast)
            assertNull(question, plan.byMessageId.getValue("a").headerSpeaker)
        }
        assertEquals("白思雨", pending("白思雨，你怎么还没来？"))
        assertEquals("白思雨", pending("白姐，怎么还没来？"))
        assertEquals("白思雨", pending("白思雨你在哪？"))
    }

    @Test fun streamedAsideStaysNeutralBeforeClosingAndBeyondThePreviewLength() {
        if (!AppEdition.allowMacGateway) return
        val tracker = StreamingSpeakerTracker(roster(), null)
        for ((open, close) in listOf("((" to "))", "（（" to "））")) {
            val raw = "  " + open + "白思雨说：“先等等。”" + "要讨论的内容。".repeat(32) + close
            for (end in listOf(15, 159, 161, raw.length - 1, raw.length)) {
                val result = tracker.plan(raw, end)
                assertNull(result.headerSpeaker)
                assertNull(result.proseSeed)
            }
            val story = "白思雨把纸杯放下。"
            assertEquals("白思雨", tracker.plan(story, story.length).headerSpeaker?.name)
        }
    }

    @Test fun aDeclaredAliasOutranksAProjectedSurnameButTwoDeclarationsRemainAmbiguous() {
        if (!AppEdition.allowMacGateway) return
        val card = LoreCardItem(title = "白思雨 / 小白", category = "cast")
        val stage = TheaterResponse(moment = StoryMoment(cast = listOf(CastMember("白小青"))))
        val cast = roster(readerCastCards(stage) + card)
        assertEquals("白小青", cast.names["白小青"]?.name)
        assertEquals("白思雨", cast.names["小白"]?.name)
        assertNull(roster(listOf(card, card.copy(title = "白小青 / 小白"))).names["小白"])
    }

    @Test fun headerAndInlineActionsRequireTheExactAvailablePortrait() {
        if (!AppEdition.allowMacGateway) return
        val renamed = GalleryItem("portrait_01.jpg", label = "孙晓", thumbUrl = "/thumb/zhao", fullUrl = "/full/zhao")
        val thumbnail = GalleryItem("王乐_01.png", thumbUrl = "/thumb/wang")
        val th = TheaterResponse(gallery = gallery + renamed + thumbnail, heroineAvatarFile = gallery.last().filename)
        val cast = buildProseCastRoster("苏明玥", "顾言", "秋窗", "hero", th.gallery, emptyList()) { "base$it" }
        val member = requireNotNull(cast.names["孙晓"])
        assertEquals(TheaterAction.OpenPortrait(renamed.fullUrl, "孙晓", renamed.filename), speakerPortraitAction(member, cast, th))
        assertNull(speakerPortraitAction(member, cast, th.copy(gallery = gallery)))
        assertNull(speakerPortraitAction(requireNotNull(cast.names["王乐"]), cast, th))
        assertEquals(TheaterAction.OpenHeroinePortrait, speakerPortraitAction(cast.heroine, cast, th))
    }

    private val teaRoomStopPoint =
        "- **时间地点**：2027年1月8日（周五）12:10，12 楼茶水间（走廊空荡无熟人，室内仅你与白思雨）。 " +
            "- **实时衣着与现场物件**： - **你（顾言）**：通勤着装； - **白思雨**：浅杏色针织衫； " +
            "- **待接话头**：思雨先小声恭喜上午协议盖章，放话今晚苏姐出那十道题保准错不了两道，正歪头看着你等接话。"

    private val teaRoomTurn = "> *料理台上的玻璃饭盒盖子蒙了一层细白水汽，你捏着空水杯静静看着她，茶水间里只剩净水器低低的嗡鸣。*\n\n" +
        """**"顾哥，你站那儿半天不吭声，看我干嘛？"** (o＿O)??""" + "\n\n" +
        "> *她往台面边稍微挪了半步，耳尖刚褪下去半点的红瞬间又漫回来。*\n\n" +
        """**"说实话——你昨晚回六楼，该不会顺嘴跟苏姐透了我的底吧？"**""" + "\n\n" +
        "> *她把温热的焖烧杯换到左手抱在怀里。*\n\n" +
        """**"提前说好啊，今晚那十道题得公平公正，不许你们俩私底下串通好坑我洗一水池碗。"**"""

    private fun roster(extraCards: List<LoreCardItem> = emptyList()): ProseCastRoster = buildProseCastRoster(
        heroineName = "苏明玥",
        playerName = "顾言",
        projectTitle = "秋窗 · 苏明玥",
        heroineAvatarUrl = "/thumb/su",
        gallery = gallery,
        cards = extraCards,
        resolveUrl = { it },
    )

    private fun badgesFor(raw: String, cast: ProseCastRoster, seed: ProseSpeakerSnapshot?): List<String> {
        val ctx = seed?.toContext() ?: return emptyList()
        return parseTheaterParagraphs(raw).flatMap { para ->
            layoutSpeakerParagraph(para, cast, ctx, editorialRail = true, activeTail = false)
        }.mapNotNull { it.badge?.name }
    }

    @Test fun stopPointSeedsSoleSupportingCharacterIntoOpeningPronounTurn() {
        val cast = roster()
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            activeSessionId = "s2",
            sessions = listOf(
                UnifiedSession(id = "s1", lastModifiedMs = 100L, archived = true),
                UnifiedSession(id = "s2", lastModifiedMs = 200L),
            ),
            gallery = gallery,
            moment = StoryMoment(stopPoint = teaRoomStopPoint),
            messages = listOf(
                TheaterMessage(id = "u1", role = "user", text = "继续"),
                TheaterMessage(id = "a1", role = "assistant", text = teaRoomTurn),
            ),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        val a1 = plan.byMessageId["a1"]
        val header = requireNotNull(a1?.headerSpeaker)
        assertEquals("白思雨", header.name)
        assertEquals("/thumb/siyu", header.avatarUrl)
        assertEquals("/full/siyu", resolveMemberPortraitPath(header, gallery)?.fullUrl)
        assertTrue(badgesFor(teaRoomTurn, cast, a1?.proseSeed).isEmpty())
        assertEquals("白思雨", plan.streamingSeed?.subject?.name)
    }

    @Test fun excludedHeroineWithoutStopPointStillRecoversSoleFemaleSupportingSpeaker() {
        val cast = roster(
            listOf(LoreCardItem(title = "配角：赵明（男同事）", category = "cast", keywords = listOf("赵哥"))),
        )
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            gallery = gallery,
            messages = listOf(
                TheaterMessage(id = "u1", role = "user", text = "继续"),
                TheaterMessage(id = "a1", role = "assistant", text = teaRoomTurn),
            ),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        val a1 = plan.byMessageId["a1"]
        assertEquals("白思雨", a1?.headerSpeaker?.name)
        assertTrue(badgesFor(teaRoomTurn, cast, a1?.proseSeed).isEmpty())
    }

    @Test fun explicitHeroineSelfReferenceIsNeverStolenBySupportingCast() {
        val cast = roster()
        val soloHeroine = "> *苏明玥瞥了眼茶几上的水杯，弯起眼尾得意地睨了你一眼。*\n\n" +
            """**"明早用不用苏经理顺手敲302的门叫你？"**"""
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            gallery = gallery,
            messages = listOf(TheaterMessage(id = "a1", role = "assistant", text = soloHeroine)),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        assertNull(plan.byMessageId["a1"]?.headerSpeaker)
        assertTrue(badgesFor(soloHeroine, cast, plan.byMessageId["a1"]?.proseSeed).isEmpty())
    }

    @Test fun crossTurnContinuityCarriesThroughContinueAndSwitchesOnVocative() {
        val cast = roster()
        val turn1 = "> *白思雨端着热茶坐到对面。*\n\n**\"你先歇会儿。\"**"
        val turn2 = "> *她又往你杯里续了半杯温水。*\n\n**\"不够我再去接。\"**"
        val turn3 = "> *她抬眸看你，唇角弯了弯。*\n\n**\"晚上吃砂锅粥。\"**"
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            gallery = gallery,
            messages = listOf(
                TheaterMessage(id = "a1", role = "assistant", text = turn1),
                TheaterMessage(id = "u2", role = "user", text = "别跟苏姐说这事"),
                TheaterMessage(id = "a2", role = "assistant", text = turn2),
                TheaterMessage(id = "u3", role = "user", text = "苏姐，晚饭吃什么？"),
                TheaterMessage(id = "a3", role = "assistant", text = turn3),
            ),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        assertEquals("白思雨", plan.byMessageId["a1"]?.headerSpeaker?.name)
        assertEquals("白思雨", plan.byMessageId["a2"]?.headerSpeaker?.name)
        assertNull(plan.byMessageId["a3"]?.headerSpeaker)
    }

    @Test fun multiSpeakerTurnShowsOpeningHeaderAndInlineSwitchBadge() {
        val cast = roster()
        val mixed = "> *白思雨探头看了一眼走廊。*\n\n**\"没外人。\"**\n\n> *苏明玥推门进来，顺手带上门。*\n\n**\"聊什么呢？\"**"
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            gallery = gallery,
            messages = listOf(TheaterMessage(id = "a1", role = "assistant", text = mixed)),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        val a1 = plan.byMessageId["a1"]
        assertEquals("白思雨", a1?.headerSpeaker?.name)
        assertEquals(listOf("苏明玥"), badgesFor(mixed, cast, a1?.proseSeed))
    }

    @Test fun archivedOlderSessionDoesNotInheritLatestStopPoint() {
        val cast = roster()
        val turn = "> *她端着咖啡坐回工位。*\n\n**\"下午两点开会。\"**"
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            heroineAvatarUrl = "/thumb/su",
            activeSessionId = "old",
            sessions = listOf(
                UnifiedSession(id = "old", lastModifiedMs = 100L, archived = true),
                UnifiedSession(id = "latest", lastModifiedMs = 200L),
            ),
            gallery = gallery,
            moment = StoryMoment(stopPoint = teaRoomStopPoint),
            messages = listOf(TheaterMessage(id = "a1", role = "assistant", text = turn)),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        assertNull(plan.byMessageId["a1"]?.headerSpeaker)
    }

    @Test fun olderUnarchivedSessionDoesNotInheritStopPointWhenTimestampsDisagree() {
        val cast = roster()
        val turn = "> *她端着咖啡坐回工位。*\n\n**\"下午两点开会。\"**"
        val theater = TheaterResponse(
            project = ProjectMeta(id = "qiu-chuang", title = "秋窗 · 苏明玥"),
            heroineName = "苏明玥",
            playerName = "顾言",
            activeSessionId = "older",
            sessions = listOf(
                UnifiedSession(id = "older", lastModifiedMs = 100L),
                UnifiedSession(id = "newer", source = "desktop", lastModifiedMs = 200L),
            ),
            gallery = gallery,
            moment = StoryMoment(stopPoint = teaRoomStopPoint),
            messages = listOf(TheaterMessage(id = "a1", role = "assistant", text = turn)),
        )
        val plan = buildSessionSpeakerPlan(theater, cast)
        assertNull(plan.byMessageId["a1"]?.headerSpeaker)

        val newest = theater.copy(activeSessionId = "newer", activeSource = "desktop")
        assertNull(buildSessionSpeakerPlan(newest.copy(recapVersion = 0), cast).byMessageId["a1"]?.headerSpeaker)
        val missing = theater.copy(sessions = theater.sessions.takeLast(1))
        assertNull(buildSessionSpeakerPlan(missing, cast).byMessageId["a1"]?.headerSpeaker)
        assertEquals("白思雨", buildSessionSpeakerPlan(newest, cast).byMessageId["a1"]?.headerSpeaker?.name)
    }

    @Test fun legacyLastTurnRawCanSeedOpeningButVersionZeroCannot() {
        val cast = roster()
        val previous = "白思雨在窗边坐下，笑着说：“明天见。”"
        val book = TheaterResponse(moment = StoryMoment(lastTurnRaw = previous))
        fun seed(th: TheaterResponse) = buildSessionSpeakerPlan(th, cast).streamingSeed?.subject?.name
        assertEquals("白思雨", seed(book))
        assertNull(seed(book.copy(project = ProjectMeta(version = 0))))
        assertNull(seed(book.copy(project = ProjectMeta(version = 1), recapVersion = 0)))
        val anonymous = listOf(TheaterMessage("u", "user", "继续"), TheaterMessage("a", text = "她说：“走吧。”"))
        fun speaker(th: TheaterResponse) =
            buildSessionSpeakerPlan(th.copy(messages = anonymous), cast).byMessageId.getValue("a").headerSpeaker?.name
        assertEquals("白思雨", speaker(book))
        assertNull(speaker(book.copy(project = ProjectMeta(version = 0))))
        assertNull(speaker(book.copy(recapVersion = 0)))
    }

    private val previousLine = "白思雨在窗边坐下，笑着说：“明天见。”"
    private val nextLine = TheaterMessage("next", text = "她说：“走吧。”")
    private val chapter = UnifiedSession("s", "app", lastModifiedMs = 200L)
    private val openingBook = TheaterResponse(
        activeSessionId = chapter.id, activeSource = chapter.source, sessions = listOf(chapter),
        recap = StoryRecap(previousLine, version = 1),
    )

    private fun assertOpening(book: TheaterResponse, expected: String?, label: String) {
        val cast = roster()
        val settled = buildSessionSpeakerPlan(book.copy(messages = book.messages + nextLine), cast)
        assertEquals("下一句 $label", expected, settled.byMessageId.getValue("next").headerSpeaker?.name)
        assertEquals("流式 $label", expected, buildSessionSpeakerPlan(book, cast).streamingSeed?.subject?.name)
        if (AppEdition.allowMacGateway) assertEquals("欢迎卡 $label", expected, recapSpeakerPlan(book, cast).headerSpeaker?.name)
    }

    @Test fun tiedOrIncompleteSessionTimesCannotChooseAnOpeningSpeakerByListOrder() {
        val other = chapter.copy(id = "other", source = "desktop")
        for ((a, b) in listOf(200L to 200L, 0L to 0L, 200L to 0L, 0L to 200L)) {
            val rows = listOf(chapter.copy(lastModifiedMs = a), other.copy(lastModifiedMs = b))
            for (order in listOf(rows, rows.reversed())) {
                assertOpening(openingBook.copy(sessions = order), null, "$a/$b first=${order.first().id}")
            }
        }
    }

    @Test fun sessionIdentityIncludesSourceEvenWhenTheChapterIdsAreEqual() {
        val desktop = chapter.copy(source = "desktop", lastModifiedMs = 300L)
        for (order in listOf(listOf(chapter, desktop), listOf(desktop, chapter))) {
            val older = openingBook.copy(sessions = order)
            assertOpening(older, null, "同号旧章")
            assertOpening(older.copy(activeSource = "desktop"), "白思雨", "同号最新章")
        }
        assertOpening(openingBook.copy(activeSource = "desktop"), null, "来源不匹配")
    }

    @Test fun onlyAnIdentifiableLatestOpenChapterMayInheritTheScene() {
        val older = chapter.copy(id = "old", lastModifiedMs = 100L)
        val archived = chapter.copy(id = "archived", lastModifiedMs = 300L, archived = true)
        for (order in listOf(listOf(older, archived, chapter), listOf(chapter, archived, older))) {
            val book = openingBook.copy(sessions = order)
            assertOpening(book, "白思雨", "唯一最新")
            assertOpening(book.copy(activeSessionId = older.id), null, "旧章")
            assertOpening(book.copy(activeSessionId = archived.id), null, "归档章")
            assertOpening(book.copy(activeSessionId = ""), null, "缺少活动章")
            assertOpening(book.copy(activeSessionId = "missing"), null, "无对应章")
            assertOpening(book.copy(activeSource = ""), null, "缺少来源")
        }
    }

    @Test fun pagedAndArchivedHistoryCannotSeedEvenWhenTheOnlyChapterIsActive() {
        val only = openingBook.copy(sessions = listOf(chapter.copy(lastModifiedMs = 0L)))
        assertOpening(only, "白思雨", "旧单章无时间")
        assertOpening(only.copy(sessions = emptyList(), activeSessionId = ""), "白思雨", "旧书无列表")
        assertOpening(only.copy(sessions = emptyList(), activeSessionId = "orphan"), null, "无列表却残留活动章")
        assertOpening(only.copy(hasMore = true), null, "分页")
        val saved = TheaterMessage("saved", text = "写入完成", kind = "save", isOoc = true)
        assertOpening(only.copy(messages = listOf(saved)), null, "存档事件")
    }

    @Test fun aMissingOrBlankSnapshotFallsBackToLastTurnBeforeReadingANeutralStop() {
        val cast = roster()
        val stop = "窗边的时钟停在了十点。"
        val book = openingBook.copy(moment = StoryMoment(stopPoint = stop, lastTurnRaw = previousLine))
        for (snapshot in listOf(null, StoryRecap("  "), StoryRecap("  $stop "), StoryRecap("((场外))"))) {
            val current = book.copy(recap = snapshot, messages = listOf(nextLine))
            assertEquals(snapshot?.text, "白思雨", buildSessionSpeakerPlan(current, cast).byMessageId.getValue("next").headerSpeaker?.name)
            assertNull(recapSpeakerPlan(current, cast).headerSpeaker)
        }
        val noRaw = book.copy(recap = null, moment = StoryMoment(stopPoint = stop), messages = listOf(nextLine))
        assertNull(buildSessionSpeakerPlan(noRaw, cast).byMessageId.getValue("next").headerSpeaker)
    }

    @Test fun originalSnapshotPrecedesRawAndStructuredStopCanReplaceEitherSpeaker() {
        val cast = roster()
        val heroine = "苏明玥转身说：“再见。”"
        fun next(book: TheaterResponse) =
            buildSessionSpeakerPlan(book.copy(messages = listOf(nextLine)), cast).byMessageId.getValue("next").headerSpeaker?.name
        val book = openingBook.copy(moment = StoryMoment(stopPoint = "十点整。", lastTurnRaw = heroine))
        assertEquals("白思雨", next(book))
        val changed = book.copy(recap = StoryRecap(heroine), moment = StoryMoment(stopPoint = "十点整。", lastTurnRaw = previousLine))
        assertNull(next(changed))
        assertEquals("白思雨", next(changed.copy(moment = StoryMoment(stopPoint = teaRoomStopPoint))))
        val repeated = book.copy(recap = null, moment = StoryMoment(stopPoint = previousLine, lastTurnRaw = previousLine))
        val once = repeated.copy(moment = StoryMoment(stopPoint = previousLine))
        assertEquals(buildSessionSpeakerPlan(once, cast), buildSessionSpeakerPlan(repeated, cast))
    }

    @Test fun recapCardRequiresAnActualSnapshotAndBothPlansHonorZeroVersions() {
        if (!AppEdition.allowMacGateway) return
        val cast = roster()
        val book = openingBook.copy(moment = StoryMoment(stopPoint = teaRoomStopPoint, lastTurnRaw = previousLine))
        assertOpening(book, "白思雨", "可用原文")
        assertOpening(book.copy(project = ProjectMeta(version = 0)), null, "项目版本零")
        assertOpening(book.copy(recapVersion = 0), null, "会话版本零")
        assertOpening(book.copy(recap = StoryRecap(previousLine, 0)), null, "回顾版本零")
        val stopOnly = book.copy(recapOrigin = RecapOrigin.STOP_POINT, recap = StoryRecap(teaRoomStopPoint, 1))
        assertEquals("白思雨", buildSessionSpeakerPlan(stopOnly, cast).streamingSeed?.subject?.name)
        for (noQuote in listOf(stopOnly, book.copy(recap = null))) {
            val card = recapSpeakerPlan(noQuote, cast)
            assertNull("停点不是原文", card.headerSpeaker)
            assertNull(card.proseSeed)
        }
    }
}
