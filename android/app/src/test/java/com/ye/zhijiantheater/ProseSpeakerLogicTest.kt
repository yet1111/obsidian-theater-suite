package com.ye.zhijiantheater

import androidx.compose.ui.text.font.FontFamily
import com.ye.zhijiantheater.data.model.GalleryItem
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.ui.components.*
import com.ye.zhijiantheater.ui.theme.BubbleStyle
import com.ye.zhijiantheater.ui.theme.buildTheaterPalette
import org.junit.Assert.*
import org.junit.Test

class ProseSpeakerLogicTest {
    private val heroine = "苏明玥"
    private val project = "秋窗 · 苏明玥"
    private val gallery = listOf(
        GalleryItem("白思雨_02_侧脸.png", thumbUrl = "second"),
        GalleryItem("人设图/白思雨_01_南港职场_齐肩短发.png", thumbUrl = "thumb", fullUrl = "full"),
    )
    private fun card(title: String, vararg keywords: String) =
        LoreCardItem(title = "配角速查：$title", category = "cast", keywords = keywords.toList())

    private val cards = listOf(
        card("白思雨 / 小白（综合部新人）", "小白", "杨枝甘露"),
        card("韩佳宁（南州同乡闺蜜 · 温度对比镜）", "佳宁", "宁宁", "大学室友"),
        card("秦致远（合作银行分行业务总监）", "秦总监"),
        card("赵明（渠道部老油条）", "苏大经理"),
        card("苏爸苏妈（南州父母）", "苏爸", "苏妈", "苏姐", "小苏"),
    )
    private fun roster(images: List<GalleryItem> = gallery, lore: List<LoreCardItem> = cards) =
        buildProseCastRoster(heroine, "顾朗", project, "hero", images, lore) { "resolved/$it" }

    private fun layout(
        raw: String,
        cast: ProseCastRoster = roster(),
        rail: Boolean = true,
        context: ProseSpeakerContext = ProseSpeakerContext(),
        reveal: Boolean = false,
    ): List<SpeakerProseSegment> {
        val paragraphs = parseTheaterParagraphs(raw)
        return paragraphs.flatMapIndexed { index, para ->
            layoutSpeakerParagraph(para, cast, context, rail, reveal && index == paragraphs.lastIndex)
        }
    }

    // Excerpt from the 18:12 南港 recapSnapshot, with its original Markdown and dialogue punctuation.
    private val recapSnapshot = listOf(
        """> *小白猛地回过头，眼里先是一惊，随即弯起眉眼脆生生迎上去打招呼。*""",
        """**"苏姐！你怎么也过来了？不是说要在 12 楼盯报价表到六点多嘛！" ( ˶°ㅁ°)""" + "!".repeat(2) + "**",
        "> *苏明玥脚步只微不可察地顿了半瞬，目光平平静静地从演示台边并肩站着的两人身上掠过，又极自然地扫过台角那杯多加西米的杨枝甘露。" +
            "她面上仍是 12 楼挑不出半点瑕疵的从容笑意，走近演示台，将那两份还带着油墨味儿的折页大样轻轻放上台面。*",
        """**"报价表提前核完了，下班顺路回南城，就近从印刷厂拿了实样过来瞧一眼色差和场地。易拉宝摆得挺齐整，辛苦小白跑一趟。" ( ˘ ͜ʖ ˘)**""",
        "> *她说完侧过半张脸，视线稳稳落回你身上，公事公办的语调里藏着一缕外人听不出来的清淡微凉，唇角那点笑意点到即止。*",
        """**"大屏端口都核完了？刚进门听小白念叨楼下烧腊饭，顾工这是打算在南港吃过晚饭，再赶回 12 楼继续加班？"**""",
    ).joinToString("\n\n")

    @Test fun realRecapBadgesTheGreetingAndHeroineReturnOnce() {
        for (rail in listOf(false, true)) {
            val blocks = layout(recapSnapshot, rail = rail)
            assertEquals(listOf(null, "白思雨", null, heroine, null, null), blocks.map { it.badge?.name })
            assertEquals("resolved/thumb", blocks[1].badge?.avatarUrl)
            assertEquals("hero", blocks[3].badge?.avatarUrl)
        }
    }

