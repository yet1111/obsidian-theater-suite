package com.ye.zhijiantheater.ui.screens.sheets

import com.ye.zhijiantheater.data.model.SceneCast
import com.ye.zhijiantheater.data.model.SceneCastMode
import com.ye.zhijiantheater.data.model.SceneRole
import com.ye.zhijiantheater.data.model.SceneSubject
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.persona.PlayerPersonaImagePaths
import com.ye.zhijiantheater.data.relay.ScenePromptLogic
import com.ye.zhijiantheater.ui.components.quotedText

data class CastPortrait(val file: String, val thumbnail: String)
data class SceneActor(
    val name: String,
    val role: SceneRole,
    val portraits: List<CastPortrait>,
    val aliases: Set<String> = emptySet(),
) {
    fun defaultSubject() = SceneSubject(name, role, portraits.firstOrNull()?.file.orEmpty())
}

data class SceneSelection(
    val subjects: List<SceneSubject> = emptyList(),
    val reason: String = "",
    val needsChoice: String = "",
) {
    fun canGenerate(framing: String) = framing == "scenery" ||
        (needsChoice.isEmpty() && subjects.size in 1..SceneCastLogic.maximum(framing))
}

object SceneCastLogic {
    private val bareName = Regex("[\\p{IsHan}]{2,4}")
    private val badLead = setOf("", "他", "我", "她", "你")
    private val speech = Regex(quotedText.pattern + "|‘[^’]*(?:’|$)")
    private val naming = Regex("(拍|画|特写|选|让|去掉|排除|和|与|、|人物[：:]?)$")
    private val beforeRemote = Regex(
        "(提到|提起|谈起|聊起|聊到|说起|听说|想起|谈到|问起|转述|来自|接到|致电|打给|联系|" +
            "电话里|微信[上里]|手机里|电话那头|屏幕里)(的|了|过|传来了?|响起了?|显示)?$",
    )
    private val negative = Regex("(不拍|不要拍?|不想拍|不要画|不画|不要让|排除|去掉|除去|别拍|别画|不带)$")
    private val afterRemote = Regex("^(的)?(微信|电话|消息|来电|语音|短信|照片|发来|打来|打电话来|在电话|在微信|在手机里|呢[?？])")
    private val recipient = Regex("^(打(了个?|个)?电话|通话|视频聊天|发(了条?|条)?(微信|短信|消息))")
    private val addressed = Regex("(给|跟|和|与|向)$")
    private val left = Regex("^(都|一起|也)?(已经|已|刚才|刚刚|早就|刚)?(离开|走了|走远|出门了|离场|不在|请假|下班了|回家了)")
    private val joined = setOf("和", "与", "、", "跟", "及", "还有")
    private val aliases = listOf("哥", "姐", "总", "经理", "老师")
    fun maximum(framing: String) = when (framing) {
        "heroine" -> 1
        "scenery" -> 0
        else -> 4
    }

    fun actors(th: TheaterResponse, local: Boolean, original: SceneCast? = null): List<SceneActor> {
        val roles = linkedMapOf<String, SceneRole>()
        val portraits = mutableMapOf<String, MutableList<CastPortrait>>()
        val declared = mutableMapOf<String, MutableSet<String>>()
        val occupied = mutableSetOf<String>()
        val title = th.project.title.ifBlank { th.project.name }
        fun addLead(raw: String, role: SceneRole, file: String, url: String) {
            val item = th.gallery.firstOrNull { file.isNotBlank() && it.filename == file }
            val owner = ScenePromptLogic.portraitOwner(file, item?.label.orEmpty(), "", title)
            val name = if (raw.trim() in badLead && owner != null) owner else raw.trim()
            if (name.isBlank() || name in roles) return
            roles[name] = role
            if (owner != null && owner != name) return
            if (file.startsWith("scene:")) {
                val scene = th.scenes.find { it.id.isNotBlank() && it.id == file.removePrefix("scene:") } ?: return
                val subjects = scene.subjects
                if (subjects == null && scene.framing != "heroine") return
                if (subjects != null && subjects.singleOrNull()?.name != name) return
            }
            val ref = if (local && file.isBlank() && role == SceneRole.PLAYER) {
                PlayerPersonaImagePaths.parseQuery(url)?.let { "@persona:${it.second}" }.orEmpty()
            } else file
            if (ref.isBlank() || ScenePromptLogic.isGroupPicture(ref, item?.label.orEmpty(), item?.group.orEmpty())) return
            if (!ref.startsWith("scene:") && !ref.startsWith("@persona:") &&
                ref.substringAfterLast('.').lowercase() !in setOf("png", "jpg", "jpeg", "webp")) return
            if (!occupied.add(ref)) return
            portraits.getOrPut(name) { mutableListOf() }.add(CastPortrait(ref, url.ifBlank { item?.thumbUrl.orEmpty() }))
        }
        addLead(th.heroineName, SceneRole.LEAD, th.heroineAvatarFile, th.heroineAvatarUrl)
        addLead(th.playerName, SceneRole.PLAYER, th.playerAvatarFile, th.playerAvatarUrl)
        for (item in th.gallery.sortedBy { it.filename }) {
            val name = ScenePromptLogic.portraitOwner(item.filename, item.label, item.group, title) ?: continue
            if (!occupied.add(item.filename)) continue
            roles.putIfAbsent(name, SceneRole.SUPPORTING)
            portraits.getOrPut(name) { mutableListOf() }.add(CastPortrait(item.filename, item.thumbUrl.ifBlank { item.fullUrl }))
        }
        for (subject in original?.subjects.orEmpty()) {
            val file = subject.refFile
            if (!file.startsWith("scene:") || file in occupied) continue
            val scene = th.scenes.firstOrNull { it.id == file.removePrefix("scene:") } ?: continue
            if (scene.subjects?.singleOrNull()?.name != subject.name) continue
            roles.putIfAbsent(subject.name, subject.role)
            portraits.getOrPut(subject.name) { mutableListOf() }.add(CastPortrait(file, scene.thumbUrl.ifBlank { scene.fullUrl }))
            occupied.add(file)
        }
        for (actor in th.moment?.cast.orEmpty()) {
            val name = actor.name.trim()
            if (name !in badLead && name.length <= 32) roles.putIfAbsent(name, SceneRole.SUPPORTING)
        }
        for (card in th.lore?.cards.orEmpty().filter { it.category == "cast" && it.enabled && it.inStage }) {
            val heading = card.title.substringAfter('：').substringAfter(':').substringBefore('（').substringBefore('(')
            val parts = heading.split('/', '／', '、', '|', '｜').map(String::trim)
            val name = parts.first().takeIf(bareName::matches) ?: continue
            roles.putIfAbsent(name, SceneRole.SUPPORTING)
            declared.getOrPut(name) { mutableSetOf() }.addAll(parts.drop(1).filter(bareName::matches))
        }
        return roles.map { (name, role) ->
            SceneActor(name, role, portraits[name].orEmpty(), declared[name].orEmpty())
        }
    }

