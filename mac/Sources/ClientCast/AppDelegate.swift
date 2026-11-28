import AppKit
import ClientCastKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var lockFD: Int32 = -1
    private let supervisor = ServiceSupervisor()
    private var windowController: MainWindowController?
    private var statusItem: NSStatusItem?
    private var serviceURL: URL?
    private var signalSources: [DispatchSourceSignal] = []
    private var isDuplicateInstance = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        Paths.ensureDataDir()
        guard acquireLock() else {
            isDuplicateInstance = true
            ShellLog.write("Another ClientCast instance holds the lock; activating it and exiting")
            activateOtherInstance()
            NSApp.terminate(nil)
            return
        }
        buildMainMenu()
        buildStatusItem()
        installTestSignals()

        let wc = MainWindowController()
        wc.onVisibilityChange = { [weak self] in self?.writeState() }
        windowController = wc

        supervisor.onLog = { ShellLog.write($0) }
        supervisor.onReady = { [weak self] url, _, token in
            guard let self else { return }
            self.serviceURL = url
            self.windowController?.load(url: url, token: token)
            self.writeState()
        }
        supervisor.onEvent = { [weak self] event in if event == "activate" { self?.showWindow(nil) } }
        supervisor.onExit = { [weak self] status, willRestart in
            guard let self else { return }
            self.serviceURL = nil
            self.writeState()
            if willRestart { self.windowController?.showPlaceholder("The ClientCast service stopped (status \(status)). Restarting… Queued uploads resume automatically.") }
        }
        supervisor.onDuplicate = { [weak self] url in
            self?.windowController?.showPlaceholder("Another ClientCast service is already running for this data folder\(url.map { " at \($0.absoluteString)" } ?? ""). Quit the other copy and reopen ClientCast.")
        }
        supervisor.start()
        showWindow(nil)
        writeState()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow(nil)
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        ShellLog.write("Quit requested; stopping service")
        supervisor.stop { NSApp.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        guard !isDuplicateInstance else { return } // never touch the running instance's state file
        writeState(terminating: true)
        if lockFD >= 0 { flock(lockFD, LOCK_UN); close(lockFD) }
    }

    // MARK: Actions

    @objc func showWindow(_ sender: Any?) { windowController?.show() }
    @objc func openSettings(_ sender: Any?) { windowController?.show(); windowController?.navigate(hash: "#/settings") }

    // MARK: Single instance

    private func acquireLock() -> Bool {
        let path = Paths.dataDir.appendingPathComponent("app.lock").path
        lockFD = open(path, O_CREAT | O_RDWR, 0o600)
        guard lockFD >= 0 else { return true }
        return flock(lockFD, LOCK_EX | LOCK_NB) == 0
    }

    private func activateOtherInstance() {
        guard let bundleId = Bundle.main.bundleIdentifier else { return }
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) where app.processIdentifier != getpid() {
            app.activate(options: [.activateIgnoringOtherApps])
        }
    }

    // MARK: Menus

    private func buildMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About ClientCast", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let settings = appMenu.addItem(withTitle: "Settings…", action: #selector(openSettings(_:)), keyEquivalent: ","); settings.target = self
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide ClientCast", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit ClientCast", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit

        let windowItem = NSMenuItem(); main.addItem(windowItem)
        let win = NSMenu(title: "Window")
        let show = win.addItem(withTitle: "Show ClientCast", action: #selector(showWindow(_:)), keyEquivalent: "1"); show.target = self
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = win
        NSApp.windowsMenu = win
        NSApp.mainMenu = main
    }

    private func buildStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: "ClientCast")
        item.button?.toolTip = "ClientCast"
        let menu = NSMenu()
        let show = menu.addItem(withTitle: "Show ClientCast", action: #selector(showWindow(_:)), keyEquivalent: ""); show.target = self
        let settings = menu.addItem(withTitle: "Settings…", action: #selector(openSettings(_:)), keyEquivalent: ""); settings.target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit ClientCast", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        statusItem = item
    }

    // MARK: Test control (only when CLIENTCAST_TEST_CONTROL=1)

    private func installTestSignals() {
        guard Paths.env["CLIENTCAST_TEST_CONTROL"] == "1" else { return }
        let actions: [(Int32, () -> Void)] = [
            (SIGUSR1, { [weak self] in self?.windowController?.hide() }),
            (SIGUSR2, { [weak self] in self?.windowController?.show() }),
        ]
        for (sig, action) in actions {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler(handler: action)
            src.resume()
            signalSources.append(src)
        }
        ShellLog.write("Test control signals installed")
    }

    // MARK: State file for tests and the open-in-Chrome script (no secrets)

    private func writeState(terminating: Bool = false) {
        let state = ShellState(appPid: getpid(), servicePid: terminating ? nil : supervisor.pid, url: serviceURL?.absoluteString,
                               windowVisible: windowController?.isVisible ?? false, updatedAt: ISO8601DateFormatter().string(from: Date()))
        guard let data = try? JSONEncoder().encode(state) else { return }
        let url = Paths.dataDir.appendingPathComponent("shell-state.json")
        try? data.write(to: url, options: .atomic)
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}