    @Test fun inlineFourWayDialogueUsesDifferentStableSlotsWithOrWithoutRails() {
        val raw = """
            苏明玥说：“开始吧。”

            小白对苏姐说：“我先来。”佳宁回头：“我接着说。”秦总监问：“下个议题呢？”

            苏姐看向思雨，点点头。

            “就这么定了。”
        """.trimIndent()
        val cast = roster()
        for (rail in listOf(false, true)) {
            val badges = layout(raw, cast, rail).mapNotNull { it.badge }
            assertEquals(listOf("白思雨", "韩佳宁", "秦致远", heroine), badges.map { it.name })
            assertEquals(3, badges.take(3).map { it.slotIndex }.toSet().size)
            assertEquals(0, badges.first().slotIndex)
            assertEquals("", badges[1].avatarUrl)
        }
        val promoted = GalleryItem("人设图/韩佳宁_01_通勤.png", fullUrl = "new")
        val updated = roster(gallery.reversed() + promoted, cards.reversed())
        assertEquals(cast.supporting.map { it.name to it.slotIndex }, updated.supporting.map { it.name to it.slotIndex })
        assertEquals("resolved/new", updated.supporting.single { it.name == "韩佳宁" }.avatarUrl)
    }

    @Test fun heroineOnlyAndQuotedNamesPreserveOriginalParagraphs() {
        val raw = "苏明玥看着小白，抬手打招呼：“小白，你回来啦？”\n\n她指了指写着「韩佳宁」的表格。\n\n“我收到了。”"
        val parsed = parseTheaterParagraphs(raw)
        val cast = roster()
        val map = resolveParagraphSpeakers(parsed.map { ProseVisualSegment(it, false) }, cast)
        assertTrue(map.isEmpty())
        for (rail in listOf(false, true)) {
            assertEquals(layout(raw, ProseCastRoster.Empty, rail), layout(raw, cast, rail))
        }
    }

    @Test fun explicitMarkersOverrideContextStripEveryPrefixAndDeduplicate() {
        val raw = """
            苏明玥抬起头。

            [白思雨] "苏姐！"

            【小白】"还有一件事。"

            【韩佳宁】"轮到我了。"

            白思雨："可算回来了。"

            苏明玥：“坐吧。”
        """.trimIndent()
        for (rail in listOf(false, true)) {
            val blocks = layout(raw, rail = rail)
            assertEquals(listOf(null, "白思雨", null, "韩佳宁", "白思雨", heroine), blocks.map { it.badge?.name })
            assertEquals(listOf("“苏姐！”", "“还有一件事。”", "“轮到我了。”", "“可算回来了。”", "“坐吧。”"), blocks.drop(1).map { it.para.text })
        }
    }

    @Test fun sharedSurnamesAndAmbiguousNicknamesDoNotStealTheLead() {
        val cast = roster(lore = cards + listOf(card("顾远山 / 小顾", "顾工"), card("韩清河")))
        assertEquals(heroine, cast.names["苏姐"]?.name)
        assertEquals(heroine, cast.names["小苏"]?.name)
        assertEquals("顾朗", cast.names["顾工"]?.name)
        assertNull(cast.names["小韩"])
        assertNull(cast.names["杨枝甘露"])
        assertNull(cast.names["大学室友"])
        assertEquals("苏爸苏妈", cast.names["苏妈"]?.name)
        assertEquals("韩佳宁", cast.names["宁宁"]?.name)
        val raw = "苏姐转身。\n\n“坐吧。”\n\n苏妈笑着点头。\n\n“好呀。”\n\n小苏答道：“慢点喝。”"
        assertEquals(listOf("苏爸苏妈", heroine), layout(raw, cast).mapNotNull { it.badge?.name })
    }

    @Test fun ignoreNonPortraitsLeadsAndNonCastCards() {
        val excluded = listOf("剧照_01_大厅.png", "陈灵_01_封面.png", "陈灵_02_背景.png", "顾朗_01_头像.png",
            "苏明玥_01_头像.jpg", "秋窗_·_苏明玥_01_头像.jpg", "玩家头像_01_通勤.png")
        val images = gallery + excluded.map { GalleryItem(it) } + GalleryItem("吴晴_01_雨中.jpg", group = "剧照")
        val cast = roster(images, listOf(card("韩佳宁"), card("顾朗"), card("钱程").copy(category = "background")))
        assertEquals(setOf("白思雨", "韩佳宁"), cast.supporting.map { it.name }.toSet())
        val suffixed = buildProseCastRoster(
            heroine, "我", "秋窗 · 苏明玥 剧情记录", "resolved/hero",
            gallery + listOf(
                GalleryItem("秋窗_·_苏明玥_01_头像.jpg", group = "其他", thumbUrl = "hero"),
                GalleryItem("秋窗_·_苏明玥_02_封面.jpg", group = "其他", thumbUrl = "cover"),
            ),
            listOf(card("韩佳宁")),
        ) { "resolved/$it" }
        assertEquals(setOf("白思雨", "韩佳宁"), suffixed.supporting.map { it.name }.toSet())
    }