    private data class Matches(
        val names: List<String>,
        val ambiguous: String? = null,
        val excluded: Boolean = false,
        val omitted: Set<String> = emptySet(),
    )

    private fun aliasIndex(actors: List<SceneActor>, explicit: Boolean): Map<String, Set<String>> {
        val declared = actors.flatMap { a -> a.aliases.map { it to a.name } }.groupBy({ it.first }, { it.second })
        val owners = mutableMapOf<String, MutableSet<String>>()
        for (actor in actors) {
            val name = actor.name
            val forms = buildSet {
                add(name)
                if (bareName.matches(name)) {
                    if (name.length == 3) add(name.takeLast(2))
                    aliases.forEach { add(name.first() + it) }
                    listOf("小", "阿", "老").forEach { add(it + name.first()) }
                }
                if (actor.role == SceneRole.PLAYER) {
                    add("你")
                    add("玩家")
                    if (explicit) add("我")
                }
                addAll(actor.aliases)
            }
            for (form in forms) owners.getOrPut(form) { mutableSetOf() }.add(name)
        }
        for ((alias, names) in declared) owners[alias] = names.toMutableSet()
        for (actor in actors) owners[actor.name] = mutableSetOf(actor.name)
        return owners
    }

    private fun nameGroups(text: String, pattern: Regex): List<List<MatchResult>> {
        val groups = mutableListOf<MutableList<MatchResult>>()
        var previousEnd = 0
        for (match in pattern.findAll(text)) {
            if (groups.isEmpty() || text.substring(previousEnd, match.range.first).trim() !in joined) {
                groups.add(mutableListOf())
            }
            groups.last().add(match)
            previousEnd = match.range.last + 1
        }
        return groups
    }

    private fun isSingleCharacterModifier(alias: String, suffix: String): Boolean =
        alias.length == 1 && (suffix.startsWith('的') || suffix.startsWith('们'))

