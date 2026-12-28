package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.TheaterCacheLogic
import com.ye.zhijiantheater.data.backup.*
import com.ye.zhijiantheater.data.local.*
import com.ye.zhijiantheater.data.savecore.SaveCore
import com.ye.zhijiantheater.data.vault.VaultBlobMutationLock
import com.ye.zhijiantheater.data.vault.VaultBlobStore
import com.ye.zhijiantheater.data.workspace.Workspace
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest

class PlayerPersonaBackupAndMigrationTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun migrationAddsExactlyExportedV7TablesAndV8CompositePrimaryKeys() {
        fun schema(version: Int): Map<String, JsonObject> {
            val path = "schemas/com.ye.zhijiantheater.data.local.OfflineDb/$version.json"
            val file = listOf(File(path), File("app", path)).first(File::isFile)
            return Json.parseToJsonElement(file.readText()).jsonObject.getValue("database").jsonObject
                .getValue("entities").jsonArray.map { it.jsonObject }.associateBy { it.getValue("tableName").jsonPrimitive.content }
        }
        fun norm(s: String) = s.replace("`", "").replace(Regex("\\s+"), "").lowercase()
        val old = schema(6)
        val v7 = schema(7)
        assertEquals(old, v7.filterKeys { it in old })
        val added = v7.filterKeys { it !in old }
        assertEquals(setOf("vault_player_personas", "vault_book_persona_bindings"), added.keys)
        val sql7 = added.flatMap { (table, row) ->
            (listOf(row) + row.getValue("indices").jsonArray.map { it.jsonObject }).map {
                it.getValue("createSql").jsonPrimitive.content.replace("\${TABLE_NAME}", table)
            }
        }
        assertEquals(sql7.map(::norm).sorted(), OfflineDb.MIGRATION_6_7_STATEMENTS.map(::norm).sorted())

