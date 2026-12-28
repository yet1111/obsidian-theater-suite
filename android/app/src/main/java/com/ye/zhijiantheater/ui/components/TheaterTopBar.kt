package com.ye.zhijiantheater.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.ye.zhijiantheater.ui.components.topbar.TbFloatingSearchBar
import com.ye.zhijiantheater.ui.components.topbar.TbIdentityCluster
import com.ye.zhijiantheater.ui.components.topbar.TbWaterlineHairline
import com.ye.zhijiantheater.ui.components.topbar.TheaterTopBarState
import com.ye.zhijiantheater.ui.components.topbar.TopBarAction
import com.ye.zhijiantheater.ui.components.topbar.TopBarPresentationLogic

/** 两端等宽，标题的中心始终与视口中心重合。 */
@Composable
fun FloatingTheaterTopBar(
    state: TheaterTopBarState,
    onAction: (TopBarAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (state.isSearchActive) {
        Box(modifier.fillMaxWidth()) {
            TbFloatingSearchBar(
                state.searchQuery, state.searchMatchCount, state.searchMatchCursor,
                { onAction(TopBarAction.SearchQueryChanged(it)) }, { onAction(TopBarAction.PrevSearchMatch) },
                { onAction(TopBarAction.NextSearchMatch) }, { onAction(TopBarAction.CloseSearch) },
            )
            TbWaterlineHairline(
                state.waterlineRatio, state.waterlineLevel,
                Modifier.align(Alignment.BottomCenter).padding(start = 28.dp, end = 74.dp, bottom = 13.dp),
            )
        }
        return
    }
    Row(
        modifier = modifier.fillMaxWidth().statusBarsPadding()
            .heightIn(min = TopBarPresentationLogic.minHeight)
            .padding(horizontal = 8.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ReaderChromeButton(
            icon = Icons.AutoMirrored.Rounded.ArrowBack,
            description = "返回书架",
            onClick = { onAction(TopBarAction.Back) },
        )
        TbIdentityCluster(state, onAction, Modifier.weight(1f))
        ReaderChromeButton(
            icon = Icons.Rounded.MoreHoriz,
            description = "本书菜单",
            onClick = { onAction(TopBarAction.OpenBookMenu) },
        )
    }
}
