import Foundation
@preconcurrency import Speech
@preconcurrency import AVFoundation

// speech-helper — local, on-device speech recognition sidecar for Claude Desktop Local.
// Built on Apple SpeechAnalyzer + DictationTranscriber (macOS 26+): uses the same on-device ML models
// as system Dictation. Reads raw linear16 PCM from stdin and writes newline-delimited JSON events
// (ready / partial / final / error / done). Emits streaming:true so dictation-server trusts its
// final/partial boundaries instead of text heuristics.

let emitLock = NSLock()
func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    emitLock.lock()
    defer { emitLock.unlock() }
    FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
}

func fail(_ code: String, _ message: String) -> Never {
    emit(["type": "error", "code": code, "message": message])
    exit(2)
}

func logErr(_ s: String) {
    FileHandle.standardError.write(("[helper-dt] " + s + "\n").data(using: .utf8)!)
}

@main
struct SpeechHelperDT {
    static func main() async {
        var requestedLanguage: String? = nil
        var sampleRate: Double = 16000
        var beam = 0
        var preset = "progressiveLongDictation"
        let envLocaleOverride = ProcessInfo.processInfo.environment["CLAUDE_LOCAL_ASR_LOCALE"]
        var argIter = CommandLine.arguments.dropFirst().makeIterator()
        while let a = argIter.next() {
            if a == "--language" { requestedLanguage = argIter.next() }
            else if a == "--sample-rate", let v = argIter.next(), let d = Double(v), d >= 8000, d <= 48000 { sampleRate = d }
            else if a == "--beam", let v = argIter.next(), let n = Int(v), n >= 1, n <= 10 { beam = n }
            else if a == "--preset" { if let v = argIter.next() { preset = v } }
        }
        _ = beam

        signal(SIGPIPE, SIG_IGN)
        signal(SIGTERM) { _ in exit(0) }

        guard sampleRate == 16000 else {
            fail("bad_sample_rate", "DictationTranscriber prototype expects 16 kHz mono linear16 input, got \(sampleRate)")
        }

        let supported = await DictationTranscriber.supportedLocales
        func match(_ raw: String?) -> Locale? {
            guard let raw, !raw.isEmpty else { return nil }
            let low = raw.lowercased().replacingOccurrences(of: "_", with: "-")
            if let exact = supported.first(where: { $0.identifier.lowercased().replacingOccurrences(of: "_", with: "-") == low }) { return exact }
            let prefix = low.split(separator: "-").first.map(String.init) ?? low
            let sorted = supported.sorted { $0.identifier < $1.identifier }
            if let p = sorted.first(where: { $0.identifier.lowercased().hasPrefix(prefix + "_") || $0.identifier.lowercased().hasPrefix(prefix + "-") }) { return p }
            return nil
        }
        var localeSource = "fallback"
        var chosen: Locale? = nil
        if let l = match(envLocaleOverride) { chosen = l; localeSource = "env" }
        else if let sys = Locale.preferredLanguages.first(where: { match($0) != nil }) { chosen = match(sys); localeSource = "system:\(sys)" }
        else if let l = match(requestedLanguage) { chosen = l; localeSource = "requested" }
        else if let l = match(Locale.current.identifier) { chosen = l; localeSource = "current" }
        if chosen == nil {
            if let l = match("en-US") { chosen = l; localeSource = "fallback" }
        }
        guard let locale = chosen else { fail("no_recognizer", "No DictationTranscriber locale available") }
        let requestedDesc = requestedLanguage ?? "-"
        logErr("locale=\(locale.identifier) source=\(localeSource) requested=\(requestedDesc) env=\(envLocaleOverride ?? "-")")

        let transcriber: DictationTranscriber
        switch preset {
        case "progressiveShortDictation": transcriber = DictationTranscriber(locale: locale, preset: .progressiveShortDictation)
        case "longDictation": transcriber = DictationTranscriber(locale: locale, preset: .longDictation)
        case "shortDictation": transcriber = DictationTranscriber(locale: locale, preset: .shortDictation)
        case "progressiveLongDictation": transcriber = DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
        case "custom": transcriber = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [.volatileResults, .frequentFinalization], attributeOptions: [])
        default: transcriber = DictationTranscriber(locale: locale, preset: .progressiveLongDictation)
        }

