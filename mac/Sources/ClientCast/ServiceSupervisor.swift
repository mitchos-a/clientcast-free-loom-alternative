import Foundation
import Security
import ClientCastKit

/// Launches the Node service as a child, feeds it a per-process token, keeps
/// its stdin open (so it exits when we die), restarts it after a crash, and
/// stops it cleanly on quit.
final class ServiceSupervisor {
    var onReady: ((URL, Int32, String) -> Void)?
    var onEvent: ((String) -> Void)?
    var onExit: ((Int32, Bool) -> Void)?
    var onDuplicate: ((URL?) -> Void)?
    var onLog: ((String) -> Void)?

    private(set) var token = ""
    private(set) var process: Process?
    private(set) var pid: Int32?
    private var stdinPipe: Pipe?
    private var buffer = Data()
    private var restartDelay: TimeInterval = 1
    private var stopping = false
    private var restartWork: DispatchWorkItem?

    func start() {
        guard process == nil, !stopping else { return }
        guard let entry = Paths.serviceEntry, let node = Paths.nodeInvocation else {
            onLog?("Service files not found (expected Resources/service/server.js and Resources/node)")
            return
        }
        token = Self.randomToken()
        let p = Process()
        p.executableURL = node.executable
        p.arguments = node.prefixArgs + [entry.path]
        var env = ProcessInfo.processInfo.environment
        env["CLIENTCAST_TOKEN"] = token
        env["CLIENTCAST_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        env["CLIENTCAST_DATA_DIR"] = Paths.dataDir.path
        env.removeValue(forKey: "NODE_OPTIONS")
        p.environment = env
        p.currentDirectoryURL = entry.deletingLastPathComponent()
        let stdin = Pipe(), stdout = Pipe(), stderr = Pipe()
        p.standardInput = stdin; p.standardOutput = stdout; p.standardError = stderr
        stdout.fileHandleForReading.readabilityHandler = { [weak self] fh in
            let data = fh.availableData
            if data.isEmpty { fh.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.consume(data) }
        }
        stderr.fileHandleForReading.readabilityHandler = { [weak self] fh in
            let data = fh.availableData
            if data.isEmpty { fh.readabilityHandler = nil; return }
            if let s = String(data: data, encoding: .utf8) {
                DispatchQueue.main.async { self?.onLog?("service stderr: \(s.trimmingCharacters(in: .whitespacesAndNewlines))") }
            }
        }
        p.terminationHandler = { [weak self] proc in DispatchQueue.main.async { self?.handleExit(proc) } }
        do { try p.run() } catch {
            onLog?("Failed to start service: \(error.localizedDescription)")
            scheduleRestart()
            return
        }
        process = p; stdinPipe = stdin; pid = p.processIdentifier
        onLog?("Service launched (pid \(p.processIdentifier))")
    }

    private func consume(_ data: Data) {
        buffer.append(data)
        while let nl = buffer.firstIndex(of: 0x0A) {
            let lineData = buffer.subdata(in: buffer.startIndex..<nl)
            buffer.removeSubrange(buffer.startIndex...nl)
            if let line = String(data: lineData, encoding: .utf8) { handle(line) }
        }
    }

    private func handle(_ line: String) {
        switch ServiceLine.parse(line) {
        case .ready(let url, let pid): restartDelay = 1; self.pid = pid; onReady?(url, pid, token)
        case .event(let e): onEvent?(e)
        case .duplicate(let url, _): onDuplicate?(url)
        case .browser: break
        case .other(let s): if !s.isEmpty { onLog?("service: \(s)") }
        }
    }

    private func handleExit(_ proc: Process) {
        guard proc === process else { return }
        process = nil; stdinPipe = nil; pid = nil
        let status = proc.terminationStatus
        let willRestart = !stopping && status != 3
        onLog?("Service exited with status \(status)\(willRestart ? ", restarting" : "")")
        onExit?(status, willRestart)
        if willRestart { scheduleRestart() }
    }

    private func scheduleRestart() {
        restartWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.start() }
        restartWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + restartDelay, execute: work)
        restartDelay = min(30, restartDelay * 2)
    }

    /// SIGTERM, wait up to `timeout`, then SIGKILL. Never leaves an orphan.
    func stop(timeout: TimeInterval = 3, completion: @escaping () -> Void) {
        stopping = true
        restartWork?.cancel()
        guard let p = process else { completion(); return }
        p.terminate()
        try? stdinPipe?.fileHandleForWriting.close()
        DispatchQueue.global(qos: .userInitiated).async {
            let deadline = Date().addingTimeInterval(timeout)
            while p.isRunning && Date() < deadline { usleep(50_000) }
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
            p.waitUntilExit()
            DispatchQueue.main.async(execute: completion)
        }
    }

    static func randomToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}
