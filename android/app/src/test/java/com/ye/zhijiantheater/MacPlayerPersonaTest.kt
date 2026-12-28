package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.VaultBookPersonaBindingEntity
import com.ye.zhijiantheater.data.local.VaultPlayerPersonaEntity
import com.ye.zhijiantheater.data.model.TheaterResponse
import com.ye.zhijiantheater.data.persona.BookPersonaBindingMode
import com.ye.zhijiantheater.data.persona.EffectivePersonaSource
import com.ye.zhijiantheater.data.persona.MacPlayerPersonaOverlay
import com.ye.zhijiantheater.data.persona.PlayerPersonaPromptLogic
import com.ye.zhijiantheater.data.persona.PlayerPersonaStore
import com.ye.zhijiantheater.data.vault.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class MacPlayerPersonaTest {
    @get:Rule val temp = TemporaryFolder()
    private val mask = VaultPlayerPersonaEntity(
        personaId = "p_1",
        ownerKey = "gw_mac_1",
        displayName = "陈屿",
        tagline = "夜班建筑师",
        pronouns = "他",
        personaText = "习惯慢半拍开口，随身带钢笔。",
        avatarSha256 = "a".repeat(64),
        avatarPrompt = "portrait",
        isDefault = true,
        createdAtMs = 1L,
        updatedAtMs = 2L,
    )

    private val project = "legacy"
    private val bookId = "bk_0123456789abcdef"
    private val owner = mask.ownerKey
    private val books = ChapterDao(bookId, "")
    private val dao = MemoryPersonas(books)
    private val store by lazy {
        PlayerPersonaStore(dao, books, VaultBlobStore(temp.newFolder()), VaultBlobMutationLock(), VaultTransactionRunner.DIRECT)
    }
    private val sync = RoomVaultStore(books, personaDao = dao)

    private suspend fun syncNovel(alias: String = project) {
        val novel = books.book.copy(legacyProjectId = alias)
        val write = VaultBookWrite(novel, emptyList(), emptySet(), emptyList(), null, emptyList())
        sync.commitWithPromotions(bookId, write, emptyList(), emptySet(), owner)
    }

    private suspend fun assertMounted() {
        val local = store.effective(owner, books.book)
        val remote = store.effectiveForMacBook(owner, project, "原主控", "", "")
        val library = store.library(owner, project)
        for (identity in listOf(local, remote, requireNotNull(library.effective))) {
            assertEquals(EffectivePersonaSource.BOOK_SPECIFIC, identity.source)
            assertEquals(mask.personaId, identity.personaId)
        }
        assertEquals(bookId, library.binding?.bookId)
        assertEquals(1, library.boundBookCounts[mask.personaId])
        assertEquals(library, store.library(owner, bookId))
    }

    @Test fun onlineBindingMovesToTheSyncedBookOnceAndRemainsEffective() = runBlocking {
        assertTrue(books.listOwnedNovels(owner).isEmpty())
        dao.savePersona(mask)
        store.bind(owner, project, BookPersonaBindingMode.SPECIFIC, mask.personaId)
        val original = dao.bindings(owner).single()
        assertEquals(project, original.bookId)
        assertEquals(EffectivePersonaSource.BOOK_SPECIFIC, store.effectiveForMacBook(owner, project, "", "", "").source)
        repeat(2) {
            syncNovel()
            assertMounted()
            assertEquals(original.copy(bookId = bookId), dao.bindings(owner).single())
        }
    }

    @Test fun existingOfflineLibraryFallsBackBeforeAnotherSyncAndRebindingRemovesTheAlias() = runBlocking {
        syncNovel()
        dao.savePersona(mask)
        val old = VaultBookPersonaBindingEntity(project, owner, "specific", mask.personaId, 20)
        dao.saveBinding(old)
        assertMounted()
        assertEquals(old, dao.bindings(owner).single())
        store.bind(owner, bookId, BookPersonaBindingMode.BOOK_NATIVE)
        assertNull(dao.binding(owner, project))
        assertEquals(0, store.library(owner, null).boundBookCounts[mask.personaId])
        assertEquals(EffectivePersonaSource.BOOK_NATIVE, store.effectiveForMacBook(owner, project, "", "", "").source)
        dao.saveBinding(old)
        store.bind(owner, project, BookPersonaBindingMode.SPECIFIC, mask.personaId)
        assertEquals(bookId, dao.bindings(owner).single().bookId)
        assertMounted()
    }

    @Test fun countsDoNotDoubleBeforeCleanupAndAnExplicitChoiceSupersedesBothKeys() = runBlocking {
        syncNovel()
        dao.savePersona(mask)
        val alias = VaultBookPersonaBindingEntity(project, owner, "specific", mask.personaId, Long.MAX_VALUE)
        dao.saveBinding(alias)
        dao.saveBinding(alias.copy(bookId = bookId, updatedAtMs = 1))
        assertEquals(1, store.library(owner, null).boundBookCounts[mask.personaId])
        assertMounted()
        store.bind(owner, project, BookPersonaBindingMode.FOLLOW_DEFAULT)
        assertEquals("follow_default", dao.bindings(owner).single().mode)
        assertEquals(0, store.library(owner, project).boundBookCounts[mask.personaId])
        assertEquals(EffectivePersonaSource.GLOBAL_DEFAULT, store.effective(owner, books.book).source)
    }

    @Test fun readsAndCountsUseTheSameWinnerWithoutHidingAnUnrelatedOnlineBook() = runBlocking {
        syncNovel()
        dao.savePersona(mask)
        val old = VaultBookPersonaBindingEntity(project, owner, "specific", mask.personaId, 20)
        dao.saveBinding(old)
        dao.saveBinding(old.copy(bookId = "only-online"))
        for (time in listOf(19L, 20L, 21L)) {
            dao.saveBinding(VaultBookPersonaBindingEntity(bookId, owner, "book_native", "", time))
            val library = store.library(owner, " $project ")
            val source = if (time < 20) EffectivePersonaSource.BOOK_SPECIFIC else EffectivePersonaSource.BOOK_NATIVE
            assertEquals(source, library.effective?.source)
            assertEquals(source, store.effective(owner, books.book).source)
            assertEquals(source, store.effectiveForMacBook(owner, project, "", "", "").source)
            assertEquals(if (time < 20) 2 else 1, library.boundBookCounts[mask.personaId])
            assertEquals(EffectivePersonaSource.BOOK_SPECIFIC, store.library(owner, "only-online").effective?.source)
        }
        assertEquals(3, dao.bindings(owner).size)
    }

    @Test fun failedRebindKeepsLegacyChoiceAndForeignOwnerCannotCommit() = runBlocking {
        syncNovel()
        dao.savePersona(mask)
        val old = VaultBookPersonaBindingEntity(project, owner, "specific", mask.personaId, 20)
        dao.saveBinding(old)
        val missing = runCatching { store.bind(owner, project, BookPersonaBindingMode.SPECIFIC, "missing") }
        assertTrue(missing.exceptionOrNull() is IllegalArgumentException)
        val other = old.copy(ownerKey = "another", mode = "book_native", personaId = "")
        dao.saveBinding(other)
        val conflict = runCatching { sync.commitWithPromotions(bookId, null, emptyList(), emptySet(), other.ownerKey) }
        assertTrue(conflict.exceptionOrNull() is IllegalArgumentException)
        assertEquals(other, dao.bindings(other.ownerKey).single())
        assertEquals(old, dao.bindings(owner).single())
        assertMounted()
    }

    @Test fun commitsKeepNewestBindingPreferCanonicalOnTiesAndNeverChangeAnotherOwner() = runBlocking {
        val canonical = VaultBookPersonaBindingEntity(bookId, owner, "book_native", "", 20)
        val alias = canonical.copy(bookId = project, mode = "follow_default")
        val foreign = alias.copy(ownerKey = "another")
        dao.saveBinding(foreign)
        for (time in listOf(21L, 20L, 19L)) {
            dao.saveBinding(canonical)
            dao.saveBinding(alias.copy(updatedAtMs = time))
            syncNovel()
            val expected = if (time > 20) alias.copy(bookId = bookId, updatedAtMs = time) else canonical
            assertEquals(expected, dao.bindings(owner).single())
            assertEquals(foreign, dao.bindings(foreign.ownerKey).single())
        }
    }

    @Test fun assetOnlyCommitRepairsAnAlreadySyncedLibraryAndIgnoresEmptyOrIdenticalAliases() = runBlocking {
        val canonical = VaultBookPersonaBindingEntity(bookId, owner, "book_native", "", 20)
        dao.saveBinding(canonical)
        for (alias in listOf("", " ", bookId)) {
            syncNovel(alias)
            assertEquals(canonical, dao.bindings(owner).single())
        }
        syncNovel()
        val old = canonical.copy(bookId = project, mode = "follow_default", updatedAtMs = 21)
        dao.saveBinding(old)
        sync.commitWithPromotions(bookId, null, emptyList(), emptySet(), owner)
        assertEquals(old.copy(bookId = bookId), dao.bindings(owner).single())
    }

    @Test
    fun resolveBindingBookIdAcceptsUnsyncedMacProjectAndRejectsUnknownLocalBook() {
        assertEquals("ca0e3e34932d", PlayerPersonaStore.resolveBindingBookId("gw_mac_1", " ca0e3e34932d ", null))
        assertNull(PlayerPersonaStore.resolveBindingBookId("gw_mac_1", "   ", null))
        assertNull(PlayerPersonaStore.resolveBindingBookId("local:abc", "missing_book", null))
    }

    @Test
    fun resolveForRemoteBookAndOverlayApplySpecificDefaultAndNativeModes() {
        val specificBinding = VaultBookPersonaBindingEntity("ca0e3e34932d", "gw_mac_1", "specific", "p_1", 10L)
        val specific = PlayerPersonaPromptLogic.resolveForRemoteBook(
            fallbackPlayerName = "原主控",
            fallbackAvatarUrl = "/__app_api/image?project=ca0e3e34932d&file=orig.png",
            fallbackAvatarFile = "orig.png",
            binding = specificBinding,
            specific = mask,
            default = null,
        )
        assertEquals(EffectivePersonaSource.BOOK_SPECIFIC, specific.source)
        assertEquals("陈屿", specific.playerName)
        assertTrue(specific.avatarUrl.contains("p_1"))

        val overlaid = MacPlayerPersonaOverlay.applyIdentity(
            TheaterResponse(ok = true, playerName = "原主控", playerAvatarUrl = "/orig.png", playerAvatarFile = "orig.png"),
            specific,
        )
        assertEquals("陈屿", overlaid.playerName)
        assertEquals(specific.avatarUrl, overlaid.playerAvatarUrl)
        assertEquals("", overlaid.playerAvatarFile)

        val wire = MacPlayerPersonaOverlay.buildWirePayload(specific)
        assertEquals("陈屿", wire?.get("displayName")?.jsonPrimitive?.content)
        assertEquals("他", wire?.get("pronouns")?.jsonPrimitive?.content)
        assertEquals("习惯慢半拍开口，随身带钢笔。", wire?.get("personaText")?.jsonPrimitive?.content)

        val nativeBinding = VaultBookPersonaBindingEntity("ca0e3e34932d", "gw_mac_1", BookPersonaBindingMode.BOOK_NATIVE.wire, "", 11L)
        val nativeIdentity = PlayerPersonaPromptLogic.resolveForRemoteBook(
            fallbackPlayerName = "原主控",
            fallbackAvatarUrl = "/orig.png",
            fallbackAvatarFile = "orig.png",
            binding = nativeBinding,
            specific = null,
            default = mask,
        )
        assertEquals(EffectivePersonaSource.BOOK_NATIVE, nativeIdentity.source)
        assertEquals("原主控", nativeIdentity.playerName)
        assertNull(MacPlayerPersonaOverlay.buildWirePayload(nativeIdentity))
    }
}