    @Test fun namedMarksWorkWithoutLoreAndPlayerMarksInterruptRuns() {
        val cast = roster(emptyList(), emptyList())
        val raw = "[陆宁] 早。\n\n陆宁：再等等。\n\n顾工：“我去看看。”\n\n【陆宁】“回来了。”\n\n苏姐：“坐。”"
        val blocks = layout(raw, cast)
        assertEquals(listOf("陆宁", null, null, "陆宁", heroine), blocks.map { it.badge?.name })
        assertEquals(listOf("早。", "再等等。", "“我去看看。”", "“回来了。”", "“坐。”"), blocks.map { it.para.text })
        assertEquals(blocks.first().badge, blocks[3].badge)
    }

    @Test fun pronounContinuesTheSupportingSubjectAndARecipientDoesNotTakeOver() {
        val raw = "思雨放下书。\n\n她看向苏姐。\n\n“苏姐，你先听。”\n\n她笑了笑。\n\n“我还有话。”\n\n苏明玥抬起头。\n\n“我听见了。”"
        assertEquals(listOf("白思雨", heroine), layout(raw).mapNotNull { it.badge?.name })
    }

    @Test fun singleNewlineMarksIgnoreNamesEmbeddedInsideQuotedSpeech() {
        val raw = "[小白] “苏姐，\n【韩佳宁】只是表格中的标签。”\n【佳宁】“我接着讲。”"
        val blocks = layout(raw)
        assertEquals(listOf("白思雨", "韩佳宁"), blocks.map { it.badge?.name })
        assertEquals("“苏姐，\n【韩佳宁】只是表格中的标签。”", blocks.first().para.text)
    }

    @Test fun boldInlineCueAndUnnamedHeroinePreserveSupportingPronounContinuity() {
        val cast = buildProseCastRoster("", "", "", "", gallery, cards) { it }
        val raw = "**小白问：“苏姐，你到了吗？”**\n\n她抬起头。\n\n“我在门口。”"
        for (rail in listOf(false, true)) {
            assertEquals(listOf("白思雨"), layout(raw, cast, rail).mapNotNull { it.badge?.name })
        }
    }

    @Test fun inlineAsciiSpeechKeepsBadgeFromOpeningQuoteThroughFreeze() {
        val raw = """小白问道："苏姐，你也来了？"""".trimEnd()
        val start = raw.indexOf('"') + 1
        for (rail in listOf(false, true)) {
            val cast = roster()
            for (end in start..raw.length) {
                assertEquals("offset $end", listOf("白思雨"), layout(raw.take(end), cast, rail, reveal = true).mapNotNull { it.badge?.name })
            }
            assertEquals("白思雨", layout(raw, cast, rail).last().badge?.name)
        }
    }

    @Test fun frozenAndLiveBadgesMatchAtEveryRevealAndAfterAuthoritativeReplacements() {
        val cast = roster()
        val palette = buildTheaterPalette(BubbleStyle.CRYSTAL, false, false)
        for (rail in listOf(false, true)) {
            val style = ProseStyle(16f, FontFamily.Serif, rail, false, 1.78f, 11f, false, editorialDialogueRail = rail)
            val cache = IncrementalStreamParaState(cast)
            val source = "[小白] \"苏姐！\"\r\n\r\n她说。\r\n\r\n“再等等。”\n\n苏明玥说：“我来了。”\n\n【韩佳宁】“我也在。”"
            fun verify(text: String, end: Int) {
                val tail = cache.activeTail(text, end, style, palette)
                val frozen = cache.completedBlocks.map { SpeakerProseSegment(it.para, it.isDialogueRail, it.badge) }
                assertEquals("reveal $end", layout(text.take(end), cast, rail, reveal = true),
                    frozen + layout(tail, cast, rail, cache.frozenSpeakers.fork(), reveal = true))
            }
            for (end in 0..source.length) verify(source, end)
            verify(source.replace("小白", "佳宁"), source.length)
            verify(source, 4)
            verify(source, source.length)
        }
    }