        val v8 = schema(8)
        assertEquals(old, v8.filterKeys { it in old })
        val personas8 = v8.getValue("vault_player_personas")
        val bindings8 = v8.getValue("vault_book_persona_bindings")
        assertEquals(
            listOf("ownerKey", "personaId"),
            personas8.getValue("primaryKey").jsonObject.getValue("columnNames").jsonArray.map { it.jsonPrimitive.content },
        )
        assertEquals(
            listOf("ownerKey", "bookId"),
            bindings8.getValue("primaryKey").jsonObject.getValue("columnNames").jsonArray.map { it.jsonPrimitive.content },
        )
        val expectedV8Creates = listOf(
            personas8.getValue("createSql").jsonPrimitive.content.replace("\${TABLE_NAME}", "vault_player_personas_new"),
            bindings8.getValue("createSql").jsonPrimitive.content.replace("\${TABLE_NAME}", "vault_book_persona_bindings_new"),
        ) + listOf("vault_player_personas" to personas8, "vault_book_persona_bindings" to bindings8).flatMap { (table, row) ->
            row.getValue("indices").jsonArray.map { idx ->
                idx.jsonObject.getValue("createSql").jsonPrimitive.content.replace("\${TABLE_NAME}", table)
            }
        }
        val actualV8Creates = OfflineDb.MIGRATION_7_8_STATEMENTS.filter { it.startsWith("CREATE ") }
        assertEquals(expectedV8Creates.map(::norm).sorted(), actualV8Creates.map(::norm).sorted())
    }

    @Test fun oldPayloadDecodesWithEmptyLibrariesAndPortraitRequiresMatchingJpegBlob() {
        val old = Json.decodeFromString<BackupPayload>("""{"books":[],"states":[]}""")
        assertEquals(emptyList<BackupPlayerPersona>(), old.personas)
        assertEquals(emptyList<BackupBookPersonaBinding>(), old.personaBindings)
        val hash = "a".repeat(64)
        val mask = BackupPlayerPersona("id", "名", "", "", "", hash, "", true, 0, 1)
        val payload = old.copy(personas = listOf(mask))
        val blob = BackupBlob(hash, 12, "image/jpeg")
        val manifest = BackupManifest("bundle", 1, 0, 0, 1, hash, 10, listOf(blob))
        payload.validate(manifest)
        for (wrong in listOf(emptyList(), listOf(blob.copy(mime = "image/png")), listOf(blob.copy(sha256 = "b".repeat(64))))) {
            assertThrows(IllegalArgumentException::class.java) { payload.validate(manifest.copy(blobs = wrong, blobCount = wrong.size)) }
        }
    }

    @Test fun encryptedArchiveRestoresStandalonePortraitAndRemapsBookAndMaskWithoutLosingExistingDefaults() = runBlocking {
        val books = MemoryBackupDao()
        val personas = MemoryPersonas()
        val source = Workspace.Local("source")
        val target = Workspace.Local("target")
        val sourceBlobs = VaultBlobStore(temp.newFolder())
        val targetBlobs = VaultBlobStore(temp.newFolder())
        val kdf = BackupKdf { _, salt, pass, out ->
            MessageDigest.getInstance("SHA-256").apply { update(salt) }.digest(pass).copyInto(out)
        }
        fun manager(blobs: VaultBlobStore) = VaultBackupManager(books, blobs, VaultBlobMutationLock(), temp.newFolder(), {},
            kdf, personaDao = personas)
        val hash = sourceBlobs.writeBlob("portrait".byteInputStream()).first
        val row = VaultPlayerPersonaEntity("mask", source.ownerKey, "旅人", "", "TA", "夜行", hash, "在路上", true, 1, 2)
        personas.savePersona(row)
        val sourceBook = "${source.ownerKey}:book"
        books.insertNovel(listOf(VaultNovelEntity(sourceBook, title = "故事"), VaultNovelEntity("book", title = "原书")))
        books.insertStates(listOf(LocalStateEntity("vault.owner.$sourceBook", source.ownerKey, 1),
            LocalStateEntity("vault.owner.book", target.ownerKey, 1)))
        personas.saveBinding(VaultBookPersonaBindingEntity(sourceBook, source.ownerKey, "specific", row.personaId, 2))
        val existing = row.copy(personaId = "mask", ownerKey = target.ownerKey, displayName = "原面具", avatarSha256 = "")
        personas.savePersona(existing)
        val archive = ByteArrayOutputStream()
        val summary = manager(sourceBlobs).exportBackup(source, archive, "pass".toByteArray())
        assertEquals(1, summary.blobCount)
        val targetManager = manager(targetBlobs)
        suspend fun restore(mode: BackupRestoreMode) {
            targetManager.restoreBackup(target, archive.toByteArray().inputStream(), "pass".toByteArray(), summary, mode)
        }
        restore(BackupRestoreMode.MERGE)
        val restored = personas.listPersonas(target.ownerKey).single { it.displayName == row.displayName }
        assertNotEquals(row.personaId, restored.personaId)
        assertEquals(existing, personas.findDefault(target.ownerKey))
        assertArrayEquals("portrait".toByteArray(), targetBlobs.resolveBlobFile(hash)?.readBytes())
        val binding = personas.bindings(target.ownerKey).single()
        assertEquals(restored.personaId, binding.personaId)
        assertNotEquals("book", binding.bookId)
        assertTrue(binding.bookId in books.ownedBookIds(target.ownerKey))
        restore(BackupRestoreMode.MERGE)
        assertEquals(2, personas.listPersonas(target.ownerKey).size)
        restore(BackupRestoreMode.REPLACE)
        assertEquals(row.displayName, personas.listPersonas(target.ownerKey).single().displayName)
        assertNotNull(personas.findDefault(target.ownerKey))
        assertEquals("book", personas.bindings(target.ownerKey).single().bookId)
        assertEquals(row, personas.findDefault(source.ownerKey))
    }

    @Test fun macSnapshotResolvesBindingConflictsWithoutChangingTheSource() = runBlocking {
        val books = MemoryBackupDao()
        val personas = MemoryPersonas()
        val source = Workspace.Mac("gw")
        val store = RoomBackupStore(books, VaultBlobStore(temp.newFolder()), personaDao = personas)
        val novel = VaultNovelEntity("bk_1", "old")
        books.insertNovel(listOf(novel))
        books.insertStates(listOf(LocalStateEntity("vault.owner.bk_1", source.ownerKey, 1)))
        val canonical = VaultBookPersonaBindingEntity("bk_1", source.ownerKey, "book_native", "", 8)
        val alias = canonical.copy(bookId = "old", mode = "follow_default")
        for (time in listOf(9L, 8L, 7L)) {
            for (rows in listOf(listOf(canonical, alias.copy(updatedAtMs = time)), listOf(alias.copy(updatedAtMs = time), canonical))) {
                rows.forEach { personas.saveBinding(it) }
                val winner = if (time > 8) alias.copy(updatedAtMs = time) else canonical
                val actual = store.snapshot(source).personaBindings.single()
                assertEquals(BackupBookPersonaBinding("bk_1", winner.mode, "", winner.updatedAtMs), actual)
                assertEquals(rows.toSet(), personas.bindings(source.ownerKey).toSet())
            }
        }
    }

    @Test fun macWithoutSyncedBooksOmitsRemoteBindingsButKeepsThePersonaLibrary() = runBlocking {
        val source = Workspace.Mac("gw")
        val personas = MemoryPersonas()
        val mask = VaultPlayerPersonaEntity("mask", source.ownerKey, "旅人", "", "", "", "", "", false, 1, 2)
        personas.savePersona(mask)
        val remote = VaultBookPersonaBindingEntity("only-online", source.ownerKey, "specific", "mask", 8)
        personas.saveBinding(remote)
        val store = RoomBackupStore(MemoryBackupDao(), VaultBlobStore(temp.newFolder()), personaDao = personas)
        val payload = store.snapshot(source)
        assertEquals(listOf(mask.portable()), payload.personas)
        assertTrue(payload.personaBindings.isEmpty())
        assertEquals(remote, personas.bindings(source.ownerKey).single())
    }

    @Test fun aliasNormalizationNeverMakesAnInvalidIncomingBackupValid() = runBlocking {
        val source = Workspace.Mac("gw")
        val books = MemoryBackupDao()
        val novel = VaultNovelEntity("bk_1", "old", prefsJson = """{"fontFamily":null}""")
        books.insertNovel(listOf(novel))
        books.insertStates(listOf(LocalStateEntity("vault.owner.bk_1", source.ownerKey, 1)))
        val payload = RoomBackupStore(books, VaultBlobStore(temp.newFolder())).snapshot(source)
        val manifest = BackupManifest("bundle", 1, 0, 1, 0, "a".repeat(64), 10, emptyList())
        payload.validate(manifest)
        val native = BackupBookPersonaBinding(novel.bookId, "book_native", "", 1)
        for (rows in listOf(listOf(native.copy(bookId = "old")), listOf(native.copy(bookId = "deleted")), listOf(native, native))) {
            assertThrows(IllegalArgumentException::class.java) { payload.copy(personaBindings = rows).validate(manifest) }
        }
        val book = payload.books.single()
        val invalid = book.copy(novel = book.novel.copy(prefsJson = novel.prefsJson))
        assertThrows(IllegalArgumentException::class.java) { payload.copy(books = listOf(invalid)).validate(manifest) }
        val wrongType = novel.copy(prefsJson = """{"fontFamily":null,"bgFocusX":{"value":3}}""")
        assertThrows(IllegalArgumentException::class.java) { wrongType.snapshotNovel(source) }
        Unit
    }

    @Test fun macMixedArchiveRestoresOnlyTheSyncedMaskAndPreservesImagesAndState() = runBlocking {
        val source = Workspace.Mac("gw")
        val owner = source.ownerKey
        val target = Workspace.Local("reader")
        val books = MemoryBackupDao()
        val personas = MemoryPersonas()
        val blobs = VaultBlobStore(temp.newFolder())
        val restoredBlobs = VaultBlobStore(temp.newFolder())
        fun manager(storage: VaultBlobStore) = VaultBackupManager(books, storage, VaultBlobMutationLock(),
            temp.newFolder(), {}, personaDao = personas)
        val mask = VaultPlayerPersonaEntity("mask", owner, "旅人", "", "", "", "", "", false, 1, 2)
        personas.savePersona(mask)
        val old = VaultBookPersonaBindingEntity("project", owner, "specific", "mask", 8)
        personas.saveBinding(old)
        personas.saveBinding(old.copy(bookId = "only-online"))
        personas.saveBinding(old.copy(bookId = "bk_deleted"))
        val files = mapOf(
            "layered" to LayeredArchiveFixture.files,
            "classic" to mapOf("record.md" to "记录", "state.json" to "{}"),
            "rich" to mapOf("record.md" to "记录", "state.json" to "{}", "cast_memory.json" to "{}"),
        )
        for ((title, content) in files) {
            val id = "bk_$title"
            val rev = SaveCore.canonicalRev(content)
            val hashes = content.mapValues { "sha256:" + SaveCore.sha256Hex(SaveCore.normalizeLineEndings(it.value)) }
            val novel = VaultNovelEntity(id, if (title == "layered") "project" else title,
                if (title == "classic") "classic_dual" else "rich_tri_v2", title = title, archiveRev = rev,
                archiveFileHashesJson = Json.encodeToString(hashes), prefsJson = """{"layoutMode":"book","futureOption":1}""")
            books.insertNovel(listOf(novel))
            books.insertStates(listOf(LocalStateEntity("vault.owner.$id", owner, 1)))
            books.insertArchiveSnapshot(listOf(VaultArchiveSnapshotEntity(id, rev, true, 7, Json.encodeToString(content)),
                VaultArchiveSnapshotEntity(id, "earlier-$id", sourceDevice = "mac")))
        }
        val noteKey = TheaterCacheLogic.stateKey("note", "project")
        books.insertStates(listOf(LocalStateEntity(TheaterCacheLogic.scopedKey(owner, noteKey), "\"便笺\"", 2)))
        val assets = listOf("image/png", "image/jpeg", "image/webp").mapIndexed { index, mime ->
            val hash = blobs.writeBlob("fixture-$index".byteInputStream()).first
            VaultAssetEntity("bk_layered", "image-$index", kind = "gallery", sha256 = hash, mime = mime, localReady = true)
        }
        books.insertAsset(assets + assets.first().copy(assetKey = "shared", mime = "application/octet-stream"))
        val output = ByteArrayOutputStream()
        val exported = manager(blobs).exportBackup(source, output, "test".toByteArray())
        assertEquals(3, exported.bookCount)
        assertEquals(3, exported.blobCount)
        val receiver = manager(restoredBlobs)
        val bytes = output.toByteArray()
        val inspected = receiver.inspectBackup(bytes.inputStream(), "test".toByteArray())
        assertEquals(exported, inspected)
        assertEquals(inspected, receiver.restoreBackup(target, bytes.inputStream(), "test".toByteArray(), inspected))
        val restored = books.ownedNovels(target.ownerKey).associateBy { it.title }
        assertEquals(files.keys, restored.keys)
        for ((title, novel) in restored) {
            val head = books.readArchiveSnapshot(novel.bookId).single { it.isHead }
            assertEquals(files.getValue(title), Json.decodeFromString<Map<String, String>>(head.filesJson))
            assertEquals(SaveCore.canonicalRev(files.getValue(title)), head.rev)
        }
        val book = restored.getValue("layered")
        assertEquals(old.copy(bookId = book.bookId, ownerKey = target.ownerKey), personas.bindings(target.ownerKey).single())
        assertEquals(mask.displayName, personas.findPersona(target.ownerKey, mask.personaId)?.displayName)
        assertEquals(setOf("project", "only-online", "bk_deleted"), personas.bindings(owner).map { it.bookId }.toSet())
        val restoredNote = TheaterCacheLogic.scopedKey(target.ownerKey, TheaterCacheLogic.stateKey("note", book.legacyProjectId))
        assertEquals("\"便笺\"", books.states(listOf(restoredNote)).single().json)
        assertEquals(4, books.readAsset(book.bookId).size)
        assets.forEach {
            assertArrayEquals(blobs.resolveBlobFile(it.sha256)?.readBytes(), restoredBlobs.resolveBlobFile(it.sha256)?.readBytes())
        }
    }

    @Test fun compositeKeysAllowIdenticalPersonaAndBookIdsAcrossWorkspaces() = runBlocking {
        val dao = MemoryPersonas()
        val maskA = VaultPlayerPersonaEntity("shared-mask", "local:a", "甲", "", "", "", "", "", true, 1, 2)
        val maskB = maskA.copy(ownerKey = "local:b", displayName = "乙")
        dao.savePersona(maskA)
        dao.savePersona(maskB)
        dao.saveBinding(VaultBookPersonaBindingEntity("shared-book", "local:a", "specific", "shared-mask", 3))
        dao.saveBinding(VaultBookPersonaBindingEntity("shared-book", "local:b", "specific", "shared-mask", 4))
        assertEquals("甲", dao.findPersona("local:a", "shared-mask")?.displayName)
        assertEquals("乙", dao.findPersona("local:b", "shared-mask")?.displayName)
        assertEquals(3L, dao.binding("local:a", "shared-book")?.updatedAtMs)
        assertEquals(4L, dao.binding("local:b", "shared-book")?.updatedAtMs)
        dao.deletePersona("local:a", "shared-mask")
        assertNull(dao.binding("local:a", "shared-book"))
        assertNotNull(dao.findPersona("local:b", "shared-mask"))
        assertNotNull(dao.binding("local:b", "shared-book"))
    }

    @Test fun deleteCleansSpecificBindingsAndSwitchingDefaultsIsOwnerScoped() = runBlocking {
        val dao = MemoryPersonas()
        val first = VaultPlayerPersonaEntity("a", "owner", "A", "", "", "", "", "", true, 0, 1)
        dao.savePersona(first)
        dao.savePersona(first.copy(personaId = "b"))
        dao.savePersona(first.copy(ownerKey = "other", personaId = "foreign"))
        assertEquals("b", dao.findDefault("owner")?.personaId)
        dao.setDefault("owner", "a")
        dao.saveBinding(VaultBookPersonaBindingEntity("book", "owner", "specific", "a", 1))
        dao.saveBinding(VaultBookPersonaBindingEntity("native", "owner", "book_native", "", 1))
        assertEquals(1, dao.countBooksBoundTo("owner", "a"))
        dao.deletePersona("owner", "a")
        assertNull(dao.binding("owner", "book"))
        assertNotNull(dao.binding("owner", "native"))
        assertNull(dao.findDefault("owner"))
        assertNotNull(dao.findDefault("other"))
    }
}

