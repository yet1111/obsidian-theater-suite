import Testing
import ZhijianCore

@Suite struct ModelFamilyLogicTests {
    private func models(_ id: String, _ name: String, _ tiers: [String]) -> [ModelOption] {
        tiers.map { ModelOption(id: "\(id)-\($0.lowercased())", label: "\(name) (\($0))") }
    }

    @Test func twentyOfficialModelsFormSixOrderedFamilies() {
        let neon = models("gemini-4-neon", "Gemini 4 Neon", ["XHigh", "Medium", "High", "Low"])
        let carbon = models("gemini-4-carbon", "Gemini 4 Carbon", ["High", "Medium", "Low"])
        let hydrogen = models("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["Medium", "XHigh", "High", "Low"])
        let orchestrators = [
            ModelOption(id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)"),
            ModelOption(id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)"),
            ModelOption(id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)")
        ]
        let opus = models("claude-opus-5-5", "Claude Opus 5.5", ["Low", "High", "Medium"])
        let sonnet = models("claude-sonnet-5-5", "Claude Sonnet 5.5", ["High", "Medium", "Low"])
        let options = Array(neon.prefix(1)) + carbon + hydrogen + orchestrators + opus + sonnet + neon.dropFirst()
        let rows = groupModelsIntoFamilies(options)
        #expect(options.count == 20)
        #expect(rows.map(\.familyName) == [
            "Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Orchestrator", "Claude Opus 5.5", "Claude Sonnet 5.5"
        ])
        #expect(rows.map { $0.choices.map(\.shortLabel) } == [
            ["Low", "Med", "High", "XHigh"], ["Low", "Med", "High"], ["Low", "Med", "High", "XHigh"],
            ["Argon", "Neon", "Carbon"], ["Low", "Med", "High"], ["Low", "Med", "High"]
        ])
        let choices = rows.flatMap(\.choices)
        #expect(choices.count == options.count)
        #expect(options.allSatisfy { model in
            choices.contains { $0.id == model.id && $0.fullLabel == model.label }
        })
    }

    @Test func suffixesRequireDistinctTokensAndKeepModelNamesIntact() {
        for (label, expected) in [("Model (Minimal)", "Minimal"), ("Model_low", "Low"),
                                  ("Model Medium", "Medium"), ("Model[HIGH]", "High"),
                                  ("Model-x-high", "XHigh"), ("Model (max)", "Max")] {
            let parsed = splitModelDisplayName(label)
            #expect(parsed.name == "Model")
            #expect(parsed.tier == expected)
        }
        for label in ["Flow", "Model-high-preview", "Max", "Vendor (Neon)", "Model (Unknown)"] {
            let parsed = splitModelDisplayName(label)
            #expect(parsed.name == label)
            #expect(parsed.tier == nil)
        }
    }

    @Test func sortsAllStandardTiersAndRetainsEmptyLabelGatewayID() throws {
        let options = ["max", "high", "x-high", "low", "minimal", "medium"].map {
            ModelOption(id: "demo-" + $0, label: "")
        }
        let row = try #require(groupModelsIntoFamilies(options).first)
        #expect(row.choices.map(\.tierLabel) == ["Minimal", "Low", "Medium", "High", "XHigh", "Max"])
        #expect(row.choices.map(\.shortLabel) == ["Min", "Low", "Med", "High", "XHigh", "Max"])
        #expect(row.choices.allSatisfy { $0.fullLabel == $0.id })
    }

    @Test func standaloneModelsAndDifferentRelayStationsRemainDistinct() {
        let options = [
            ModelOption(id: "relay:a:base", label: "Model"),
            ModelOption(id: "relay:a:high", label: "Model (High)"),
            ModelOption(id: "relay:b:base", label: "Model"),
            ModelOption(id: "relay:b:low", label: "Model (Low)"),
            ModelOption(id: "official-high", label: "Model (High)")
        ]
        let rows = groupModelsIntoFamilies(options)
        #expect(rows.map(\.id) == options.map(\.id))
        #expect(rows.map { $0.choices.map(\.id) } == options.map { [$0.id] })
        #expect(rows.flatMap(\.choices).map(\.tierLabel) == ["", "High", "", "Low", "High"])
        #expect(rows.flatMap(\.choices).map(\.shortLabel) == ["", "High", "", "Low", "High"])
    }

    @Test func queryMatchesFamiliesFullLabelsIDsAndCanonicalTiers() throws {
        let options = models("n", "Gemini 4 Neon", ["High", "Low"]) + [
            ModelOption(id: "orch-a", label: "Orchestrator (Neon)"),
            ModelOption(id: "opaque", label: "Demo [x-high]")
        ]
        let rows = groupModelsIntoFamilies(options, query: "  NeOn\n")
        #expect(rows.map(\.familyName) == ["Gemini 4 Neon", "Orchestrator"])
        #expect(rows.map { $0.choices.map(\.id) } == [["n-low", "n-high"], ["orch-a"]])
        let byID = try #require(groupModelsIntoFamilies(options, query: "n-low").first)
        #expect(byID.choices.map(\.id) == ["n-low"])
        #expect(byID.id == rows.first?.id)
        #expect(groupModelsIntoFamilies(options, query: "(Hi").flatMap(\.choices).map(\.id) == ["n-high"])
        #expect(groupModelsIntoFamilies(options, query: "XHigh").flatMap(\.choices).map(\.id) == ["opaque"])
        #expect(groupModelsIntoFamilies(options, query: "absent").isEmpty)
    }
}