    @Test fun boldDialogueWithTrailingKaomojiStaysIntactAndPreservesSpeaker() {
        val raw = listOf(
            "> *列车正驶进西门站前的弯道。你左手及时探过去托住白思雨的小臂外侧，稳稳接了她一把。原本刚收回手的小姑娘先是一怔，仰起脸朝你弯出笑眼。*",
            """**"谢谢顾哥！这段弯道每次都晃得厉害。"** (⁄ ⁄•⁄ω⁄•⁄ ⁄)""",
            "> *而就在你右臂护着的三角角落里，苏明玥把你扶人的动作尽收眼底，唇角勾起一抹似笑非笑的弧度。*",
            """**"福气好不好另说，主要是那位朋友嘴甜，还会装糊涂。"** (¬◡¬)✧""",
            "> *西门站的屏蔽门滑开又合拢。白思雨全然没听出这话里的机锋，转头把问题又抛回到你脸上。*",
            """**"哇，苏姐的朋友连吃饭都要签字画押呀！那顾哥你周末打算去哪儿放松呀？"**""",
        ).joinToString("\n\n")
        for (rail in listOf(false, true)) {
            val blocks = layout(raw, rail = rail)
            assertEquals(6, blocks.size)
            assertTrue(blocks.none { it.para.text.trim() == "**" })
            assertEquals("“谢谢顾哥！这段弯道每次都晃得厉害。” (⁄ ⁄•⁄ω⁄•⁄ ⁄)", blocks[1].para.text)
            assertEquals("“福气好不好另说，主要是那位朋友嘴甜，还会装糊涂。” (¬◡¬)✧", blocks[3].para.text)
            assertEquals(listOf(null, "白思雨", null, heroine, null, "白思雨"), blocks.map { it.badge?.name })
        }
        val unbolded = parseTheaterParagraphs("“谢谢顾哥！” ( ˘▽˘)っ旦").single()
        assertTrue(unbolded.isDialogue)
        assertFalse(parseTheaterParagraphs("“走吧。”她回头。").single().isDialogue)
    }

    @Test fun recapCardSubordinateReactionDoesNotFlipBadgeAndAddresseeExcludesHeroine() {
        val raw = listOf(
            "> *听见你客客气气的一句「小白，不用」，白思雨亮晶晶的眼眸黯了半秒，很快又重新扬起笑脸直摇头。而你右臂内侧，苏明玥听你挡掉了送工位这茬，眉梢冷意舒展开来。*",
            """**"咖啡哪还能收顾哥的钱，至于梨水留着下午路上喝也一样！苏姐这阵子盯进度连轴转，这周末总算能在家补个觉了吧！"**""",
            "> *听白思雨主动聊起「这周末」，苏明玥眉峰极轻地一挑。她面上笑意温雅从容，一边慢条斯理应着白思雨的话，一边直直望向你——连带着站在你左肘边的白思雨也跟着仰起脸，看你怎么接话。*",
            """**"周日倒是可以窝在家里歇一天——周六晚上早就跟朋友敲定了一顿大餐清账。顾工呢，这周末总算没再排别的饭局了吧？" (≖ᴗ≖)**""",
        ).joinToString("\n\n")
        for (rail in listOf(false, true)) {
            val blocks = layout(raw, rail = rail)
            assertEquals(listOf(null, "白思雨", null, heroine), blocks.map { it.badge?.name })
        }
    }

    @Test fun coffeeShopEncounterBadgesZhouMingAndSubwayExitResolvesAllSpeakers() {
        val coffeeShop = listOf(
            "> *扶梯缓缓升向站厅层，苏明玥垂眸瞧见你一脸无奈叹气的模样，侧着脸丢下一句定调的狠话。*",
            """**"我哪敢瞎想？周六晚上要是敢敷衍我，账单翻倍。"** (｡•ˇ‸ˇ•｡)""",
            "> *穿过玻璃风门就是精品咖啡店。苏明玥原本正打算放慢步子，前头取餐台边的白思雨已经托着三杯咖啡挥手喊了声「苏姐、顾哥」；" +
                "话音未落，渠道部经理赵明腋下夹着热包子晃了出来，顺着白思雨的招呼声一扭头，正把你和苏明玥逮了个正着。" +
                "苏明玥面上那点私下神色在半秒内收得干干净净，换回了客气微笑。* ☕",
            """**"哟，我当是谁这么早呢！昨晚酒桌上顾工才替苏经理干了两杯，今早改凑一块儿喝小白买的醒酒咖啡啦？"** ( ´∀`)σ""",
            "> *赵明镜片后的眼睛笑得眯成两条缝，慢悠悠踱过来挡在闸机必经之路上。*",
        ).joinToString("\n\n")
        val cast = roster()
        val coffeeBlocks = layout(coffeeShop, cast, rail = true)
        assertEquals(5, coffeeBlocks.size)
        assertEquals(listOf(null, null, null, "赵明", null), coffeeBlocks.map { it.badge?.name })

        val palette = buildTheaterPalette(BubbleStyle.CRYSTAL, false, false)
        val style = ProseStyle(16f, FontFamily.Serif, true, false, 1.78f, 11f, false, editorialDialogueRail = true)
        val cache = IncrementalStreamParaState(cast)
        for (end in 0..coffeeShop.length) {
            val tail = cache.activeTail(coffeeShop, end, style, palette)
            val frozen = cache.completedBlocks.map { SpeakerProseSegment(it.para, it.isDialogueRail, it.badge) }
            assertEquals(
                "coffeeShop reveal $end",
                layout(coffeeShop.take(end), cast, true, reveal = true),
                frozen + layout(tail, cast, true, cache.frozenSpeakers.fork(), reveal = true),
            )
        }

        val subwayExit = listOf(
            "> *听见你拿「马上就到了」把话头按回去，苏明玥眼尾极轻地挑了一下。*",
            "> *站在你左边的白思雨倒是半点没起疑，抱紧帆布包准备下车。* 🚇",
            """**"好嘞！中心广场下车的人最猛了，苏姐、顾哥你们也当心脚下，顾哥是热拿铁，苏姐今天还是冰美式对吧？"**""",
            "> *列车刹停在站台。苏明玥站定在柱子旁，眼下身边多了一位热络要去买咖啡的白思雨，她侧过脸看向你和白思雨。*",
            """**"今天换热美式吧，早上江风凉，谢了小白，钱我发你微信。"** ( ˘▽˘)っ旦""",
            "> *白思雨脆生生应了声便小跑汇入人流。眨眼间站台立柱旁只剩你和苏明玥并肩站着，她慢悠悠偏过头睨着你。*",
            """**"滑头耍得挺溜啊，顾言同志。周日那天的账本见不得光？"** (눈_눈)""",
        ).joinToString("\n\n")
        val subwayBlocks = layout(subwayExit, cast, rail = true)
        assertEquals(listOf(null, null, "白思雨", null, heroine, null, null), subwayBlocks.map { it.badge?.name })
    }

