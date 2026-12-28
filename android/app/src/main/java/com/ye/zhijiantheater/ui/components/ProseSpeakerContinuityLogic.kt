package com.ye.zhijiantheater.ui.components

import com.ye.zhijiantheater.data.model.GalleryItem
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.RecapGuardLogic
import com.ye.zhijiantheater.data.model.TurnMessageKind
import com.ye.zhijiantheater.data.model.TurnMessageKindLogic
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.data.workspace.AppEdition

internal data class MessageSpeakerPlan(
    val headerSpeaker: ProseCastMember? = null,
    val proseSeed: ProseSpeakerSnapshot? = null,
)

internal data class SessionSpeakerPlan(
    val byMessageId: Map<String, MessageSpeakerPlan>,
    val streamingSeed: ProseSpeakerSnapshot?,
) {
    companion object {
        val Empty = SessionSpeakerPlan(emptyMap(), null)
    }
}

private val mdEmphasis = Regex("""[*_`]+""")
private val solePresencePattern = Regex(
    """(?:室内|屋内|房内|车内|电梯里|茶水间|客厅|卧室|办公室|现场)?(?:仅剩|仅|只有|只剩|就剩)\s*你\s*[与和跟]\s*([^，。；！？、（）()\s]{2,8})""",
)
private val stopBulletPattern = Regex("""(?:^|[\s\n])[-•]\s*([^：:\s\-—(（]{2,8})\s*[：:]""")
private val stopCueSectionPattern = Regex("""待接话头\s*[：:]\s*([^\n]+)""")
private val offstageCutPattern = Regex("""[（(。]|(?:今晚|明晚|明早|昨晚|昨日|回头|下次|并放话|提到|提起|说起|聊起)""")
private val femalePronounPattern = Regex("""(?:^|[，。；！？：,;!?:\n—…])\s*她(?!们|的)""")
private val malePronounPattern = Regex("""(?:^|[，。；！？：,;!?:\n—…])\s*他(?!们|的)""")

internal fun buildSessionSpeakerPlan(
    theater: TheaterResponse,
    roster: ProseCastRoster,
): SessionSpeakerPlan {
    if (roster == ProseCastRoster.Empty) return SessionSpeakerPlan.Empty
    var context = ProseSpeakerContext()
    val opening = RecapGuardLogic.context(theater)
    if (opening != null && shouldSeedOpeningScene(theater)) {
        val stop = opening.stopPoint.trim()
        openingOriginalText(opening, stop)?.let { advanceAssistantContext(it, roster, context) }
        if (stop.isNotBlank()) seedFromStopPoint(stop, roster, context)
    }

    val plans = LinkedHashMap<String, MessageSpeakerPlan>(theater.messages.size)
    for (msg in theater.messages) {
        if (!TurnMessageKindLogic.isStory(msg) || msg.text.isBlank()) continue
        if (msg.role == "user") {
            applyUserAddress(msg.text, roster, context)
            continue
        }
        if (msg.role != "assistant") continue
        val turnSeed = context.snapshot(resetTurnRun = true)
        val analysis = analyzeAssistantTurn(msg.text, roster, turnSeed)
        plans[msg.id] = analysis.messagePlan(roster)
        context = analysis.endContext.snapshot(resetTurnRun = true).toContext()
    }
    return SessionSpeakerPlan(plans, context.snapshot(resetTurnRun = true))
}

internal fun resolveMemberPortraitPath(member: ProseCastMember, gallery: List<GalleryItem>): GalleryItem? {
    if (AppEdition.allowMacGateway) {
        if (member.avatarUrl.isBlank()) return null
        val bound = member.portrait
        return gallery.singleOrNull { image ->
            image.fullUrl.isNotBlank() && !ScenePromptLogic.isGroupPicture(image.filename, image.label, image.group) &&
                if (bound != null) image == bound
                else listOf(image.thumbUrl, image.fullUrl).any { path ->
                    path.isNotBlank() && (path == member.avatarUrl || (path.startsWith('/') && member.avatarUrl.endsWith(path)))
                }
        }
    }
    if (member.avatarUrl.isNotBlank()) {
        gallery.firstOrNull {
            it.fullUrl.isNotBlank() && (it.thumbUrl == member.avatarUrl || it.fullUrl == member.avatarUrl ||
                member.avatarUrl.endsWith(it.thumbUrl) || member.avatarUrl.endsWith(it.fullUrl))
        }?.let { return it }
    }
    return gallery.firstOrNull {
        val stem = it.filename.substringAfterLast('/').substringBeforeLast('.')
        it.fullUrl.isNotBlank() && (stem == member.name || stem.startsWith("${member.name}_") || it.label.trim() == member.name)
    }
}

