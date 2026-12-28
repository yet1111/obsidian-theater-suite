import SwiftUI
import ZhijianCore

struct ArchiveProposalSheet: View {
    let store: TheaterStore
    let palette: AtmospherePalette

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("结构化 ((存档)) 预演").font(.system(size: 21, weight: .semibold, design: .serif))
                Spacer()
                ObsidianIconButton(systemImage: "xmark", help: "关闭存档预演",
                                   isDisabled: store.isCommittingArchive, palette: palette, action: store.closeArchiveSheet)
            }
            ObsidianHairline(palette: palette)
            if store.archiveLoading {
                HStack(spacing: 12) {
                    ProgressView().controlSize(.small)
                    Text("正在生成结构化存档提案…")
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let proposal = store.archiveProposal {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        storyCard(proposal)
                        changesCard(proposal.preview)
                        budgetCard(proposal.preview)
                    }
                }
            } else {
                Spacer()
            }
            if !store.archiveError.isEmpty {
                Label(store.archiveError, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(Color(rgb: palette.danger)).font(.callout).textSelection(.enabled)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(rgb: palette.danger, opacity: 0.12), in: RoundedRectangle(cornerRadius: 8))
            }
            ObsidianHairline(palette: palette)
            actions
        }
        .padding(20).frame(width: 560, height: 540)
        .background(ObsidianBackdropStage(store: store, palette: palette))
        .foregroundStyle(Color(rgb: palette.ink)).tint(Color(rgb: palette.accent))
        .interactiveDismissDisabled(store.isCommittingArchive)
    }

    private func storyCard(_ proposal: ArchiveProposal) -> some View {
        ObsidianGlassCard(palette: palette, strong: true, highlightEdge: .leading, edgeTint: palette.accent) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    ObsidianSectionLabel(title: "剧情存档", systemImage: "archivebox", palette: palette)
                    Spacer()
                    ObsidianTag(text: "v\(proposal.newVersion)", tint: palette.accent, palette: palette)
                }
                row("覆盖回合", "\(proposal.coveredTurns.count) 回合")
                row("故事日期", proposal.preview.storyDate)
                row("当前停点", proposal.preview.stopPoint)
            }
        }
    }

    private func changesCard(_ preview: ArchivePreview) -> some View {
        ObsidianGlassCard(palette: palette) {
            VStack(alignment: .leading, spacing: 10) {
                ObsidianSectionLabel(title: "拟写入变更", systemImage: "list.bullet", palette: palette)
                row("历史记录条目", preview.historyEntry)
                row("关系追加", preview.relationsAppend)
                row("约定变更", preview.hasArrangementsUpdate ? "有" : "无")
                row("状态与记忆操作", "\(preview.ops.count) 项")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func budgetCard(_ preview: ArchivePreview) -> some View {
        ObsidianGlassCard(palette: palette, padding: 12) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    ObsidianSectionLabel(title: "剧情记录容量", palette: palette)
                    Spacer()
                    Text("\(preview.recordBytes) / \(preview.recordBudgetBytes) B").font(.caption.monospacedDigit())
                }
                let total = max(1, preview.recordBudgetBytes)
                ProgressView(value: Double(min(total, max(0, preview.recordBytes))), total: Double(total))
                    .tint(Color(rgb: preview.recordBytes > preview.recordBudgetBytes ? palette.danger : palette.accent))
                    .accessibilityLabel("剧情记录容量")
            }
        }
    }

    private func row(_ title: String, _ value: String) -> some View {
        ObsidianKeyValueRow(title: title, value: value.isEmpty ? "无" : value, titleWidth: 94, palette: palette)
    }

    private var actions: some View {
        HStack {
            ObsidianPillButton(title: "取消", isDisabled: store.isCommittingArchive,
                               palette: palette, action: store.closeArchiveSheet)
                .keyboardShortcut(.cancelAction)
            Spacer()
            ObsidianPillButton(title: "重新预演", systemImage: "arrow.clockwise",
                               isDisabled: store.archiveLoading || store.isCommittingArchive || !store.canCompose,
                               palette: palette) { Task { await store.proposeArchive() } }
            ObsidianPillButton(title: store.isCommittingArchive ? "正在写入…" : "确认写入 WAL",
                               systemImage: "archivebox", style: .primary, isDisabled: !store.canCommitArchive,
                               palette: palette) { Task { await store.commitArchive() } }
        }
    }
}
