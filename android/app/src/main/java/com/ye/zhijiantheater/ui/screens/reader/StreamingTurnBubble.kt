package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.ye.zhijiantheater.data.model.StreamingLiveState
import com.ye.zhijiantheater.ui.components.LocalProseSpeakerClick
import com.ye.zhijiantheater.ui.components.StreamingSpeakerTracker
import com.ye.zhijiantheater.ui.components.PortraitAvatar
import com.ye.zhijiantheater.ui.components.StreamingProseBlock
import com.ye.zhijiantheater.ui.designsystem.glass.liquidCrystalBubbleSurface
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette
import com.ye.zhijiantheater.ui.theme.TheaterFonts
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive

internal class StreamRevealHolder {
    private var identity: Pair<String, String>? = null
    private var progress = RevealProgress()

    fun forTask(sessionId: String, taskId: String): RevealProgress {
        val next = sessionId to taskId
        if (next != identity) {
            identity = next
            progress = RevealProgress()
        }
        return progress
    }
}

internal class RevealProgress {
    var revealed = 0f
    var displayed by mutableIntStateOf(0)
}

@Composable
private fun revealLength(live: StreamingLiveState, holder: StreamRevealHolder): Int {
    val progress = remember(holder, live.sessionId, live.taskId) { holder.forTask(live.sessionId, live.taskId) }
    val latestText by rememberUpdatedState(live.text)
    // A same-length replacement can change whether the last UTF-16 unit is displayable.
    LaunchedEffect(progress, live.text.lastOrNull()?.isHighSurrogate() == true) {
        var prevNanos = 0L
        while (isActive) {
            val current = latestText
            if (revealCaughtUp(current, progress.revealed, progress.displayed)) {
                progress.revealed = current.length.toFloat()
                val currentLen = current.length
                snapshotFlow { latestText.length }.first { it != currentLen }
                prevNanos = 0L
                continue
            }
            withFrameNanos { frameNanos ->
                val dt = if (prevNanos == 0L) {
                    1f / 120f
                } else {
                    ((frameNanos - prevNanos) / 1_000_000_000f).coerceIn(0.001f, 0.05f)
                }
                prevNanos = frameNanos
                val text = latestText
                progress.revealed = advanceReveal(progress.revealed, text.length, dt)
                val nextChars = safeRevealEnd(text, progress.revealed.toInt())
                if (nextChars != progress.displayed) progress.displayed = nextChars
            }
        }
    }

    return safeRevealEnd(live.text, progress.displayed)
}

@Composable
internal fun StreamingHeroineBubble(
    streamingFlow: StateFlow<StreamingLiveState>,
    state: ReaderStreamState,
    reveal: StreamRevealHolder,
) {
    val live by streamingFlow.collectAsStateWithLifecycle()
    if (!live.active || live.projectId != state.projectId || live.sessionId != state.sessionId) return
    val displayedChars = revealLength(live, reveal)
    val tracker = remember(live.taskId, live.replaceVersion, state.castRoster, state.speakerSeed) {
        StreamingSpeakerTracker(state.castRoster, state.speakerSeed)
    }
    val plan = remember(tracker, live.text, displayedChars) { tracker.plan(live.text, displayedChars) }
    val header = plan.headerSpeaker
    val name = header?.name ?: state.heroineName
    val style = state.style.prose
    val hasBg = style.hasBg
    val isBookMode = style.isBookMode
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(live.active, live.taskId) {
        while (isActive) {
            nowMs = System.currentTimeMillis()
            delay(1000L)
        }
    }
    val palette = LocalTheaterPalette.current
    val indicator: @Composable () -> Unit = {
        val status = computeStreamStatus(live, nowMs, name)
        StreamStatusLine(status, waiting = live.text.isEmpty(), alignEnd = !isBookMode)
    }
    Column(modifier = Modifier.fillMaxWidth()) {
        val body: @Composable () -> Unit = {
            if (displayedChars > 0) {
                StreamingProseBlock(
                    rawText = live.text,
                    style = style.copy(
                        bubbleNarrationBar = !isBookMode,
                        editorialDialogueRail = !isBookMode && style.dialogueAccent,
                    ),
                    castRoster = state.castRoster,
                    speakerSeed = plan.proseSeed,
                    taskId = live.taskId,
                    replaceVersion = live.replaceVersion,
                    revealLength = displayedChars,
                    isResuming = live.isResuming,
                )
            }
        }
        if (isBookMode) {
            BookPageEntry(hasBg) {
                BookEntryRule()
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(bottom = 8.dp)) {
                    Text(
                        text = name.ifBlank { "她" },
                        modifier = Modifier.widthIn(max = 88.dp),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        color = palette.muted,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Spacer(Modifier.width(7.dp))
                    indicator()
                }
                body()
            }
        } else {
            val bubbleShape = RoundedCornerShape(24.dp)
            Box(
                Modifier
                    .fillMaxWidth()
                    .liquidCrystalBubbleSurface(
                        shape = bubbleShape,
                        fill = palette.heroBubbleFill,
                        hasBg = hasBg,
                        borderColor = if (hasBg) palette.heroBubbleBorder else palette.hairline.copy(alpha = 0.55f),
                        borderWidth = if (hasBg) 0.7.dp else 0.5.dp,
                    )
                    .padding(horizontal = 18.dp, vertical = 16.dp),
            ) {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(bottom = 9.dp)) {
                        PortraitAvatar(
                            imageUrl = header?.avatarUrl ?: state.avatarUrl,
                            contentDescription = name,
                            onClick = LocalProseSpeakerClick.current(header ?: state.castRoster.heroine),
                            size = 28.dp,
                            accentRim = false,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = name.ifBlank { "她" },
                            modifier = Modifier.widthIn(max = 88.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            color = palette.ink,
                            fontFamily = TheaterFonts.serif,
                            fontSize = 13.5.sp,
                            letterSpacing = 0.4.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.width(8.dp))
                        indicator()
                    }
                    if (displayedChars > 0) Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 12.dp)
                            .height(0.5.dp)
                            .background(palette.readerDivider),
                    )
                    body()
                }
            }
        }
    }
}

@Composable
private fun StreamStatusLine(status: StreamStatusPresentation, waiting: Boolean, alignEnd: Boolean) {
    val palette = LocalTheaterPalette.current
    val color = when (status.health) {
        StreamHealth.LIVE -> palette.ok
        StreamHealth.DELAYED -> palette.warn
        StreamHealth.RECONNECTING -> palette.danger
    }
    val transition = rememberInfiniteTransition(label = "streamPulse")
    val opacity = transition.animateFloat(
        initialValue = 0.4f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "pulseOpacity",
    )
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = if (alignEnd) Arrangement.End else Arrangement.Start,
    ) {
        Box(Modifier.size(6.dp).graphicsLayer { alpha = opacity.value }.clip(CircleShape).background(color))
        Spacer(Modifier.width(5.dp))
        Text(
            text = if (waiting) status.waitingLabel else status.headerLabel,
            color = if (status.health == StreamHealth.LIVE) palette.readerTimestamp else color,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