private fun shouldSeedOpeningScene(theater: TheaterResponse): Boolean {
    if (theater.hasMore) return false
    if (theater.messages.any { TurnMessageKindLogic.classify(it) == TurnMessageKind.ARCHIVE }) return false
    val sessions = theater.sessions
    if (sessions.isEmpty()) return theater.activeSessionId.isBlank() && theater.activeSource == "app"
    if (theater.activeSessionId.isBlank() || theater.activeSource.isBlank()) return false
    val active = sessions.filter {
        it.id == theater.activeSessionId && it.source == theater.activeSource
    }.singleOrNull() ?: return false
    if (active.archived) return false
    val open = sessions.filterNot { it.archived }
    if (open.isEmpty()) return false
    if (open.size > 1 && open.any { it.lastModifiedMs <= 0L }) return false
    val latest = open.filter { it.lastModifiedMs == open.maxOf { row -> row.lastModifiedMs } }
    return latest.size == 1 && latest.single() == active
}

private fun openingOriginalText(opening: com.ye.zhijiantheater.data.model.RecapContext, stop: String): String? =
    sequenceOf(opening.snapshot?.text, opening.lastTurnRaw).map { it.orEmpty().trim() }
        .firstOrNull { it.isNotBlank() && it != stop && !isMetaOrOocText(it) }

private fun seedFromStopPoint(raw: String, roster: ProseCastRoster, context: ProseSpeakerContext) {
    val clean = mdEmphasis.replace(raw, "").trim()
    if (clean.isEmpty()) return
    val sole = solePresencePattern.findAll(clean).mapNotNull { match ->
        resolveMemberInText(match.groupValues[1], roster)
    }.toList().distinct()
    val bullets = stopBulletPattern.findAll(clean).mapNotNull { match ->
        roster.names[match.groupValues[1].trim()]?.takeUnless { it == roster.player }
    }.toList().distinct()
    val cueLead = stopCueSectionPattern.find(clean)?.groupValues?.get(1)?.let { section ->
        val lead = offstageCutPattern.split(section, limit = 2).firstOrNull().orEmpty()
        resolveMemberInText(lead, roster)
    }
    val structured = (sole + bullets + listOfNotNull(cueLead)).distinct()
    if (structured.isNotEmpty()) {
        context.newScene()
        context.activate(structured)
        context.subject = cueLead ?: sole.singleOrNull() ?: bullets.singleOrNull() ?: structured.first()
    }
}

private fun resolveMemberInText(text: String, roster: ProseCastRoster): ProseCastMember? {
    val match = roster.subjectPattern?.find(text) ?: return null
    return roster.names[match.value]?.takeUnless { it == roster.player }
}

private fun applyUserAddress(text: String, roster: ProseCastRoster, context: ProseSpeakerContext) {
    val trimmed = text.trimStart(' ', '\t', '“', '「', '『', '"')
    val leading = roster.subjectPattern?.matchAt(trimmed, 0)?.let { match ->
        val after = trimmed.substring(match.range.last + 1).trimStart()
        val vocativeFollow = after.startsWith('，') || after.startsWith(',') || after.startsWith('！') ||
            after.startsWith('!') || after.startsWith('？') || after.startsWith('?') ||
            after.startsWith("你") || after.startsWith("您")
        if (vocativeFollow && !asksAboutSomeone(after)) roster.names[match.value]?.takeUnless { it == roster.player } else null
    }
    val addressee = leading ?: dialogueCues(text, roster, context).addressee ?: return
    context.subject = addressee
    context.pendingReply = addressee
    context.activate(listOf(addressee))
}