    @Test fun soloHeroineSelfReferenceAndOocMetaRepliesStayClean() {
        val solo = "> *苏明玥瞥了眼茶几上的水杯，弯起眼尾得意地睨了你一眼。*\n\n" +
            """**"明早用不用苏经理顺手敲302的门叫你？" (๑•̀ㅂ•́)و✧**"""
        assertTrue(layout(solo).mapNotNull { it.badge }.isEmpty())

        for (meta in listOf("【OOC 支招】看你想玩哪种方向", "【OOC 双线修罗场攻略已对齐】", "[OOC] 好的", "Ooc，我想刺激一点", "((存档))", "已存档至 **v14**")) {
            assertTrue("Expected meta/OOC: $meta", isMetaOrOocText(meta))
        }
        assertFalse(isMetaOrOocText("> *在东门肠粉铺檐下解决完早餐。*"))

        val boldQuoted = parseTheaterParagraphs("走**「苏明玥 × 小白」双线修罗场**，先把**「周六专属双人局」喂给她**。").single()
        val boldSegs = ProseDialogueSplitLogic.expandForEditorialRail(boldQuoted)
        assertEquals(1, boldSegs.size)
        assertFalse(boldSegs.single().isDialogueRail)

        val heading = parseTheaterParagraphs("### ⚡ 路线二：坏心眼反杀 ·「没名没分凭什么锁我档期」").single()
        assertEquals(1, ProseDialogueSplitLogic.expandForEditorialRail(heading).size)
        val numbered = parseTheaterParagraphs("1. **今晚绝不能硬拉三人同桌**：先把「周六专属双人局」喂给她。").single()
        assertEquals(1, ProseDialogueSplitLogic.expandForEditorialRail(numbered).size)
    }

    private fun badges(raw: String, cast: ProseCastRoster = roster(), rail: Boolean = true) =
        layout(raw, cast, rail).mapNotNull { it.badge?.name }

    @Test fun adjacentPostposedActionsOwnThePrecedingDialogueInBothLayouts() {
        val scene = "小白：“我先听。”\n\n“这份归我。”苏明玥把笔往桌上一搁。\n\n“我不参加。”赵明笑着摆手。"
        for (rail in listOf(false, true)) {
            val lines = layout(scene, rail = rail).filter { it.badge != null }
            assertEquals(listOf("白思雨", heroine, "赵明"), lines.map { it.badge?.name })
            assertEquals(listOf("“我先听。”", "“这份归我。”", "“我不参加。”"), lines.map { it.para.text })
        }
    }

    @Test fun repeatedInlinePostposedTurnsDoNotFallOneLineBehind() {
        val scene = "“这个我来。”赵明笑着摆手。「我也可以。」小白抬起头。『那就开始。』苏姐点头。"
        for (rail in listOf(false, true)) {
            assertEquals(listOf("赵明", "白思雨", heroine), badges(scene, rail = rail))
        }
    }

