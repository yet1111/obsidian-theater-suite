package com.ye.zhijiantheater.ui.components

private val clauseBreaks = "，。；！？：,;!?:\n—…".toCharArray()
private val pronounSubject = Regex("""(?:^|[，。；！？：,;!?:\n—…])\s*([她他])(?!们|的)""")
// 在同一分句中即使插入时间、方位或定语，所支配的人名也不能成为兜底主语。
private const val reportedObject =
    "想起|想到|记得|聊起|聊到|说起|说到|谈起|谈到|担心|挂念|觉得|以为|怀疑|怕|像|模仿|学着|冲着|朝着|对着|顺手替|顺手帮|问起"
private val reportedClause = Regex(reportedObject)
private val objectLead = Regex(
    "($reportedObject|看着|看见|看向|望着|望向|盯着|瞥见|瞧见|递给|瞥了眼|看了眼|打量|提到|提起|听见|听到|听|招呼|叫住|" +
        "护着|托住|扶住|拉住|握住|挨着|应着|迎着|顺着|向|对|跟|给|替|帮|把|被|喊|问|叫|找|陪|和|与|朝|冲|送|见)$",
)
private val objectClauseGovern = Regex(
    "(?:$reportedObject|看着|看见|看向|望着|望向|盯着|瞥见|瞧见|护着|托住|扶住|拉住|握住|递给|顺着|听见|听到|提到|提起|" +
        "打量|招呼|叫住|应着|迎着|紧挨着|挨着|把|被)",
)
private val objectStartLead = Regex("^(?:听|向|对(?!面|门)|跟|给|替|帮|朝|冲|送|喊|问|叫|找|陪)")
private val coSubjectPrefix = Regex("(?:^|.*(?:只剩|剩下|就剩|留着|留下|只有|仅剩))你[和与跟]$")
private val titlePrefix = Regex(
    "(?:经理|总监|主任|副总|老总|老板|同事|新人|前辈|闺蜜|室友|邻居|阿姨|叔叔|先生|小姐|女士|姑娘|医生|护士|老师|司机|服务员)$",
)
private val subordinatePrefix = Regex("^(?:连带着|连带|顺带着|顺带)")
private val companionSuffix = Regex("^(?:也跟着|亦跟着|跟着)")
private val actionLead = Regex(
    "^(?:正|则|又|也|才|倒是|已经|悄悄|微微|轻轻|连忙|猛地|忽然|突然|笑着|笑|说|问|答|道|喊|叫|回|接|抬|转|走|推|" +
        "开口|停|点头|摇头|看|站|拿|放|起身|迎|脚步|目光|单手|唇角|眉眼|眼底|面上|腋下)",
)
private val hasWordChar = Regex("""[\p{IsHan}A-Za-z0-9]""")

private fun clausePrefix(text: String, start: Int): String =
    text.substring(text.lastIndexOfAny(clauseBreaks, start - 1) + 1, start).trim()

internal fun isNarratedObject(text: String, start: Int) = isObjectPrefix(clausePrefix(text, start))

private fun isObjectPrefix(prefix: String): Boolean {
    if (prefix.isEmpty()) return false
    if (coSubjectPrefix.containsMatchIn(prefix) && !objectClauseGovern.containsMatchIn(prefix)) return false
    if (objectLead.containsMatchIn(prefix)) return true
    return objectClauseGovern.containsMatchIn(prefix) || objectStartLead.containsMatchIn(prefix)
}

enum class ProseCastGender { FEMALE, MALE, UNKNOWN }

internal val genderedTitles = buildMap {
    for (title in listOf("姐", "姨", "妈", "小姐", "女士", "姑娘", "闺蜜")) put(title, ProseCastGender.FEMALE)
    for (title in listOf("哥", "叔", "爸", "先生", "爷")) put(title, ProseCastGender.MALE)
}

internal fun titleGender(name: String): ProseCastGender =
    genderedTitles.entries.firstOrNull { name.endsWith(it.key) }?.value ?: ProseCastGender.UNKNOWN

private const val sceneLimit = 5