private data class TurnSpeakerAnalysis(
    val effectiveSeed: ProseSpeakerSnapshot,
    val pass: TurnPassResult,
) {
    val endContext get() = pass.endContext

    fun messagePlan(roster: ProseCastRoster): MessageSpeakerPlan {
        val first = when {
            !AppEdition.allowMacGateway -> pass.firstSpoken
            endContext.firstSpeaker != null -> endContext.firstSpeaker
            !pass.namedHeroineInNarration -> endContext.subject
            else -> null
        }
        val header = first?.takeUnless { it == roster.heroine || it == roster.player }
        val seed = if (header == null) effectiveSeed else effectiveSeed.copy(previousSpeaker = header, supportingSpoke = true)
        return MessageSpeakerPlan(header, seed)
    }
}

private fun analyzeAssistantTurn(
    raw: String,
    roster: ProseCastRoster,
    initialSeed: ProseSpeakerSnapshot,
): TurnSpeakerAnalysis = analyzePass(roster, initialSeed) { seed -> runTurnPass(raw, roster, seed.toContext()) }

private inline fun analyzePass(
    roster: ProseCastRoster,
    initialSeed: ProseSpeakerSnapshot,
    run: (ProseSpeakerSnapshot) -> TurnPassResult,
): TurnSpeakerAnalysis {
    val first = run(initialSeed)
    val replacement = inferExcludedHeroineReplacement(roster, initialSeed, first)
        ?: return TurnSpeakerAnalysis(initialSeed, first)
    val nextSeed = initialSeed.copy(
        subject = replacement,
        sceneCandidates = (listOf(replacement) + initialSeed.sceneCandidates).distinct(),
        pendingReply = null,
    )
    return TurnSpeakerAnalysis(nextSeed, run(nextSeed))
}

internal fun recapSpeakerPlan(theater: TheaterResponse, roster: ProseCastRoster): MessageSpeakerPlan {
    if (!AppEdition.allowMacGateway || roster == ProseCastRoster.Empty || !shouldSeedOpeningScene(theater)) {
        return MessageSpeakerPlan()
    }
    val opening = RecapGuardLogic.context(theater) ?: return MessageSpeakerPlan()
    val stop = opening.stopPoint.trim()
    val raw = opening.snapshot?.text.orEmpty().trim()
    if (raw.isBlank() || raw == stop || isMetaOrOocText(raw)) return MessageSpeakerPlan()
    val ctx = ProseSpeakerContext()
    if (stop.isNotBlank()) seedFromStopPoint(stop, roster, ctx)
    return analyzeAssistantTurn(raw, roster, ctx.snapshot(resetTurnRun = true)).messagePlan(roster)
}

/** 只处理已揭示的段落。替换、回退或改判首位说话人时，独立重建相应的上下文。 */
internal class StreamingSpeakerTracker(
    private val roster: ProseCastRoster,
    private val seed: ProseSpeakerSnapshot?,
) {
    private val initial = seed ?: ProseSpeakerSnapshot()
    private val primary = VisibleTurn(initial)
    private var alternate: VisibleTurn? = null

    fun plan(raw: String, displayed: Int): MessageSpeakerPlan {
        if (!AppEdition.allowMacGateway || roster == ProseCastRoster.Empty) return MessageSpeakerPlan(proseSeed = seed)
        val end = displayed.coerceIn(0, raw.length)
        val prefix = raw.substring(0, end.coerceAtMost(160)).trimStart()
        if (prefix.startsWith("((") || prefix.startsWith("（（") || isMetaOrOocText(prefix)) return MessageSpeakerPlan()
        return analyzePass(roster, initial) { current ->
            val state = if (current == initial) primary else alternate?.takeIf { it.seed == current }
                ?: VisibleTurn(current).also { alternate = it }
            state.read(raw, end, roster)
        }.messagePlan(roster)
    }

    private class VisibleTurn(val seed: ProseSpeakerSnapshot) {
        private var frozen: TurnPassResult? = null
        private var offset = 0
        private var previous = ""

        fun read(raw: String, end: Int, roster: ProseCastRoster): TurnPassResult {
            if (end < offset || previous !== raw && !raw.regionMatches(0, previous, 0, offset)) {
                offset = 0
                frozen = null
            }
            previous = raw
            fun advance(to: Int): TurnPassResult {
                val ctx = frozen?.endContext?.fork() ?: seed.toContext()
                return runTurnPass(raw.substring(offset, to), roster, ctx, frozen)
            }
            val matcher = IncrementalStreamParaState.rawParagraphBreak.matcher(raw).region(offset, end)
            while (matcher.find()) {
                frozen = advance(matcher.start())
                offset = matcher.end()
            }
            return advance(end)
        }
    }
}