    @Test fun postposedAttributionRejectsListenersObjectsAndAmbiguousSubjects() {
        val start = "小白：“轮到我。”\n\n"
        val reactions = listOf(
            "赵明听完笑着摆手。", "赵明听了这话才点头。", "赵明闻言抬头。", "赵明被叫住。", "赵明被她看了一眼。",
            "她看向赵明。", "赵明和苏姐点头。", "赵明笑着摆手，苏姐也抬起头。", "顾朗答道。", "赵明的笔滚了。",
        )
        for (suffix in reactions) assertEquals(suffix, listOf("白思雨"), badges(start + "“听我说。”" + suffix))
        assertEquals(listOf("白思雨", "赵明"), badges(start + "“我讲完了。”赵明问：“真的？”"))
        assertEquals(listOf("白思雨"), badges(start + "“不是我。”\n\n赵明摇头。"))
        assertEquals(listOf("白思雨"), badges("小白说：“这题我会。”赵明笑着摆手。"))
        assertEquals(listOf("白思雨"), badges("【小白】“这题我会。”赵明笑着摆手。"))
    }

    @Test fun partialNameOrVerbDoesNotFlipAnActiveTail() {
        val cast = roster()
        val prefix = "小白：“先等一下。”\n\n“我来教。”"
        for (tail in listOf("周", "赵明", "赵明抬", "赵明摇", "苏明", "苏明玥把", "苏明玥把笔往桌上", "赵明听了")) {
            assertEquals(tail, listOf("白思雨"), layout(prefix + tail, cast, reveal = true).mapNotNull { it.badge?.name })
        }
        assertEquals(listOf("白思雨", "赵明"), layout(prefix + "赵明摇头。", cast, reveal = true).mapNotNull { it.badge?.name })
    }

    @Test fun boundPronounsRecoverTheMostRecentCompatibleSpeakerInThreeWayScene() {
        val scene = listOf(
            "苏姐说：“到齐了。”", "白思雨抬头，她把书合上。", "“我先。”", "赵明点头，他接过书。",
            "“好。”", "她笑了笑。", "“你来。”", "他清了清嗓子。", "“好吧。”",
        ).joinToString("\n\n")
        assertEquals(listOf("白思雨", "赵明", "白思雨", "赵明"), badges(scene))
    }

    @Test fun observedTitlesDoNotLearnGenderFromEveryGeneratedSurnameAlias() {
        for (female in listOf("姐", "姨", "妈", "小姐", "女士", "姑娘", "闺蜜")) {
            for (male in listOf("哥", "叔", "爸", "先生", "爷")) {
                val text = "白$female：“先坐。”\n\n赵$male：“坐好了。”\n\n她开口。\n\n“喝茶。”\n\n他答道。\n\n“谢谢。”"
                assertEquals(text, listOf("白思雨", "赵明", "白思雨", "赵明"), badges(text))
            }
        }
    }

    @Test fun heroineFallbackAndExplicitMasculineTitleHaveDifferentOutcomes() {
        assertEquals(listOf("赵明", heroine), badges("赵哥：“我来。”\n\n她摇头。\n\n“我自己来。”"))
        val text = "白姐：“听你的。”\n\n苏先生：“开始吧。”\n\n她抬头。\n\n“等等。”"
        assertEquals(listOf("白思雨", heroine, "白思雨"), badges(text))
    }

    @Test fun pronounInsideQuotesPossessivesAndPluralNeverSupplyANewSubject() {
        val first = "小白抬头，她笑了。\n\n“早。”\n\n赵明转身，他挥手。\n\n“晚上见。”\n\n"
        for (cue in listOf("她的笔掉了。", "她们正往回走。", "便签上写着「她笑了」。")) {
            assertEquals(cue, listOf("白思雨", "赵明"), badges(first + cue + "\n\n“走吧。”"))
        }
    }

    @Test fun rollingCandidatesRetainRecencyCapExcludePlayerAndResetAtDivider() {
        val cast = roster()
        val context = ProseSpeakerContext()
        fun advance(raw: String) = layout(raw, cast, context = context)
        advance("小白：一\n\n赵明：二\n\n苏姐：三\n\n赵明：四\n\n顾朗：五")
        assertEquals(listOf("赵明", heroine, "白思雨"), context.sceneCandidates.map { it.name })
        advance("佳宁：六\n\n秦总：七\n\n[陆宁] 八\n\n[李珂] 九")
        assertTrue(context.sceneCandidates.size in 4..6)
        assertEquals("李珂", context.sceneCandidates.first().name)
        assertEquals(context.sceneCandidates.distinct(), context.sceneCandidates)
        advance("---")
        assertTrue(context.sceneCandidates.isEmpty())
        assertNull(context.subject)
        assertNull(context.previousSpeaker)
    }

