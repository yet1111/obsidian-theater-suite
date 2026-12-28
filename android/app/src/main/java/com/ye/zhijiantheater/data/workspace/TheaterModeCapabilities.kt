package com.ye.zhijiantheater.data.workspace

data class TheaterModeCapabilities(
    val allowMacGateway: Boolean,
    val isLocalWorkspace: Boolean,
    val isOfflineCache: Boolean,
    val isStandaloneMode: Boolean,
) {
    val supportsMacSync: Boolean get() = allowMacGateway && !isLocalWorkspace
    val supportsMacQuotaAndCcs: Boolean get() = allowMacGateway && !isLocalWorkspace
    val supportsDirectorAssist: Boolean get() = !isLocalWorkspace
    val isOfflineReadOnly: Boolean get() = isOfflineCache && !isStandaloneMode
    val canWriteLocalVault: Boolean get() = isLocalWorkspace || isStandaloneMode
    val prefersLocalGalleryAlbum: Boolean get() = isLocalWorkspace
    val showsLocalRelaySetupOnly: Boolean get() = isLocalWorkspace
}
