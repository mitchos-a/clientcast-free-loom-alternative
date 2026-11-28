import AppKit

/// Writes plain text to a pasteboard and reports whether the write succeeded.
public struct PasteboardWriter {
    public let pasteboard: NSPasteboard
    public init(pasteboard: NSPasteboard = .general) { self.pasteboard = pasteboard }

    @discardableResult
    public func write(_ string: String) -> Bool {
        pasteboard.clearContents()
        let ok = pasteboard.setString(string, forType: .string)
        guard ok else { return false }
        return pasteboard.string(forType: .string) == string
    }
}
