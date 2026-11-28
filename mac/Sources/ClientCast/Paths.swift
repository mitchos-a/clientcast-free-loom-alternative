import Foundation

enum Paths {
    static let env = ProcessInfo.processInfo.environment

    static var dataDir: URL {
        if let o = env["CLIENTCAST_DATA_DIR"], !o.isEmpty { return URL(fileURLWithPath: o) }
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("ClientCast", isDirectory: true)
    }

    static func ensureDataDir() {
        let fm = FileManager.default
        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.createDirectory(at: dataDir.appendingPathComponent("logs"), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }

    /// service/server.js: from CLIENTCAST_SERVICE_DIR (development) or the bundle's Resources/service.
    static var serviceEntry: URL? {
        if let dir = env["CLIENTCAST_SERVICE_DIR"], !dir.isEmpty {
            let u = URL(fileURLWithPath: dir).appendingPathComponent("server.js")
            if FileManager.default.fileExists(atPath: u.path) { return u }
        }
        if let res = Bundle.main.resourceURL {
            let u = res.appendingPathComponent("service/server.js")
            if FileManager.default.fileExists(atPath: u.path) { return u }
        }
        let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        for candidate in [cwd.appendingPathComponent("service/server.js"), cwd.appendingPathComponent("../service/server.js")] {
            if FileManager.default.fileExists(atPath: candidate.path) { return candidate.standardizedFileURL }
        }
        return nil
    }

    /// The Node runtime: CLIENTCAST_NODE, the bundled binary, or `env node` for development.
    static var nodeInvocation: (executable: URL, prefixArgs: [String])? {
        if let n = env["CLIENTCAST_NODE"], !n.isEmpty, FileManager.default.isExecutableFile(atPath: n) { return (URL(fileURLWithPath: n), []) }
        if let res = Bundle.main.resourceURL {
            let u = res.appendingPathComponent("node")
            if FileManager.default.isExecutableFile(atPath: u.path) { return (u, []) }
        }
        return (URL(fileURLWithPath: "/usr/bin/env"), ["node"])
    }
}

enum ShellLog {
    static let file = Paths.dataDir.appendingPathComponent("logs/shell.log")
    static func write(_ message: String) {
        let line = "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        if let fh = try? FileHandle(forWritingTo: file) {
            defer { try? fh.close() }
            _ = try? fh.seekToEnd()
            try? fh.write(contentsOf: data)
        } else {
            try? data.write(to: file)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        }
    }
}