private data class TurnPassResult(
    val firstSpoken: ProseCastMember?,
    val heroineSpoke: Boolean,
    val excludedHeroine: Boolean,
    val namedHeroineInNarration: Boolean,
    val hasFemalePronoun: Boolean,
    val hasMalePronoun: Boolean,
    val endContext: ProseSpeakerContext,
)

private fun runTurnPass(
    raw: String,
    roster: ProseCastRoster,
    context: ProseSpeakerContext,
    previous: TurnPassResult? = null,
): TurnPassResult {
    var firstSpoken = previous?.firstSpoken
    var heroineSpoke = previous?.heroineSpoke == true
    var excludedHeroine = previous?.excludedHeroine == true
    var namedHeroineInNarration = previous?.namedHeroineInNarration == true
    var hasFemalePronoun = previous?.hasFemalePronoun == true
    var hasMalePronoun = previous?.hasMalePronoun == true
    for (para in parseTheaterParagraphs(raw)) {
        if (para.kind != ProseParagraphKind.DIVIDER && !para.isDialogue) {
            val narration = quotedText.replace(para.text, " ")
            if (femalePronounPattern.containsMatchIn(narration)) hasFemalePronoun = true
            if (malePronounPattern.containsMatchIn(narration)) hasMalePronoun = true
            for (match in roster.subjectPattern?.findAll(narration).orEmpty()) {
                val member = roster.names[match.value]
                if (member == roster.heroine && !isNarratedObject(narration, match.range.first)) {
                    namedHeroineInNarration = true
                }
            }
        }
        val segments = layoutSpeakerParagraph(para, roster, context, editorialRail = true, activeTail = false)
        for (segment in segments) {
            if (!segment.para.isDialogue && !segment.isDialogueRail) continue
            val cues = dialogueCues(segment.para.text, roster, context)
            if (roster.heroine in cues.excluded) excludedHeroine = true
            val resolved = segment.badge ?: context.previousSpeaker
            if (firstSpoken == null && resolved != roster.player) firstSpoken = resolved
            if (resolved == roster.heroine || context.firstSpeaker == roster.heroine) heroineSpoke = true
        }
    }
    return TurnPassResult(firstSpoken, heroineSpoke, excludedHeroine, namedHeroineInNarration, hasFemalePronoun, hasMalePronoun, context)
}

private fun advanceAssistantContext(raw: String, roster: ProseCastRoster, context: ProseSpeakerContext) {
    for (para in parseTheaterParagraphs(raw)) {
        layoutSpeakerParagraph(para, roster, context, editorialRail = true, activeTail = false)
    }
}

private fun inferExcludedHeroineReplacement(
    roster: ProseCastRoster,
    seed: ProseSpeakerSnapshot,
    pass: TurnPassResult,
): ProseCastMember? {
    if (!pass.excludedHeroine || pass.namedHeroineInNarration) return null
    if (!pass.heroineSpoke) return null
    seed.sceneCandidates.firstOrNull { it != roster.heroine && it != roster.player }?.let { return it }
    val supporting = roster.supporting
    if (supporting.size == 1) return supporting.single()
    val wantGender = when {
        pass.hasFemalePronoun && !pass.hasMalePronoun -> ProseCastGender.FEMALE
        pass.hasMalePronoun && !pass.hasFemalePronoun -> ProseCastGender.MALE
        else -> null
    } ?: return null
    val context = seed.toContext()
    val compatible = supporting.filter { member ->
        val known = context.knownGender(member)
        known == wantGender || known == ProseCastGender.UNKNOWN
    }
    return compatible.singleOrNull()
}
