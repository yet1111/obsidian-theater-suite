package com.ye.zhijiantheater

import com.ye.zhijiantheater.data.local.ConnectionConfig
import com.ye.zhijiantheater.data.workspace.AppEdition
import java.io.File
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import javax.xml.parsers.DocumentBuilderFactory
import org.w3c.dom.Element
import org.junit.Assert.*
import org.junit.Test

class PublicEditionSecurityRatchetTest {
    private val src = listOf(File("src"), File("app/src")).first { it.resolve("main").isDirectory }
    private fun xml(path: String) = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        .newDocumentBuilder().parse(src.resolve(path)).documentElement

    @Test fun certificateAndManifestIsolation() {
        for (path in listOf("res/raw/gateway_ca.crt", "res/xml/network_security_config.xml"))
            assertFalse(src.resolve("main/$path").exists())
        assertFalse(src.resolve("author/res/raw/gateway_ca.crt").exists())
        val author = xml("author/res/xml/network_security_config.xml")
        val anchors = author.getElementsByTagName("certificates")
        assertEquals(setOf("system", "user"), (0 until anchors.length)
            .map { (anchors.item(it) as Element).getAttribute("src") }.toSet())
        val domains = author.getElementsByTagName("domain")
        assertEquals(setOf("localhost", "127.0.0.1"), (0 until domains.length).map { domains.item(it).textContent }.toSet())
        val publicConfig = xml("public/res/xml/network_security_config.xml")
        val elements = publicConfig.getElementsByTagName("*")
        assertEquals(listOf("base-config", "trust-anchors", "certificates"),
            (0 until elements.length).map { elements.item(it).nodeName })
        assertSame(publicConfig, elements.item(0).parentNode)
        assertSame(elements.item(0), elements.item(1).parentNode)
        assertSame(elements.item(1), elements.item(2).parentNode)
        assertEquals("false", (elements.item(0) as Element).getAttribute("cleartextTrafficPermitted"))
        assertEquals("system", (elements.item(2) as Element).getAttribute("src"))
        assertFalse(src.resolve("public").walkTopDown().any { "gateway_ca" in it.name })
        val permissions = listOf("ACCESS_WIFI_STATE", "CHANGE_WIFI_MULTICAST_STATE")
        for (edition in listOf("main", "public")) {
            val manifest = src.resolve("$edition/AndroidManifest.xml").readText()
            for (token in permissions + "zhijiantheater") assertFalse("$edition: $token", token in manifest)
        }
        val manifest = xml("author/AndroidManifest.xml")
        val ns = "http://schemas.android.com/apk/res/android"
        val perms = manifest.getElementsByTagName("uses-permission")
        val declared = (0 until perms.length).map { (perms.item(it) as Element).getAttributeNS(ns, "name") }
        for (permission in permissions) assertTrue("android.permission.$permission" in declared)
        val activity = manifest.getElementsByTagName("activity").item(0) as Element
        assertEquals(".MainActivity", activity.getAttributeNS(ns, "name"))
        val filter = activity.getElementsByTagName("intent-filter").item(0) as Element
        fun names(tag: String) = filter.getElementsByTagName(tag).let { nodes ->
            (0 until nodes.length).map { (nodes.item(it) as Element).getAttributeNS(ns, "name") }
        }
        assertTrue("android.intent.action.VIEW" in names("action"))
        assertTrue(names("category").containsAll(listOf("android.intent.category.DEFAULT", "android.intent.category.BROWSABLE")))
        val data = filter.getElementsByTagName("data").item(0) as Element
        assertEquals("zhijiantheater", data.getAttributeNS(ns, "scheme"))
        assertEquals("pair", data.getAttributeNS(ns, "host"))
    }

    @Test fun flavorCapabilitiesAndDefaultsAgree() {
        val publicEdition = BuildConfig.FLAVOR == "public"
        assertEquals(publicEdition, AppEdition.isPublicEdition)
        assertEquals(!publicEdition, AppEdition.allowMacGateway)
        assertEquals(publicEdition, AppEdition.requireHttpsRelay)
        assertEquals(if (publicEdition) "" else "http://127.0.0.1:8788", ConnectionConfig().primaryUrl)
        assertEquals(AppEdition.defaultFallbackModelId, ConnectionConfig().selectedModel)
        assertEquals(if (publicEdition) "com.ye.zhijiantheater.reader" else "com.ye.zhijiantheater", BuildConfig.APPLICATION_ID)
    }

    @Test fun mainForbidsImplicitHostDelegation() {
        val delegation = Regex("""\bby\s+host\b""")
        val sourceTypes = setOf("kt", "kts", "java")
        val violations = src.resolve("main").walkTopDown()
            .filter { it.isFile && it.extension in sourceTypes }
            .filter { delegation.containsMatchIn(it.readText()) }
            .map { it.relativeTo(src).invariantSeparatorsPath }
            .toList()
        assertTrue("Implicit host delegation in $violations", violations.isEmpty())
    }