data class ProseSpeakerSnapshot(
    val subject: ProseCastMember? = null,
    val previousSpeaker: ProseCastMember? = null,
    val supportingSpoke: Boolean = false,
    val sceneCandidates: List<ProseCastMember> = emptyList(),
    val learned: Map<String, ProseCastGender> = emptyMap(),
    val pendingReply: ProseCastMember? = null,
) {
    internal fun toContext() = ProseSpeakerContext(
        subject = subject,
        previousSpeaker = previousSpeaker,
        supportingSpoke = supportingSpoke,
        sceneCandidates = sceneCandidates,
        learned = learned,
        pendingReply = pendingReply,
    )
}

/** 每次更新都替换集合，流式尾段可共享冻结的只读快照。 */
internal class ProseSpeakerContext(
    var subject: ProseCastMember? = null,
    var previousSpeaker: ProseCastMember? = null,
    var supportingSpoke: Boolean = false,
    private var markedNames: Map<String, ProseCastMember> = emptyMap(),
    var sceneCandidates: List<ProseCastMember> = emptyList(),
    private var learned: Map<String, ProseCastGender> = emptyMap(),
    var pendingReply: ProseCastMember? = null,
) {
    // 只在同一轮的增量解析中保留，跨回合快照不继承气泡头。
    var firstSpeaker: ProseCastMember? = null

    fun fork() = ProseSpeakerContext(subject, previousSpeaker, supportingSpoke, markedNames, sceneCandidates, learned, pendingReply)
        .also { it.firstSpeaker = firstSpeaker }

    fun snapshot(resetTurnRun: Boolean = false) = ProseSpeakerSnapshot(
        subject = subject,
        previousSpeaker = if (resetTurnRun) null else previousSpeaker,
        supportingSpoke = if (resetTurnRun) false else supportingSpoke,
        sceneCandidates = sceneCandidates,
        learned = learned,
        pendingReply = pendingReply,
    )

    fun newScene() {
        subject = null
        previousSpeaker = null
        pendingReply = null
        sceneCandidates = emptyList()
        learned = emptyMap()
        supportingSpoke = false
    }

    fun markedMember(name: String, roster: ProseCastRoster): ProseCastMember {
        roster.names[name]?.let {
            observeTitle(it, name)
            return it
        }
        markedNames[name]?.let { return it }
        val member = ProseCastMember(name, slotIndex = roster.supporting.size + markedNames.size)
        markedNames = markedNames + (name to member)
        return member
    }

    fun activate(members: List<ProseCastMember>) {
        if (members.isEmpty()) return
        sceneCandidates = (members + sceneCandidates).distinct().take(sceneLimit)
    }

    fun observeTitle(member: ProseCastMember, alias: String) {
        val gender = titleGender(alias)
        if (gender != ProseCastGender.UNKNOWN && learned[member.name] != gender) {
            learned = learned + (member.name to gender)
        }
    }

    fun observeBinding(member: ProseCastMember, clause: String) {
        if (known(member) != ProseCastGender.UNKNOWN) return
        val pronoun = pronounSubject.find(clause)?.groupValues?.get(1) ?: return
        learned = learned + (member.name to if (pronoun == "她") ProseCastGender.FEMALE else ProseCastGender.MALE)
    }

    internal fun knownGender(member: ProseCastMember) = learned[member.name] ?: member.gender

    private fun known(member: ProseCastMember) = knownGender(member)

    private fun genderOf(member: ProseCastMember, roster: ProseCastRoster): ProseCastGender {
        val gender = known(member)
        return if (gender == ProseCastGender.UNKNOWN && member == roster.heroine) ProseCastGender.FEMALE else gender
    }

    private fun pronounSpeaker(
        pronoun: String,
        named: ProseCastMember?,
        roster: ProseCastRoster,
    ): ProseCastMember? {
        val gender = if (pronoun == "她") ProseCastGender.FEMALE else ProseCastGender.MALE
        val current = (named ?: subject)?.takeUnless { it == roster.player }
        if (current != null) {
            if (genderOf(current, roster) == gender) return current
            if (known(current) == ProseCastGender.UNKNOWN && (named != null || current != roster.heroine)) {
                learned = learned + (current.name to gender)
                return current
            }
        }
        return sceneCandidates.firstOrNull { genderOf(it, roster) == gender }
            ?: roster.heroine.takeIf { genderOf(it, roster) == gender }
            ?: sceneCandidates.firstOrNull { genderOf(it, roster) == ProseCastGender.UNKNOWN }
    }

    fun readNarration(text: String, roster: ProseCastRoster, isAttribution: Boolean) {
        if (!hasWordChar.containsMatchIn(text)) return
        val narration = quotedText.replace(text, " ")
        val info = analyzeNarration(narration, roster, this)
        val pronoun = pronounSubject.findAll(narration).lastOrNull()
        activate(info.candidates)
        val direct = info.subject
        val resolved = when {
            pronoun != null && direct == null -> pronounSpeaker(pronoun.groupValues[1], null, roster)
            pronoun != null && info.lastNamedSubject >= 0 && pronoun.range.first >= info.lastNamedSubject ->
                pronounSpeaker(pronoun.groupValues[1], direct, roster)
            direct != null -> direct
            info.singleFallback != null && (subject == null || info.hasContinuation) -> info.singleFallback
            else -> null
        }
        if (resolved != null || pronoun != null) {
            subject = resolved
            // 只有刚才用于倒推提问者的同段动作，才不打断被点名者接话。
            if (!isAttribution || resolved != previousSpeaker) pendingReply = null
            if (resolved != null && resolved != sceneCandidates.firstOrNull()) activate(listOf(resolved))
        }
    }
}

