// Tilemeter: a menu bar app (no Dock icon) that drops the usage dashboard down.
// It runs the bundled server.mjs with the bundled Node and shows the page in a popover.
import Cocoa
import ServiceManagement
import WebKit

let preferredPort: UInt16 = 47470
let panelWidth: CGFloat = 640
let releasesPage = URL(string: "https://github.com/WBR-Technologies/tilemeter/releases/latest")!

/// The preferred port, or any free one if something else is using it.
func freePort() -> UInt16 {
    for wanted in [preferredPort, 0] {
        let handle = socket(AF_INET, SOCK_STREAM, 0)
        defer { close(handle) }
        var reuse: Int32 = 1
        setsockopt(handle, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = wanted.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(handle, $0, length) == 0 && getsockname(handle, $0, &length) == 0 }
        }
        if bound { return UInt16(bigEndian: address.sin_port) }
    }
    return preferredPort
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private var statusItem: NSStatusItem!
    private let popover = NSPopover()
    private var webView: WKWebView!
    private var server: Process?
    private var dashboard = URL(string: "http://127.0.0.1:\(preferredPort)/")!
    private var loaded = false
    private var connecting = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = menuBarIcon()
            button.toolTip = "Tilemeter"
            button.target = self
            button.action = #selector(statusClicked)
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(self, name: "panel")
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: 520), configuration: configuration)
        webView.navigationDelegate = self

        let controller = NSViewController()
        controller.view = webView
        popover.contentViewController = controller
        popover.contentSize = NSSize(width: panelWidth, height: 520)
        popover.behavior = .transient
        popover.animates = false

        connect()
    }

    func applicationWillTerminate(_ notification: Notification) {
        server?.terminate()
    }

    // MARK: Local server

    private func checkServer(_ done: @escaping (Bool) -> Void) {
        var request = URLRequest(url: dashboard.appendingPathComponent("api/health"))
        request.timeoutInterval = 2
        request.cachePolicy = .reloadIgnoringLocalCacheData
        URLSession.shared.dataTask(with: request) { data, _, _ in
            let running = data.map { String(decoding: $0, as: UTF8.self).contains("\"tilemeter\"") } ?? false
            DispatchQueue.main.async { done(running) }
        }.resume()
    }

    /// Start the server if it isn't running, then load the page from it.
    private func connect() {
        if connecting { return }
        connecting = true
        if server?.isRunning != true { startServer() }
        waitForServer(attempts: 50)
    }

    private func waitForServer(attempts: Int) {
        checkServer { running in
            if running {
                self.connecting = false
                self.loaded = true
                self.webView.load(URLRequest(url: self.dashboard, cachePolicy: .reloadIgnoringLocalCacheData))
            } else if attempts > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.waitForServer(attempts: attempts - 1) }
            } else {
                self.connecting = false
                self.loaded = false
                self.showProblem()
            }
        }
    }

    private func startServer() {
        guard let resources = Bundle.main.resourceURL else { return }
        let port = freePort()
        dashboard = URL(string: "http://127.0.0.1:\(port)/")!

        let process = Process()
        process.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node")
        process.arguments = [resources.appendingPathComponent("web/server.mjs").path]
        var environment = ProcessInfo.processInfo.environment
        environment["PORT"] = String(port)
        environment["TILEMETER_APP"] = "1"
        process.environment = environment
        process.standardInput = Pipe() // closes when the app goes away, which stops the server
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            server = process
        } catch {
            NSLog("Could not start the usage server: \(error.localizedDescription)")
        }
    }

    private func showProblem() {
        webView.loadHTMLString("""
            <body style="background:#121318;color:#f2f3f7;font:15px -apple-system;padding:32px">
            <h3>Tilemeter could not start</h3>
            <p>Click the menu bar icon again. If this keeps happening, download Tilemeter again.</p></body>
            """, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        loaded = false
    }

    // MARK: Menu bar

    @objc private func statusClicked() {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            showMenu()
            return
        }
        if popover.isShown {
            popover.performClose(nil)
            return
        }
        openPanel()
    }

    private func openPanel() {
        guard let button = statusItem.button else { return }
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        NSApp.activate(ignoringOtherApps: true)
        popover.contentViewController?.view.window?.makeKey()
        update(force: false)
    }

    /// The very first time, drop the panel down so people can see where Tilemeter lives.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard loaded, !UserDefaults.standard.bool(forKey: "welcomed") else { return }
        UserDefaults.standard.set(true, forKey: "welcomed")
        openPanel()
    }

    private func update(force: Bool) {
        checkServer { running in
            if running && self.loaded {
                self.webView.evaluateJavaScript("window.onPanelOpen && window.onPanelOpen(\(force))", completionHandler: nil)
            } else {
                self.loaded = false
                self.connect()
            }
        }
    }

    /// Right-click (or Control-click) menu.
    private func showMenu() {
        popover.performClose(nil)
        let menu = NSMenu()
        menu.addItem(item("Refresh now", #selector(refreshNow)))
        let login = item("Open at login", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(item("Get the latest version", #selector(openReleases)))
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        menu.addItem(NSMenuItem(title: "Version \(version)", action: nil, keyEquivalent: ""))
        menu.addItem(.separator())
        menu.addItem(item("Quit Tilemeter", #selector(quit)))
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    private func item(_ title: String, _ action: Selector) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        return entry
    }

    @objc private func refreshNow() { update(force: true) }

    @objc private func openReleases() { NSWorkspace.shared.open(releasesPage) }

    @objc private func quit() { NSApp.terminate(nil) }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
        } catch {
            NSAlert(error: error).runModal()
        }
    }

    // MARK: Messages from the page (theme and height)

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let theme = body["theme"] as? String {
            popover.appearance = NSAppearance(named: theme == "light" ? .aqua : .darkAqua)
        }
        if let height = body["height"] as? Double, height > 100 {
            let limit = (statusItem.button?.window?.screen?.visibleFrame.height ?? 900) - 20
            popover.contentSize = NSSize(width: panelWidth, height: min(CGFloat(height), limit))
        }
    }

    /// Three small tiles filled to different levels, like the app icon.
    private func menuBarIcon() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            let levels: [CGFloat] = [0.45, 0.8, 0.28]
            for (column, level) in levels.enumerated() {
                let tile = NSRect(x: 1.5 + CGFloat(column) * 5.5, y: 2, width: 4, height: 14)
                let shape = NSBezierPath(roundedRect: tile, xRadius: 1.3, yRadius: 1.3)
                NSGraphicsContext.saveGraphicsState()
                shape.addClip()
                NSColor.black.withAlphaComponent(0.35).setFill()
                tile.fill()
                NSColor.black.setFill()
                NSRect(x: tile.minX, y: tile.minY, width: tile.width, height: tile.height * level).fill()
                NSGraphicsContext.restoreGraphicsState()
            }
            return true
        }
        image.isTemplate = true // macOS tints it for light and dark menu bars
        return image
    }
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.setActivationPolicy(.accessory) // menu bar only, no Dock icon
application.run()