    @Test fun theaterRepositoryLimitsWorkspaceChecksToRoutingAndPairing() {
        val repository = src.resolve("main/java/com/ye/zhijiantheater/data/TheaterRepository.kt").readText()
        val count = repository.split("isLocalWorkspace").size - 1
        assertTrue("TheaterRepository has $count workspace checks. Delegate business operations to TheaterBackend.", count <= 4)
    }

    @Test fun migratedCoordinatorsUseScopedStateWriters() {
        val directWrite = Regex("""\bstate\s*\.\s*(?:(?:update|updateAndGet|getAndUpdate)\b|value\s*=(?!=))""")
        val ui = src.resolve("main/java/com/ye/zhijiantheater/ui")
        val violations = listOf(
            "SendOrchestrator.kt",
            "SendTurnTransaction.kt",
            "ReceiptSyncCoordinator.kt",
            "VolumeSealCoordinator.kt",
            "SessionActionsCoordinator.kt",
            "DirectorLoreCoordinator.kt",
        ).filter { directWrite.containsMatchIn(ui.resolve(it).readText()) }
        assertTrue("Direct state writes in $violations", violations.isEmpty())
    }

    @Test fun sourceSetsRespectProductionRatchets() {
        val ignoredCatch = Regex("""\bcatch\s*\(\s*ignored\s*:\s*Exception\s*\)""")
        val localBizImport = Regex(
            """(?m)^\s*import\s+com\.ye\.zhijiantheater\.data\.(?:vault|savecore|persona|cardforge|cardimport|relay|backup)\b""",
        )
        val localSerializationImport = Regex("""(?m)^\s*import\s+kotlinx\.serialization\.""")
        val oversized = mutableListOf<String>()
        for (edition in listOf("main", "public", "author")) {
            val root = src.resolve(edition)
            if (!root.isDirectory) continue
            root.walkTopDown().filter { it.isFile && it.extension == "kt" }.forEach { file ->
                val rel = file.relativeTo(src).invariantSeparatorsPath
                val lines = file.readLines()
                val code = lines.joinToString("\n")
                assertTrue("$rel exceeds 580 lines (${lines.size})", lines.size <= 580)
                val legacy = LEGACY_LONG_FUNCTION_CEILINGS[rel]?.toMutableMap()
                for (body in KotlinSourceRatchetScanner.scan(code)) {
                    if (body.lineCount <= MAX_FUNCTION_LINES) continue
                    val ceiling = legacy?.remove(body.name) ?: MAX_FUNCTION_LINES
                    if (body.lineCount > ceiling) {
                        oversized += "$rel:${body.startLine} ${body.name} (${body.lineCount} > $ceiling)"
                    }
                }
                val overWidth = lines.mapIndexedNotNull { idx, line ->
                    if (line.length > MAX_LINE_WIDTH) "L${idx + 1}(${line.length})" else null
                }
                val allowedLong = LEGACY_LONG_LINE_CEILINGS[rel] ?: 0
                assertTrue(
                    "$rel has ${overWidth.size} lines > $MAX_LINE_WIDTH chars (limit $allowedLong): ${overWidth.take(5)}",
                    overWidth.size <= allowedLong,
                )
                assertFalse(rel, code.contains("!" + "!") || code.contains("FontStyle." + "Italic"))
                assertFalse(rel, Regex("""\bcatch\s*\(\s*_\s*:\s*Exception\s*\)""").containsMatchIn(code))
                val ignoredCount = ignoredCatch.findAll(code).count()
                val allowedIgnored = LEGACY_IGNORED_CATCH_CEILINGS[rel] ?: 0
                assertTrue(
                    "$rel adds catch(ignored: Exception): $ignoredCount > $allowedIgnored",
                    ignoredCount <= allowedIgnored,
                )
                if (listOf("/ui/", "/service/", "/data/network/").any { it in rel })
                    assertFalse(rel, Regex("""catch\s*\(\s*\w+\s*:\s*(?:(?:kotlin|java\.lang)\.)?Throwable\s*\)""").containsMatchIn(code))
                if ("/data/" in rel) assertFalse(rel, "import com.ye.zhijiantheater.ui." in code)
                if ("/data/local/" in rel) {
                    assertFalse("$rel must not reverse-import upper data packages", localBizImport.containsMatchIn(code))
                    assertFalse("$rel must not import kotlinx.serialization", localSerializationImport.containsMatchIn(code))
                }
                if ("/ui/" in rel) assertFalse(rel, "import kotlinx.serialization.json." in code)
                if ("/ui/theme/" !in rel) assertFalse(rel, "Color(0x" in code)
            }
        }
        assertTrue(oversized.joinToString("\n"), oversized.isEmpty())
    }

