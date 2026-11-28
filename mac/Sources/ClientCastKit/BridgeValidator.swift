import Foundation

/// The security origin of the frame that posted a message.
public struct BridgeOrigin: Equatable {
    public let scheme: String
    public let host: String
    public let port: Int
    public init(scheme: String, host: String, port: Int) { self.scheme = scheme; self.host = host; self.port = port }
    public init?(url: URL) {
        guard let scheme = url.scheme, let host = url.host else { return nil }
        self.scheme = scheme; self.host = host; self.port = url.port ?? (scheme == "https" ? 443 : 80)
    }
}

public enum BridgeError: Error, Equatable, CustomStringConvertible {
    case notMainFrame
    case wrongOrigin
    case invalidPayload
    case invalidURL(String)

    public var description: String {
        switch self {
        case .notMainFrame: return "Copy requests are only accepted from the app's main page"
        case .wrongOrigin: return "Copy requests are only accepted from the ClientCast page"
        case .invalidPayload: return "Copy request was malformed"
        case .invalidURL(let why): return "Not a Google Drive video link (\(why))"
        }
    }
}

/// Validates native-bridge requests from the WKWebView before any side effect.
public enum BridgeValidator {
    static let idPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{10,}$")

    /// Accepts only https://drive.google.com/file/d/<id>/... (or /open?id=<id>).
    /// Query string and fragment are left untouched so resource keys survive.
    public static func validateDriveURL(_ text: String) -> Result<URL, BridgeError> {
        guard text.count <= 2048, let comps = URLComponents(string: text), let url = comps.url else { return .failure(.invalidURL("unparseable")) }
        guard comps.scheme == "https" else { return .failure(.invalidURL("scheme must be https")) }
        guard comps.host == "drive.google.com" else { return .failure(.invalidURL("host must be drive.google.com")) }
        guard comps.user == nil, comps.password == nil else { return .failure(.invalidURL("credentials in URL")) }
        let parts = comps.path.split(separator: "/").map(String.init)
        if parts.count >= 3, parts[0] == "file", parts[1] == "d", matchesId(parts[2]) { return .success(url) }
        if parts == ["open"], let id = comps.queryItems?.first(where: { $0.name == "id" })?.value, matchesId(id) { return .success(url) }
        return .failure(.invalidURL("path is not a Drive file link"))
    }

    static func matchesId(_ s: String) -> Bool {
        idPattern.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    public static func validateFrame(isMainFrame: Bool, origin: BridgeOrigin, expected: BridgeOrigin) -> BridgeError? {
        if !isMainFrame { return .notMainFrame }
        if origin != expected { return .wrongOrigin }
        return nil
    }

    /// Full validation for a clipboard request: main frame, exact origin, well-formed body, Drive URL.
    public static func validateClipboardRequest(body: Any?, isMainFrame: Bool, origin: BridgeOrigin, expected: BridgeOrigin) -> Result<URL, BridgeError> {
        if let frameError = validateFrame(isMainFrame: isMainFrame, origin: origin, expected: expected) { return .failure(frameError) }
        guard let dict = body as? [String: Any], let text = dict["url"] as? String else { return .failure(.invalidPayload) }
        return validateDriveURL(text)
    }
}