    @Test fun directQuestionSelectsTheAddresseeOnceAndNewCuesWin() {
        val first = "赵明：“我来了。”\n\n小白：“我也来了。”\n\n苏姐：“赵明，你呢？”\n\n"
        assertEquals(listOf("赵明", "白思雨", heroine, "赵明"), badges(first + "“我赞成。”\n\n“就这样。”"))
        assertEquals(listOf("赵明", "白思雨", heroine, "白思雨"), badges(first + "小白抢先说：“等一下。”"))
        val asked = "小白：“等一下。”\n\n苏明玥问赵明：“你考虑好了吗？”\n\n“想好了。”"
        assertEquals(listOf("白思雨", heroine, "赵明"), badges(asked))
    }

    @Test fun dialogueEliminatesNamedPeopleAcrossTurnsWithoutBlindAlternation() {
        val first = "赵明：“第一组。”\n\n小白：“第二组。”\n\n苏姐：“第三组。”\n\n"
        assertEquals(listOf("赵明", "白思雨", heroine, "白思雨"), badges(first + "“今晚苏姐出那十道题。”"))
        assertEquals(listOf("赵明", "白思雨", heroine, "赵明"), badges(first + "“今晚苏姐和小白一起出题。”"))
        val pair = "赵明：“我在。”\n\n苏姐：“一起吧。”\n\n"
        assertEquals(listOf("赵明", heroine, "赵明"), badges(pair + "“苏姐先选。”\n\n“我等一等。”"))
    }

    @Test fun mentalAndReportedObjectsCannotStealSpeechEvenWithContinuation() {
        val verbs = listOf(
            "想起", "想到", "记得", "聊起", "聊到", "说起", "说到", "谈起", "谈到", "担心", "挂念", "觉得", "以为",
            "怀疑", "怕", "像", "模仿", "学着", "冲着", "朝着", "对着", "顺手替", "顺手帮", "问起",
        )
        val wronglyAttributed = mutableListOf<String>()
        for (verb in verbs) for (objectText in listOf("赵明", "昨天下午的赵明")) {
            val text = "小白：“我在。”\n\n苏姐：“听我说。”\n\n$verb${objectText}笑的样子，又叹了口气。\n\n“算了。”"
            if (badges(text) != listOf("白思雨", heroine)) wronglyAttributed += verb + objectText
        }
        assertTrue(wronglyAttributed.toString(), wronglyAttributed.isEmpty())
    }

    @Test fun selfIntroductionIsNotAReferenceToTheOtherCandidate() {
        for (self in listOf("我赵明", "连我赵明都", "我就是赵明", "我叫赵明", "我这个赵明")) {
            val scene = "苏姐站起来，赵明走到桌前。\n\n“${self}能解出来。”"
            assertEquals(self, listOf("赵明"), badges(scene))
        }
        assertEquals(listOf("白思雨"), badges("小白站起来，赵明走到桌前。\n\n“我问赵明就好。”"))
    }

    @Test fun threeWayStreamingMatchesEveryPrefixAndCorrectionsWithoutLeakingTheFuture() {
        val cast = roster()
        val palette = buildTheaterPalette(BubbleStyle.CRYSTAL, false, false)
        val raw = "小白抬头，她笑了。\n\n“先听我讲。”\n\n“我明白了。”赵明笑着摆手，他站了起来。\r\n\r\n" +
            "她摇头。\n\n“听我说完。”\n\n“我来出题。”苏明玥把笔往桌上一搁。\n\n“赵明，你呢？”\n\n“没意见。”"
        for (rail in listOf(true, false)) {
            val cache = IncrementalStreamParaState(cast)
            val style = ProseStyle(16f, FontFamily.Serif, rail, false, 1.78f, 11f, false, editorialDialogueRail = rail)
            fun verify(text: String, end: Int) {
                val tail = cache.activeTail(text, end, style, palette)
                val frozen = cache.completedBlocks.map { SpeakerProseSegment(it.para, it.isDialogueRail, it.badge) }
                val live = frozen + layout(tail, cast, rail, cache.frozenSpeakers.fork(), reveal = true)
                assertEquals("prefix $end", layout(text.take(end), cast, rail, reveal = true), live)
            }
            for (end in 0..raw.length) verify(raw, end)
            verify(raw.replace("赵明", "佳宁"), raw.length)
            verify(raw, 5)
            verify(raw, raw.length)
            assertEquals(listOf("白思雨", "赵明", "白思雨", heroine, "赵明"), badges(raw, cast, rail))
        }
    }

    @Test fun postposedSubjectCanActTowardsANamedObject() {
        val first = "小白：“先等一下。”\n\n"
        assertEquals(listOf("白思雨", "赵明"), badges(first + "“不用麻烦。”赵明笑着朝苏姐摆手。"))
    }

