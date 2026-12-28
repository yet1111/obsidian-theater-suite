import Testing
@testable import ZhijianCore

struct CacheTelemetryLogicTests {
    private func message(_ id: String, _ input: Int, _ cache: Int, relay: Bool = false) -> ChatMessage {
        ChatMessage(fields: ["role": .string("assistant"), "id": .string(id), "model": .string(relay ? "relay:r:m" : "agy"),
                             "usage": .object(["input_tokens": .int(input), "cache_read_tokens": .int(cache),
                                               "output_tokens": .int(70), "thinking_tokens": .int(8)])])
    }

    @Test func cumulativeGrowthResetAndInterleavedRelay() throws {
        let messages = [message("a", 60, 0), message("b", 100, 40), message("r", 5, 95, relay: true),
                        message("r2", 10, 190, relay: true), message("c", 105, 135), message("repeat", 105, 135),
                        message("reset", 9, 140), message("after", 29, 160)]
        let turns = computeTurnCacheMetrics(messages: messages)
        #expect(turns["a"]?.shortBadge == "缓存 0%")
        #expect(turns["b"]?.shortBadge == "缓存 50%")
        #expect(turns["r"]?.isRelay == true && turns["r2"]?.cacheReadTokens == 190)
        #expect(turns["c"]?.shortBadge == "缓存 95%" && turns["c"]?.isRelay == false)
        #expect(turns["repeat"] == nil)
        #expect(turns["reset"]?.cacheReadTokens == 140 && turns["after"]?.inputTokens == 20)
        let summary = try #require(summarizeSessionCache(health: nil, messages: messages, turnMetrics: turns))
        #expect(summary.turns == 7 && summary.contextTokens == 40 && summary.latestTurn == turns["after"])
        #expect(summary.hitRatePct == 80 && summary.seenCacheHit)
    }

    @Test func healthOverridesIndividualFieldsAndPreservesTurnDetail() throws {
        let messages = [message("r", 4_500, 45_500, relay: true)]
        let health: JSONValue = .object(["cacheHitRatePct": .int(0), "totalContextTokens": .int(18_000),
            "seenCacheHit": .bool(false), "turns": .int(12), "advice": .object(["level": .string("warn"), "text": .string("请存档")])])
        let summary = try #require(summarizeSessionCache(health: health, messages: messages))
        #expect(summary.badgeText == "缓存 0%" && !summary.seenCacheHit && summary.turns == 12)
        #expect(summary.contextTokens == 18_000 && summary.adviceLevel == "warn")
        for phrase in ["缓存读 45.5k", "新输入 4.5k", "总提示词 50k", "输出 70", "思考 8", "缓存 91%", "上下文 18k", "请存档"] {
            #expect(summary.tooltipText.contains(phrase))
        }
        let partial = summarizeSessionCache(health: .object(["turns": .int(10)]), messages: messages)
        #expect(partial?.turns == 10 && partial?.hitRatePct == 91 && partial?.contextTokens == 50_000)
    }

    @Test func absentHealthAndTokensAndHealthOnly() {
        #expect(summarizeSessionCache(health: .object([:]), messages: [message("a", 0, 0)]) == nil)
        let summary = summarizeSessionCache(health: .object(["cacheHitRatePct": .int(95)]), messages: [])
        #expect(summary?.badgeText == "缓存 95%" && summary?.latestTurn == nil)
        let fractional = summarizeSessionCache(health: .object(["cacheHitRatePct": .double(87.6)]), messages: [])
        #expect(fractional?.hitRatePct == 88 && fractional?.badgeText == "缓存 88%")
    }
}
