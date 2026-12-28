import AppKit
import ZhijianCore

enum NativeTranscriptRow: Equatable {
    case recap(RecapSnapshot)
    case message(ChatMessage)
    case streaming(StreamState)

    enum Kind: String { case player, heroine, streaming, recap, save, system }

    var kind: Kind {
        switch self {
        case .recap: return .recap
        case .streaming: return .streaming
        case .message(let message):
            if message.kind == "save" { return .save }
            switch message.role {
            case "assistant": return .heroine
            case "user": return .player
            default: return .system
            }
        }
    }

    @MainActor func document(_ style: NativeReaderStyle) -> NativeProseDocument {
        let text: String
        let format: NativeProseCache.Style
        switch self {
        case .recap(let recap): (text, format) = (recap.text, .heroine)
        case .streaming(let state): (text, format) = (state.text, .stream)
        case .message(let message):
            switch kind {
            case .player:
                return NativeProseCache.renderPlayerText(message.text, palette: style.palette,
                                                         fontSize: style.size, editorial: style.editorial)
            case .heroine: (text, format) = (message.text, .heroine)
            case .save: (text, format) = (message.saveSummary.isEmpty ? message.text : message.saveSummary, .summary)
            default: (text, format) = (message.text, .system)
            }
        }
        return NativeProseCache.render(text, palette: style.palette, fontSize: style.size, style: format)
    }
}

struct NativeReaderStyle: Equatable {
    let palette: AtmospherePalette
    let size: ReaderFontSize
    let mode: ReaderLayoutMode
    var editorial: Bool { mode == .editorialBook }
}

struct NativeReaderRoles: Equatable {
    let player: String
    let playerAvatar: String
    let heroine: String
    let heroineAvatar: String
    let generation: Int
}

/// All coordinates are in the flipped cell, including the inter-message gap.
struct NativeRowLayout: Equatable {
    var avatar = CGRect.zero, header = CGRect.zero, card = CGRect.zero, prose = CGRect.zero
    var variant = CGRect.zero, accent = CGRect.zero, divider = CGRect.zero
    var height: CGFloat = 0

    @MainActor init(row: NativeTranscriptRow, document: NativeProseDocument, style: NativeReaderStyle, width: CGFloat) {
        let column = max(40, min(width - 56, 780))
        let left = (width - column) / 2
        let editorial = style.editorial
        var x = left, w = column, y: CGFloat = 0, padX: CGFloat = 0, padY: CGFloat = 0
        switch row.kind {
        case .heroine, .streaming:
            let side: CGFloat = editorial ? 24 : 40
            x += editorial ? 6 : 52
            w = max(40, column - (editorial ? 12 : 92))
            avatar = CGRect(x: editorial ? x : left, y: 0, width: side, height: side)
            let headX = editorial ? avatar.maxX + 9 : x
            header = CGRect(x: headX, y: 0, width: max(0, x + w - headX), height: 24)
            y = header.maxY + (editorial ? 14 : 7)
            padX = editorial ? 0 : 18
            padY = editorial ? 0 : 16
        case .player:
            if editorial {
                x += 36
                w = max(40, column - 36)
                padX = 28
                avatar = CGRect(x: x + padX, y: 11, width: 20, height: 20)
                header = CGRect(x: avatar.maxX + 7, y: 9, width: max(0, w - padX - 41), height: 24)
                y = header.maxY + 6
            } else {
                let cap = max(70, min(560, column - 46))
                let right = left + column - 46
                padX = 15
                padY = 11
                w = min(cap, max(40, document.naturalWidth) + 2 * padX)
                x = right - w
                avatar = CGRect(x: right + 10, y: 2, width: 36, height: 36)
                header = CGRect(x: right - cap, y: 0, width: cap, height: 24)
                y = header.maxY + 6
            }
        case .recap:
            padX = 22
            header = CGRect(x: x + padX, y: 46, width: max(0, w - 2 * padX), height: 20)
            y = header.maxY + 14
        case .save:
            w = max(40, min(404, column - 48))
            x = (width - w) / 2
            padX = 12
            header = CGRect(x: x + padX, y: 16, width: max(0, w - 2 * padX), height: 20)
            y = header.maxY + 6
        case .system: break
        }

        let rightPad: CGFloat = row.kind == .player && editorial ? 14 : padX
        let textWidth = max(40, w - padX - rightPad)
        let textHeight = NativeProseCache.height(of: document, width: textWidth)
        prose = CGRect(x: x + padX, y: y + padY, width: textWidth, height: textHeight)
        card = CGRect(x: x, y: y, width: w, height: textHeight + 2 * padY)
        switch row.kind {
        case .player where editorial:
            card = CGRect(x: x, y: 0, width: w, height: prose.maxY + 11)
            accent = CGRect(x: x + 14, y: 11, width: 2, height: card.height - 22)
        case .recap:
            card = CGRect(x: x, y: 24, width: w, height: prose.maxY + 22 - 24)
            accent = CGRect(x: x + 1, y: 34, width: 2, height: card.height - 20)
        case .save:
            card = CGRect(x: x, y: 4, width: w, height: prose.maxY + 12 - 4)
            divider = CGRect(x: left, y: card.midY, width: column, height: 1)
        default: break
        }
        var bottom = max(card.maxY, avatar.maxY)
        if case .message(let message) = row, row.kind == .heroine, message.variants.count > 1 {
            variant = CGRect(x: x, y: bottom + (editorial ? 14 : 7), width: w, height: 24)
            bottom = variant.maxY
        }
        height = ceil(bottom + (editorial ? 30 : 22))
    }
}