    @Test fun postposedQuestionStillLeavesTheAnswerToTheAddressee() {
        val first = "小白：“先等一下。”\n\n"
        val question = "“赵明，你来吗？”苏明玥把笔往桌上一搁。\n\n“当然来。”"
        assertEquals(listOf("白思雨", heroine, "赵明"), badges(first + question))
    }

    @Test fun aPassiveOrObservedPersonDoesNotBecomeTheNextSpeakerThroughFallback() {
        for (cue in listOf("看着赵明，又叹了口气。", "叫住赵明，又摇摇头。", "赵明被她叫住。", "瞥见赵明，停下脚步。")) {
            val scene = "小白：“先等等。”\n\n苏姐：“还没完。”\n\n$cue\n\n“接着听。”"
            assertEquals(cue, listOf("白思雨", heroine), badges(scene))
        }
    }

    @Test fun multipleExplicitBindingsInOneNarrationPreferAMatchOverANewerUnknown() {
        val scene = "赵明走来，他拍了拍桌子。秦致远也起身。小白摇头，她拿起书。\n\n“别急。”\n\n他开口。\n\n“坐吧。”"
        assertEquals(listOf("白思雨", "赵明"), badges(scene))
    }

    @Test fun noCompatibleActorDoesNotInventAHeroineReturnOnMasculineCue() {
        val scene = "白姐：“先等。”\n\n他开口。\n\n“知道了。”"
        assertEquals(listOf("白思雨"), badges(scene))
    }

    @Test fun aFullNameWithTitleCanTeachTheSceneWithoutChangingTheRoster() {
        val cast = roster()
        val scene = "白姐：“我先说。”\n\n赵明先生点点头。\n\n“继续。”\n\n她回答。\n\n“好。”"
        assertEquals(listOf("白思雨", "赵明", "白思雨"), badges(scene, cast))
        assertEquals(ProseCastGender.UNKNOWN, cast.names.getValue("赵明").gender)
    }

    @Test fun guessingOnAForkNeverMutatesFrozenSceneOrLeaksAcrossDividers() {
        val cast = roster()
        val frozen = ProseSpeakerContext()
        layout("白姐：“我先说。”\n\n赵明：“好。”", cast, context = frozen)
        val before = frozen.sceneCandidates
        layout("赵哥起身。\n\n她回答。\n\n“我来。”", cast, context = frozen.fork())
        assertEquals(before, frozen.sceneCandidates)
        assertEquals("赵明", frozen.subject?.name)
        val result = layout("她笑了。\n\n“我来。”", cast, context = frozen.fork())
        assertTrue(result.none { it.badge != null })
        val fresh = layout("赵哥起身。\n\n---\n\n赵明：“好。”\n\n她笑了。\n\n“我来。”", cast, context = frozen.fork())
        assertEquals(listOf("赵明"), fresh.mapNotNull { it.badge?.name })
    }

    @Test fun postposedExpressionNeedsAPredicateBeforeSwitchingOnStream() {
        val start = "小白：“等等。”\n\n“我没意见。”赵明"
        for (expression in listOf("嘴角微扬", "唇角上扬", "眼神一沉", "眉眼弯起")) {
            for (end in 0 until expression.length) {
                val text = start + expression.take(end)
                assertEquals(text, listOf("白思雨"), layout(text, reveal = true).mapNotNull { it.badge?.name })
            }
            assertEquals(listOf("白思雨", "赵明"), badges(start + expression + "。"))
        }
    }

    @Test fun conflictingPronounUsesPeopleIntroducedInTheSameNarration() {
        val scene = "小白抬头，她合上书。赵明点头，他放下笔。她开口。\n\n“交卷吧。”"
        assertEquals(listOf("白思雨"), badges(scene))
    }

    @Test fun aTitledFullNameUsesOnePortraitForMarkersAndPostposedActions() {
        val cast = roster()
        val zhao = cast.names.getValue("赵明")
        for (text in listOf("赵明先生：“我先答。”", "“我先答。”赵明先生笑着摆手。")) {
            val turns = layout("小白：“轮到你。”\n\n$text", cast)
            assertEquals(text, zhao, turns.mapNotNull { it.badge }.last())
        }
    }

    @Test fun aTitledVocativeCanPickTheNextSpeakerAndDisambiguateTheFollowingPronoun() {
        val scene = "白姐：“我先来。”\n\n苏姐：“赵明先生，您呢？”\n\n“我也来。”\n\n她点头。\n\n“那好。”"
        assertEquals(listOf("白思雨", heroine, "赵明", heroine), badges(scene))
    }
}
