package com.ye.zhijiantheater.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.ye.zhijiantheater.ui.designsystem.glass.LiquidGlassVariant
import com.ye.zhijiantheater.ui.designsystem.glass.liquidGlassSurface
import com.ye.zhijiantheater.ui.designsystem.glass.pressScale
import com.ye.zhijiantheater.ui.theme.LocalTheaterPalette

internal val ReaderChromeTouchSize = 44.dp
internal val ReaderChromeVisualSize = 36.dp

/** 顶栏两端与回底入口共用。压感覆盖透明热区，只有内圈绘制玻璃。 */
@Composable
internal fun ReaderChromeButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    leading: @Composable () -> Unit = {},
) {
    val inset = (ReaderChromeTouchSize - ReaderChromeVisualSize) / 2
    Row(
        modifier
            .pressScale(onClick, pressedScale = 0.92f)
            .height(ReaderChromeTouchSize)
            .widthIn(min = ReaderChromeTouchSize)
            .padding(inset)
            .liquidGlassSurface(
                shape = CircleShape,
                variant = LiquidGlassVariant.CLEAR,
                hazeState = null,
                // CLEAR 的无模糊底色由 82% 降到 42%，仍尊重系统的减弱透明度设置。
                extraDimAlpha = -0.40f,
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        leading()
        Box(Modifier.size(ReaderChromeVisualSize), contentAlignment = Alignment.Center) {
            Icon(icon, description, Modifier.size(20.dp), tint = LocalTheaterPalette.current.ink)
        }
    }
}

@Composable
internal fun FloatingScrollBottomButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    hasStreamingUpdate: Boolean = false,
) {
    val motion = rememberProseMotionEnabled()
    val expanded = remember { MutableTransitionState(false) }
    expanded.targetState = hasStreamingUpdate
    ReaderChromeButton(Icons.Rounded.KeyboardArrowDown, "回到最新消息", onClick, modifier) {
        AnimatedVisibility(
            visibleState = expanded,
            enter = expandHorizontally(tween(if (motion) 220 else 0), expandFrom = Alignment.End) +
                fadeIn(tween(if (motion) 160 else 0)),
            exit = shrinkHorizontally(tween(if (motion) 180 else 0), shrinkTowards = Alignment.End) +
                fadeOut(tween(if (motion) 120 else 0)),
        ) {
            val palette = LocalTheaterPalette.current
            val pulse = if (motion) {
                rememberInfiniteTransition(label = "newMessage").animateFloat(
                    0.45f, 1f, infiniteRepeatable(tween(1050), RepeatMode.Reverse), label = "newMessageDot",
                )
            } else null
            Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(5.dp).graphicsLayer { alpha = pulse?.value ?: 1f }.background(palette.accent, CircleShape))
                Text(
                    "新消息", Modifier.padding(start = 5.dp), color = palette.ink,
                    fontSize = 11.sp, lineHeight = 14.sp, fontStyle = FontStyle.Normal,
                    fontWeight = FontWeight.Medium, maxLines = 1,
                )
            }
        }
    }
}
