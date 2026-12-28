package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.model.RecapGuardLogic
import com.ye.zhijiantheater.ui.BookInteractionLogic
import com.ye.zhijiantheater.ui.components.PortraitAvatar
import com.ye.zhijiantheater.ui.components.ProseCastRoster
import com.ye.zhijiantheater.ui.components.TheaterProseBlock
import com.ye.zhijiantheater.ui.components.LocalProseSpeakerClick
import com.ye.zhijiantheater.ui.components.recapSpeakerPlan
import com.ye.zhijiantheater.data.workspace.AppEdition
import com.ye.zhijiantheater.ui.designsystem.glass.glassPanelSurface
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun RecapWelcomeCard(
    theater: TheaterResponse,
    heroineAvatarUrl: String,
    style: ReaderStyle,
    onAction: (TheaterAction) -> Unit,
    castRoster: ProseCastRoster = ProseCastRoster.Empty,
) {
    val plan = remember(theater, castRoster) { recapSpeakerPlan(theater, castRoster) }
    val header = plan.headerSpeaker
    val onClickAvatar: (() -> Unit)? = if (!AppEdition.allowMacGateway || castRoster == ProseCastRoster.Empty) {
        { onAction(TheaterAction.OpenHeroinePortrait) }
    } else LocalProseSpeakerClick.current(header ?: castRoster.heroine)
    val onClickCard = { onAction(TheaterAction.DismissInputs) }

    val palette = LocalTheaterPalette.current
    val recap = RecapGuardLogic.context(theater)?.snapshot
    val recapMessage = BookInteractionLogic.recapMessage(theater)
    val shape = RoundedCornerShape(20.dp)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .glassPanelSurface(
                shape = shape, fill = palette.heroBubbleFill, borderColor = palette.heroBubbleBorder, borderWidth = 1.dp,
            )
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClickCard,
                onLongClick = recapMessage?.let { msg -> { onAction(TheaterAction.LongPress(msg)) } },
            )
            .padding(horizontal = 16.dp, vertical = 14.dp)
    ) {
        Column {
            Row(verticalAlignment = Alignment.CenterVertically) {
                PortraitAvatar(
                    imageUrl = header?.avatarUrl ?: heroineAvatarUrl,
                    contentDescription = header?.name ?: theater.heroineName,
                    size = 36.dp,
                    accentRim = true,
                    onClick = onClickAvatar,
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    text = if (recap != null) {
                        "上回末轮原文 · 空白新局"
                    } else "空白新局已就绪",
                    color = palette.dialogue,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                )
                Spacer(Modifier.weight(1f))
                if (recap?.version != null) {
                    Text(
                        text = "v${recap.version}",
                        color = palette.muted,
                        fontSize = 11.sp,
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
            if (recap != null) {
                TheaterProseBlock(
                    rawText = recap.text,
                    style = style.prose,
                    castRoster = castRoster,
                    speakerSeed = plan.proseSeed,
                ) { excerpt ->
                    recapMessage?.let { paragraphActions(it, excerpt, onAction) } ?: Modifier
                }
            } else {
                Text(
                    text = recapMessage?.text
                        ?: "已同步最新世界书与存档记忆。此刻保持空白等待，由你先开口开启下一幕。",
                    color = palette.inkSecondary,
                    fontSize = 14.sp,
                    lineHeight = 22.sp,
                )
            }
            Spacer(Modifier.height(10.dp))
            Text(
                text = "已严格锁定零抢跑 · 等你先输入第一句",
                color = palette.muted,
                fontSize = 11.sp,
            )
        }
    }
}
