package com.ye.zhijiantheater.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.ui.designsystem.glass.glassPanelSurface
import com.ye.zhijiantheater.ui.designsystem.glass.pressScale
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

internal typealias SpeakerClick = (ProseCastMember) -> (() -> Unit)?
internal val LocalProseSpeakerClick = compositionLocalOf<SpeakerClick> { { null } }

@Composable
internal fun ProseSpeakerBadge(member: ProseCastMember) {
    val palette = LocalTheaterPalette.current
    val onClick = LocalProseSpeakerClick.current(member)
    val tint = when (member.slotIndex) {
        null -> palette.dialogue
        0 -> palette.accent
        1 -> palette.ok
        else -> palette.inkSecondary
    }
    Row(
        modifier = Modifier.padding(bottom = 5.dp)
            .then(if (onClick == null) Modifier else Modifier.pressScale(onClick))
            .glassPanelSurface(
                shape = CircleShape,
                fill = tint.copy(alpha = if (member.slotIndex == null) 0.05f else 0.09f),
                borderColor = if (member.slotIndex == null) palette.hairline else tint.copy(alpha = 0.24f),
                borderWidth = 0.5.dp,
            )
            .padding(start = 2.dp, end = 8.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (member.avatarUrl.isNotBlank()) {
            PortraitAvatar(member.avatarUrl, member.name, size = 20.dp, accentRim = false)
        } else {
            Box(Modifier.size(20.dp).background(tint.copy(alpha = 0.17f), CircleShape), contentAlignment = Alignment.Center) {
                Text(member.name.take(1), color = tint, fontSize = 11.sp, lineHeight = 12.sp, fontStyle = FontStyle.Normal)
            }
        }
        Text(member.name, color = tint, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, fontStyle = FontStyle.Normal)
    }
}