    private companion object {
        const val MAX_LINE_WIDTH = 140
        const val MAX_FUNCTION_LINES = 150

        // 每个上限只匹配一个历史函数，其余函数（含同名重载）仍受 150 行限制。
        val LEGACY_LONG_FUNCTION_CEILINGS = mapOf(
            "main/java/com/ye/zhijiantheater/ui/screens/BookshelfScreen.kt" to mapOf("BookshelfScreen" to 161, "ShelfBody" to 174),
            "main/java/com/ye/zhijiantheater/ui/screens/home/HomeTreasureCardViewerSheet.kt" to
                mapOf("HomeTreasureCardViewerSheet" to 171),
            "main/java/com/ye/zhijiantheater/ui/screens/bookshelf/BookshelfHeader.kt" to mapOf("ShelfHeader" to 155),
            "main/java/com/ye/zhijiantheater/ui/designsystem/glass/TheaterActionSheets.kt" to mapOf("TheaterActionSheet" to 154),
            "main/java/com/ye/zhijiantheater/ui/screens/dossier/EpisodeMemoryTabContent.kt" to mapOf("EpisodeMemoryTabContent" to 151),
            "main/java/com/ye/zhijiantheater/ui/screens/persona/PlayerPersonaSheet.kt" to mapOf("PlayerPersonaSheet" to 151),
            "main/java/com/ye/zhijiantheater/ui/components/ImageRelayEditorCard.kt" to mapOf("ImageRelayEditorCard" to 151),
        )

        // 只降不升基线：禁止任何新文件或干净文件压扁超长行，旧文件超长行数不得增加。
        val LEGACY_LONG_LINE_CEILINGS = mapOf(
            "main/java/com/ye/zhijiantheater/data/prologue/PrologueCatalog.kt" to 20,
            "main/java/com/ye/zhijiantheater/ui/TheaterMediaPrefsCoordinator.kt" to 14,
            "main/java/com/ye/zhijiantheater/data/vault/LocalSavePromptBuilder.kt" to 6,
            "main/java/com/ye/zhijiantheater/ui/ChannelCoordinator.kt" to 6,
            "main/java/com/ye/zhijiantheater/data/local/OfflineDb.kt" to 3,
            "main/java/com/ye/zhijiantheater/data/network/GatewayTransport.kt" to 3,
            "main/java/com/ye/zhijiantheater/data/local/VaultM2Dao.kt" to 2,
            "main/java/com/ye/zhijiantheater/data/vault/LocalLorebookEngine.kt" to 2,
            "main/java/com/ye/zhijiantheater/data/vault/VaultReadModelMapper.kt" to 2,
            "main/java/com/ye/zhijiantheater/ui/ConnectionCoordinator.kt" to 2,
            "main/java/com/ye/zhijiantheater/ui/components/QuotaWidgets.kt" to 2,
            "main/java/com/ye/zhijiantheater/ui/screens/sheets/SuggestSheet.kt" to 2,
            "main/java/com/ye/zhijiantheater/ui/screens/treasury/QuoteBookTab.kt" to 2,
            "main/java/com/ye/zhijiantheater/VaultImageInterceptor.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/cardimport/PngCardChunkParser.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/relay/ByokErrorTranslator.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/relay/ByokProviderCatalog.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/vault/StandaloneSessionTreeLogic.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/vault/VaultPorts.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/vault/VaultPushLogic.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/vault/VaultRelayCredentialStore.kt" to 1,
            "main/java/com/ye/zhijiantheater/data/vault/VaultSyncEngine.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/PairingScreenLogic.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/TheaterLoadCoordinator.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/VaultCoordinator.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/components/ProseRenderer.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/components/relay/CcsSyncPickerView.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/components/relay/RelayProfileEditorView.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/screens/lorebook/LorebookCards.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/screens/sheets/RehearseSheet.kt" to 1,
            "main/java/com/ye/zhijiantheater/util/ManuscriptExporter.kt" to 1,
            "main/java/com/ye/zhijiantheater/util/TheaterLogLogic.kt" to 1,
        )

        // 只降不升基线：防止通过 catch (ignored: Exception) 绕过匿名异常吞错门禁。
        val LEGACY_IGNORED_CATCH_CEILINGS = mapOf(
            "main/java/com/ye/zhijiantheater/ui/GalleryManageController.kt" to 2,
            "main/java/com/ye/zhijiantheater/ui/LocalImageRelayController.kt" to 1,
            "main/java/com/ye/zhijiantheater/ui/StudyVaultController.kt" to 1,
        )
    }
}
