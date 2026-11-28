import Foundation

/// Lines the Node service prints on stdout for the shell.
public enum ServiceLine: Equatable {
    case ready(url: URL, pid: Int32)
    case duplicate(url: URL?, pid: Int32?)
    case event(String)
    case browser(URL)
    case other(String)

    public static func parse(_ raw: String) -> ServiceLine {
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        func field(_ name: String) -> String? {
            for part in line.split(separator: " ") where part.hasPrefix("\(name)=") { return String(part.dropFirst(name.count + 1)) }
            return nil
        }
        if line.hasPrefix("CC_READY "), let u = field("url"), let url = URL(string: u), let p = field("pid"), let pid = Int32(p) { return .ready(url: url, pid: pid) }
        if line.hasPrefix("CC_DUPLICATE") { return .duplicate(url: field("url").flatMap(URL.init(string:)), pid: field("pid").flatMap(Int32.init)) }
        if line.hasPrefix("CC_EVENT ") { return .event(String(line.dropFirst("CC_EVENT ".count))) }
        if line.hasPrefix("CC_BROWSER "), let url = URL(string: String(line.dropFirst("CC_BROWSER ".count))) { return .browser(url) }
        return .other(line)
    }
}

/// Where a navigation requested by the web view should go.
public enum NavigationDecision: Equatable { case allowInWebView, openExternally, block }

public enum NavigationPolicy {
    public static func decide(url: URL, serviceOrigin: BridgeOrigin?) -> NavigationDecision {
        guard let scheme = url.scheme?.lowercased() else { return .block }
        if scheme == "about" || scheme == "blob" { return .allowInWebView }
        if let origin = BridgeOrigin(url: url), let service = serviceOrigin, origin == service { return .allowInWebView }
        if scheme == "https" { return .openExternally }
        return .block
    }
}

/// Snapshot the shell writes next to the service data (no secrets).
public struct ShellState: Codable, Equatable {
    public var appPid: Int32
    public var servicePid: Int32?
    public var url: String?
    public var windowVisible: Bool
    public var updatedAt: String
    public init(appPid: Int32, servicePid: Int32?, url: String?, windowVisible: Bool, updatedAt: String) {
        self.appPid = appPid; self.servicePid = servicePid; self.url = url; self.windowVisible = windowVisible; self.updatedAt = updatedAt
    }
}
