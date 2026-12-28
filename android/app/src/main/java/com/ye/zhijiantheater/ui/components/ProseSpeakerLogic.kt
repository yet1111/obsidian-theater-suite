package com.ye.zhijiantheater.ui.components

import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.model.GalleryItem
import com.ye.zhijiantheater.data.model.LoreCardItem
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.workspace.AppEdition
import java.text.Collator
import java.util.Locale

data class ProseCastMember(
    val name: String,
    val avatarUrl: String = "",
    val aliases: Set<String> = emptySet(),
    val slotIndex: Int? = null,
    val gender: ProseCastGender = titleGender(name),
    val portrait: GalleryItem? = null,
    val declaredAliases: Set<String> = emptySet(),
)

data class ProseCastRoster(
    val heroine: ProseCastMember,
    val supporting: List<ProseCastMember>,
    internal val player: ProseCastMember? = null,
) {
    private val members = listOfNotNull(heroine, player) + supporting
    private val owners = buildMap<String, MutableList<ProseCastMember>> {
        for (member in members) for (alias in member.aliases + member.name) {
            if (alias.isNotBlank()) getOrPut(alias) { mutableListOf() }.add(member)
        }
        // 全名称呼由同一份最长匹配表识别，显式名称和有歧义的别名均优先于推导出的称呼。
        for (member in members) {
            if (!shortName.matches(member.name) || titleGender(member.name) != ProseCastGender.UNKNOWN) continue
            for (title in genderedTitles.keys) getOrPut(member.name + title) { mutableListOf(member) }
        }
    }
    internal val names = owners.mapNotNull { (alias, candidates) ->
        val owner = candidates.singleOrNull { it.name == alias }
            ?: candidates.singleOrNull { alias in it.declaredAliases }
            ?: candidates.singleOrNull()
        owner?.let { alias to it }
    }.toMap()
    internal val subjectPattern = names.keys.filterNot { it == "她" || it == "他" }.takeIf { it.isNotEmpty() }?.let {
        Regex(it.sortedByDescending(String::length).joinToString("|", transform = Regex::escape))
    }
    internal fun isReserved(alias: String) = alias in owners

    companion object {
        val Empty = ProseCastRoster(ProseCastMember(""), emptyList())
    }
}

private val shortName = Regex("[\\p{IsHan}]{2,4}")
private val portraitName = Regex("""([\p{IsHan}]{2,4})_.+\.(?:png|jpe?g|webp)""", RegexOption.IGNORE_CASE)
private val aliasSeparator = Regex("[/／、|｜]")
private val prefixes = listOf("小", "老", "阿")
private val titles = listOf("总", "经理", "主任", "工", "老师") + genderedTitles.keys

private fun surnameAliases(name: String): Set<String> {
    if (!shortName.matches(name)) return emptySet()
    val surname = name.first()
    return (prefixes.map { "$it$surname" } + titles.map { "$surname$it" }).toSet()
}

private fun personalAliases(name: String): Set<String> = buildSet {
    add(name)
    if (shortName.matches(name) && name.length == 3) add(name.takeLast(2))
}

private fun keywordIsName(word: String, name: String): Boolean {
    if (!shortName.matches(word)) return false
    return word in personalAliases(name) || word in surnameAliases(name) || name.contains(word) ||
        word.startsWith(name.take(1)) && titles.any { word.endsWith(it) || word.drop(1).startsWith(it) } ||
        word.length == 2 && word.last() == name.last() && (word.take(1) in prefixes || word.first() == word.last())
}

internal fun readerCastCards(theater: TheaterResponse): List<LoreCardItem> {
    val cards = theater.lore?.cards.orEmpty()
    if (!AppEdition.allowMacGateway) return cards
    return cards.filter { it.enabled && it.inStage } + theater.moment?.cast.orEmpty().mapNotNull {
        it.name.trim().takeIf(shortName::matches)?.let { name -> LoreCardItem(title = name, category = "cast") }
    }
}

private fun portraitOwner(item: GalleryItem, project: String): String? {
    if (AppEdition.allowMacGateway) return ScenePromptLogic.portraitOwner(item.filename, item.label, item.group, project)
    val filename = item.filename.substringAfterLast('/')
    val description = listOf(item.filename, item.group, item.label)
    if (description.any { "背景" in it || "封面" in it || "剧照" in it || "玩家头像" in it || "女主头像" in it }) return null
    if (item.group.lowercase() in setOf("background", "scene", "cover", "player", "heroine")) return null
    return portraitName.matchEntire(filename)?.groupValues?.get(1)
}

