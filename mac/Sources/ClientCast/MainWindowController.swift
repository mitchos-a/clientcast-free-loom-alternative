import AppKit
import WebKit
import ClientCastKit

enum ExternalOpener {
    /// Open in Google Chrome when installed, otherwise the default browser.
    static func open(_ url: URL) {
        let ws = NSWorkspace.shared
        if let chrome = ws.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            ws.open([url], withApplicationAt: chrome, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
        } else {
            ws.open(url)
        }
    }
}

final class MainWindowController: NSWindowController, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    private var webView: WKWebView!
    private(set) var serviceOrigin: BridgeOrigin?
    private var token = ""
    private var serviceURL: URL?
    var onVisibilityChange: (() -> Void)?
    var isVisible: Bool { window?.isVisible ?? false }

    init() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1120, height: 780),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "ClientCast"
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 820, height: 560)
        window.center()
        window.setFrameAutosaveName("ClientCastMainWindow")
        super.init(window: window)
        window.delegate = self

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let ucc = WKUserContentController()
        ucc.addScriptMessageHandler(self, contentWorld: .page, name: "clipboard")
        ucc.addScriptMessageHandler(self, contentWorld: .page, name: "chooseFile")
        config.userContentController = ucc
        let wv = WKWebView(frame: window.contentView!.bounds, configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        window.contentView?.addSubview(wv)
        webView = wv
        showPlaceholder("Starting the ClientCast service…")
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func load(url: URL, token: String) {
        self.token = token
        serviceURL = url
        serviceOrigin = BridgeOrigin(url: url)
        var req = URLRequest(url: url)
        req.setValue(token, forHTTPHeaderField: "X-ClientCast-Token")
        req.cachePolicy = .reloadIgnoringLocalCacheData
        webView.load(req)
    }

    func navigate(hash: String) {
        guard serviceOrigin != nil else { return }
        webView.evaluateJavaScript("location.hash = '\(hash)';", completionHandler: nil)
    }

    func showPlaceholder(_ message: String) {
        serviceOrigin = nil
        let safe = message.replacingOccurrences(of: "<", with: "&lt;")
        let html = "<!doctype html><meta charset='utf-8'><body style='font:15px -apple-system,system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:#444;background:#f6f7fb'><div>\(safe)</div></body>"
        webView.loadHTMLString(html, baseURL: nil)
    }

    func show() { window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true); onVisibilityChange?() }
    func hide() { window?.orderOut(nil); onVisibilityChange?() }

    // Closing the window hides it; the service keeps running.
    func windowShouldClose(_ sender: NSWindow) -> Bool { hide(); return false }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if navigationAction.targetFrame == nil { openExternally(url); decisionHandler(.cancel); return }
        switch NavigationPolicy.decide(url: url, serviceOrigin: serviceOrigin) {
        case .allowInWebView: decisionHandler(.allow)
        case .openExternally: openExternally(url); decisionHandler(.cancel)
        case .block: decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { openExternally(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        // A newer navigation superseded this one (e.g. the service URL replacing the
        // "Starting…" placeholder). Showing a placeholder here would cancel the live load.
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        ShellLog.write("Web UI failed to load: \(error.localizedDescription)")
        guard serviceURL != nil else { return }
        showPlaceholder("Waiting for the ClientCast service… (\(error.localizedDescription))")
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self, self.serviceOrigin == nil, let url = self.serviceURL else { return }
            self.load(url: url, token: self.token)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let url = webView.url, url.scheme == "http" { ShellLog.write("Web UI loaded \(url.absoluteString)") }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ShellLog.write("Web content process terminated; reloading")
        if let url = serviceURL { load(url: url, token: token) } else { showPlaceholder("Reloading…") }
    }

    private func openExternally(_ url: URL) {
        guard NavigationPolicy.decide(url: url, serviceOrigin: nil) == .openExternally else { return }
        ExternalOpener.open(url)
    }

    // MARK: <input type=file>

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard let window = self.window else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { resp in completionHandler(resp == .OK ? panel.urls : nil) }
    }

    // MARK: Native bridges (clipboard, file chooser)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let fi = message.frameInfo
        let origin = BridgeOrigin(scheme: fi.securityOrigin.protocol, host: fi.securityOrigin.host, port: fi.securityOrigin.port)
        guard let expected = serviceOrigin else { replyHandler(["ok": false, "error": "The service is not ready"], nil); return }
        switch message.name {
        case "clipboard":
            switch BridgeValidator.validateClipboardRequest(body: message.body, isMainFrame: fi.isMainFrame, origin: origin, expected: expected) {
            case .success(let url):
                let ok = PasteboardWriter().write(url.absoluteString)
                replyHandler(ok ? ["ok": true] : ["ok": false, "error": "The clipboard did not accept the link"], nil)
            case .failure(let err):
                ShellLog.write("clipboard bridge rejected: \(err.description)")
                replyHandler(["ok": false, "error": err.description], nil)
            }
        case "chooseFile":
            if let err = BridgeValidator.validateFrame(isMainFrame: fi.isMainFrame, origin: origin, expected: expected) {
                replyHandler(["cancelled": true, "error": err.description], nil); return
            }
            guard let window = self.window else { replyHandler(["cancelled": true], nil); return }
            let panel = NSOpenPanel()
            panel.message = (message.body as? [String: Any])?["title"] as? String ?? "Choose the recording file"
            panel.canChooseDirectories = false
            panel.allowsMultipleSelection = false
            panel.resolvesAliases = false
            panel.beginSheetModal(for: window) { resp in
                if resp == .OK, let url = panel.url { replyHandler(["path": url.path], nil) } else { replyHandler(["cancelled": true], nil) }
            }
        default:
            replyHandler(nil, "Unknown message")
        }
    }
}