    private fun matches(actors: List<SceneActor>, raw: String, explicit: Boolean, framing: String): Matches {
        if (raw.isBlank()) return Matches(emptyList())
        val owners = aliasIndex(actors, explicit)
        val forms = owners.keys.sortedByDescending { it.length }
        val pattern = Regex(forms.joinToString("|", transform = Regex::escape))
        val found = linkedSetOf<String>()
        val omitted = mutableSetOf<String>()
        var excluded = false
        val text = speech.replace(raw) { quote ->
            val inner = quote.value.drop(1).trimEnd('”', '’', '」', '』', '"', '`').trim()
            if (explicit && inner in owners &&
                (quote.value == raw.trim() || naming.containsMatchIn(raw.take(quote.range.first).trimEnd()))
            ) {
                inner
            } else {
                if (!excluded && pattern.findAll(inner).any { it.value !in badLead }) excluded = true
                " "
            }
        }

        // 并列姓名共用前面的否定或提及，以及后面的离场或通话动作。
        var viewpoint: String? = null
        for (group in nameGroups(text, pattern)) {
            val start = group.first().range.first
            val end = group.last().range.last + 1
            val before = text.substring((start - 16).coerceAtLeast(0), start).trimEnd(' ', '，', ',', '：', ':')
            val after = text.substring(end, (end + 16).coerceAtMost(text.length)).trimStart()
            val remove = negative.containsMatchIn(before) || left.containsMatchIn(after)
            val remote = beforeRemote.containsMatchIn(before) || afterRemote.containsMatchIn(after)
            val calling = recipient.containsMatchIn(after)
            for (match in group) {
                val alias = match.value
                val names = owners.getValue(alias)
                if (remove) {
                    if (explicit) omitted.addAll(names)
                    found.removeAll(names)
                    if (viewpoint in names) viewpoint = null
                    excluded = true
                    continue
                }
                if (!explicit && match === group.last() && isSingleCharacterModifier(alias, after)) {
                    if (alias !in badLead) excluded = true
                    continue
                }
                if (remote || calling && (match !== group.first() || addressed.containsMatchIn(before))) {
                    excluded = true
                    continue
                }
                if (!explicit && alias == "你" && framing == "heroine") continue
                val name = names.singleOrNull() ?: return Matches(emptyList(), alias, true)
                if (name in omitted) continue
                if (!explicit && framing == "duo" && alias in badLead) {
                    if (alias == "你") viewpoint = name
                } else found.add(name)
            }
        }
        // 正文的“你”只跟具名人物同框，无具名人物时交给默认名单或手动确认。
        if (found.isNotEmpty()) viewpoint?.let(found::add)
        return Matches(found.toList(), excluded = excluded, omitted = omitted)
    }

    private fun manualSelection(actors: List<SceneActor>, cast: SceneCast): SceneSelection {
        val chosen = cast.subjects
        val problem = when {
            chosen.isEmpty() -> "请选择出镜人物"
            chosen.distinctBy { it.name }.size != chosen.size -> "同一人物只能选择一次，请重新选择"
            chosen.any { person ->
                val actor = actors.firstOrNull { it.name == person.name && it.role == person.role }
                person.refFile.isNotBlank() && actor?.portraits?.none { it.file == person.refFile } != false
            } -> "原立绘已不可用，请重选立绘或改为仅文字"
            else -> ""
        }
        val reason = if (cast.mode == SceneCastMode.AUTO) "沿用原剧照人选" else "按所选顺序入镜"
        return SceneSelection(chosen, reason, problem)
    }

    fun select(actors: List<SceneActor>, framing: String, passage: String, note: String, manual: SceneCast?): SceneSelection {
        if (framing == "scenery") return SceneSelection()
        if (manual != null) return manualSelection(actors, manual)
        if (actors.isEmpty()) return SceneSelection(needsChoice = "暂无可识别的人物")
        val direction = matches(actors, note, true, framing)
        val fromNote = direction.names.isNotEmpty() || direction.ambiguous != null
        val hits = if (fromNote) direction else matches(actors, passage, false, framing).let {
            it.copy(names = it.names - direction.omitted)
        }
        if (hits.ambiguous != null) return SceneSelection(needsChoice = "「${hits.ambiguous}」可能指多人，请点选确认")
        val max = maximum(framing)
        if (hits.names.size > max) return SceneSelection(needsChoice = "这一幕提到了多人，请点选最多 ${max} 人")
        val direct = hits.names.mapNotNull { name -> actors.find { it.name == name }?.defaultSubject() }
        if (direct.isNotEmpty()) return SceneSelection(direct, if (fromNote) "根据补充描述选中" else "根据这一幕选中")
        if (hits.excluded || direction.excluded || actors.any { it.role == SceneRole.SUPPORTING }) {
            return SceneSelection(needsChoice = "不确定谁在镜头里，请点选人物")
        }
        return SceneSelection(actors.take(max).map { it.defaultSubject() }, "沿用本书主角，可手动调整")
    }

    fun references(actors: List<SceneActor>, chosen: List<SceneSubject>, limit: Int): List<SceneSubject> =
        chosen.filter { person ->
            person.refFile.isNotBlank() && actors.any { actor ->
                actor.name == person.name && actor.role == person.role && actor.portraits.any { it.file == person.refFile }
            }
        }.take(limit)

    fun promote(current: List<SceneSubject>, person: SceneSubject): SceneCast =
        SceneCast(SceneCastMode.MANUAL, current.sortedByDescending { it == person })

    fun reframe(current: SceneCast?, framing: String): SceneCast? {
        if (current == null || current.subjects.isEmpty()) return null
        // 暂看空镜不丢掉选人，提交空镜时 select 仍返回空名单。
        if (framing == "scenery") return current
        return current.copy(subjects = current.subjects.take(maximum(framing)))
    }

    fun toggle(current: List<SceneSubject>, actor: SceneActor, framing: String): SceneCast {
        val next = when {
            framing == "heroine" -> listOf(current.firstOrNull { it.name == actor.name } ?: actor.defaultSubject())
            current.any { it.name == actor.name } -> current.filterNot { it.name == actor.name }
            current.size < maximum(framing) -> current + actor.defaultSubject()
            else -> current
        }
        return SceneCast(SceneCastMode.MANUAL, next)
    }
}
