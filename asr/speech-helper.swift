import Foundation
import Speech
import AVFoundation

// speech-helper — local, on-device speech recognition sidecar for Claude Desktop Local.
//
// Reads raw linear16 (signed 16-bit little-endian) mono PCM from stdin (16 kHz by default),
// feeds it to SFSpeechRecognizer with requiresOnDeviceRecognition = true, and writes
// newline-delimited JSON events to stdout:
//   {"type":"ready"}
//   {"type":"partial","text":"..."}  current segment, still changing
//   {"type":"final","text":"..."}    segment finished (text may be empty)
//   {"type":"error","code":"...","message":"..."}
//   {"type":"done"}
// EOF on stdin means "end of audio": the active segment is finalized and the process exits.
// One helper process per dictation session.

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
}

func fail(_ code: String, _ message: String) -> Never {
    emit(["type": "error", "code": code, "message": message])
    exit(2)
}

func logErr(_ s: String) {
    FileHandle.standardError.write(("[helper] " + s + "\n").data(using: .utf8)!)
}

// ---- arguments ----
var requestedLanguage: String? = nil
var sampleRate: Double = 16000
let envLocaleOverride = ProcessInfo.processInfo.environment["CLAUDE_LOCAL_ASR_LOCALE"]
var argIter = CommandLine.arguments.dropFirst().makeIterator()
while let a = argIter.next() {
    if a == "--language" { requestedLanguage = argIter.next() }
    else if a == "--sample-rate", let v = argIter.next(), let d = Double(v), d >= 8000, d <= 48000 { sampleRate = d }
}

// ---- locale resolution ----
// Precedence: CLAUDE_LOCAL_ASR_LOCALE env override > macOS preferred system language >
// webview-requested language (--language, usually en-US from Claude's own setting) >
// Locale.current > en-US. Only locales supported by SFSpeechRecognizer are accepted.
let supportedLocales = SFSpeechRecognizer.supportedLocales()
func matchLocale(_ lang: String?) -> Locale? {
    guard let raw = lang, !raw.isEmpty else { return nil }
    let low = raw.lowercased().replacingOccurrences(of: "_", with: "-")
    if let exact = supportedLocales.first(where: { $0.identifier.lowercased() == low }) { return exact }
    let prefix = low.split(separator: "-").first.map(String.init) ?? low
    let sorted = supportedLocales.sorted(by: { $0.identifier < $1.identifier })
    if let p = sorted.first(where: { $0.identifier.lowercased().hasPrefix(prefix + "-") }) { return p }
    if let p = sorted.first(where: { $0.identifier.lowercased() == prefix }) { return p }
    return nil
}
var localeSource = "fallback"
var chosenLocale: Locale? = nil
if let l = matchLocale(envLocaleOverride) {
    chosenLocale = l
    localeSource = "env"
} else if let systemLang = Locale.preferredLanguages.first(where: { matchLocale($0) != nil }) {
    chosenLocale = matchLocale(systemLang)
    localeSource = "system:\(systemLang)"
} else if let l = matchLocale(requestedLanguage) {
    chosenLocale = l
    localeSource = "requested"
} else if let l = matchLocale(Locale.current.identifier) {
    chosenLocale = l
    localeSource = "current"
}
if chosenLocale == nil {
    chosenLocale = Locale(identifier: "en-US")
    localeSource = "fallback"
}
let locale = chosenLocale!
logErr("resolved locale=\(locale.identifier) source=\(localeSource) requested=\(requestedLanguage ?? "-") env=\(envLocaleOverride ?? "-") preferred=\(Locale.preferredLanguages.prefix(3).joined(separator: ","))")

// ---- TCC: speech recognition authorization (prompt is attributed to the host app) ----
let authSem = DispatchSemaphore(value: 0)
var authStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined
SFSpeechRecognizer.requestAuthorization { st in
    authStatus = st
    authSem.signal()
}
if authSem.wait(timeout: .now() + 180) == .timedOut {
    fail("auth_timeout", "Speech recognition authorization timed out")
}
switch authStatus {
case .authorized: break
case .denied: fail("not_authorized", "Speech recognition permission was denied")
case .restricted: fail("restricted", "Speech recognition is restricted on this system")
case .notDetermined: fail("not_determined", "Speech recognition permission was not granted")
@unknown default: fail("unknown_auth", "Unknown speech recognition authorization status")
}

