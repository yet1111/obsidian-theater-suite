import Testing
@testable import ZhijianCore

struct AtmosphereAndLoggerTests {
    @Test func inheritedTokensAndBackdrop() {
        let ids = AtmosphereId.allCases
        #expect(ids.map(\.rawValue) == ["amber_hearth", "indigo_rain", "jade_ink", "frost_moon", "crimson_tea"])
        #expect(ids.map { $0.palette.bgTop.r } == [27, 25, 22, 32, 41].map { Double($0) / 255 })
        for id in ids {
            #expect(id.palette.danger == RGBColor(r: 229 / 255, g: 115 / 255, b: 106 / 255))
            #expect(id.palette.success == RGBColor(r: 143 / 255, g: 199 / 255, b: 154 / 255))
        }
        #expect(BackdropDimLevel.allCases.map(\.opacity) == [0, 0.14, 0.24, 0.36])
    }

    @Test func boundedChronologicalRedactedLog() async {
        let logger = TheaterLogger()
        for index in 0..<207 {
            await logger.record(.request, fields: ["seq": index, "access-key": 789, "apiToken": 100])
        }
        let entries = await logger.snapshot()
        #expect(entries.count == 200)
        #expect(entries.first?.fields == ["seq": 7])
        #expect(entries.last?.fields == ["seq": 206])
    }
}
