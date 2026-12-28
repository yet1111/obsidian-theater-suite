import Foundation

public struct ModelTierChoice: Equatable, Sendable, Identifiable {
    public let id: String
    public let tierLabel: String
    public let shortLabel: String
    public let fullLabel: String
}

public struct ModelFamilyRow: Equatable, Sendable, Identifiable {
    public let id: String
    public let familyName: String
    public let choices: [ModelTierChoice]
}

private let orderedTiers = ["Minimal", "Low", "Medium", "High", "XHigh", "Max"]

public func reasoningEffortShortLabel(_ raw: String, offLabel: String = "关闭") -> String? {
    switch raw.lowercased() {
    case "auto": "自动"
    case "off": offLabel
    case "low": "Low"
    case "medium": "Med"
    case "high": "High"
    case "xhigh": "XHigh"
    default: nil
    }
}

public func splitModelDisplayName(_ raw: String) -> (name: String, tier: String?) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let tierSuffix = #/[\s_-]*(?:\(\s*(minimal|low|medium|x-?high|high|max)\s*\)|\[\s*(minimal|low|medium|x-?high|high|max)\s*\])$|[\s_-]+(minimal|low|medium|x-?high|high|max)$/#
    if let match = text.firstMatch(of: tierSuffix.ignoresCase()) {
        let name = String(text[..<match.range.lowerBound])
        let word = (match.1 ?? match.2 ?? match.3)?.filter(\.isLetter)
        if !name.isEmpty, let word, let tier = orderedTiers.first(where: { $0.lowercased() == word.lowercased() }) {
            return (name, tier)
        }
    }

    let variant = #/\borchestrator\s*\(\s*(neon|carbon|argon)\s*\)$/#
    if let match = text.firstMatch(of: variant.ignoresCase()),
       let open = text[match.range].firstIndex(of: "(") {
        let name = text[..<open].trimmingCharacters(in: .whitespacesAndNewlines)
        return (name, match.1.lowercased().capitalized)
    }
    return (text, nil)
}

private struct TieredFamilyKey: Hashable {
    let name: String
    let relay: Substring?

    init(name: String, modelID: String) {
        self.name = name.lowercased()
        relay = modelID.hasPrefix("relay:") ? modelID.dropFirst("relay:".count).prefix { $0 != ":" } : nil
    }
}

public func groupModelsIntoFamilies(_ models: [ModelOption], query: String = "") -> [ModelFamilyRow] {
    var groups: [(name: String, choices: [ModelTierChoice])] = []
    var familyIndices: [TieredFamilyKey: Int] = [:]
    for model in models {
        let label = model.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullLabel = label.isEmpty ? model.id : label
        let (name, tier) = splitModelDisplayName(fullLabel)
        let shortLabel = switch tier {
        case "Minimal": "Min"
        case "Medium": "Med"
        default: tier ?? ""
        }
        let choice = ModelTierChoice(id: model.id, tierLabel: tier ?? "", shortLabel: shortLabel, fullLabel: fullLabel)
        if tier != nil {
            let key = TieredFamilyKey(name: name, modelID: model.id)
            if let index = familyIndices[key] {
                groups[index].choices.append(choice)
                continue
            }
            familyIndices[key] = groups.count
        }
        groups.append((name, [choice]))
    }

    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    func matches(_ value: String) -> Bool { value.lowercased().contains(needle) }
    func rank(_ choice: ModelTierChoice) -> Int { orderedTiers.firstIndex(of: choice.tierLabel) ?? orderedTiers.count }
    return groups.compactMap { group in
        guard let id = group.choices.first?.id else { return nil }
        let choices = needle.isEmpty || matches(group.name) ? group.choices : group.choices.filter {
            matches($0.id) || matches($0.fullLabel) || matches($0.tierLabel)
        }
        guard !choices.isEmpty else { return nil }
        return ModelFamilyRow(id: id, familyName: group.name, choices: choices.sorted { rank($0) < rank($1) })
    }
}
