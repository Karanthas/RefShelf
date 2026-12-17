import SwiftUI
import Translation

private let english = Locale.Language(identifier: "en")
private let chinese = Locale.Language(identifier: "zh-Hans")

@MainActor
final class Translator {
    private var active: Task<Void, Never>?
    private var panel: NSPanel?
    private var cancelPreparation: (() -> Void)?
    private var session: TranslationSession?
    private let cache = NSCache<NSString, NSString>()

    func cancel() {
        active?.cancel()
        session?.cancel()
        cancelPreparation?()
    }

    func translate(_ text: String, in window: NSWindow, reply: @escaping (Any?, String?) -> Void) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return reply(nil, "请先选择英文") }
        cancel()
        cache.countLimit = 32
        if let recent = cache.object(forKey: text as NSString) { return reply(recent as String, nil) }
        active = Task {
            do {
                let status = await LanguageAvailability().status(from: english, to: chinese)
                try Task.checkCancellation()
                guard status != .unsupported else { return reply(nil, "系统不支持英译简中") }
                if status == .supported { try await install(in: window) }
                try Task.checkCancellation()
                let session = TranslationSession(installedSource: english, target: chinese)
                self.session = session
                defer { if self.session === session { self.session = nil } }
                var result = [String]()
                var part = ""
                var parts = [String]()
                text.enumerateSubstrings(in: text.startIndex..., options: .bySentences) { sentence, _, _, _ in
                    guard let sentence else { return }
                    if part.count + sentence.count > 900 && !part.isEmpty { parts.append(part); part = "" }
                    part += sentence
                }
                if !part.isEmpty { parts.append(part) }
                for chunk in parts.isEmpty ? [text] : parts {
                    try Task.checkCancellation()
                    result.append(try await session.translate(chunk).targetText)
                }
                try Task.checkCancellation()
                let translated = result.joined(separator: "\n")
                cache.setObject(translated as NSString, forKey: text as NSString)
                reply(translated, nil)
            } catch is CancellationError {
                reply(nil, "离线划译已取消")
            } catch {
                reply(nil, "离线划译未完成，请检查英中语言包后重试")
            }
        }
    }

    private func install(in window: NSWindow) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let sheet = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 320, height: 144),
                                styleMask: [.titled], backing: .buffered, defer: false)
            sheet.title = "英译简中"
            panel = sheet
            @MainActor func finish(_ result: Result<Void, Error>) {
                guard self.panel === sheet else { return }
                self.panel = nil
                self.cancelPreparation = nil
                window.endSheet(sheet)
                sheet.contentView = nil
                continuation.resume(with: result)
            }
            cancelPreparation = { finish(.failure(CancellationError())) }
            sheet.contentView = NSHostingView(rootView:
                VStack(spacing: 18) {
                    ProgressView("准备离线语言包")
                    Button("取消") { finish(.failure(CancellationError())) }
                }.frame(width: 320, height: 144)
                .translationTask(source: english, target: chinese) { session in
                    do {
                        try await session.prepareTranslation()
                        finish(.success(()))
                    } catch { finish(.failure(error)) }
                })
            window.beginSheet(sheet)
        }
    }
}