        let installed = await DictationTranscriber.installedLocales
        let isInstalled = installed.contains { $0.identifier == locale.identifier }
        logErr("installed=\(isInstalled) installedCount=\(installed.count) preset=\(preset)")
        if !isInstalled {
            do {
                if let req = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                    logErr("downloading speech asset for \(locale.identifier)")
                    try await req.downloadAndInstall()
                    logErr("speech asset installed")
                }
            } catch {
                fail("asset_install_failed", "\(error)")
            }
        }

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let converter: AnalyzerInputConverter
        do {
            converter = try await AnalyzerInputConverter.converter(compatibleWith: [transcriber])
        } catch {
            fail("converter_failed", "\(error)")
        }
        let inputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!

        let (inputStream, inputContinuation) = AsyncStream<AnalyzerInput>.makeStream()

        final class Feeder: @unchecked Sendable {
            let converter: AnalyzerInputConverter
            let format: AVAudioFormat
            let continuation: AsyncStream<AnalyzerInput>.Continuation
            init(converter: AnalyzerInputConverter, format: AVAudioFormat, continuation: AsyncStream<AnalyzerInput>.Continuation) {
                self.converter = converter; self.format = format; self.continuation = continuation
            }
            func run() async {
                let fd = FileHandle.standardInput.fileDescriptor
                var buf = [UInt8](repeating: 0, count: 8192)
                var leftover = Data()
                var totalSamples = 0
                while true {
                    let n = read(fd, &buf, buf.count)
                    if n <= 0 { break }
                    leftover.append(buf, count: n)
                    let usable = (leftover.count / 2) * 2
                    if usable == 0 { continue }
                    let bytes = [UInt8](leftover.prefix(usable))
                    leftover.removeFirst(usable)
                    var offset = 0
                    while offset < usable {
                        let frames = min(2048, (usable - offset) / 2)
                        guard let pb = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { break }
                        pb.frameLength = AVAudioFrameCount(frames)
                        let dst = pb.floatChannelData![0]
                        for i in 0..<frames {
                            let raw = UInt16(bytes[offset + i * 2]) | (UInt16(bytes[offset + i * 2 + 1]) << 8)
                            dst[i] = Float(Int16(bitPattern: raw)) / 32768.0
                        }
                        do {
                            let inputs = try converter.convert(pb, at: nil)
                            for inp in inputs { continuation.yield(inp) }
                        } catch { logErr("convert error: \(error)") }
                        offset += frames * 2
                        totalSamples += frames
                    }
                }
                do {
                    for inp in try converter.flush() { continuation.yield(inp) }
                } catch { logErr("flush error: \(error)") }
                continuation.finish()
                logErr("stdin EOF, samples=\(totalSamples) (\(Double(totalSamples) / 16000.0)s)")
            }
        }

        let feeder = Feeder(converter: converter, format: inputFormat, continuation: inputContinuation)

        emit(["type": "ready", "locale": locale.identifier, "sampleRate": 16000, "onDevice": true, "auth": "analyzer", "source": localeSource, "streaming": true])
        logErr("ready, supported=\(supported.count)")

        let resultsTask = Task {
            var lastPartial = ""
            do {
                for try await result in transcriber.results {
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    let range = result.range
                    let start = CMTimeGetSeconds(range.start)
                    let dur = CMTimeGetSeconds(range.duration)
                    let fin = result.isFinal
                    logErr("result final=\(fin) range=\(String(format: "%.2f", start))+\(String(format: "%.2f", dur)) text=\(text.prefix(100))")
                    if fin {
                        if !text.isEmpty {
                            lastPartial = ""
                            emit(["type": "final", "text": text])
                        }
                    } else if !text.isEmpty {
                        if text != lastPartial {
                            lastPartial = text
                            emit(["type": "partial", "text": text])
                        }
                    }
                }
            } catch {
                logErr("results error: \(error)")
                emit(["type": "error", "code": "recognizer_error", "message": "\(error)"])
            }
        }

        let feedTask = Task.detached(priority: .userInitiated) { await feeder.run() }

        do {
            _ = try await analyzer.analyzeSequence(inputStream)
            try await analyzer.finalizeAndFinishThroughEndOfInput()
        } catch {
            logErr("analysis error: \(error)")
            emit(["type": "error", "code": "analyzer_error", "message": "\(error)"])
        }
        await feedTask.value
        await resultsTask.value
        logErr("done")
        emit(["type": "done"])
        exit(0)
    }
}
