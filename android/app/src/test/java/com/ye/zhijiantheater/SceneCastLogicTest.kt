package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.model.CastMember
import com.ye.zhijiantheater.data.model.GalleryItem
import com.ye.zhijiantheater.data.model.ImageRelayStatus
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.data.model.LoreOverview
import com.ye.zhijiantheater.data.model.ProjectMeta
import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneCastMode
import com.ye.zhijiantheater.data.model.SceneItem
import com.ye.zhijiantheater.data.model.SceneRole
import com.ye.zhijiantheater.data.model.SceneSubject
import com.ye.zhijiantheater.data.model.StoryMoment
import com.ye.zhijiantheater.data.model.TheaterMessage
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.persona.PlayerPersonaImagePaths
import com.ye.zhijiantheater.data.relay.SceneMetaCodec
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.SceneStudioDraftHelper
import com.ye.zhijiantheater.ui.SheetState
import com.ye.zhijiantheater.ui.screens.sheets.SceneCastLogic
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class SceneCastLogicTest {
    private val book = TheaterResponse(
        project = ProjectMeta(id = "demo", title = "晚风"),
        heroineName = "许清", playerName = "林舟",
        heroineAvatarFile = "许清_02.png", playerAvatarFile = "林舟_01.png",
        activeSessionId = "s2", supportsSceneCast = true,
        gallery = listOf(
            "许清_01.png", "许清_02.png", "林舟_01.png", "陈小冬_01.png", "宋飞燕_01.png", "人设图/周青_01.jpg",
            "双人_合影.jpg", "合照.jpg", "角色立绘.jpg", "立绘_01.png", "宋飞燕_与陈小冬_合影.png", "头像.gif",
        ).map { GalleryItem(it) } + GalleryItem("img_9.png", label = "方晓"),
        moment = StoryMoment(cast = listOf(CastMember("周星"), CastMember("谭秋"))),
        messages = listOf(TheaterMessage(id = "m2", role = "assistant", text = "周青走进来。")),
    )
    private val actors = SceneCastLogic.actors(book, false)
    private val first = SceneSubject("陈小冬", SceneRole.SUPPORTING, "陈小冬_01.png")
    private val second = SceneSubject("宋飞燕", SceneRole.SUPPORTING, "宋飞燕_01.png")
    private fun auto(body: String, note: String = "", framing: String = "duo") =
        SceneCastLogic.select(actors, framing, body, note, null)

    @Test fun onlyPortraitsAreCandidatesAndSelectedAvatarComesFirst() {
        assertEquals(setOf("许清", "林舟", "陈小冬", "宋飞燕", "周青", "方晓", "周星", "谭秋"), actors.map { it.name }.toSet())
        assertEquals(listOf("许清_02.png", "许清_01.png"), actors.first().portraits.map { it.file })
        assertEquals("img_9.png", auto("方晓看了一眼窗外。").subjects.single().refFile)
        assertEquals("", auto("谭秋点头。").subjects.single().refFile)
        val previous = book.copy(
            heroineAvatarFile = "scene:sc_demo", heroineAvatarUrl = "/scene",
            scenes = listOf(SceneItem(id = "sc_demo", framing = "heroine")),
        )
        assertEquals("scene:sc_demo", SceneCastLogic.actors(previous, false).first().defaultSubject().refFile)
        val avatar = PlayerPersonaImagePaths.path("guest", "b".repeat(64))
        val local = book.copy(playerAvatarFile = "", playerAvatarUrl = avatar)
        val ref = SceneCastLogic.actors(local, true).single { it.role == SceneRole.PLAYER }.defaultSubject().refFile
        assertTrue(ref.contains("b".repeat(64)))
        assertEquals("", SceneCastLogic.actors(local.copy(gallery = emptyList()), false)[1].defaultSubject().refFile)
    }

    @Test fun titleSuffixPreservesAlternatePortraitsAndRedrawOnlyRestoresMatchingSoloScenes() {
        val guest = first.copy(refFile = "scene:sc_guest")
        val old = SceneCast(SceneCastMode.MANUAL, listOf(guest))
        val solo = SceneItem(id = "sc_guest", subjects = listOf(first), thumbUrl = "/thumb/guest")
        val group = SceneItem(id = "sc_group", subjects = listOf(first, second))
        val th = book.copy(
            project = ProjectMeta(id = "demo", title = "晚风 · 许清"), scenes = listOf(solo, group),
            playerAvatarFile = "scene:sc_group",
        )
        val roster = SceneCastLogic.actors(th, false, old)
        assertEquals(2, roster.first().portraits.size)
        assertTrue(roster.none { person -> person.portraits.any { it.file == "scene:sc_group" } })
        assertTrue(SceneCastLogic.select(roster, "heroine", "", "", old).canGenerate("heroine"))
        val mismatched = old.copy(subjects = listOf(second.copy(refFile = guest.refFile)))
        assertFalse(SceneCastLogic.select(roster, "heroine", "", "", mismatched).canGenerate("heroine"))
    }

    @Test fun onlyQuotedDirectionsAndPresentSpeakersCountTowardTheFrame() {
        for (note in listOf("只拍“宋飞燕”", "只拍‘宋飞燕’", "只拍「宋飞燕」")) {
            assertEquals(note, listOf(second), auto("陈小冬点头。", note, "heroine").subjects)
        }
        for (passage in listOf(
            "陈小冬谈起宋飞燕。", "陈小冬坐在桌边，想起了宋飞燕。", "陈小冬听她说‘宋飞燕呢？’。",
            "陈小冬点头，电话里传来宋飞燕的声音。", "周青和宋飞燕都已经离开，陈小冬推开门。",
            "陈小冬给宋飞燕打了个电话。", "陈小冬拿起手机，微信里的宋飞燕笑了。",
        )) {
            assertEquals(passage, listOf(first), auto(passage).subjects)
        }
    }

    @Test fun gatewayFieldsUseTheSameEnumValuesAndOrderAsTheSceneRecord() {
        val raw = """{"castMode":"manual","subjects":[{"role":"supporting","name":"陈小冬","refFile":"陈小冬_01.png"},
            {"role":"player","name":"林舟"}],"warnings":["仅使用首图"]}"""
        val scene = Json.decodeFromString<SceneItem>(raw)
        assertEquals(SceneCastMode.MANUAL, scene.castMode)
        assertEquals(listOf(first, SceneSubject("林舟", SceneRole.PLAYER)), scene.subjects)
        assertEquals(listOf("仅使用首图"), scene.warnings)
        val request = SceneCast(scene.castMode, requireNotNull(scene.subjects))
        val payload = Json.parseToJsonElement(Json.encodeToString(request)).jsonObject
        val expected = Json.parseToJsonElement(raw).jsonObject
        assertEquals(expected["castMode"], payload["mode"])
        assertEquals(expected["subjects"], payload["subjects"])
        assertNull(Json.decodeFromString<SceneItem>("{}").subjects)
    }

    @Test fun ordinarySpeechAndDecorativeQuotesDoNotExcludeTheTwoLeads() {
        val leads = actors.take(2)
        val expected = leads.map { it.defaultSubject() }
        fun choose(body: String, note: String = "") = SceneCastLogic.select(leads, "duo", body, note, null)
        assertEquals(expected, choose("“今晚别加班了。”她把茶杯推过来。").subjects)
        assertEquals(expected, choose("灯亮了。", "窗外霓虹写着「深夜食堂」").subjects)
        assertEquals(expected, choose("“你饿了吗？”她把茶杯推过来。").subjects)
        assertFalse(choose("“许清呢？”").canGenerate("duo"))
        assertFalse(choose("她问：“林舟还没来？”").canGenerate("duo"))
        assertFalse(choose("“许姐还没来。”").canGenerate("duo"))
    }

    @Test fun viewpointIsNotASoloSubjectOrTheFirstPortrait() {
        val lead = actors.first().defaultSubject()
        val player = actors[1].defaultSubject()
        assertEquals(listOf(lead), auto("许清看了你一眼。", framing = "heroine").subjects)
        val solo = SceneCastLogic.select(actors.take(2), "heroine", "她看着你笑了。", "", null)
        assertEquals(listOf(lead), solo.subjects)
        assertEquals(listOf(first), auto("你推开门，看见陈小冬。", framing = "heroine").subjects)
        val group = auto("你推开门，看见陈小冬和宋飞燕。")
        assertEquals(listOf(first, second, player), group.subjects)
        assertEquals(listOf(first), SceneCastLogic.references(actors, group.subjects, 1))
        assertEquals(listOf(player, first), auto("林舟和陈小冬等车。").subjects)
        assertEquals(listOf(player, first), auto("许清坐下。", "你和陈小冬同框").subjects)
        for (who in listOf("我", "你", "玩家", "林舟")) {
            assertEquals(listOf(player), auto("许清起身。", "只拍$who", "heroine").subjects)
        }
        assertEquals(listOf(first), auto("你和宋飞燕离开。陈小冬坐下。").subjects)
        assertTrue(auto("许清和陈小冬看着你。", framing = "heroine").needsChoice.isNotBlank())
    }

    private fun assertUnnamedDuo(body: String) {
        val leads = actors.take(2)
        val duo = SceneCastLogic.select(leads, "duo", body, "", null)
        assertEquals(body, leads.map { it.defaultSubject() }, duo.subjects)
        assertTrue(body, duo.canGenerate("duo"))
        assertEquals(body, listOf(leads.first().defaultSubject()), SceneCastLogic.references(leads, duo.subjects, 1))
        val group = auto(body)
        assertTrue(body, group.subjects.isEmpty())
        assertTrue(body, group.needsChoice.isNotBlank())
        assertFalse(body, group.canGenerate("duo"))
    }

    @Test fun unnamedViewpointDoesNotChooseOnlyThePlayer() {
        assertUnnamedDuo("她把热茶推给你，笑着点了点头。")
        assertUnnamedDuo("她看着你笑了。")
        assertUnnamedDuo("你低头，她又看了你一眼。")
    }

    @Test fun possessiveAndPluralPronounsKeepTheDuoFallbackAvailable() {
        assertUnnamedDuo("她轻轻握住你的手。")
        assertUnnamedDuo("她抬头看着你的眼睛笑了。")
        assertUnnamedDuo("你们在窗边坐下。")
        val unnamed = actors.take(2).mapIndexed { index, actor -> actor.copy(name = if (index == 0) "她" else "我") }
        val duo = SceneCastLogic.select(unnamed, "duo", "她的伞落在我们的座位上。", "", null)
        assertEquals(unnamed.map { it.defaultSubject() }, duo.subjects)
    }

    @Test fun possessivePhoneAndPlaceholderNamesAreNotEvidenceOfWhoIsInFrame() {
        assertUnnamedDuo("你的电话响了。")
        val placeholders = actors.map { actor ->
            when (actor.role) {
                SceneRole.LEAD -> actor.copy(name = "她")
                SceneRole.PLAYER -> actor.copy(name = "我")
                SceneRole.SUPPORTING -> actor
            }
        }
        for (body in listOf("她看着你笑了。", "她轻轻握住你的手。")) {
            val leads = placeholders.take(2)
            val duo = SceneCastLogic.select(leads, "duo", body, "", null)
            assertEquals(body, leads.map { it.defaultSubject() }, duo.subjects)
            val group = SceneCastLogic.select(placeholders, "duo", body, "", null)
            assertTrue(body, group.subjects.isEmpty())
            assertTrue(body, group.needsChoice.isNotBlank())
        }
    }

    @Test fun explicitDirectionsAndRealExclusionsStillOutrankTheDuoFallback() {
        val player = actors[1].defaultSubject()
        assertEquals(listOf(first), auto("你们先走吧，陈小冬留了下来。").subjects)
        assertEquals(listOf(first), auto("陈小冬握着你的手。").subjects)
        assertEquals(listOf(first, player), auto("你推开门，看见陈小冬。").subjects)
        assertEquals(listOf(player), auto("林舟独自走进来。").subjects)
        for (note in listOf("只拍我", "只拍你", "只拍玩家")) {
            assertEquals(note, listOf(player), auto("她看着你笑了。", note).subjects)
        }
        assertEquals(listOf(player, first), auto("她握着你的手。", "你和陈小冬同框").subjects)
        for (body in listOf("你问：“许清呢？”", "许清已经离开，你看向窗外。", "你低下头，许清发来微信。")) {
            assertFalse(body, SceneCastLogic.select(actors.take(2), "duo", body, "", null).canGenerate("duo"))
        }
    }

    @Test fun exclusionsAndMentionsCoverEveryPersonInTheList() {
        val crowd = "周青、陈小冬和宋飞燕在等车。"
        for (note in listOf("只拍周青，不要拍陈小冬和宋飞燕", "不要拍陈小冬、宋飞燕", "别画「陈小冬」与「宋飞燕」")) {
            assertEquals(note, listOf("周青"), auto(crowd, note).subjects.map { it.name })
        }
        for (passage in listOf("周青谈起了陈小冬和宋飞燕。", "周青给陈小冬和宋飞燕打电话。")) {
            assertEquals(passage, listOf("周青"), auto(passage).subjects.map { it.name })
        }
        assertEquals(listOf(second), auto("陈小冬提到宋飞燕和周青。宋飞燕来了，陈小冬走了。").subjects)
    }

    @Test fun onlyExistingSoloStillCanSupplyTheSelectedAvatar() {
        val file = "scene:sc_old"
        val old = SceneItem(id = "sc_old", framing = "heroine", thumbUrl = "/old")
        val lead = actors.first().defaultSubject()
        fun candidates(vararg scenes: SceneItem) = SceneCastLogic.actors(
            book.copy(heroineAvatarFile = file, scenes = scenes.toList()), false,
        ).first().portraits.map { it.file }
        val fallback = listOf("许清_01.png", "许清_02.png")
        assertEquals(fallback, candidates())
        assertEquals(fallback, candidates(old.copy(framing = "duo")))
        assertEquals(fallback, candidates(old.copy(framing = "scenery")))
        assertEquals(fallback, candidates(old.copy(subjects = emptyList())))
        assertEquals(fallback, candidates(old.copy(subjects = listOf(first))))
        assertEquals(file, candidates(old).first())
        assertEquals(file, candidates(old.copy(framing = "duo", subjects = listOf(lead))).first())
    }

    @Test fun namedDirectionWinsAndOnlyPeopleActuallyHereAreSuggested() {
        assertEquals(listOf(second), auto("许清和陈小冬坐下。", "特写宋飞燕", "heroine").subjects)
        assertEquals("林舟", auto("许清坐下。", "只拍我", "heroine").subjects.single().name)
        assertEquals(listOf(first, second), auto("陈小冬和宋飞燕进来。").subjects)
        assertEquals(listOf(first), auto("周青走了。陈小冬笑道：“许清明天来吗？”宋飞燕发来微信。").subjects)
        assertEquals(listOf(first), auto("陈小冬低头。电话里，宋飞燕说：“好。”").subjects)
        assertEquals(listOf(first), auto("宋飞燕走进来，陈小冬坐下，宋飞燕离开。").subjects)
        assertEquals(listOf(first), auto("陈小冬和宋飞燕等车。", "不要拍宋飞燕").subjects)
        assertTrue(auto("周姐点头。").needsChoice.isNotBlank())
        assertFalse(auto("陈小冬和宋飞燕等车。", framing = "heroine").canGenerate("heroine"))
        val leads = actors.take(2)
        val mention = SceneCastLogic.select(leads, "heroine", "“许清呢？”", "", null)
        assertFalse(mention.canGenerate("heroine"))
        assertFalse(auto("许清发来消息。").canGenerate("duo"))
    }

    @Test fun manualOrderAndPortraitOverrideAreStableAndMissingImagesNeedReview() {
        val guest = actors.first { it.name == "陈小冬" }
        val manual = SceneCastLogic.toggle(listOf(second), guest, "duo")
        val chosen = SceneCastLogic.select(actors, "duo", "周青点头。", "只拍许清", manual)
        assertEquals(listOf(second, first), chosen.subjects)
        assertEquals(listOf(first), SceneCastLogic.toggle(listOf(second), guest, "heroine").subjects)
        assertTrue(SceneCastLogic.select(actors, "scenery", "许清", "林舟", manual).subjects.isEmpty())
        val lost = manual.copy(subjects = listOf(first.copy(refFile = "已删除.png")))
        assertFalse(SceneCastLogic.select(actors, "duo", "", "", lost).canGenerate("duo"))
        assertFalse(SceneCastLogic.select(actors, "duo", "", "", manual.copy(subjects = listOf(first, first))).canGenerate("duo"))
        val textOnly = manual.copy(subjects = listOf(first.copy(refFile = "")))
        assertTrue(SceneCastLogic.select(actors, "heroine", "", "", textOnly).canGenerate("heroine"))
    }

    @Test fun movingAPersonToTheFrontKeepsTheChosenImagesAndOnlyUsesAvailableSlots() {
        val third = SceneSubject("谭秋", SceneRole.SUPPORTING)
        val fourth = SceneSubject("许清", SceneRole.LEAD, "许清_01.png")
        val chosen = listOf(third, first, second, fourth)
        val moved = SceneCastLogic.promote(chosen, fourth)
        assertEquals(SceneCastMode.MANUAL, moved.mode)
        assertEquals(listOf(fourth, third, first, second), moved.subjects)
        assertEquals(listOf(fourth), SceneCastLogic.references(actors, moved.subjects, 1))
        assertEquals(listOf(fourth, first, second), SceneCastLogic.references(actors, moved.subjects, 4))
        assertTrue(SceneCastLogic.references(actors, chosen, 0).isEmpty())
        assertEquals(listOf(first), SceneCastLogic.references(actors, chosen, 1))
        assertEquals(moved, SceneCastLogic.reframe(moved, "scenery"))
        val solo = SceneCastLogic.reframe(moved, "heroine")
        assertEquals(listOf(fourth), solo?.subjects)
        assertEquals(solo, SceneCastLogic.reframe(solo, "duo"))
        assertNull(SceneCastLogic.reframe(SceneCast(SceneCastMode.AUTO, emptyList()), "duo"))
        assertNull(SceneCastLogic.reframe(null, "heroine"))
    }

    @Test fun aDeclaredAliasIsUnambiguousAndInactiveCardsDoNotLeak() {
        val cards = listOf(
            LoreCardItem(title = "周星 / 周姐", category = "cast"),
            LoreCardItem(title = "黄岩", category = "cast", enabled = false),
        )
        val roster = SceneCastLogic.actors(book.copy(lore = LoreOverview(cards = cards)), false)
        assertTrue(roster.none { it.name == "黄岩" })
        val resolved = SceneCastLogic.select(roster, "heroine", "周姐笑了。", "", null)
        assertEquals("周星", resolved.subjects.single().name)
    }

    @Test fun draftRestoresOriginalAcrossChaptersAndHonorsEditionAndRelayCapabilities() {
        val cast = SceneCast(SceneCastMode.MANUAL, listOf(second, first))
        val old = SceneItem(
            id = "sc", msgId = "m1", sessionId = "s1", style = "film", framing = "duo", aspect = "portrait",
            customNote = "雨夜 | 街边", castMode = cast.mode, subjects = cast.subjects,
        )
        val encoded = SceneMetaCodec.encode("film", "duo", "portrait", 123, "s1", old.customNote, cast)
        val meta = SceneMetaCodec.decode(encoded)
        assertEquals("s1", meta.sessionId)
        assertEquals(old.customNote, meta.customNote)
        assertEquals(cast, meta.cast)
        assertNull(SceneMetaCodec.decode("scene|film|duo|portrait|123|s1").cast)
        val sheet = SheetState.SceneStudio("m1", "sc")
        val th = book.copy(scenes = listOf(old), imageRelay = ImageRelayStatus(baseUrl = "https://api.siliconflow.cn/v1"))
        assertNull(SceneStudioDraftHelper.input(th.copy(supportsSceneCast = false), sheet, false))
        if (!AppEdition.allowMacGateway) {
            assertNull(SceneStudioDraftHelper.input(th, sheet, true))
            assertNull(SceneStudioDraftHelper.input(th, sheet, false))
            return
        }
        val input = requireNotNull(SceneStudioDraftHelper.input(th, sheet, true))
        assertEquals("", input.passage)
        assertEquals(1, input.limit)
        val original = requireNotNull(input.original)
        assertEquals("film", original.style)
        assertEquals("portrait", original.aspect)
        assertEquals(old.customNote, original.customNote)
        assertEquals(cast, original.cast)
        assertNotEquals(input.scope, SceneStudioDraftHelper.input(th.copy(activeSessionId = "s3"), sheet, true)?.scope)
        assertNotEquals(input.scope, SceneStudioDraftHelper.input(th.copy(project = ProjectMeta(id = "other")), sheet, true)?.scope)
        assertEquals("周青走进来。", SceneStudioDraftHelper.input(th, SheetState.SceneStudio("m2"), true)?.passage)
    }

    @Test fun explicitNonStoryTurnsNeverBecomeAFrame() {
        if (!AppEdition.allowMacGateway) return
        val other = TheaterMessage(id = "ooc", role = "assistant", text = "((题外话))", isOoc = true)
        val result = ScenePromptLogic.resolveTargetMessage(book.messages + other, emptyList(), null, "ooc")
        assertNotNull(result.error)
    }
}