internal fun buildProseCastRoster(
    heroineName: String,
    playerName: String,
    projectTitle: String,
    heroineAvatarUrl: String,
    gallery: List<GalleryItem>,
    cards: List<LoreCardItem>,
    resolveUrl: (String) -> String,
): ProseCastRoster {
    val heroine = heroineName.trim().ifBlank { projectTitle.substringAfterLast('·').trim().ifBlank { "她" } }
    val player = playerName.trim()
    val cleanTitle = projectTitle.trim().removeSuffix("剧情记录").trim()
    val titlePrefix = cleanTitle.substringBefore('·').trim()
    val excluded = setOf(heroine, player, projectTitle.trim(), cleanTitle, titlePrefix, "女主", "玩家", "主角")
        .filter(String::isNotBlank)
        .toSet()
    val aliases = mutableMapOf<String, MutableSet<String>>()
    val portraits = mutableMapOf<String, Pair<String, GalleryItem>>()
    val explicitAliases = mutableMapOf<String, MutableSet<String>>()
    val projectStem = cleanTitle.replace(Regex("\\s+"), "_")
    for (image in gallery.sortedBy { it.filename.substringAfterLast('/') }) {
        if (!AppEdition.allowMacGateway) {
            val fname = image.filename.substringAfterLast('/')
            if (projectStem.isNotEmpty() && fname.startsWith("${projectStem}_")) continue
            if (heroine.length >= 2 && heroine in fname) continue
            if (player.length >= 2 && player in fname) continue
        }
        val name = portraitOwner(image, cleanTitle)?.takeUnless { it in excluded } ?: continue
        val url = image.thumbUrl.ifBlank { image.fullUrl }
        val resolved = if (url.isNotBlank()) resolveUrl(url) else ""
        if (resolved.isNotBlank() && resolved == heroineAvatarUrl) continue
        aliases.getOrPut(name) { mutableSetOf() }
        if (resolved.isNotBlank() && name !in portraits) portraits[name] = resolved to image
    }
    for (card in cards.filter { it.category == "cast" }) {
        val heading = card.title.substringAfter('：').substringAfter(':').takeWhile { it != '（' && it != '(' }
        val parts = heading.split(aliasSeparator).map(String::trim)
        val name = parts.first().takeIf { shortName.matches(it) && it !in excluded } ?: continue
        aliases.getOrPut(name) { mutableSetOf() }.apply {
            val explicit = parts.drop(1).filter(shortName::matches)
            if (AppEdition.allowMacGateway) explicitAliases.getOrPut(name) { mutableSetOf() }.addAll(explicit)
            addAll(explicit)
            addAll(card.keywords.map(String::trim).filter { keywordIsName(it, name) })
        }
    }

    // Sort by name, independently of incoming list order and of portraits added to an existing cast.
    val collator = Collator.getInstance(Locale.CHINA)
    val sorted = aliases.keys.sortedWith(compareBy<String, String>(collator) { it }.thenBy { it })
    val supporting = sorted.mapIndexed { index, name ->
        val conventional = surnameAliases(name)
        val sharedSurname = name.first() == heroine.firstOrNull() || name.first() == player.firstOrNull()
        val explicit = explicitAliases[name].orEmpty()
        val declared = aliases.getValue(name).filter { !sharedSurname || it !in conventional || name.contains(it) || it in explicit }
        val names = personalAliases(name) + declared + if (sharedSurname) emptySet() else conventional
        // 自动生成的同姓称呼同时含“哥”和“姐”，不能当作人物资料。
        val gender = (declared + name).map(::titleGender).filterNot { it == ProseCastGender.UNKNOWN }.distinct().singleOrNull()
        val image = portraits[name]
        ProseCastMember(name, image?.first.orEmpty(), names, index, gender ?: ProseCastGender.UNKNOWN, image?.second, explicit)
    }
    val dedicated = supporting.flatMap { it.aliases }.toSet()
    fun lead(name: String, avatar: String = "") =
        ProseCastMember(name, avatar, personalAliases(name) + (surnameAliases(name) - dedicated))
    return ProseCastRoster(lead(heroine, heroineAvatarUrl), supporting, player.takeIf(String::isNotBlank)?.let { lead(it) })
}

