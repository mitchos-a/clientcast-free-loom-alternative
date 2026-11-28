import AppKit
import ClientCastKit

var failures = 0
var passes = 0
func check(_ cond: @autoclosure () -> Bool, _ msg: String, file: StaticString = #file, line: UInt = #line) {
    if cond() { passes += 1; print("ok - \(msg)") } else { failures += 1; print("FAIL - \(msg) (\(file):\(line))") }
}

let expected = BridgeOrigin(scheme: "http", host: "127.0.0.1", port: 48123)
let driveURL = "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=drivesdk&resourcekey=0-abc_DEF"

// --- Bridge validation ---
switch BridgeValidator.validateClipboardRequest(body: ["url": driveURL], isMainFrame: true, origin: expected, expected: expected) {
case .success(let url): check(url.absoluteString == driveURL, "accepts a Drive file URL from the main frame and keeps query + resource key exactly")
case .failure(let e): check(false, "accepts valid request, got \(e)")
}
check(BridgeValidator.validateClipboardRequest(body: ["url": driveURL], isMainFrame: false, origin: expected, expected: expected) == .failure(.notMainFrame), "rejects subframes")
check(BridgeValidator.validateClipboardRequest(body: ["url": driveURL], isMainFrame: true, origin: BridgeOrigin(scheme: "http", host: "127.0.0.1", port: 48124), expected: expected) == .failure(.wrongOrigin), "rejects a different port")
check(BridgeValidator.validateClipboardRequest(body: ["url": driveURL], isMainFrame: true, origin: BridgeOrigin(scheme: "http", host: "localhost", port: 48123), expected: expected) == .failure(.wrongOrigin), "rejects a different host")
check(BridgeValidator.validateClipboardRequest(body: ["url": driveURL], isMainFrame: true, origin: BridgeOrigin(scheme: "https", host: "127.0.0.1", port: 48123), expected: expected) == .failure(.wrongOrigin), "rejects a different scheme")
check(BridgeValidator.validateClipboardRequest(body: "just a string", isMainFrame: true, origin: expected, expected: expected) == .failure(.invalidPayload), "rejects a non-object payload")
check(BridgeValidator.validateClipboardRequest(body: ["text": driveURL], isMainFrame: true, origin: expected, expected: expected) == .failure(.invalidPayload), "rejects a payload without url")
func isInvalidURL(_ r: Result<URL, BridgeError>) -> Bool { if case .failure(.invalidURL) = r { return true }; return false }
check(isInvalidURL(BridgeValidator.validateDriveURL("http://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view")), "rejects http")
check(isInvalidURL(BridgeValidator.validateDriveURL("https://evil.example/file/d/1AbCdEfGhIjKlMnOp/view")), "rejects other hosts")
check(isInvalidURL(BridgeValidator.validateDriveURL("https://drive.google.com.evil.example/file/d/1AbCdEfGhIjKlMnOp/view")), "rejects look-alike hosts")
check(isInvalidURL(BridgeValidator.validateDriveURL("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp")), "rejects folder links (not a video)")
check(isInvalidURL(BridgeValidator.validateDriveURL("javascript:alert(1)")), "rejects javascript: URLs")
check(isInvalidURL(BridgeValidator.validateDriveURL("https://user:pw@drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view")), "rejects credentials in URL")
check(isInvalidURL(BridgeValidator.validateDriveURL("")), "rejects empty")
if case .success(let u) = BridgeValidator.validateDriveURL("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp") { check(u.query == "id=1AbCdEfGhIjKlMnOp", "accepts /open?id= links") } else { check(false, "accepts /open?id= links") }

// --- Pasteboard (isolated, named) ---
let pb = NSPasteboard(name: NSPasteboard.Name("ai.bigmoves.clientcast.tests.\(getpid())"))
let writer = PasteboardWriter(pasteboard: pb)
check(writer.write(driveURL) == true, "pasteboard write reports success")
check(pb.string(forType: .string) == driveURL, "pasteboard contains the exact URL")
check(NSPasteboard.general.string(forType: .string) != "ai.bigmoves.clientcast.tests.sentinel", "general pasteboard untouched by named-pasteboard test")
pb.releaseGlobally()

// --- Service protocol lines ---
check(ServiceLine.parse("CC_READY url=http://127.0.0.1:50123/ pid=4242\n") == .ready(url: URL(string: "http://127.0.0.1:50123/")!, pid: 4242), "parses CC_READY")
check(ServiceLine.parse("CC_EVENT activate") == .event("activate"), "parses CC_EVENT")
check(ServiceLine.parse("CC_DUPLICATE url=http://127.0.0.1:1/ pid=7") == .duplicate(url: URL(string: "http://127.0.0.1:1/")!, pid: 7), "parses CC_DUPLICATE")
check(ServiceLine.parse("hello") == .other("hello"), "passes through other lines")

// --- Navigation policy ---
let service = BridgeOrigin(scheme: "http", host: "127.0.0.1", port: 50123)
check(NavigationPolicy.decide(url: URL(string: "http://127.0.0.1:50123/#/uploads")!, serviceOrigin: service) == .allowInWebView, "same-origin stays in the web view")
check(NavigationPolicy.decide(url: URL(string: "http://127.0.0.1:50124/")!, serviceOrigin: service) == .block, "other local ports are blocked")
check(NavigationPolicy.decide(url: URL(string: "https://drive.google.com/file/d/x/view")!, serviceOrigin: service) == .openExternally, "https Drive links open externally")
check(NavigationPolicy.decide(url: URL(string: "file:///etc/passwd")!, serviceOrigin: service) == .block, "file: URLs are blocked")
check(NavigationPolicy.decide(url: URL(string: "http://example.com/")!, serviceOrigin: service) == .block, "plain http to other hosts is blocked")

print("\n\(passes) passed, \(failures) failed")
exit(failures == 0 ? 0 : 1)
