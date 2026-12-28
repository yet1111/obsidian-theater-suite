package com.ye.zhijiantheater.ui.screens.reader

import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.IntState
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableIntState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ReaderImeSyncEffect(
    scroll: ReaderScrollController,
    overlayOpen: Boolean,
    settledImeState: MutableIntState,
    tracker: ImeMotionTracker,
    currentBaseBottomPx: () -> Int,
) {
    val density = LocalDensity.current
    val imeInsets = WindowInsets.ime
    val imeTargetInsets = WindowInsets.imeAnimationTarget
    val navInsets = WindowInsets.navigationBars
    val latestOverlayOpen by rememberUpdatedState(overlayOpen)
    val latestBaseBottomPx by rememberUpdatedState(currentBaseBottomPx)

    LaunchedEffect(scroll, imeInsets, imeTargetInsets, navInsets, density) {
        snapshotFlow {
            val nav = navInsets.getBottom(density)
            val now = imeInsets.getBottom(density)
            val target = imeTargetInsets.getBottom(density)
            Triple(nav, now, target)
        }.collect { (nav, now, target) ->
            val lift = ReaderImeLiftLogic.netImeLiftPx(now, nav)
            val targetLift = ReaderImeLiftLogic.netImeLiftPx(target, nav)
            val animating = ReaderImeLiftLogic.isImeAnimating(now, target)
            scroll.imeAnimating = animating
            val previousSettled = settledImeState.intValue
            val nextSettled = ReaderImeLiftLogic.nextSettledImePx(previousSettled, lift, targetLift, animating)
            if (nextSettled != previousSettled) {
                if (nextSettled > previousSettled && !latestOverlayOpen && !scroll.dragging) {
                    val gap = if (tracker.wasAboveSettled) tracker.effectiveGapPx else scroll.gapBelowContentPx()
                    val commitPx = ReaderImeLiftLogic.contentLiftAmountPx(nextSettled, previousSettled, gap)
                    val expectedAfterPad = latestBaseBottomPx() + nextSettled
                    scroll.stageImeCommitLift(commitPx, expectedAfterPad)
                    tracker.wasAboveSettled = false
                    tracker.effectiveGapPx = 0f
                } else if (nextSettled < previousSettled && !latestOverlayOpen) {
                    val gapAfterRetract = scroll.retractForImeClose(previousSettled, nextSettled)
                    tracker.effectiveGapPx = gapAfterRetract
                    tracker.wasAboveSettled = lift > nextSettled
                } else {
                    tracker.wasAboveSettled = false
                    tracker.effectiveGapPx = 0f
                }
                settledImeState.intValue = nextSettled
            } else if (!animating && lift == 0) {
                tracker.wasAboveSettled = false
                tracker.effectiveGapPx = 0f
            }
        }
    }
}

internal class ImeMotionTracker(
    var wasAboveSettled: Boolean = false,
    var effectiveGapPx: Float = 0f,
)

@Composable
internal fun Modifier.readerImeTranslation(
    scroll: ReaderScrollController,
    settledImeState: IntState,
    imeTracker: ImeMotionTracker,
    overlayOpen: Boolean,
): Modifier {
    val density = LocalDensity.current
    val imeInsets = WindowInsets.ime
    val navInsets = WindowInsets.navigationBars
    val settledImePx by settledImeState
    val latestOverlayOpen by rememberUpdatedState(overlayOpen)
    return graphicsLayer {
        val nav = navInsets.getBottom(density)
        val lift = ReaderImeLiftLogic.netImeLiftPx(imeInsets.getBottom(density), nav)
        if (lift > settledImePx && !imeTracker.wasAboveSettled) {
            imeTracker.wasAboveSettled = true
            imeTracker.effectiveGapPx = Snapshot.withoutReadObservation {
                scroll.gapBelowContentPx()
            }
        } else if (lift <= settledImePx && settledImePx == 0) {
            imeTracker.wasAboveSettled = false
        }
        val preRetract = if (settledImePx > 0 && lift < settledImePx) {
            Snapshot.withoutReadObservation {
                scroll.preRetractAvailablePx((settledImePx - lift).toFloat())
            }
        } else 0f
        translationY = ReaderImeLiftLogic.contentTranslationYPx(
            imeLiftPx = lift,
            settledImePx = settledImePx,
            effectiveGapPx = imeTracker.effectiveGapPx,
            pendingCommitLiftPx = scroll.pendingCommitLiftPx,
            preRetractAvailablePx = preRetract,
            overlayOpen = latestOverlayOpen,
            dragging = scroll.dragging,
        )
    }
}