private val markerPrefix = Regex("""^(?:\[([^\]\n]+)]|【([^】\n]+)】|([^\s：:【\["“「『]{1,16})[：:])\s*""")
private const val COMMON_SURNAMES =
    "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦马苗方俞任袁柳唐" +
    "罗薛伍余米贝姚孟顾尹江钟林徐邓梁刘黄郭宋曾谭蔡廖黎傅叶程陆丁石邱侯白夏卢董高胡萧肖贺欧温穆杜许钱向熊段毛贾万龙易安常" +
    "武乔齐梅沈辛简"
private val speechVerbEnding = Regex("(说|问|答|喊|道|笑|回应|表示|开口|补充|提醒|解释|追问|接话|点头|摇头)$")

private data class SpeakerMarker(val name: String, val body: String)

private fun speakerMarker(para: ProseParagraph, roster: ProseCastRoster): SpeakerMarker? {
    if (para.kind != ProseParagraphKind.PROSE) return null
    val match = markerPrefix.find(para.text) ?: return null
    val name = match.groupValues.drop(1).first { it.isNotEmpty() }.trim()
    val body = para.text.substring(match.range.last + 1)
    if (body.isBlank()) return null
    if (name !in roster.names) {
        if (roster.isReserved(name) || !shortName.matches(name) || name.first() !in COMMON_SURNAMES ||
            speechVerbEnding.containsMatchIn(name)) return null
    }
    return SpeakerMarker(name, body)
}

internal fun isMetaOrOocText(raw: String): Boolean = TurnMessageKindLogic.classifyText(raw) != TurnMessageKind.STORY

// Only unquoted narration can introduce a subject. This also skips dialogue in a still-open stream tail.
internal val quotedText = Regex("""“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$)""")

private val dialogueSelfPrefix = Regex("""(?:我(?:这个|这|就是|是|叫|本人|堂堂)?|本)\s*$""")
private val vocative = Regex("""^(?:[，,、\s]+(?:你|您|能|会|要|来|有|可|好|想|还|怎)|你|您|呢|怎么|[？?])""")
// “小邓怎么还没来”是在问她的去向。逗号后的“怎么”和明确的“你/您”仍保留直呼。
private val askingAbout = Regex(
    """^\s*(?:[,，]?\s*呢(?:[？?。…！!\s”」』"]|$)|怎么(?:还|没|不|了|又|才)|去哪|在哪|回来|到了没|来了没|还没来|不在)""",
)
internal fun asksAboutSomeone(after: String) = AppEdition.allowMacGateway && askingAbout.containsMatchIn(after)
private val askedByName = Regex("""(?:问|问了问|问道|追问|反问|问向)\s*$""")
private val directQuestion = Regex("""[?？]|[吗呢么][”」』"]?$""")

internal data class DialogueCues(val excluded: Set<ProseCastMember>, val addressee: ProseCastMember?)

internal fun dialogueCues(text: String, roster: ProseCastRoster, context: ProseSpeakerContext): DialogueCues {
    val excluded = mutableSetOf<ProseCastMember>()
    val addressed = mutableSetOf<ProseCastMember>()
    val question = directQuestion.containsMatchIn(text)
    for (match in roster.subjectPattern?.findAll(text).orEmpty()) {
        val member = roster.names[match.value] ?: continue
        val before = text.substring(0, match.range.first)
        context.observeTitle(member, match.value)
        if (dialogueSelfPrefix.containsMatchIn(before)) continue
        if (member != roster.player) excluded.add(member)
        if (question && before.trimEnd().lastOrNull() in listOf(null, '“', '「', '『', '"', '，', ',', '！', '。', '？') &&
            !asksAboutSomeone(text.substring(match.range.last + 1)) &&
            vocative.containsMatchIn(text.substring(match.range.last + 1))) addressed.add(member)
    }
    return DialogueCues(excluded, addressed.singleOrNull()?.takeUnless { it == roster.player })
}

private fun narratedQuestion(cue: String, roster: ProseCastRoster): ProseCastMember? {
    val match = roster.subjectPattern?.findAll(cue)?.lastOrNull() ?: return null
    if (!askedByName.containsMatchIn(cue.substring(0, match.range.first))) return null
    return roster.names[match.value]?.takeUnless { it == roster.player }
}

