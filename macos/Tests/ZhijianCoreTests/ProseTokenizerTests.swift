import Testing
@testable import ZhijianCore

struct ProseTokenizerTests {
    @Test func paragraphsAndQuotedLines() {
        #expect(splitProseParagraphs(" > 一\r\n> 二\r\r\r> 三  ") == ["一\n二", "三"])
        #expect(splitProseParagraphs("  \r\n ").isEmpty)
    }

    @Test func quotePrefixesConsumeExactlyOneWhitespaceScalar() {
        #expect(tokenizeProseParagraph(" \t\u{3000}> \t字").map(\.text) == ["\t字"])
        #expect(tokenizeProseParagraph("\n>\r\n字").map(\.text) == ["\n字"])
        #expect(tokenizeProseParagraph(">\u{301}好").map(\.text) == ["\u{301}好"])
        #expect(tokenizeProseParagraph("  甲>乙").map(\.text) == ["  甲>乙"])
    }

    @Test func emptyQuoteLinesAndParagraphBoundaries() {
        #expect(splitProseParagraphs("\r\n > “甲”\r\n\t>\r\n>「乙」\r\r\n\n>\t\n\n『丙』") ==
                ["“甲”\n\n「乙」", "『丙』"])
        #expect(splitProseParagraphs("甲\n \t\n乙") == ["甲\n \t\n乙"])
        #expect(tokenizeProseParagraph(">“”「」『未闭").map(\.kind) == [.dialogue, .dialogue, .plain])
    }

    @Test func marksRemainLiteralOutsideValidTokens() {
        let tokens = tokenizeProseParagraph("> 夜“嗨”「雨」『声』**“*”**（心）*想*<b>*残")
        #expect(tokens.map(\.kind) == [.plain, .dialogue, .dialogue, .dialogue, .dialogue, .thought, .thought, .plain])
        #expect(tokens.map(\.text) == ["夜", "“嗨”", "「雨」", "『声』", "“*”", "（心）", "想", "<b>*残"])
        #expect(tokenizeProseParagraph("*跨\n行*").map(\.kind) == [.plain])
    }
}