internal class MemoryPersonas(private val vault: VaultDao? = null) : VaultPersonaDao() {
    private val rows = mutableMapOf<Pair<String, String>, VaultPlayerPersonaEntity>()
    private val books = mutableMapOf<Pair<String, String>, VaultBookPersonaBindingEntity>()
    override suspend fun listPersonas(owner: String) = rows.values.filter { it.ownerKey == owner }
    override fun observePersonas(owner: String) = flowOf(rows.values.filter { it.ownerKey == owner })
    override suspend fun findPersona(owner: String, id: String) = rows[owner to id]
    override suspend fun containsId(owner: String, id: String) = (owner to id) in rows
    override suspend fun findDefault(owner: String) = listPersonas(owner).singleOrNull { it.isDefault }
    override suspend fun insertPersona(row: VaultPlayerPersonaEntity) {
        check(rows.putIfAbsent(row.ownerKey to row.personaId, row) == null)
    }
    override suspend fun updatePersona(row: VaultPlayerPersonaEntity) { rows[row.ownerKey to row.personaId] = row }
    override suspend fun clearDefault(owner: String) { listPersonas(owner).forEach { updatePersona(it.copy(isDefault = false)) } }
    override suspend fun deleteRow(owner: String, id: String) { rows.remove(owner to id) }
    override suspend fun deleteSpecific(owner: String, id: String) {
        books.values.removeAll { it.ownerKey == owner && it.mode == "specific" && it.personaId == id }
    }
    override suspend fun bindings(owner: String) = books.values.filter { it.ownerKey == owner }
    override suspend fun bindingAliases(owner: String) = vault?.listOwnedNovels(owner).orEmpty()
        .filter { (owner to it.legacyProjectId) in books && it.legacyProjectId != it.bookId }
        .associate { it.legacyProjectId to it.bookId }
    override suspend fun binding(owner: String, book: String) = books[owner to book]
    override suspend fun insertBinding(row: VaultBookPersonaBindingEntity) {
        check(books.putIfAbsent(row.ownerKey to row.bookId, row) == null)
    }
    override suspend fun deleteBinding(owner: String, book: String) { books.remove(owner to book) }
    override suspend fun clearPersonas(owner: String) { rows.values.removeAll { it.ownerKey == owner } }
    override suspend fun clearBindings(owner: String) { books.values.removeAll { it.ownerKey == owner } }
    override suspend fun countBooksBoundTo(owner: String, id: String) =
        bindings(owner).count { it.mode == "specific" && it.personaId == id }
    override suspend fun referencedAvatarHashes() = rows.values.map { it.avatarSha256 }.filter(String::isNotBlank).distinct()
}
