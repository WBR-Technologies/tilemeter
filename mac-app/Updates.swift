import Cocoa
import Sparkle

/// Sparkle owns download, signature verification, replacement and relaunch.
/// Only the explicit Update & Restart action can accept a pending update.
@MainActor
final class Updates: NSObject, SPUUserDriver {
    private lazy var updater = SPUUpdater(hostBundle: .main, applicationBundle: .main,
                                         userDriver: self, delegate: nil)
    private var started = false
    private var lastCheck: Date?
    private var offer: ((SPUUserUpdateChoice) -> Void)?
    private var total: UInt64 = 0
    private var received: UInt64 = 0
    private var action = "check"
    private var message = ""
    var onChange: (() -> Void)?

    var state: [String: String] { ["action": action, "message": message] }

    private func show(_ text: String, action next: String = "") {
        guard message != text || action != next else { return }
        message = text
        action = next
        onChange?()
    }

    func check(force: Bool = false) {
        guard action == "check" else { return }
        if !force, let lastCheck, Date().timeIntervalSince(lastCheck) < 900 { return }
        do {
            if !started {
                try updater.start()
                started = true
            }
            guard updater.canCheckForUpdates else { return }
            lastCheck = Date()
            show("Checking for updates…")
            updater.checkForUpdates()
        } catch {
            show("Couldn’t start the updater. Please try again.", action: "check")
        }
    }

    func install() {
        guard action == "install", let reply = offer else { return }
        offer = nil
        show("Preparing update…")
        reply(.install)
    }

    func show(_ request: SPUUpdatePermissionRequest,
              reply: @escaping (SUUpdatePermissionResponse) -> Void) {
        reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false))
    }

    func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) {
        show("Checking for updates…")
    }

    func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState,
                         reply: @escaping (SPUUserUpdateChoice) -> Void) {
        offer = reply
        show("Version " + appcastItem.displayVersionString + " available", action: "install")
    }

    func showUpdateNotFoundWithError(_ error: Error, acknowledgement: @escaping () -> Void) {
        show("You’re up to date", action: "check")
        acknowledgement()
    }

    func showUpdaterError(_ error: Error, acknowledgement: @escaping () -> Void) {
        offer = nil
        show("Update unavailable. Please try again.", action: "check")
        acknowledgement()
    }

    func showDownloadInitiated(cancellation: @escaping () -> Void) {
        received = 0
        total = 0
        show("Downloading update…")
    }

    func showDownloadDidReceiveExpectedContentLength(_ expectedContentLength: UInt64) {
        total = expectedContentLength
    }

    func showDownloadDidReceiveData(ofLength length: UInt64) {
        received += length
        if total > 0 {
            let percent = min(100, Int(Double(received) / Double(total) * 100))
            show("Downloading update… " + String(percent) + "%")
        }
    }

    func showDownloadDidStartExtractingUpdate() { show("Verifying and preparing update…") }
    func showExtractionReceivedProgress(_ progress: Double) {}
    func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
    func showUpdateReleaseNotesFailedToDownloadWithError(_ error: Error) {}

    func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
        show("Restarting Tilemeter…")
        reply(.install)
    }

    func showInstallingUpdate(withApplicationTerminated terminated: Bool,
                              retryTerminatingApplication: @escaping () -> Void) {
        show("Installing update…")
    }

    func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
        acknowledgement()
    }

    func dismissUpdateInstallation() {
        offer = nil
        if action != "check" { show("", action: "check") }
    }
}