// 只认完整谓语，尤其不能在“把 + 宾语”或动词的第一个字提前改头像。
private val postAction = Regex(
    "^(?:(?:微微|轻轻|低声|轻声|忽然|慢慢|随即|又|便|才|一边)?(?:笑着|笑了|一笑|点头|点了点头|摇头|摇了摇头|摆手|摆了摆手|" +
        "抬头|抬起|抬手|抬眼|低头|垂眸|转身|回头|转过|起身|站起|开口|接话|答道|问道|说道|补充|回应|笑道|喊道|反问|" +
        "说着|说完|叹气|叹了|皱眉|挑眉|眨眼|看向|望向|放下|拿起|摊开|抿唇|耸肩|" +
        "(?:嘴角|唇角)(?:微扬|上扬|一弯|勾起)|眉眼(?:弯起|一弯)|眼神(?:一沉|一亮|微动))|" +
        "把[^，。；！？：,;!?:\\n]{1,18}(?:一[搁放拍摔推扔丢甩扣]|放下|搁下|放在|搁在|推开|递给|收起|合上))",
)
private val shortPostAction = Regex("""^[说问答道笑喊]([，。；！？,;!?]|$)""")

private fun postposedSpeaker(
    next: ProseVisualSegment?,
    roster: ProseCastRoster,
    activeTail: Boolean,
): ProseCastMember? {
    if (next == null || next.para.kind != ProseParagraphKind.PROSE || next.para.isDialogue || next.isDialogueRail) return null
    val text = next.para.text.trim()
    if (text.endsWith('：') || text.endsWith(':')) return null
    val pattern = roster.subjectPattern ?: return null
    val match = pattern.matchAt(text, 0) ?: return null
    val member = roster.names[match.value]?.takeUnless { it == roster.player } ?: return null
    val action = text.substring(match.range.last + 1).trimStart()
    val completeShort = shortPostAction.containsMatchIn(action) && (!activeTail || action.length > 1)
    if (!completeShort && !postAction.containsMatchIn(action)) return null
    // 多人动作不做倒推。下一段旁白仍单独按正常语法解析。
    if (pattern.findAll(action).any { roster.names[it.value] != member && !isNarratedObject(action, it.range.first) }) return null
    return member
}

private fun refineSpeakerByDialogue(
    tentative: ProseCastMember,
    excluded: Set<ProseCastMember>,
    candidates: List<ProseCastMember>,
): ProseCastMember {
    if (tentative !in excluded) return tentative
    return candidates.firstOrNull { it !in excluded } ?: tentative
}

internal fun resolveParagraphSpeakers(
    paragraphs: List<ProseVisualSegment>,
    roster: ProseCastRoster,
    context: ProseSpeakerContext = ProseSpeakerContext(),
    activeTail: Boolean = false,
): Map<Int, ProseCastMember> {
    if (roster == ProseCastRoster.Empty) return emptyMap()
    return buildMap {
        var attributionIndex = -1
        paragraphs.forEachIndexed { index, segment ->
            val para = segment.para
            if (para.kind == ProseParagraphKind.DIVIDER) {
                context.newScene()
                return@forEachIndexed
            }
            val marker = speakerMarker(para, roster)
            if (marker == null && !para.isDialogue && !segment.isDialogueRail && !startsWithDialogueQuote(para.text)) {
                context.readNarration(para.text, roster, index == attributionIndex)
                return@forEachIndexed
            }
            val dialogue = marker?.body ?: para.text
            val cues = dialogueCues(dialogue, roster, context)
            val before = paragraphs.getOrNull(index - 1)?.para?.text.orEmpty().trimEnd()
            val colon = before.endsWith('：') || before.endsWith(':')
            val post = if (marker == null && !colon && startsWithDialogueQuote(dialogue)) {
                postposedSpeaker(paragraphs.getOrNull(index + 1), roster, activeTail && index + 1 == paragraphs.lastIndex)
            } else null
            val tentative = post ?: context.pendingReply ?: context.subject ?: roster.heroine.takeIf { context.previousSpeaker == null }
            val speaker = marker?.let { context.markedMember(it.name, roster) }
                ?: tentative?.let { refineSpeakerByDialogue(it, cues.excluded, context.sceneCandidates) }
                ?: return@forEachIndexed
            if (post == speaker) attributionIndex = index + 1
            val show = speaker.slotIndex != null || (context.supportingSpoke && speaker == roster.heroine)
            if (show && speaker != context.previousSpeaker) put(index, speaker)
            if (speaker.slotIndex != null) context.supportingSpoke = true
            if (context.firstSpeaker == null && speaker != roster.player) context.firstSpeaker = speaker
            context.previousSpeaker = speaker
            context.subject = speaker
            val asked = if (colon && directQuestion.containsMatchIn(dialogue)) narratedQuestion(before, roster) else null
            context.pendingReply = (cues.addressee ?: asked)?.takeUnless { it == speaker }
            if (speaker != roster.player) context.activate(listOf(speaker))
        }
    }
}