guard let recognizer = SFSpeechRecognizer(locale: locale) else {
    fail("no_recognizer", "No speech recognizer for locale \(locale.identifier)")
}
// Capabilities + auth diagnostics. Prefer strictly on-device recognition, but fall back to the
// system recognizer when the chosen locale has no on-device model (e.g. some languages).
let onDeviceSupported = recognizer.supportsOnDeviceRecognition
let useOnDevice = onDeviceSupported
var authName = "unknown"
switch authStatus {
case .authorized: authName = "authorized"
case .denied: authName = "denied"
case .restricted: authName = "restricted"
case .notDetermined: authName = "not_determined"
@unknown default: authName = "unknown"
}
if let env = envLocaleOverride, !env.isEmpty, matchLocale(env) == nil {
    logErr("CLAUDE_LOCAL_ASR_LOCALE=\(env) is not supported by SFSpeechRecognizer; using \(locale.identifier)")
}
logErr("locale=\(locale.identifier) source=\(localeSource) requested=\(requestedLanguage ?? "-") env=\(envLocaleOverride ?? "-") auth=\(authName) available=\(recognizer.isAvailable) onDeviceSupported=\(onDeviceSupported) usingOnDevice=\(useOnDevice) supportedCount=\(supportedLocales.count)")
if !onDeviceSupported {
    logErr("on-device recognition unavailable for \(locale.identifier); falling back to default (non-on-device) recognition")
}

let audioFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!

// All mutable state below is only touched on stateQueue.
let stateQueue = DispatchQueue(label: "local.asr.state")
var activeRequest: SFSpeechAudioBufferRecognitionRequest?
var activeTask: SFSpeechRecognitionTask?
var leftover = Data()
var lastPartial = ""
var closing = false
var done = false

func finish() {
    guard !done else { return }
    done = true
    emit(["type": "done"])
    exit(0)
}

func handleResult(req: SFSpeechAudioBufferRecognitionRequest, result: SFSpeechRecognitionResult?, error: Error?) {
    guard !done, req === activeRequest else { return }
    if let r = result {
        let text = r.bestTranscription.formattedString
        if r.isFinal {
            activeRequest = nil
            activeTask = nil
            lastPartial = ""
            emit(["type": "final", "text": text])
            if closing { finish() }
            return
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed != lastPartial && !closing {
            lastPartial = trimmed
            emit(["type": "partial", "text": text])
        }
        return
    }
    if error != nil {
        let desc = error?.localizedDescription ?? "recognition failed"
        activeRequest = nil
        activeTask = nil
        if closing {
            // End of audio can surface "no speech"/"cancelled"; keep whatever we heard.
            if !lastPartial.isEmpty { emit(["type": "final", "text": lastPartial]) }
            finish()
        } else {
            // Mid-session recognizer hiccups (silence/no-speech timeouts, transient on-device
            // errors) must not tear down the dictation session; surface a recoverable error for
            // logging and start a fresh segment on the next audio chunk.
            logErr("recognizer recoverable error: \(desc)")
            emit(["type": "error", "code": "recognizer_error", "message": desc, "recoverable": true])
        }
    }
}

func startSegment() {
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.shouldReportPartialResults = true
    req.requiresOnDeviceRecognition = useOnDevice
    req.taskHint = .dictation
    if #available(macOS 13.0, *) { req.addsPunctuation = true }
    activeRequest = req
    lastPartial = ""
    activeTask = recognizer.recognitionTask(with: req) { result, error in
        stateQueue.async { handleResult(req: req, result: result, error: error) }
    }
}

func appendData(_ data: Data) {
    guard !closing, !done else { return }
    leftover.append(data)
    let usable = (leftover.count / 2) * 2
    if usable == 0 { return }
    let bytes = [UInt8](leftover.prefix(usable))
    leftover.removeFirst(usable)
    var offset = 0
    while offset < usable {
        let frames = min(4096, (usable - offset) / 2)
        guard let buf = AVAudioPCMBuffer(pcmFormat: audioFormat, frameCapacity: AVAudioFrameCount(frames)) else { break }
        buf.frameLength = AVAudioFrameCount(frames)
        bytes.withUnsafeBufferPointer { src in
            let base = src.baseAddress! + offset
            let dst = buf.floatChannelData![0]
            for i in 0..<frames {
                let raw = UInt16(base[i * 2]) | (UInt16(base[i * 2 + 1]) << 8)
                dst[i] = Float(Int16(bitPattern: raw)) / 32768.0
            }
        }
        if activeRequest == nil { startSegment() }
        activeRequest?.append(buf)
        offset += frames * 2
    }
}

func endOfAudio() {
    guard !closing else { return }
    closing = true
    leftover.removeAll()
    if let req = activeRequest {
        req.endAudio()
    } else {
        finish()
    }
    stateQueue.asyncAfter(deadline: .now() + 4.0) {
        if !done {
            if !lastPartial.isEmpty { emit(["type": "final", "text": lastPartial]) }
            finish()
        }
    }
}

// ---- stdin: raw PCM ----
let inHandle = FileHandle.standardInput
inHandle.readabilityHandler = { fh in
    let d = fh.availableData
    if d.isEmpty {
        fh.readabilityHandler = nil
        stateQueue.async { endOfAudio() }
    } else {
        stateQueue.async { appendData(d) }
    }
}

// Ignore SIGPIPE / SIGTERM gracefully
signal(SIGPIPE, SIG_IGN)
signal(SIGTERM) { _ in exit(0) }

emit(["type": "ready", "locale": locale.identifier, "sampleRate": sampleRate, "onDevice": useOnDevice, "auth": authName, "source": localeSource])
dispatchMain()
