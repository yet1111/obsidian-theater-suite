import Foundation
import Testing
@testable import ZhijianCore

struct GatewayModelsDecodingTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    @Test func jsonScalarsContainersAndRoundTrip() throws {
        let value = try decode(JSONValue.self, #"[null,true,4,4.25,"test",{"stage":2}]"#)
        #expect(value.arrayValue == [.null, .bool(true), .int(4), .double(4.25), .string("test"), .object(["stage": .int(2)])])
        #expect(try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value)) == value)
        #expect(JSONValue.string(" 17.0 ").intValue == 17)
        #expect(JSONValue.double(4.5).intValue == nil)
        #expect(JSONValue.string("False").boolValue == false)
        #expect(JSONValue.null.displayString == "")
    }

    @Test func shelfAndRelayEncoding() throws {
        let ping = try decode(PingResponse.self, #"{"ok":"1","rev":"v4.1.2-pro","gatewayId":881,"httpPort":"8788","ts":1750000000000}"#)
        #expect(ping.ok && ping.gatewayId == "881" && ping.httpPort == 8788 && ping.ts == 1_750_000_000_000)
        let shelf = try decode(BootstrapResponse.self, #"""
        {"ok":true,"models":[{"id":"official","label":7},null,"broken"],
         "relays":[{"id":"r","protocol":"openai","models":["a",2],"enabled":"0"}],
         "novels":[{"id":"book","stage":{"level":2},"version":"8","lastUpdatedMs":"1750000000000"}]}
        """#)
        #expect(shelf.models.map(\.label) == ["7"])
        #expect(shelf.novels.first?.stage?.objectValue?["level"] == .int(2))
        #expect(shelf.novels.first?.version == 8)
        let relay = try #require(shelf.relays.first)
        #expect(relay.models == ["a", "2"] && !relay.enabled && relay.protocolType == "openai" && relay.systemPromptMode == "system")
        let encoded = try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(relay))
        #expect(encoded.objectValue?["protocol"] == .string("openai"))
        #expect(encoded.objectValue?["protocolType"] == nil)
        #expect(encoded.objectValue?["systemPromptMode"] == .string("system"))
        let userTurnRelay = try decode(RelayProfile.self, #"{"id":"ts","protocol":"openai","systemPromptMode":"user_turn"}"#)
        #expect(userTurnRelay.systemPromptMode == "user_turn")
    }

    @Test func readerWindowsAndOptionalNestedData() throws {
        let view = try decode(TheaterView.self, #"""
        {"project":{"id":"book","title":"雨夜","version":"12"},"canSend":1,"activeSource":"app",
         "prefs":{"bgOpacity":"0.24"},"recap":null,"moment":{"arrangements":["雨后再会"]},
         "lore":{"cards":[{"id":"门口","lastHitTurn":null,"keywords":["钥匙"]}]},
         "sessions":[{"id":"app_f_1","turns":"7"}],"totalMessages":"53","hasMore":"true",
         "messages":[{"id":"m","tsMs":"9","usage":{"output":13},"variants":[{"id":"v","text":"她回头。"}]}],
         "gallery":[{"filename":"雨.jpg","fullUrl":"/__app_api/image?file=雨.jpg"}],
         "scenes":[{"id":"s","caption":"咖啡店"}]}
        """#)
        #expect(view.canSend && view.hasMore && view.totalMessages == 53)
        #expect(view.project.version == 12 && view.prefs.bgOpacity == 0.24)
        #expect(view.moment?.arrangements == [.string("雨后再会")])
        #expect(view.recap == nil && view.lore?.cards.first?.lastHitTurn == nil)
        #expect(view.messages.first?.variants.first?.text == "她回头。")
        #expect(view.messages.first?.usage?.objectValue?["output"] == .int(13))
        #expect(view.gallery.first?.filename == "雨.jpg" && view.scenes.first?.caption == "咖啡店")
        let blank = try decode(TheaterView.self, #"{"project":null,"sessions":false,"prefs":"legacy"}"#)
        #expect(blank.project.id.isEmpty && blank.sessions.isEmpty && blank.prefs.fontSize == "md")
    }

    @Test func toolsAndArchiveFiles() throws {
        let tools = try decode(QuotaResponse.self, #"{"remainingCredits":"20","groups":[{"buckets":[{"remainingFraction":"0.81","remainingPct":"81","resetTimeMs":7}]}]}"#)
        #expect(tools.remainingCredits == 20 && tools.groups.first?.buckets.first?.remainingFraction == 0.81)
        let suggestion = try decode(SuggestResponse.self, #"{"suggestions":["一句",{"tone":"best","text":"二句","reason":"自然"}]}"#)
        #expect(suggestion.items.map(\.text) == ["一句", "二句"])
        let rehearsal = try decode(RehearseResponse.self, #"{"reaction":"回眸","riskLevel":"safe","riskNote":"平稳"}"#)
        #expect(rehearsal.reaction == "回眸" && rehearsal.riskLevel == "safe")
        let bundle = try decode(SyncBundleResponse.self, #"{"archive":{"files":{"record.md":"正文\n","state.json":" {} ","stray":4}}}"#)
        #expect(bundle.archiveFiles == ["record.md": "正文\n", "state.json": " {} "])
        let created = try decode(SessionCreateResponse.self, #"{"ok":true,"session":{"id":"app-new","archived":"false"}}"#)
        #expect(created.session.id == "app-new" && !created.session.archived)
    }

    @Test func forkArchiveAndIdempotentReceipts() throws {
        let list = try decode(ForkListResponse.self, #"{"totalPendingCount":"2","forks":[{"forkId":"f","macHeadRevAtPush":"A","commitCount":"1","resolution":null}]}"#)
        #expect(list.totalPendingCount == 2 && list.forks.first?.resolution == nil)
        let detail = try decode(ForkDetailResponse.self, #"""
        {"fork":{"bookId":"book","forkFiles":{"record.md":"手机"},"resolution":{"status":"merged","action":"adopt_phone","version":"9"},
        "commits":[{"rawEnvelope":"{ }","coveredTurns":[{"id":"u","role":"user","text":"一行"}]}]},
        "currentMac":{"rev":"head","files":{"record.md":"Mac"}},"baseFiles":null}
        """#)
        #expect(detail.baseFiles == nil && detail.fork.forkFiles["record.md"] == "手机")
        #expect(detail.fork.commits.first?.coveredTurns.first?.text == "一行")
        #expect(detail.fork.resolution?.action == .adoptPhone)
        let proposal = try decode(ArchiveProposal.self, #"""
        {"opId":"op","expectedNewRev":"r2","newVersion":"9","rawEnvelope":"{ \"opId\": \"op\" }",
         "preview":{"recordBytes":"12","ops":[{"op":"append"}],"hasArrangementsUpdate":1},
         "coveredTurns":[{"id":"a","role":"assistant","text":"句子\n"}]}
        """#)
        #expect(proposal.rawEnvelope == #"{ "opId": "op" }"# && proposal.newVersion == 9)
        #expect(proposal.preview.hasArrangementsUpdate && proposal.preview.ops.count == 1)
        #expect(proposal.coveredTurns.first?.text == "句子\n")
        let receipt = try decode(ArchiveCommitResponse.self, #"{"ok":1,"receipt":{"opId":"op","parentRev":"r","newRev":"r2","newVersion":"9","replayed":1}}"#)
        #expect(receipt.receipt.replayed && receipt.receipt.newVersion == 9)
        let resolved = try decode(ForkResolveResponse.self, #"{"action":"ignore","forkId":"f","headRev":"r"}"#)
        #expect(resolved.action == .ignore && resolved.version == nil)
    }
}
