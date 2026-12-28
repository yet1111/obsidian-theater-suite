package com.ye.zhijiantheater.ui.screens.reader

import com.ye.zhijiantheater.ui.theme.TheaterPalette

internal val TheaterPalette.readerDivider get() = hairline
internal val TheaterPalette.readerFooterDivider get() = hairline.copy(alpha = hairline.alpha * 0.7f)
internal val TheaterPalette.readerTimestamp get() = inkSecondary.copy(alpha = 0.9f)
internal val TheaterPalette.playerTimestamp get() = playerBubbleMuted
