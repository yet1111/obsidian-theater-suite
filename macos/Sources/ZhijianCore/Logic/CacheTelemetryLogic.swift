import Foundation

private func tokenCount(_ value: Int) -> String {
    guard value >= 1_000 else { return String(value) }
    return (Double(value) / 1_000).formatted(.number.locale(Locale(identifier: "en_US_POSIX"))
        .grouping(.never).precision(.fractionLength(0...1))) + "k"
}

private func percentage(read: Double, total: Double) -> Int? {
    total > 0 ? Int((read / total * 100).rounded()) : nil
}

public struct TurnCacheMetrics: Equatable, Sendable {
    public let inputTokens: Int
    public let cacheReadTokens: Int
    public let outputTokens: Int
    public let thinkingTokens: Int
    public let isRelay: Bool

    fileprivate var promptTokens: Int {
        let (sum, overflow) = inputTokens.addingReportingOverflow(cacheReadTokens)
        return overflow ? .max : sum
    }
    public var hitRatePct: Int? {
        percentage(read: Double(cacheReadTokens), total: Double(inputTokens) + Double(cacheReadTokens))
    }
    public var shortBadge: String { hitRatePct.map { "缓存 \($0)%" } ?? "缓存暂无数据" }
    public var detailTooltip: String {
        "本轮缓存读 \(tokenCount(cacheReadTokens)) · 新输入 \(tokenCount(inputTokens)) · 总提示词 \(tokenCount(promptTokens))\n"
            + "输出 \(tokenCount(outputTokens)) · 思考 \(tokenCount(thinkingTokens))"
    }
}

public struct SessionCacheSummary: Equatable, Sendable {
    public let turns: Int
    public let hitRatePct: Int?
    public let contextTokens: Int
    public let seenCacheHit: Bool
    public let adviceLevel: String
    public let adviceText: String
    public let latestTurn: TurnCacheMetrics?

    public var badgeText: String { hitRatePct.map { "缓存 \($0)%" } ?? "缓存暂无数据" }
    public var tooltipText: String {
        var lines = ["会话 \(turns) 轮 · \(badgeText) · 上下文 \(tokenCount(contextTokens)) token"]
        if let latestTurn { lines.append("最新一轮 · \(latestTurn.shortBadge)\n\(latestTurn.detailTooltip)") }
        if !adviceText.isEmpty { lines.append(adviceText) }
        return lines.joined(separator: "\n")
    }
}

public func computeTurnCacheMetrics(messages: [ChatMessage]) -> [String: TurnCacheMetrics] {
    var result: [String: TurnCacheMetrics] = [:]
    var prevInp = 0, prevCache = 0
    for message in messages where message.role == "assistant" {
        guard let usage = message.usage?.objectValue else { continue }
        func tokens(_ key: String) -> Int { max(0, usage[key]?.intValue ?? 0) }
        let rawInp = tokens("input_tokens"), rawCache = tokens("cache_read_tokens")
        let relay = message.model.hasPrefix("relay:")
        let cumulative = !relay && rawInp >= prevInp && rawCache >= prevCache && (prevInp > 0 || prevCache > 0)
        let input = cumulative ? rawInp - prevInp : rawInp
        let read = cumulative ? rawCache - prevCache : rawCache
        if !relay { (prevInp, prevCache) = (rawInp, rawCache) }
        if input > 0 || read > 0 {
            result[message.id] = TurnCacheMetrics(inputTokens: input, cacheReadTokens: read,
                outputTokens: tokens("output_tokens"), thinkingTokens: tokens("thinking_tokens"), isRelay: relay)
        }
    }
    return result
}

public func summarizeSessionCache(health: JSONValue?, messages: [ChatMessage],
                                  turnMetrics: [String: TurnCacheMetrics]? = nil) -> SessionCacheSummary? {
    let metrics = turnMetrics ?? computeTurnCacheMetrics(messages: messages)
    let fields = health?.objectValue ?? [:]
    let ordered = messages.compactMap { metrics[$0.id] }
    let latest = ordered.last
    let rate = fields["cacheHitRatePct"]?.doubleValue.flatMap { raw -> Int? in
        guard raw.isFinite else { return nil }
        let rounded = Int(raw.rounded())
        return (0...100).contains(rounded) ? rounded : nil
    }
    let context = fields["totalContextTokens"]?.intValue
    let turns = fields["turns"]?.intValue
    let hit = fields["seenCacheHit"]?.boolValue
    let advice = fields["advice"]?.objectValue
    let level = advice?["level"]?.stringValue ?? "", text = advice?["text"]?.stringValue ?? ""
    guard latest != nil || rate != nil || context != nil || turns != nil || hit != nil || !level.isEmpty || !text.isEmpty
    else { return nil }
    let read = ordered.reduce(0.0) { $0 + Double($1.cacheReadTokens) }
    let input = ordered.reduce(0.0) { $0 + Double($1.inputTokens) }
    return SessionCacheSummary(turns: max(0, turns ?? ordered.count),
        hitRatePct: rate ?? percentage(read: read, total: input + read),
        contextTokens: max(0, context ?? latest?.promptTokens ?? 0), seenCacheHit: hit ?? (read > 0),
        adviceLevel: level, adviceText: text, latestTurn: latest)
}
