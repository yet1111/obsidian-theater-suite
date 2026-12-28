import Testing
@testable import ZhijianCore

@Suite struct MergeValidationTests {
    @Test func preservesFilesVerbatim() throws {
        let files = ["record.md": "", "state.json": " {\"nested\": [null]} ", "cast_memory.json": "{}"]
        #expect(try validateMergedFiles(files) == files)
    }

    @Test(arguments: ["[]", "null", "false", "1", "\"str\"", "{", "{} trailing", "{ \"x\":1, }"])
    func objectsOnly(_ input: String) {
        #expect(throws: MergeValidationError.self) { try validateMergedFiles(["record.md": "", "state.json": input]) }
    }

    @Test func requiresRecordAndRejectsPaths() {
        #expect(throws: MergeValidationError.self) { try validateMergedFiles(["state.json": "{}"]) }
        #expect(throws: MergeValidationError.self) { try validateMergedFiles(["record.md": "", "../record.md": "x"]) }
    }
}
