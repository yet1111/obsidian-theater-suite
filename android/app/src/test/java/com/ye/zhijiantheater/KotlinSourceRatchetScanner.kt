package com.ye.zhijiantheater

/** 按 fun 所在行至函数体结束行计数，包含签名、空行与注释，不计前置注解。 */
internal object KotlinSourceRatchetScanner {
    data class FunctionBody(val name: String, val startLine: Int, val lineCount: Int)

    fun scan(source: String): List<FunctionBody> {
        val tokens = Lexer(source.replace("\r\n", "\n").replace('\r', '\n')).tokens()
        val ends = IntArray(tokens.size) { it }
        val stack = ArrayDeque<Int>()
        for ((index, token) in tokens.withIndex()) {
            when (token.text) {
                "(", "[", "{" -> stack.addLast(index)
                ")", "]", "}" -> if (stack.isNotEmpty()) ends[stack.removeLast()] = index
            }
        }
        return tokens.mapIndexedNotNull { index, token ->
            if (token.text == "fun") function(tokens, ends, index) else null
        }
    }

    private data class Token(val text: String, val line: Int, val endLine: Int = line)

    private val boundaries = setOf("fun", "interface", "class", "object", "val", "var", "typealias", ";", "}")
    private val afterParameters = setOf(":", "where", "{", "=")
    private val namePrefixes = setOf("fun", ".", ">")

    private fun function(tokens: List<Token>, ends: IntArray, start: Int): FunctionBody? {
        val line = tokens[start].line
        var index = start + 1
        var name: String? = null
        while (index < tokens.size) {
            val token = tokens[index].text
            if (token in boundaries) return null
            // init 和 constructor 也能用作函数名，只有新成员才截断无体声明。
            if (token == "init" || token == "constructor") {
                if (name != null || tokens[index - 1].text !in namePrefixes) return null
            }
            when (token) {
                "(" -> {
                    // 整段跳过参数（含函数类型、默认 lambda 和注解参数），不吞掉内部的局部函数。
                    val next = tokens.getOrNull(ends[index] + 1)?.text
                    if (name == null && next in afterParameters) {
                        name = tokens[index - 1].text.removeSurrounding("`")
                    }
                }
                "{", "=" -> {
                    if (name == null) return null
                    val end = if (token == "{") ends[index] else expressionEnd(tokens, ends, index)
                    val lines = tokens[end].endLine - line + 1
                    if (token == "=" && lines == 1) return null
                    return FunctionBody(name, line, lines)
                }
            }
            index = ends[index] + 1
        }
        return null
    }

    private val continuation = setOf(".", "?", "else", "catch", "finally")
    private val withCondition = setOf("if", "when", "catch")
    private val unfinished = setOf(
        "=", ".", "?", ":", "+", "-", "*", "/", "%", "&", "|", "else", "try", "finally", "throw",
        "or", "and", "xor", "shl", "shr", "ushr", "to", "in", "is", "as",
    )

    // 多行表达式体也受限，例如 = flow { ... }。遇到无续行符的新语句即停。
    private fun expressionEnd(tokens: List<Token>, ends: IntArray, equals: Int): Int {
        var end = equals
        var afterCondition = false
        while (end + 1 < tokens.size) {
            val next = tokens[end + 1]
            val last = tokens[end]
            if (next.text == ")" || next.text == ",") break
            val expectsValue = afterCondition || last.text in unfinished || last.text in withCondition
            if (next.text in boundaries && !(expectsValue && next.text == "object")) break
            if (next.line > last.endLine && !expectsValue && next.text !in continuation) break
            afterCondition = next.text == "(" && last.text in withCondition
            end = ends[end + 1]
        }
        return end
    }

    private class Lexer(private val source: String) {
        private var pos = 0
        private var line = 1

        fun tokens(): List<Token> = buildList {
            while (pos < source.length) {
                val start = pos
                val firstLine = line
                val c = source[pos]
                when {
                    c.isWhitespace() -> advance()
                    skipComment() -> Unit
                    c == '"' || c == '\'' -> {
                        skipLiteral()
                        add(Token("<literal>", firstLine, line))
                    }
                    c == '`' -> {
                        skipLiteral()
                        add(Token(source.substring(start, pos), firstLine, line))
                    }
                    c.isLetterOrDigit() || c == '_' -> {
                        do {
                            pos++
                        } while (pos < source.length && (source[pos].isLetterOrDigit() || source[pos] == '_'))
                        add(Token(source.substring(start, pos), line))
                    }
                    else -> {
                        add(Token(c.toString(), line))
                        pos++
                    }
                }
            }
        }

        private fun advance() {
            if (source[pos++] == '\n') line++
        }

        private fun skipComment(): Boolean {
            if (source.startsWith("//", pos)) {
                while (pos < source.length && source[pos] != '\n') pos++
                return true
            }
            if (!source.startsWith("/*", pos)) return false
            pos += 2
            var depth = 1
            while (pos < source.length && depth > 0) {
                when {
                    source.startsWith("/*", pos) -> {
                        pos += 2
                        depth++
                    }
                    source.startsWith("*/", pos) -> {
                        pos += 2
                        depth--
                    }
                    else -> advance()
                }
            }
            return true
        }

        private fun skipLiteral() {
            val quote = source[pos]
            val raw = source.startsWith("\"\"\"", pos)
            val delimiter = if (raw) "\"\"\"" else quote.toString()
            pos += delimiter.length
            while (pos < source.length) {
                when {
                    source.startsWith(delimiter, pos) -> {
                        pos += delimiter.length
                        if (raw) while (source.getOrNull(pos) == '"') pos++
                        return
                    }
                    !raw && quote != '`' && source[pos] == '\\' -> {
                        pos++
                        if (pos < source.length) advance()
                    }
                    quote == '"' && source.startsWith("\${", pos) -> skipTemplate()
                    else -> advance()
                }
            }
        }

        // 模板表达式里可以再次出现带引号的字符串、注释与嵌套 lambda。
        private fun skipTemplate() {
            pos += 2
            var depth = 1
            while (pos < source.length && depth > 0) {
                if (skipComment()) continue
                when (source[pos]) {
                    '"', '\'', '`' -> skipLiteral()
                    '{' -> {
                        pos++
                        depth++
                    }
                    '}' -> {
                        pos++
                        depth--
                    }
                    else -> advance()
                }
            }
        }
    }
}