private data class NarrationAnalysis(
    val subject: ProseCastMember?,
    val candidates: List<ProseCastMember>,
    val lastNamedSubject: Int,
    val singleFallback: ProseCastMember?,
    val hasContinuation: Boolean,
)

private val recipientReaction = Regex("""(?:小姑娘|姑娘|对方|女孩|男孩)(?:先是|一怔|回头|抬头|仰起|愣了|忙|连忙)""")

private fun analyzeNarration(text: String, roster: ProseCastRoster, context: ProseSpeakerContext): NarrationAnalysis {
    val subjects = linkedSetOf<ProseCastMember>()
    val mentioned = linkedSetOf<ProseCastMember>()
    var subject: ProseCastMember? = null
    var lastNamedSubject = -1
    var firstMentionEnd = -1
    val matches = roster.subjectPattern?.findAll(text).orEmpty().toList()
    for ((index, match) in matches.withIndex()) {
        val member = roster.names[match.value] ?: continue
        val start = match.range.first
        val end = match.range.last + 1
        val prefix = clausePrefix(text, start)
        val suffix = text.substring(end).trimStart()
        lastNamedSubject = -1
        if (member == roster.player || reportedClause.containsMatchIn(prefix) || suffix.startsWith("被")) continue
        context.observeTitle(member, match.value)
        val governed = isObjectPrefix(prefix)
        // 扶住某人后紧接其本人反应的情形仍可由唯一出场者兜底，普通观察/呼喊不行。
        if (firstMentionEnd < 0 && (!governed || recipientReaction.containsMatchIn(suffix))) firstMentionEnd = end
        mentioned.remove(member)
        mentioned.add(member)
        val explicitIdentity = prefix.endsWith("正是")
        if (!explicitIdentity) {
            if (suffix.isEmpty() || suffix.first() in clauseBreaks || suffix.startsWith("的") || governed) continue
        }
        val subjectIntro = explicitIdentity || prefix.isEmpty() || prefix.endsWith("的") ||
            titlePrefix.containsMatchIn(prefix) || coSubjectPrefix.containsMatchIn(prefix) || actionLead.containsMatchIn(suffix)
        if (!subjectIntro) continue
        val secondary = subject != null && member != subject &&
            (subordinatePrefix.containsMatchIn(prefix) || companionSuffix.containsMatchIn(suffix))
        if (secondary) continue
        subject = member
        lastNamedSubject = end
        val next = matches.getOrNull(index + 1)?.range?.first ?: text.length
        context.observeBinding(member, text.substring(end, next))
        subjects.remove(member)
        subjects.add(member)
    }
    val ordered = subjects.toList().asReversed() + mentioned.toList().asReversed().filterNot { it in subjects }
    val single = if (subject == null && firstMentionEnd >= 0) mentioned.singleOrNull() else null
    val sep = if (single != null) text.indexOfAny(clauseBreaks, firstMentionEnd) else -1
    return NarrationAnalysis(subject, ordered, lastNamedSubject, single, sep >= 0 && hasWordChar.containsMatchIn(text.substring(sep + 1)))
}
