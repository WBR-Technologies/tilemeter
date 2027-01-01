// Tilemeter: a menu bar app (no Dock icon) that drops the usage dashboard down.
// It runs the bundled server.mjs with the bundled Node and shows the page in a popover.
import Cocoa
import ServiceManagement
import WebKit

let panelWidth: CGFloat = 708

/// Tints over the popover's own glass, in the website's panel colours (style.css, #panel). Solid when the
/// panel can't be see-through.
final class PanelTint: NSView {
    var solid = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
        let color = switch (dark, solid) {
        case (false, false): NSColor(white: 1, alpha: 0.75) // more solid than the site's 66%, by choice
        case (false, true): NSColor.white
        case (true, false): NSColor(srgbRed: 17 / 255, green: 20 / 255, blue: 22 / 255, alpha: 0.84)
        case (true, true): NSColor(srgbRed: 32 / 255, green: 34 / 255, blue: 35 / 255, alpha: 1)
        }
        color.setFill()
        bounds.fill()
    }
}

/// The popover's own material does the blur. The tint goes into the popover's frame,
/// behind the page, so that it covers the little arrow as well.
final class PanelView: NSView {
    let tint = PanelTint()

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil, let frameView = superview else { return }
        (frameView as? NSVisualEffectView)?.state = .active
        tint.frame = frameView.bounds
        tint.autoresizingMask = [.width, .height]
        frameView.addSubview(tint, positioned: .below, relativeTo: self)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSPopoverDelegate {
    private var statusItem: NSStatusItem!
    private let popover = NSPopover()
    private var webView: WKWebView!
    private let server = LocalServer()
    private var supportsMaterial = false
    private let panel = PanelView()
    private var translucent: Bool {
        supportsMaterial && !NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    }
    private let updates = Updates()
    private var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "Unknown"
    }
    private var loaded = false
    private var connecting = false
    /// The page can't see the 12/24-hour choice in System Settings, so it is told.
    private var usesHour12: Bool {
        DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .autoupdatingCurrent)?.contains("a") ?? true
    }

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
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: 404), configuration: configuration)
        webView.navigationDelegate = self
        webView.underPageBackgroundColor = .clear
        // WKWebView on macOS otherwise paints an opaque page over the system material.
        supportsMaterial = webView.responds(to: NSSelectorFromString("_setDrawsBackground:"))
            || webView.responds(to: NSSelectorFromString("setDrawsBackground:"))
        if supportsMaterial {
            webView.setValue(false, forKey: "drawsBackground")
        }
        panel.frame = webView.frame
        webView.autoresizingMask = [.width, .height]
        panel.addSubview(webView)
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(applyTransparency),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        applyTransparency()

        let controller = NSViewController()
        controller.view = panel
        popover.contentViewController = controller
        popover.contentSize = NSSize(width: panelWidth, height: 404)
        popover.behavior = .transient
        popover.animates = false
        popover.delegate = self

        updates.onChange = { [weak self] in self?.sendSettings() }
        connect()
    }

    /// Follows Reduce Transparency in System Settings, also while the app is running.
    @objc private func applyTransparency() {
        panel.tint.solid = !translucent
        webView.evaluateJavaScript(
            "window.tilemeterMaterial = \(translucent); document.documentElement.classList.toggle('material', window.tilemeterMaterial)",
            completionHandler: nil)
    }

    func applicationWillTerminate(_ notification: Notification) {
        server.stop()
    }

    private func connect() {
        guard !connecting else { return }
        connecting = true
        loaded = false
        server.start { url in
            self.connecting = false
            guard let url = url else { self.showProblem(); return }
            let scripts = self.webView.configuration.userContentController
            scripts.removeAllUserScripts()
            let state = UserDefaults.standard.dictionary(forKey: "preferences") ?? [:]
            let json = (try? JSONSerialization.data(withJSONObject: state)) ?? Data("{}".utf8)
            let source = """
                if (location.origin === '\(url.absoluteString.dropLast())') {
                    window.tilemeterMaterial = \(self.translucent);
                    window.tilemeterSession = '\(self.server.session)';
                    window.tilemeterHour12 = \(self.usesHour12);
                    window.tilemeterPreferences = \(String(decoding: json, as: UTF8.self));
                }
                """
            scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            self.webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = action.request.url
        let allowed = url == server.url || url?.absoluteString == "about:blank"
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        if popover.isShown { connect() }
    }

    private func showProblem() {
        webView.loadHTMLString("""
            <body style="background:#202223;color:#f6f7f6;font:15px -apple-system;padding:32px">
            <h3>Tilemeter could not start</h3>
            <p>Click the menu bar icon again. If this keeps happening, download Tilemeter again.</p></body>
            """, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        loaded = false
        showProblem()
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
        guard let url = server.url, webView.url == url else { return }
        loaded = true
        guard !UserDefaults.standard.bool(forKey: "welcomed") else { return }
        UserDefaults.standard.set(true, forKey: "welcomed")
        openPanel()
    }

    private func update(force: Bool) {
        if server.running && loaded {
            webView.evaluateJavaScript("window.tilemeterHour12 = \(usesHour12); window.onPanelVisible?.(\(popover.isShown)); window.onPanelOpen?.(\(force))",
                                       completionHandler: nil)
        } else if !webView.isLoading {
            connect()
        }
    }

    func popoverDidClose(_ notification: Notification) {
        webView.evaluateJavaScript("window.onPanelVisible?.(false)", completionHandler: nil)
    }

    /// Right-click (or Control-click) menu.
    private func showMenu() {
        popover.performClose(nil)
        let menu = NSMenu()
        menu.addItem(item("Refresh now", #selector(refreshNow)))
        let login = item("Start at login", #selector(toggleLogin))
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(item("Check for Updates…", #selector(openUpdates)))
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

    @objc private func openUpdates() {
        openPanel()
        webView.evaluateJavaScript("window.openTilemeterSettings?.()")
        updates.check(force: true)
    }

    @objc private func quit() { NSApp.terminate(nil) }

    @objc private func toggleLogin() {
        setLogin(enabled: SMAppService.mainApp.status != .enabled, fromMenu: true)
    }

    private func setLogin(enabled: Bool, fromMenu: Bool = false) {
        let service = SMAppService.mainApp
        do {
            if enabled && service.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
            } else if enabled && service.status != .enabled {
                try service.register()
            } else if !enabled && service.status == .enabled {
                try service.unregister()
            }
            if fromMenu && service.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
            }
            sendSettings()
        } catch {
            sendSettings(error: "Could not change Start at login. Check Login Items in System Settings.")
            if fromMenu { NSAlert(error: error).runModal() }
        }
    }

    private func sendSettings(error: String = "") {
        let status = SMAppService.mainApp.status
        let settings: [String: Any] = [
            "enabled": status == .enabled,
            "requiresApproval": status == .requiresApproval,
            "version": version,
            "update": updates.state,
            "error": error
        ]
        webView.callAsyncJavaScript("window.onTilemeterSettings?.(settings)",
                                    arguments: ["settings": settings],
                                    in: nil, in: .page, completionHandler: nil)
    }

    // MARK: Messages from the page (theme and height)

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == server.url,
              let body = message.body as? [String: Any] else { return }
        switch body["action"] as? String {
        case "settings":
            sendSettings()
            if Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil { updates.check() }
        case "visibility":
            webView.evaluateJavaScript("window.onPanelVisible?.(\(popover.isShown))", completionHandler: nil)
        case "login":
            if let enabled = body["enabled"] as? Bool { setLogin(enabled: enabled) }
        case "approveLogin": SMAppService.openSystemSettingsLoginItems()
        case "check": updates.check(force: true)
        case "install": updates.install()
        default: break
        }
        if let preferences = body["preferences"] as? [String: Any],
           let theme = preferences["theme"] as? String,
           let mode = preferences["mode"] as? String,
           let order = preferences["order"] as? [String] {
            let resets = preferences["resets"] as? String ?? "left"
            UserDefaults.standard.set(["theme": theme, "mode": mode, "resets": resets, "order": order], forKey: "preferences")
        }
        if let theme = body["theme"] as? String {
            popover.appearance = theme == "system" ? nil : NSAppearance(named: theme == "light" ? .aqua : .darkAqua)
        }
        if let height = body["height"] as? Double, height > 100 {
            let limit = (statusItem.button?.window?.screen?.visibleFrame.height ?? 900) - 20
            // The page narrows the panel when it shows fewer limit columns.
            let width = body["width"] as? Double ?? Double(panelWidth)
            popover.contentSize = NSSize(width: min(CGFloat(width), panelWidth), height: min(CGFloat(height), limit))
        }
    }

    private func menuBarIcon() -> NSImage {
        // Match the three horizontal meters in icons/tilemeter.svg at menu bar size.
        let image = NSImage(size: NSSize(width: 20, height: 18), flipped: true) { _ in
            NSColor.black.setFill()
            let lengths: [CGFloat] = [8.5, 12.75, 4.75]
            for (row, length) in lengths.enumerated() {
                let y = 4 + CGFloat(row) * 5
                let dot = NSRect(x: 0.95, y: y - 1.55, width: 3.1, height: 3.1)
                let fill = NSRect(x: 6, y: y - 1.35, width: length, height: 2.7)
                NSBezierPath(ovalIn: dot).fill()
                NSBezierPath(roundedRect: fill, xRadius: 1.35, yRadius: 1.35).fill()

                let start = fill.maxX + 1.4
                if start < 18.75 {
                    let rest = NSRect(x: start, y: y - 0.78, width: 18.75 - start, height: 1.56)
                    NSBezierPath(roundedRect: rest, xRadius: 0.78, yRadius: 0.78).fill()
                }
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.setActivationPolicy(.accessory) // menu bar only, no Dock icon
application.run()
