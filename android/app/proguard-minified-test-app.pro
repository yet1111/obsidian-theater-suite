# Test-only keep rules for the minifiedTest buildType (never applied to production release).
# 1. Keep shared runtime libraries that AGP excludes from androidTest dex via -libraryjars.
-keep class kotlin.** { *; }
-keep class kotlinx.coroutines.** { *; }
-keep class kotlinx.serialization.** { *; }
-keep class androidx.tracing.** { *; }
-keep class androidx.arch.core.** { *; }
-keep class androidx.room.** { *; }
-keep class androidx.sqlite.** { *; }
-keep class androidx.lifecycle.** { *; }
-keep class androidx.compose.** { *; }
-keep class androidx.activity.** { *; }
-keep class androidx.core.** { *; }

# 2. Keep only the whitebox test harness entry points; production DTO/Room *_Impl/Throwable/Network
#    rules remain strictly governed by production proguard-rules.pro!
-keep class com.ye.zhijiantheater.data.local.OfflineDb { *; }
-keep class com.ye.zhijiantheater.data.local.OfflineDb$Companion { *; }
-keep class com.ye.zhijiantheater.data.local.CachedPayloadEntity { *; }
-keep class com.ye.zhijiantheater.data.local.LocalStateEntity { *; }
-keep class com.ye.zhijiantheater.data.local.CacheDao { *; }
-keep class com.ye.zhijiantheater.data.local.LocalStateDao { *; }
-keep class com.ye.zhijiantheater.ui.TheaterViewModel { *; }
-keep class com.ye.zhijiantheater.ui.AppRoute { *; }
-keep class com.ye.zhijiantheater.ui.TheaterUiState { *; }
-keep class com.ye.zhijiantheater.ui.ConnectionState { *; }
-keep class com.ye.zhijiantheater.ui.ReaderState { *; }
-keep class com.ye.zhijiantheater.ui.components.ProseStyle { *; }
-keep class com.ye.zhijiantheater.ui.theme.TheaterThemeKt { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.FollowMode { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderScrollController { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderScrollControllerKt { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderSessionEffectsKt { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderStyle { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderTimelineListKt { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderTimelineModelKt { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.ReaderTimelineState { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.StreamRevealHolder { *; }
-keep class com.ye.zhijiantheater.ui.screens.reader.TheaterAction** { *; }