internal data class SpeakerProseSegment(val para: ProseParagraph, val isDialogueRail: Boolean, val badge: ProseCastMember? = null)

// ASCII quotes may still be straight on a reveal tick (or around Latin text). Use a same-length
// projection for the existing dialogue splitter and copy its ranges back to the original visible text.
private fun splitStraightQuotes(para: ProseParagraph, activeTail: Boolean): List<ProseVisualSegment> {
    val chars = para.text.toCharArray()
    var inQuote = false
    var inCode = false
    for (i in chars.indices) when (chars[i]) {
        '`' -> inCode = !inCode
        '\n' -> inQuote = false
        '"' -> if (!inCode) {
            chars[i] = if (inQuote) '”' else '“'
            inQuote = !inQuote
        }
    }
    val projected = String(chars)
    var start = 0
    return ProseDialogueSplitLogic.expandForEditorialRail(para.copy(text = projected), activeTail).map { segment ->
        val visible = segment.para.text
        val from = projected.indexOf(visible, start)
        start = from + visible.length
        segment.copy(para = segment.para.copy(text = para.text.substring(from, start)))
    }
}

internal fun layoutSpeakerParagraph(
    para: ProseParagraph,
    roster: ProseCastRoster,
    context: ProseSpeakerContext,
    editorialRail: Boolean,
    activeTail: Boolean,
): List<SpeakerProseSegment> {
    if (roster == ProseCastRoster.Empty || para.kind != ProseParagraphKind.PROSE || '\n' !in para.text) {
        return layoutSingleParagraph(para, roster, context, editorialRail, activeTail)
    }
    // The historic parser treats a single newline as part of a paragraph. Only an explicit
    // speaker change outside a quotation starts a new block within such a paragraph.
    val unquoted = quotedText.replace(para.text) { " ".repeat(it.value.length) }
    val breaks = mutableListOf(0)
    var offset = 0
    for (line in para.text.lineSequence()) {
        if (offset > 0 && markerPrefix.containsMatchIn(unquoted.substring(offset, offset + line.length)) &&
            speakerMarker(para.copy(text = line), roster) != null) breaks.add(offset)
        offset += line.length + 1
    }
    if (breaks.size == 1) return layoutSingleParagraph(para, roster, context, editorialRail, activeTail)
    breaks.add(para.text.length)
    return breaks.zipWithNext().flatMap { (start, end) ->
        val slice = para.copy(text = para.text.substring(start, end).trim())
        layoutSingleParagraph(slice, roster, context, editorialRail, activeTail && end == para.text.length)
    }
}

private fun layoutSingleParagraph(
    para: ProseParagraph,
    roster: ProseCastRoster,
    context: ProseSpeakerContext,
    editorialRail: Boolean,
    activeTail: Boolean,
): List<SpeakerProseSegment> {
    val enabled = roster != ProseCastRoster.Empty
    val marker = if (enabled) speakerMarker(para, roster) else null
    // Whole-paragraph bold is classified as dialogue by the historic parser, even if it starts with a speech cue.
    val boldLead = enabled && para.isDialogue && !startsWithDialogueQuote(para.text) && para.text.any { it in "“「『\"" }
    val source = if (boldLead) para.copy(isDialogue = false) else para
    val straight = enabled && !source.isDialogue && source.kind == ProseParagraphKind.PROSE && '"' in source.text
    val segments = when {
        marker != null -> listOf(ProseVisualSegment(para, editorialRail))
        straight -> splitStraightQuotes(source, activeTail)
        editorialRail || enabled -> ProseDialogueSplitLogic.expandForEditorialRail(source, activeTail)
        else -> listOf(ProseVisualSegment(para, false))
    }
    val badges = resolveParagraphSpeakers(segments, roster, context, activeTail)
    if (!editorialRail && marker == null && badges.isEmpty()) return listOf(SpeakerProseSegment(para, false))
    val visual = if ((straight || boldLead) && marker == null && badges.isEmpty()) {
        ProseDialogueSplitLogic.expandForEditorialRail(para, activeTail)
    } else segments
    return visual.mapIndexed { i, seg ->
        val visible = marker?.let { seg.para.copy(text = it.body, isDialogue = true) } ?: seg.para
        SpeakerProseSegment(visible, editorialRail && seg.isDialogueRail, badges[i])
    }
}
